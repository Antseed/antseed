import { describe, it, expect, afterEach, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes } from 'node:crypto'
import { loadAdapter, adapterIds } from './index.js'
import { verifyReportData } from '../report-data.js'
import { CHUTE_ID, CONFIG_ID, GPU_EVIDENCE, INSTANCE_ID, chutesInstance, signBody, type ChutesInstance } from '../chutes-evidence.fixture.js'

/** Start a stub provider HTTP server. Return its base URL and a handle to close it. */
async function startStub(handler: (url: URL, auth: string | undefined) => { status: number; body: unknown } | null): Promise<{ base: string; server: Server }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const out = handler(url, req.headers.authorization)
    if (!out) { res.writeHead(404); res.end('nope'); return }
    res.writeHead(out.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(out.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { base: `http://127.0.0.1:${port}`, server }
}

const NONCE = new Uint8Array(randomBytes(32))
const nonceHex = Buffer.from(NONCE).toString('hex')
const OTHER_CHUTE = '44444444-4444-4444-8444-444444444444'

describe('registry', () => {
  it('lists chutes + aci and rejects unknown ids', async () => {
    expect(adapterIds()).toEqual(expect.arrayContaining(['chutes', 'aci']))
    await expect(loadAdapter('nope')).rejects.toThrow(/unknown provider adapter/)
  })
})

describe('chutes adapter', () => {
  let server: Server | undefined
  afterEach(() => server?.close())

  type Reply = { status: number; body: unknown }
  const ok = (body: unknown): Reply => ({ status: 200, body })
  const current = chutesInstance('1.6.2', NONCE)
  const legacy = chutesInstance('1.5.0', NONCE)
  const listing = (...instances: object[]) => ok({ instances, nonce_expires_in: 55 })
  const listed = (instance: ChutesInstance, over: object = {}) => ({ instance_id: INSTANCE_ID, e2e_pubkey: instance.e2ePubkey, nonces: [], ...over })
  const LIST = `/e2e/instances/${CHUTE_ID}`
  const ALL = `/chutes/${CHUTE_ID}/evidence`
  const ONE = `/instances/${INSTANCE_ID}/evidence`

  /** Run the adapter against these replies, by path; anything else is a 404. */
  async function fetchFrom(replies: Record<string, Reply | ((url: URL) => Reply)>, env: Record<string, string> = {}) {
    const seen: { path: string; url: URL; auth: string | undefined }[] = []
    const stub = await startStub((url, auth) => {
      seen.push({ path: url.pathname, url, auth })
      const reply = replies[url.pathname]
      return (typeof reply === 'function' ? reply(url) : reply) ?? null
    })
    server = stub.server
    const adapter = await loadAdapter('chutes')
    const evidence = await adapter.fetchEvidence(NONCE, { CHUTES_API_BASE: stub.base, CHUTES_API_KEY: 'k', CHUTES_CHUTE: CHUTE_ID, ...env })
      .then((value) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error: error.message }))
    return { ...evidence, base: stub.base, seen, paths: seen.map((request) => request.path) }
  }

  it('offers a 1.6.0+ instance under the scheme that binds its workload and signed GPU evidence', async () => {
    const unsigned = [{ arch: 'HOPPER', evidence: 'other', certificate: 'other' }]
    const { value, base, seen } = await fetchFrom({
      [LIST]: listing(listed(current, { config_id: CONFIG_ID })),
      [ALL]: ok({ evidence: [{ ...current.raw, gpu_evidence: unsigned }], failed_instance_ids: [] }),
    })
    expect(value).toEqual({
      quote: current.quote,
      bindingScheme: 'chutes-workload-v1',
      ingredients: {
        e2ePubkey: current.e2ePubkey, chuteId: CHUTE_ID, configId: CONFIG_ID, imageDigest: current.workload.image_digest,
        responderCertDerB64: current.raw.certificate, responderSigB64: current.raw.signature, responderAttestedBodyB64: current.raw.attested_body,
      },
      gpuEvidence: GPU_EVIDENCE, // never the unsigned copy
      origin: base,
    })
    expect(verifyReportData(value!.bindingScheme!, current.reportData, NONCE, value!.ingredients!, value!.quote)).toBeNull()
    // The evidence texts are large, so they travel only inside the signed body.
    expect(JSON.stringify(value!.ingredients)).not.toContain('HOPPER')
    expect(seen.map(({ auth }) => auth)).toEqual(['Bearer k', 'Bearer k'])
    expect(Object.fromEntries(seen[1]!.url.searchParams)).toEqual({ nonce: nonceHex, include_amd: 'false' })
  })

  it('offers an older instance under the older scheme, with signed GPU evidence when there is any', async () => {
    const unsigned = [{ arch: 'BLACKWELL', evidence: 'ev0', certificate: 'c0' }]
    const signed = await fetchFrom({ [LIST]: listing(listed(legacy)), [ALL]: ok({ evidence: [{ ...legacy.raw, gpu_evidence: unsigned }] }) })
    expect(signed.value).toEqual({
      quote: legacy.quote, bindingScheme: 'nonce-pubkey-sha256-v1', ingredients: { e2ePubkey: legacy.e2ePubkey }, gpuEvidence: GPU_EVIDENCE, origin: signed.base,
    })
    server?.close()
    const { attested_body: _body, ...bare } = legacy.raw
    const plain = await fetchFrom({ [LIST]: listing(listed(legacy)), [ALL]: ok({ evidence: [{ ...bare, gpu_evidence: unsigned }] }) })
    expect(plain.value?.gpuEvidence).toEqual({ arch: 'BLACKWELL', evidence_list: [{ evidence: 'ev0', certificate: 'c0' }] })
  })

  it('skips instances without a key, without a quote, unlisted or on AMD, and joins the right key to its quote', async () => {
    const { value, paths } = await fetchFrom({
      [LIST]: listing({ instance_id: 'no-key', e2e_pubkey: '' }, { instance_id: 'amd', e2e_pubkey: 'x' }, { instance_id: 'no-quote', e2e_pubkey: 'x' }, listed(legacy)),
      [ALL]: ok({ evidence: [
        { ...legacy.raw, instance_id: 'no-key' }, { ...legacy.raw, instance_id: 'unlisted' }, { ...legacy.raw, instance_id: null },
        { ...legacy.raw, instance_id: 'amd', tee_type: 'sev-snp' }, { ...legacy.raw, instance_id: 'no-quote', quote: '' },
        { ...legacy.raw, tee_type: 'TDX' },
      ] }),
    })
    expect(value?.ingredients?.e2ePubkey).toBe(legacy.e2ePubkey)
    expect(paths).toEqual([LIST, ALL])
  })

  it('skips an instance with unusable evidence for one that has it', async () => {
    const other = { instance_id: 'broken', e2e_pubkey: current.e2ePubkey }
    const raw = { ...current.raw, instance_id: 'broken' }
    for (const broken of [
      ...['gpu_evidence_raw', 'nvswitch_evidence_raw', 'certificate', 'signature', 'attested_body'].map((field) => ({ ...raw, [field]: null })),
      { ...raw, workload: { ...current.workload, chute_id: 'another' } }, { ...raw, workload: {} }, { ...raw, gpu_evidence_raw: '[]' }, { ...raw, attested_body: 'AAAA' },
      // The signed body and the fields beside it disagree.
      { ...raw, nvswitch_evidence_raw: '[]' }, { ...raw, workload: { ...current.workload, config_id: 'another' } },
      { ...raw, workload: { ...current.workload, image_digest: `sha256:${'cd'.repeat(32)}` } }, { ...raw, quote: Buffer.from(legacy.quote).toString('base64') },
      { ...raw, ...signBody({ ...current.body, nonce: '00'.repeat(32) }) },
      // Not standard base64, which a lenient decoder would read anyway.
      { ...raw, quote: `${raw.quote as string}\n` }, { ...raw, quote: `*${raw.quote as string}` },
    ]) {
      const { value } = await fetchFrom({ [LIST]: listing(other, listed(current)), [ALL]: ok({ evidence: [broken, current.raw] }) })
      expect(value?.gpuEvidence).toEqual(GPU_EVIDENCE)
      server?.close()
    }
  })

  it('refuses a launch config other than the listed one', async () => {
    const { error } = await fetchFrom({ [LIST]: listing(listed(current, { config_id: 'another' })), [ALL]: ok({ evidence: [current.raw] }) })
    expect(error).toMatch(/no chutes instance .*another launch config/)
  })

  it('prefers a 1.6.0+ workload-bound instance over a pre-1.6.0 instance in the same chute', async () => {
    const legacy = { instance_id: 'legacy-1', quote: Buffer.from(randomBytes(64)).toString('base64'), tee_type: 'tdx' }
    const { value } = await fetchFrom({
      [LIST]: listing({ instance_id: 'legacy-1', e2e_pubkey: current.e2ePubkey }, listed(current)),
      [ALL]: ok({ evidence: [legacy, current.raw] }),
    })
    expect(value?.bindingScheme).toBe('chutes-workload-v1')
    expect(value?.ingredients?.chuteId).toBe(CHUTE_ID)
  })

  it('asks single instances when the chute-wide answer is rate limited or holds nothing usable', async () => {
    for (const all of [{ status: 429, body: {} }, ok({ evidence: [] }), ok({ evidence: [{ ...current.raw, tee_type: 'sev-snp' }] })]) {
      // The answer for one instance may leave out its id.
      for (const instance_id of [INSTANCE_ID, null]) {
        const { value, seen, paths } = await fetchFrom({ [LIST]: listing(listed(current)), [ALL]: all, [ONE]: ok({ ...current.raw, instance_id }) })
        expect(value?.bindingScheme).toBe('chutes-workload-v1')
        expect(paths).toEqual([LIST, ALL, ONE])
        expect(seen[2]!.auth).toBe('Bearer k')
        expect(Object.fromEntries(seen[2]!.url.searchParams)).toEqual({ nonce: nonceHex, include_amd: 'false' })
        server?.close()
      }
    }
  })

  it('asks at most three instances, and gives up on another error', async () => {
    const instances = ['a', 'b', 'c', 'd'].map((instance_id) => listed(current, { instance_id }))
    const limited = await fetchFrom({ [LIST]: listing(...instances), [ALL]: { status: 429, body: {} }, '/instances/b/evidence': { status: 500, body: {} }, '/instances/d/evidence': ok(current.raw) })
    expect(limited.paths.slice(2)).toEqual(['/instances/a/evidence', '/instances/b/evidence', '/instances/c/evidence'])
    expect(limited.error).toBe(`no chutes instance had both a TDX quote and an e2e_pubkey (chutes ${ALL} HTTP 429; chutes /instances/a/evidence HTTP 404; chutes /instances/b/evidence HTTP 500; chutes /instances/c/evidence HTTP 404)`)
    server?.close()
    // An answer about another instance does not count, even a listed one.
    const swapped = await fetchFrom({ [LIST]: listing(listed(current, { instance_id: 'a' }), listed(current)), [ALL]: { status: 429, body: {} }, '/instances/a/evidence': ok(current.raw) })
    expect(swapped.error).toMatch(/no chutes instance/)
    server?.close()
    const failed = await fetchFrom({ [LIST]: listing(listed(current)), [ALL]: { status: 500, body: {} }, [ONE]: ok(current.raw) })
    expect(failed).toMatchObject({ error: `chutes ${ALL} HTTP 500`, paths: [LIST, ALL] })
  })

  it('looks a model name up by its exact name', async () => {
    const lookup = (url: URL) => {
      expect(Object.fromEntries(url.searchParams)).toEqual({ include_public: 'true', name: 'example/Model TEE' })
      return ok({ items: [{ name: 'example/Model TEE v2', chute_id: OTHER_CHUTE, tee: true }, { name: 'example/Model TEE', chute_id: CHUTE_ID, tee: true }] })
    }
    const replies = { '/chutes/': lookup, [LIST]: listing(listed(current)), [ALL]: ok({ evidence: [current.raw] }) }
    const { value, paths } = await fetchFrom(replies, { CHUTES_CHUTE: 'example/Model TEE' })
    expect(value?.ingredients?.chuteId).toBe(CHUTE_ID)
    expect(paths).toEqual(['/chutes/', LIST, ALL])
    server?.close()
    expect((await fetchFrom({ '/chutes/': ok({ items: [{ name: 'EXAMPLE/model', chute_id: CHUTE_ID, tee: true }] }) }, { CHUTES_CHUTE: 'example/model' })).error).toBe('no confidential chute is named example/model')
  })

  it('refuses a name two confidential chutes have, and skips chutes outside confidential hardware', async () => {
    const named = (over: object = {}) => ({ name: 'example/model', chute_id: CHUTE_ID, tee: true, ...over })
    const lookUp = async (...items: object[]) => {
      const result = await fetchFrom({ '/chutes/': ok({ items }), [LIST]: listing(listed(current)), [ALL]: ok({ evidence: [current.raw] }) }, { CHUTES_CHUTE: 'example/model' })
      server?.close()
      return result
    }
    const ambiguous = await lookUp(named(), named({ chute_id: OTHER_CHUTE }))
    expect(ambiguous.error).toBe('2 public confidential chutes are named example/model: set the chute\'s UUID instead')
    expect(ambiguous.paths).toEqual(['/chutes/'])
    // Another one under the same name counts for nothing when it is not confidential.
    expect((await lookUp(named({ chute_id: OTHER_CHUTE, tee: false }), named({ chute_id: OTHER_CHUTE, tee: undefined }), named())).value?.ingredients?.chuteId).toBe(CHUTE_ID)
    for (const over of [{ tee: false }, { tee: undefined }, { tee: 'true' }, { tee: 1 }, { chute_id: '../../other' }, { chute_id: '' }, { chute_id: 7 }]) {
      expect((await lookUp(named(over))).error, JSON.stringify(over)).toBe('no confidential chute is named example/model')
    }
  })

  it('sends the key to no address that is unsafe', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch')
    const adapter = await loadAdapter('chutes')
    for (const [base, reason] of [
      ['http://api.chutes.ai', /must use https/], ['http://127.0.0.1.example.com', /must use https/], ['http://192.168.1.2:8080', /must use https/], ['ftp://localhost', /must use https/],
      ['api.chutes.ai', /not a URL/], ['https://user:secret@api.chutes.ai', /no credentials/], ['https://user@api.chutes.ai', /no credentials/],
      ['https://api.chutes.ai?x=1', /query or fragment/], ['https://api.chutes.ai/?', /query or fragment/], ['https://api.chutes.ai#x', /query or fragment/],
    ] as const) {
      for (const name of ['ANTSEED_VERIFIER_PROVIDER_CHUTES_API_BASE', 'CHUTES_API_BASE']) {
        const error = await adapter.fetchEvidence(NONCE, { [name]: base, CHUTES_API_KEY: 'k', CHUTES_CHUTE: CHUTE_ID }).then(() => 'passed', (err: Error) => err.message)
        expect(error, base).toMatch(reason)
        expect(error).not.toContain('secret')
      }
    }
    expect(fetched).not.toHaveBeenCalled()
    fetched.mockRestore()
  })

  it('tries the chutes of a list in order, and says why each failed', async () => {
    const replies = { '/chutes/': ok({ items: [] }), [LIST]: listing(listed(current)), [ALL]: ok({ evidence: [current.raw] }) }
    expect((await fetchFrom(replies, { CHUTES_CHUTE: ` missing , ${CHUTE_ID},` })).value?.bindingScheme).toBe('chutes-workload-v1')
    server?.close()
    expect((await fetchFrom(replies, { CHUTES_CHUTE: 'one,two' })).error).toBe('no confidential chute is named one; no confidential chute is named two')
  })

  it('prefers the settings a TEE seller may use', async () => {
    const replies = { [LIST]: listing(listed(current)), [ALL]: ok({ evidence: [current.raw] }) }
    const { value } = await fetchFrom(replies, { ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE: CHUTE_ID, CHUTES_CHUTE: 'ignored' })
    expect(value).toBeDefined()
    const base = `${(server!.address() as AddressInfo).port}`
    const adapter = await loadAdapter('chutes')
    const ev = await adapter.fetchEvidence(NONCE, {
      ANTSEED_VERIFIER_PROVIDER_CHUTES_API_BASE: `http://127.0.0.1:${base}/`, CHUTES_API_BASE: 'http://127.0.0.1:1', CHUTES_API_KEY: 'k', CHUTES_CHUTE: CHUTE_ID,
    })
    expect(ev.origin).toBe(`http://127.0.0.1:${base}`)
  })

  it('throws when a required setting is missing', async () => {
    const adapter = await loadAdapter('chutes')
    await expect(adapter.fetchEvidence(NONCE, {})).rejects.toThrow(/CHUTES_API_KEY is required/)
    await expect(adapter.fetchEvidence(NONCE, { CHUTES_API_KEY: 'k', CHUTES_CHUTE: ' , ' })).rejects.toThrow(/ANTSEED_VERIFIER_PROVIDER_CHUTES_CHUTE \(or CHUTES_CHUTE\) is required/)
  })
})

describe('aci adapter', () => {
  let server: Server | undefined
  afterEach(() => server?.close())

  it.each(['ANTSEED_VERIFIER_PROVIDER_ACI_URL', 'ACI_ATTESTATION_URL'])('fetches the nonce-bound report using %s, hex-decodes the quote, binds aci-keyset-v1', async (urlEnv) => {
    const quoteBytes = randomBytes(32)
    const digest = 'c'.repeat(64)
    const stub = await startStub((url) => {
      if (url.pathname !== '/v1/aci/attestation' || url.searchParams.get('nonce') !== nonceHex) return null
      return { status: 200, body: {
        api_version: 'aci/1',
        workload_keyset_digest: `sha256:${digest}`,
        attestation: { evidence: { quote: quoteBytes.toString('hex') } },
      } }
    })
    server = stub.server
    const adapter = await loadAdapter('aci')
    const ev = await adapter.fetchEvidence(NONCE, { [urlEnv]: `${stub.base}/v1/aci/attestation` })
    expect(Buffer.from(ev.quote).equals(quoteBytes)).toBe(true)
    expect(ev.bindingScheme).toBe('aci-keyset-v1')
    expect(ev.ingredients?.keysetDigest).toBe(`sha256:${digest}`)
    expect(ev.origin).toBe(stub.base)
  })

  it('refuses a redirect, so the evidence comes from the configured origin', async () => {
    // The redirect target serves valid evidence, so only refusing the redirect makes this fail.
    const evidence = JSON.stringify({ workload_keyset_digest: `sha256:${'c'.repeat(64)}`, attestation: { evidence: { quote: 'abcd' } } })
    server = createServer((req, res) => {
      if (req.url?.startsWith('/elsewhere')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(evidence); return }
      res.writeHead(302, { location: `/elsewhere${req.url?.slice(req.url.indexOf('?')) ?? ''}` })
      res.end()
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const adapter = await loadAdapter('aci')
    await expect(adapter.fetchEvidence(NONCE, { ACI_ATTESTATION_URL: `${base}/v1/aci/attestation` })).rejects.toThrow(/fetch failed/)
  })

  it('prefers ANTSEED_VERIFIER_PROVIDER_ACI_URL and preserves query parameters and bearer auth', async () => {
    let sawAuth: string | undefined
    const stub = await startStub((url, auth) => {
      sawAuth = auth
      if (url.pathname !== '/v1/aci/attestation' || url.searchParams.get('nonce') !== nonceHex || url.searchParams.get('format') !== 'json') return null
      return { status: 200, body: {
        workload_keyset_digest: `sha256:${'c'.repeat(64)}`,
        attestation: { evidence: { quote: 'abcd' } },
      } }
    })
    server = stub.server
    const adapter = await loadAdapter('aci')
    await adapter.fetchEvidence(NONCE, {
      ANTSEED_VERIFIER_PROVIDER_ACI_URL: `${stub.base}/v1/aci/attestation?format=json`,
      ACI_ATTESTATION_URL: `${stub.base}/legacy`,
      ACI_API_KEY: 'k',
    })
    expect(sawAuth).toBe('Bearer k')
  })

  it('throws when neither ACI URL variable is set', async () => {
    const adapter = await loadAdapter('aci')
    await expect(adapter.fetchEvidence(NONCE, {})).rejects.toThrow(/ANTSEED_VERIFIER_PROVIDER_ACI_URL is required/)
  })
})
