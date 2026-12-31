import { randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { VerifyContext } from './antseed-node-types.js'
import { APPROVED_PROVIDERS, type ApprovedProvider } from './approved-providers.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { encodeTeeTdxEvidence, type TdMeasurements, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { appCompose, bootEvents, referenceCompose, testBuilds, withSellerConfigContent } from './dstack-build.fixture.js'
import { ATTEST_PATH, VERIFIER_ID, bundleDigest, claimId, computeReportData, decodeAttestRequest, encodeAttestResponse, sellerBoundPreimage } from './shared.js'
import { runVerify } from './verifier.js'

const POLICY = 'ANTSEED_VERIFIER_MEASURED_IMAGE_POLICY'
const PRIV = '03'.repeat(32)
const PEER = evmAddressFromPrivateKey(PRIV)
const sign = signerFromPrivateKey(PRIV)
const BINDING = 'c'.repeat(64)
const NODE_MRTD = '07'.repeat(48)
const RELAY = 'https://relay.example.com'
const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'))

beforeAll(() => { process.env['ANTSEED_VERIFIER_NODE_BUILDS'] = JSON.stringify(testBuilds(NODE_MRTD)) })
afterAll(() => { delete process.env['ANTSEED_VERIFIER_NODE_BUILDS'] })
afterEach(() => { delete process.env[POLICY] })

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
}

/** One whole buyer round against a seller whose provider returns a quote with `entry`'s base system. */
async function check(entry: ApprovedProvider, round: Round) {
  const { upstream, origin = upstream, freshness = 'bound', status = 'UpToDate', approvedNode = true } = round
  const app = sellerApp(upstream)
  const boot = bootEvents(app)
  const zero = new Uint8Array(48)
  let providerQuote = new Uint8Array()
  const ctx: VerifyContext = {
    peerId: PEER,
    verifierId: VERIFIER_ID,
    attestPath: ATTEST_PATH,
    fetchFromSeller: async (req) => {
      const { nonce } = decodeAttestRequest(req.body ?? new Uint8Array())
      providerQuote = new Uint8Array(computeReportData(freshness === 'stale' ? randomBytes(32) : nonce, PEER))
      const bundle = {
        'seller-node-tee-genuine': encodeTeeTdxEvidence(new Uint8Array(computeReportData(nonce, PEER, BINDING)), undefined, undefined, { eventLog: boot.eventLog, appCompose: app }),
        'seller-provider-tee-genuine': encodeTeeTdxEvidence(providerQuote, undefined,
          freshness === 'none' ? undefined : { scheme: 'antseed-rd-v1', ingredients: { peerId: PEER } }, { origin }),
      }
      const signature = await sign(sellerBoundPreimage(nonce, bundleDigest(bundle), PEER))
      return { statusCode: 200, headers: {}, channelBinding: BINDING, body: encodeAttestResponse({ ...bundle, 'seller-bound': signature }) }
    },
  }
  const verifyQuote: VerifyQuoteFn = async (quote) => {
    const reportData = new Uint8Array(quote)
    if (Buffer.from(quote).equals(Buffer.from(providerQuote))) {
      // RTMR0 and RTMR3 are random: another machine size, app release and replica each time.
      return { status, td: { mrTd: bytes(entry.mrtd), rtMr0: randomBytes(48), rtMr1: bytes(entry.rtmr1), rtMr2: bytes(entry.rtmr2), rtMr3: randomBytes(48), reportData, debug: false, ...round.td } }
    }
    return { status: 'UpToDate', td: { mrTd: bytes(approvedNode ? NODE_MRTD : '08'.repeat(48)), rtMr0: zero, rtMr1: zero, rtMr2: zero, rtMr3: boot.rtmr3, reportData, debug: false } }
  }
  const result = await runVerify(ctx, verifyQuote)
  const claim = (id: string) => result.claims.find((c) => c.claim === claimId(id))
  return { measured: claim('seller-provider-measured-image'), provider: claim('seller-provider-tee-genuine') }
}

describe('APPROVED_PROVIDERS', () => {
  it('pins each provider to its own https origin and base system, and not to a machine, app or replica', () => {
    expect(APPROVED_PROVIDERS.map(({ provider, origins }) => [provider, origins])).toEqual([
      ['Phala', ['https://inference.phala.com']],
      ['0G', ['https://router-api.0g.ai']],
    ])
    for (const entry of APPROVED_PROVIDERS) {
      for (const register of [entry.mrtd, entry.rtmr1, entry.rtmr2]) expect(register).toMatch(/^(?!0{96}$)[0-9a-f]{96}$/)
      for (const origin of entry.origins) expect(new URL(origin).origin).toBe(origin)
      expect(entry).not.toHaveProperty('rtmr0')
      expect(entry).not.toHaveProperty('rtmr3')
    }
  })
})

describe.each(APPROVED_PROVIDERS.map((entry) => [entry.provider, entry] as const))('%s, with no buyer policy', (provider, entry) => {
  const upstream = entry.origins[0]!

  it('passes for a fresh quote from its own origin, whatever its app release, replica or machine size', async () => {
    for (let i = 0; i < 3; i++) {
      const { measured } = await check(entry, { upstream })
      expect(measured).toMatchObject({ ok: true, detail: expect.stringContaining(`approved provider ${provider}`) })
      expect(measured?.detail).toMatch(/the app it runs is not checked$/)
    }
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
