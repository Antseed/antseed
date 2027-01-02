import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APPROVED_PROVIDERS } from './approved-providers.js'
import { evmAddressFromPrivateKey, sellerBoundCapability } from './caps/seller-bound.js'
import { PROVIDER_TEE_CAP_ID, decodeTeeTdxEvidence } from './caps/tee-tdx.js'
import type { ClaimResult, Prover } from './antseed-node-types.js'
import { checkProviderCode } from './provider-code.js'
import { publicBoot } from './provider-code.fixture.js'
import { verifyReportData } from './report-data.js'
import { MAX_ATTEST_RESPONSE_BYTES, SELLER_BOUND_CAP_ID, decodeAttestResponse, encodeAttestRequest } from './shared.js'

vi.mock('./image-provenance.js', async (original) => (await import('./provider-code.fixture.js')).forTestDeployments(await original()))

const PRIV = '03'.repeat(32)
const PEER = evmAddressFromPrivateKey(PRIV)
const [phala] = APPROVED_PROVIDERS
const nonce = new Uint8Array(32).fill(5)

// A new copy for each test, because it keeps the records it found.
let prover: Prover

beforeEach(async () => {
  vi.resetModules()
  prover = (await import('./prover.js')).default
  vi.stubEnv('ANTSEED_TEE_PEER_ID', PEER)
  vi.stubEnv('ANTSEED_VERIFIER_SIGNING_KEY', PRIV)
  vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_ADAPTER', 'aci')
  vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_ACI_URL', `${phala!.origins[0]}/v1/aci/attestation`)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

/** The provider's gateway for one boot, and GitHub answering `github`. */
function serve(github: (record: unknown) => Promise<Response>, quoteBytes = 700, collecting = async () => {}) {
  const boot = publicBoot()
  const quote = Buffer.alloc(quoteBytes)
  quote.writeUInt16LE(4, 0)
  Buffer.from(boot.rtmr3).copy(quote, 520)
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) return github(boot.code.record)
    await collecting()
    return new Response(JSON.stringify({
      workload_keyset_digest: `sha256:${'a'.repeat(64)}`,
      attestation: { evidence: { quote: quote.toString('hex'), event_log: JSON.stringify(boot.eventLog), app_compose: boot.appCompose } },
    }))
  })
  return boot
}

async function attest() {
  const res = await prover.prove({ method: 'POST', path: '/', headers: {}, body: encodeAttestRequest(nonce, [PROVIDER_TEE_CAP_ID, SELLER_BOUND_CAP_ID], false) })
  const bundle = decodeAttestResponse(res.body)
  const bound = await sellerBoundCapability.verify({ nonce, peerId: PEER, evidence: bundle[SELLER_BOUND_CAP_ID], evidenceBundle: bundle }) as ClaimResult
  return { evidence: decodeTeeTdxEvidence(bundle[PROVIDER_TEE_CAP_ID]!), bound }
}

/** GitHub, holding the release's record. */
const found = async (record: unknown) => new Response(JSON.stringify({ attestations: [{ bundle: record }] }))

/** Rounds until one has the proof: the first only starts the lookup. */
const attestWithProof = () => vi.waitFor(async () => {
  const round = await attest()
  expect(round.evidence.code).toHaveProperty('record')
  return round
}, { timeout: 5_000 })

describe('prover: proof of the provider\'s code', () => {
  it('never holds up a round for a slow lookup, and sends the proof in a later one', async () => {
    // Loaded first: the clock below doesn't wait for a module to load.
    await (await import('./adapters/index.js')).loadAdapter('aci')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const after = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })
    let answer = () => {}
    const held = new Promise<void>((resolve) => { answer = resolve })
    const github = vi.fn(async (record: unknown) => { await held; return found(record) })
    serve(github, 700, () => after(1_000))
    // A buyer allows 30 seconds: here 4 to reach the seller and 19 to check both quotes.
    const started = Date.now()
    let done = false
    const buyer = Promise.race([
      after(4_000).then(attest).then(async (round) => { await after(19_000); return round }),
      after(30_000).then(() => 'timed out' as const),
    ]).finally(() => { done = true })
    while (!done) {
      await new Promise((resolve) => setImmediate(resolve))
      await vi.advanceTimersByTimeAsync(100)
    }
    const round = await buyer
    if (round === 'timed out') throw new Error('the buyer timed out')
    expect(Date.now() - started).toBeLessThan(24_500)
    expect(round.evidence.code).toEqual({ pending: true })
    expect(round.bound.ok).toBe(true)

    vi.useRealTimers()
    serve(github)
    answer()
    expect((await attestWithProof()).bound.ok).toBe(true)
    expect(github).toHaveBeenCalledTimes(1)
  })

  it('looks the release up when the seller starts, before a buyer asks', async () => {
    const github = vi.fn(found)
    serve(github)
    vi.resetModules()
    prover = (await import('./prover.js')).default
    await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1))
    expect((await attestWithProof()).bound.ok).toBe(true)
    expect(github).toHaveBeenCalledTimes(1)
  })

  it('asks nothing at the start of a provider that has no code to prove', async () => {
    const fetched = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetched)
    vi.stubEnv('CHUTES_API_KEY', 'test-key')
    vi.stubEnv('CHUTES_CHUTE', 'test-chute')
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_ACI_URL', 'https://gateway.example.com/v1/aci/attestation')
    for (const id of ['chutes', 'aci', 'unknown']) {
      vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_ADAPTER', id)
      vi.resetModules()
      await import('./prover.js')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(fetched, id).not.toHaveBeenCalled()
    }
  })

  it('sends it with the quote, under the seller\'s signature', async () => {
    const boot = serve(found)
    const { evidence, bound } = await attestWithProof()
    expect(await checkProviderCode(phala!.code, evidence, boot.rtmr3)).toHaveProperty('runs')
    expect(bound.ok).toBe(true)
  })

  it('has no genuine Phala quote to prove without the aci adapter', async () => {
    const boot = serve(found)
    const quoted = ({ quote }: { quote: Uint8Array }) => Buffer.from(quote).includes(Buffer.from(boot.rtmr3))
    expect(quoted((await attest()).evidence)).toBe(true)
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_ADAPTER', '')
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_EVIDENCE_URL', `${phala!.origins[0]}/v1/aci/attestation?nonce={nonce}`)
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_TEE_FIELD', 'attestation.evidence.quote')
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_BINDING_SCHEME', 'aci-keyset-v1')
    vi.stubEnv('ANTSEED_VERIFIER_PROVIDER_BINDING_PUBKEY_FIELD', 'workload_keyset_digest')
    const { evidence } = await attest()
    expect(quoted(evidence)).toBe(false)
    expect(verifyReportData('aci-keyset-v1', new Uint8Array(64), nonce, evidence.binding!.ingredients)).toMatch(/requires keysetDigest/)
  })

  it('says that the proof may come later when GitHub does not answer the lookup', async () => {
    serve(async () => new Response('', { status: 403 }))
    for (let round = 0; round < 2; round++) {
      const { evidence, bound } = await attest()
      expect(evidence.code).toEqual({ pending: true })
      expect(bound.ok).toBe(true)
    }
  })

  it('leaves it out when the response would be too large for the buyer', async () => {
    // Base64 twice: the quote inside the evidence, and the evidence inside the response.
    serve(found, Math.floor((MAX_ATTEST_RESPONSE_BYTES - 8_000) * 9 / 16))
    const logged = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { evidence, bound } = await vi.waitFor(async () => {
      const round = await attest()
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('the response would be too large'))
      return round
    }, { timeout: 5_000 })
    logged.mockRestore()
    expect(evidence.code).toBeUndefined()
    expect(bound.ok).toBe(true)
  })
})
