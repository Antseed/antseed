import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APPROVED_PROVIDERS } from './approved-providers.js'
import { evmAddressFromPrivateKey, sellerBoundCapability } from './caps/seller-bound.js'
import { decodeTeeTdxEvidence } from './caps/tee-tdx.js'
import type { ClaimResult } from './antseed-node-types.js'
import { checkProviderCode } from './provider-code.js'
import { publicBoot } from './provider-code.fixture.js'
import prover from './prover.js'
import { verifyReportData } from './report-data.js'
import { MAX_ATTEST_RESPONSE_BYTES, decodeAttestResponse, encodeAttestRequest } from './shared.js'

vi.mock('./image-provenance.js', async (original) => (await import('./provider-code.fixture.js')).forTestDeployments(await original()))

const PRIV = '03'.repeat(32)
const PEER = evmAddressFromPrivateKey(PRIV)
const PROVIDER = 'seller-provider-tee-genuine'
const [phala] = APPROVED_PROVIDERS
const nonce = new Uint8Array(32).fill(5)

beforeEach(() => {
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
function serve(github: (record: unknown) => Promise<Response>, quoteBytes = 700) {
  const boot = publicBoot()
  const quote = Buffer.alloc(quoteBytes)
  quote.writeUInt16LE(4, 0)
  Buffer.from(boot.rtmr3).copy(quote, 520)
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) return github(boot.code.record)
    return new Response(JSON.stringify({
      workload_keyset_digest: `sha256:${'a'.repeat(64)}`,
      attestation: { evidence: { quote: quote.toString('hex'), event_log: JSON.stringify(boot.eventLog), app_compose: boot.appCompose } },
    }))
  })
  return boot
}

async function attest() {
  const res = await prover.prove({ method: 'POST', path: '/', headers: {}, body: encodeAttestRequest(nonce, [PROVIDER, 'seller-bound'], false) })
  const bundle = decodeAttestResponse(res.body)
  const bound = await sellerBoundCapability.verify({ nonce, peerId: PEER, evidence: bundle['seller-bound'], evidenceBundle: bundle }) as ClaimResult
  return { evidence: decodeTeeTdxEvidence(bundle[PROVIDER]!), bound }
}

describe('prover: proof of the provider\'s code', () => {
  // First, because a found record is kept for the whole process.
  it('answers without it when GitHub hangs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let giveUp = (_: Error) => {}
    serve(() => new Promise((_, reject) => { giveUp = reject }))
    try {
      const started = Date.now()
      let done = false
      const round = attest().finally(() => { done = true })
      while (!done && Date.now() - started < 20_000) {
        await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(100)
      }
      const { evidence, bound } = await round
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(evidence.code).toBeUndefined()
      expect(bound.ok).toBe(true)
    } finally {
      // Also when a check fails, or the later tests wait for the same lookup.
      giveUp(new Error('timed out'))
    }
  })

  it('sends it with the quote, under the seller\'s signature', async () => {
    vi.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] })
    const boot = serve(async (record) => new Response(JSON.stringify({ attestations: [{ bundle: record }] })))
    const { evidence, bound } = await attest()
    expect(await checkProviderCode(phala!.code, evidence, boot.rtmr3)).toHaveProperty('runs')
    expect(bound.ok).toBe(true)
  })

  it('has no genuine Phala quote to prove without the aci adapter', async () => {
    const boot = serve(async (record) => new Response(JSON.stringify({ attestations: [{ bundle: record }] })))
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

  it('leaves it out when the response would be too large for the buyer', async () => {
    // Base64 twice: the quote inside the evidence, and the evidence inside the response.
    serve(async (record) => new Response(JSON.stringify({ attestations: [{ bundle: record }] })), Math.floor((MAX_ATTEST_RESPONSE_BYTES - 8_000) * 9 / 16))
    const { evidence, bound } = await attest()
    expect(evidence.code).toBeUndefined()
    expect(bound.ok).toBe(true)
  })
})
