import { randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { APPROVED_PROVIDERS, approvedProviderAt, type ApprovedProvider } from './approved-providers.js'
import { encodeTeeTdxEvidence, type TdMeasurements, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { appCompose, bootEvents, referenceCompose, testBuilds, withSellerConfigContent } from './dstack-build.fixture.js'
import { publicBoot, type ProviderBoot } from './provider-code.fixture.js'
import { claimId, computeReportData, encodeAttestResponse } from './shared.js'
import { readMeasuredImagePolicy, runVerify } from './verifier.js'
import { BINDING, PEER, makeCtx, signBundle } from './verifier-round.fixture.js'

vi.mock('./image-provenance.js', async (original) => (await import('./provider-code.fixture.js')).forTestDeployments(await original()))

const POLICY = 'ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'
const REQUIRED = 'ANTSEED_VERIFIER_REQUIRED_CAPS'
const NODE_MRTD = '07'.repeat(48)
const RELAY = 'https://relay.example.com'
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))

beforeAll(() => { process.env['ANTSEED_VERIFIER_NODE_BUILDS'] = JSON.stringify(testBuilds(NODE_MRTD)) })
afterAll(() => { delete process.env['ANTSEED_VERIFIER_NODE_BUILDS'] })
afterEach(() => { delete process.env[POLICY]; delete process.env[REQUIRED] })

/** The reference seller deployment, sending prompts to `upstream`. */
function sellerApp(upstream: string): string {
  const compose = referenceCompose()
  const [config] = Object.values(compose['configs']) as { content: string }[]
  return appCompose(withSellerConfigContent(compose, config!.content.replaceAll('https://upstream.example', upstream)))
}

interface Round {
  /** Where the attested seller config sends prompts. */
  upstream: string
  /** Where the seller node says it fetched the provider's quote. */
  origin?: string
  td?: Partial<TdMeasurements>
  /** `none` declares no report_data scheme; `stale` declares one but answers another nonce. */
  freshness?: 'bound' | 'none' | 'stale'
  status?: string
  approvedNode?: boolean
  /** What the seller sends to prove the provider's code, if not all of it. */
  proof?: (boot: ProviderBoot) => { eventLog?: ProviderBoot['eventLog']; appCompose?: string; code?: unknown }
}

/** One whole buyer round against a seller whose provider returns a quote with `entry`'s base system. */
async function check(entry: ApprovedProvider, round: Round) {
  const { upstream, origin = upstream, freshness = 'bound', status = 'UpToDate', approvedNode = true } = round
  const app = sellerApp(upstream)
  const boot = bootEvents(app)
  const zero = new Uint8Array(48)
  const provider = publicBoot()
  const { eventLog, appCompose: providerApp, code } = round.proof ? round.proof(provider) : provider
  let providerQuote = new Uint8Array()
  const { ctx } = makeCtx(async (nonce) => {
    providerQuote = new Uint8Array(computeReportData(freshness === 'stale' ? randomBytes(32) : nonce, PEER))
    const bundle = {
      'seller-node-tee-genuine': encodeTeeTdxEvidence(new Uint8Array(computeReportData(nonce, PEER, BINDING)), undefined, undefined, { eventLog: boot.eventLog, appCompose: app }),
      'seller-provider-tee-genuine': encodeTeeTdxEvidence(providerQuote, undefined,
        freshness === 'none' ? undefined : { scheme: 'antseed-rd-v1', ingredients: { peerId: PEER } }, { origin, eventLog, appCompose: providerApp, code }),
    }
    return { statusCode: 200, headers: {}, body: encodeAttestResponse({ ...bundle, 'seller-bound': await signBundle(nonce, bundle) }) }
  })
  const verifyQuote: VerifyQuoteFn = async (quote) => {
    const reportData = new Uint8Array(quote)
    if (Buffer.from(quote).equals(Buffer.from(providerQuote))) {
      // RTMR0 is random and RTMR3 names a random instance: another machine size and replica each time.
      return { status, td: { mrTd: bytes(entry.mrtd), rtMr0: randomBytes(48), rtMr1: bytes(entry.rtmr1), rtMr2: bytes(entry.rtmr2), rtMr3: provider.rtmr3, reportData, debug: false, ...round.td } }
    }
    return { status: 'UpToDate', td: { mrTd: bytes(approvedNode ? NODE_MRTD : '08'.repeat(48)), rtMr0: zero, rtMr1: zero, rtMr2: zero, rtMr3: boot.rtmr3, reportData, debug: false } }
  }
  const result = await runVerify(ctx, verifyQuote)
  const claim = (id: string) => result.claims.find((c) => c.claim === claimId(id))
  return { ok: result.ok, pending: result.metadata?.['codeProofPending'], measured: claim('seller-provider-measured-image'), proven: claim('seller-provider-code-proven'), provider: claim('seller-provider-tee-genuine') }
}

describe('APPROVED_PROVIDERS', () => {
  it('pins each provider to its own https origin and base system, and not to a machine, app or replica', () => {
    expect(APPROVED_PROVIDERS.map(({ provider, origins }) => [provider, origins])).toEqual([
      ['Phala', ['https://inference.phala.com']],
    ])
    for (const entry of APPROVED_PROVIDERS) {
      for (const register of [entry.mrtd, entry.rtmr1, entry.rtmr2]) expect(register).toMatch(/^(?!0{96}$)[0-9a-f]{96}$/)
      for (const origin of entry.origins) expect(new URL(origin).origin).toBe(origin)
      expect(entry).not.toHaveProperty('rtmr0')
      expect(entry).not.toHaveProperty('rtmr3')
    }
  })

  it('does not approve 0G, at its own address and on its own base system', async () => {
    const origin = 'https://router-api.0g.ai'
    expect(approvedProviderAt(origin)).toBeUndefined()
    const zeroG = {
      ...APPROVED_PROVIDERS[0]!,
      rtmr1: '2f72a4db2f7de90adeabe55607b0c1cf209fc243bc773f5862d1b00d3bb198e835e99d502e90a24005f0d1368dd24f29',
      rtmr2: '3d9910a33a26a769c5146dea31bea0d2924a7746ad09e121dabe709eddd5c647716f4d89279e0e24d8dbb93f9cdb605b',
    }
    const { measured, provider } = await check(zeroG, { upstream: origin })
    expect(provider?.ok).toBe(true)
    expect(measured).toMatchObject({ ok: false, detail: expect.stringMatching(/matches no approved measurement/) })
  })
})

describe.each(APPROVED_PROVIDERS.map((entry) => [entry.provider, entry] as const))('%s, with no buyer policy', (provider, entry) => {
  const upstream = entry.origins[0]!

  it('passes for a fresh quote from its own origin that runs its public code, on any replica or machine size', async () => {
    for (let i = 0; i < 3; i++) {
      const { measured } = await check(entry, { upstream })
      expect(measured).toMatchObject({ ok: true, detail: expect.stringContaining(`approved provider ${provider} runs `) })
      expect(measured?.detail).toMatch(/gateway-stable-2026-12-24 of Dstack-TEE\/private-ai-gateway, signed by its GitHub workflow$/)
    }
  })

  it('fails when the seller sends no proof of the code, or only a part of it', async () => {
    for (const missing of ['eventLog', 'appCompose', 'code'] as const) {
      const { measured, provider: genuine } = await check(entry, { upstream, proof: ({ [missing]: _, ...rest }) => rest })
      expect(genuine?.ok).toBe(true)
      expect(measured, missing).toMatchObject({ ok: false, detail: expect.stringMatching(/not its public code: the seller sent no proof/) })
    }
  })

  it('fails when the quote is of other software than the proof', async () => {
    const { measured } = await check(entry, { upstream, td: { rtMr3: randomBytes(48) } })
    expect(measured).toMatchObject({ ok: false, detail: expect.stringMatching(/does not replay/) })
  })

  it('fails when the seller sends prompts to a relay that passes the genuine quote on', async () => {
    for (const origin of [RELAY, upstream]) {
      const { measured } = await check(entry, { upstream: RELAY, origin })
      expect(measured, origin).toMatchObject({ ok: false, detail: expect.stringMatching(/matches no approved measurement/) })
    }
    expect((await check(entry, { upstream, origin: RELAY })).measured?.ok).toBe(false)
  })

  it('fails for a genuine quote that is not proven fresh', async () => {
    const unbound = await check(entry, { upstream, freshness: 'none' })
    expect(unbound.provider?.ok).toBe(true)
    expect(unbound.measured?.ok).toBe(false)
    expect((await check(entry, { upstream, freshness: 'stale' })).measured?.ok).toBe(false)
  })

  it('fails on another base system, an outdated TCB or debug mode', async () => {
    for (const register of ['mrTd', 'rtMr1', 'rtMr2'] as const) {
      expect((await check(entry, { upstream, td: { [register]: randomBytes(48) } })).measured?.ok, register).toBe(false)
    }
    expect((await check(entry, { upstream, status: 'OutOfDate' })).measured?.ok).toBe(false)
    expect((await check(entry, { upstream, td: { debug: true } })).measured?.ok).toBe(false)
  })

  it('fails when the seller node that vouches for the origin is not an approved build', async () => {
    expect((await check(entry, { upstream, approvedNode: false })).measured?.ok).toBe(false)
  })

  it('is replaced by the buyer\'s own policy, also by an unreadable one', async () => {
    for (const policy of [JSON.stringify({ approvedMeasurements: [{ mrtd: 'ab'.repeat(48) }] }), JSON.stringify({ approvedMeasurements: [] }), '{']) {
      process.env[POLICY] = policy
      expect((await check(entry, { upstream })).measured?.ok, policy).toBe(false)
    }
  })
})

it('the built-in list never decides the verdict of a buyer that requires the claim', async () => {
  const entry = APPROVED_PROVIDERS[0]!
  const round = { upstream: entry.origins[0]! }
  process.env[REQUIRED] = 'seller-provider-measured-image,seller-bound'
  for (const unset of [undefined, '', '  ']) {
    if (unset === undefined) delete process.env[POLICY]
    else process.env[POLICY] = unset
    expect(await check(entry, round)).toMatchObject({ ok: false, measured: { ok: false, detail: 'no approved measurement set configured' } })
  }
  process.env[POLICY] = JSON.stringify({ approvedMeasurements: [entry] })
  expect(await check(entry, round)).toMatchObject({ ok: true, measured: { ok: true } })
})

describe('seller-provider-code-proven', () => {
  const entry = APPROVED_PROVIDERS[0]!
  const { mrtd, rtmr1, rtmr2, origins, code } = entry
  const failing = { ...entry, code: { ...code, signer: 'https://github\\.com/other' } }
  /** Whether measured-image and code-proven pass, under the buyer's own entries or the built-in list. */
  const verdicts = async (approvedMeasurements?: unknown[], round: Partial<Round> = {}) => {
    if (approvedMeasurements) process.env[POLICY] = JSON.stringify({ approvedMeasurements })
    const { ok, measured, proven } = await check(entry, { upstream: origins[0]!, ...round })
    expect(ok, 'the verdict does not depend on either').toBe(true)
    return { measured: measured?.ok, proven: proven?.ok }
  }

  it('passes for a valid signed release', async () => {
    expect(await verdicts()).toEqual({ measured: true, proven: true })
    for (const own of [[entry], [{ mrtd }, entry], [entry, { mrtd }], [failing, entry]]) expect(await verdicts(own)).toEqual({ measured: true, proven: true })
  })

  it('fails for a quote that is not bound to the round, also with every measurement exact', async () => {
    const rtMr3 = randomBytes(48)
    const exact = { mrtd, rtmr1, rtmr2, rtmr3: rtMr3.toString('hex') }
    expect(await verdicts([exact], { freshness: 'none', td: { rtMr3 } })).toEqual({ measured: true, proven: false })
    expect(await verdicts([{ mrtd }, entry], { freshness: 'none' })).toEqual({ measured: true, proven: false })
  })

  it('fails for a fresh quote that matches an entry without a code rule', async () => {
    for (const weak of [{ mrtd }, { mrtd, origins }, { mrtd, rtmr1, rtmr2, origins }]) expect(await verdicts([weak])).toEqual({ measured: true, proven: false })
  })

  it('does not add up entries: a weak one beside a failing code rule', async () => {
    for (const own of [[{ mrtd, rtmr1, rtmr2, origins }, failing], [failing, { mrtd }]]) expect(await verdicts(own)).toEqual({ measured: true, proven: false })
    expect(await verdicts([failing])).toEqual({ measured: false, proven: false })
  })

  it('fails for a code rule on a base system the entry does not pin', async () => {
    for (const loose of [{ mrtd, origins, code }, { mrtd, rtmr1, origins, code }]) expect(await verdicts([loose])).toEqual({ measured: true, proven: false })
  })

  it('never passes because of the built-in list for a buyer that requires it', async () => {
    process.env[REQUIRED] = 'seller-provider-code-proven,seller-bound'
    expect(await check(entry, { upstream: origins[0]! })).toMatchObject({ ok: false, proven: { ok: false } })
    process.env[POLICY] = JSON.stringify({ approvedMeasurements: [entry] })
    expect(await check(entry, { upstream: origins[0]! })).toMatchObject({ ok: true, proven: { ok: true } })
  })
})

describe('a seller that has no record of the provider\'s release yet', () => {
  const entry = APPROVED_PROVIDERS[0]!
  const round: Round = { upstream: entry.origins[0]!, proof: () => ({ code: { pending: true } }) }

  it('fails the claims, and tells the buyer to ask again soon', async () => {
    expect(await check(entry, round)).toMatchObject({ ok: true, pending: true, measured: { ok: false }, proven: { ok: false } })
    process.env[POLICY] = JSON.stringify({ approvedMeasurements: [entry] })
    for (const required of ['seller-provider-code-proven', 'seller-provider-measured-image']) {
      process.env[REQUIRED] = `seller-node-tee-genuine,seller-bound,${required}`
      expect(await check(entry, round), required).toMatchObject({ ok: false, pending: true })
    }
  })

  it('does not when asking again would not help', async () => {
    for (const other of [
      { ...round, proof: undefined },
      { ...round, proof: () => ({}) },
      { ...round, proof: (boot: ProviderBoot) => ({ ...boot, code: { record: {} } }) },
      { ...round, approvedNode: false },
      { ...round, upstream: RELAY },
      { ...round, freshness: 'none' as const },
      { ...round, td: { rtMr1: randomBytes(48) } },
    ]) expect((await check(entry, other)).pending).toBeUndefined()
    process.env[REQUIRED] = 'seller-provider-gpu-cc,seller-bound'
    expect(await check(entry, round)).toMatchObject({ ok: false, pending: undefined })
  })
})

describe('a malformed entry in the policy of a buyer that requires the claim', () => {
  const entry = APPROVED_PROVIDERS[0]!
  const verdict = async (...approvedMeasurements: unknown[]) => {
    process.env[REQUIRED] = 'seller-provider-measured-image,seller-bound'
    process.env[POLICY] = JSON.stringify({ approvedMeasurements })
    const { ok, measured } = await check(entry, { upstream: entry.origins[0]! })
    return [ok, measured?.ok]
  }

  it('approves nothing when a field of its code rule is not a string', async () => {
    const { code } = entry
    for (const wrong of [{ builtAfter: 0 }, { signer: [code.signer] }, { repository: null }, { predicateType: [code.predicateType] }, { file: [code.file] }, { kind: 'other' }]) {
      const bad = { ...entry, code: { ...code, ...wrong } }
      expect(await verdict(null, bad), JSON.stringify(wrong)).toEqual([false, false])
      expect(await verdict(bad, entry), JSON.stringify(wrong)).toEqual([true, true])
    }
  })

  it('does not hide a valid entry when its provider is not a string', async () => {
    for (const code of [null, entry.code]) {
      const bad = { ...entry, provider: { toString: null }, code }
      expect(await verdict(bad, entry)).toEqual([true, true])
      expect(await verdict(entry, bad)).toEqual([true, true])
      expect(await verdict(bad)).toEqual([false, false])
    }
  })
})

it('passes when a later entry for the same base system approves the code', async () => {
  const entry = APPROVED_PROVIDERS[0]!
  const round = { upstream: entry.origins[0]! }
  const other = { ...entry, code: { ...entry.code, signer: 'https://github\\.com/other' } }
  for (const approvedMeasurements of [[other, entry], [entry, other]]) {
    process.env[POLICY] = JSON.stringify({ approvedMeasurements })
    expect((await check(entry, round)).measured).toMatchObject({ ok: true })
  }
  process.env[POLICY] = JSON.stringify({ approvedMeasurements: [other, other] })
  expect((await check(entry, round)).measured).toMatchObject({ ok: false, detail: expect.stringMatching(/not its public code/) })
})

it('editing the policy a caller got does not change the built-in list', async () => {
  const [entry] = APPROVED_PROVIDERS
  const got = readMeasuredImagePolicy()!.approvedMeasurements![0]!
  got.mrtd = 'ab'.repeat(48)
  ;(got.origins as string[]).push(RELAY)
  expect(entry!.mrtd).not.toBe(got.mrtd)
  expect(readMeasuredImagePolicy()!.approvedMeasurements![0]).toEqual(entry)
})

describe('a buyer\'s own policy with origins', () => {
  const [entry] = APPROVED_PROVIDERS
  const own = (origins: unknown) => { process.env[POLICY] = JSON.stringify({ approvedMeasurements: [{ mrtd: entry!.mrtd, origins }] }) }

  it('counts only for those origins, and for none when they are not a list', async () => {
    own([RELAY])
    expect((await check(entry!, { upstream: RELAY })).measured?.ok).toBe(true)
    expect((await check(entry!, { upstream: entry!.origins[0]! })).measured?.ok).toBe(false)
    for (const origins of [RELAY, null, {}, []]) {
      own(origins)
      expect((await check(entry!, { upstream: RELAY })).measured?.ok, JSON.stringify(origins)).toBe(false)
    }
  })
})
