import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { encodeTeeTdxEvidence, NODE_TEE_CAP_ID, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { ATTEST_PATH, VERIFIER_ID, encodeAttestResponse } from './shared.js'
import type { runVerify as RunVerify } from './verifier.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

interface FakeQuote { fmspc: string; machine: string; encryptedPpid?: boolean }
interface FakeCollateral { tcb_info: string; qe_identity: string; root_ca_crl: number[]; pck_crl: number[]; pck_certificate_chain: string | null }

/** The stub collateral service: what it answers with, and how often it was asked. */
const service = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Seconds from now to each part's next update; undefined leaves it out of the CRL. */
  nextUpdate: { tcb: 0, qe: 0, rootCrl: 0 as number | undefined, pckCrl: 0 },
  minTcb: 0,
}))

const now = () => Math.floor(Date.now() / 1000)
const iso = (secs: number) => new Date(secs * 1000).toISOString().replace('.000', '')

/** A CRL the library's own decoder reads, with no revoked certificates. */
function crl(nextUpdate: number | undefined, tag: 0x17 | 0x18 = 0x17): number[] {
  const der = (t: number, ...parts: number[][]) => [t, parts.flat().length, ...parts.flat()]
  const time = (secs: number) => der(tag, [...Buffer.from(iso(secs).replace(/[-:T]/g, '').slice(tag === 0x17 ? 2 : 0))])
  const algorithm = der(0x30, [0x06, 0x01, 0x2a])
  // As in Intel's CRLs, extensions follow the dates.
  const extensions = der(0xa0, der(0x30, der(0x30, [0x06, 0x01, 0x2a], der(0x04, [0]))))
  const list = der(0x30, der(0x02, [1]), algorithm, der(0x30), time(START - DAY), ...(nextUpdate === undefined ? [] : [time(nextUpdate)]), extensions)
  return der(0x30, list, algorithm, der(0x03, [0]))
}

// The library with a stub quote format and collateral service. Its CRL decoder stays the real one.
vi.mock('@phala/dcap-qvl', async (importActual) => {
  const actual = await importActual<{ default: Record<string, unknown> }>()
  const parse = (bytes: Uint8Array) => {
    const quote = JSON.parse(Buffer.from(bytes).toString()) as FakeQuote
    return {
      ...quote,
      header: { isSgx: () => false },
      rawCertChain: () => {
        if (quote.encryptedPpid) throw new Error('Unsupported cert type: 3')
        return Buffer.from(quote.machine)
      },
    }
  }
  const getCollateral = async (_url: string, bytes: Uint8Array): Promise<FakeCollateral> => {
    service.fetches += 1
    if (service.down) throw new Error('Failed to fetch TCB info: 503')
    const quote = parse(bytes)
    const { tcb, qe, rootCrl, pckCrl } = service.nextUpdate
    return {
      tcb_info: JSON.stringify({ fmspc: quote.fmspc, nextUpdate: iso(now() + tcb), minTcb: service.minTcb }),
      qe_identity: JSON.stringify({ nextUpdate: iso(now() + qe) }),
      root_ca_crl: crl(rootCrl === undefined ? undefined : now() + rootCrl),
      pck_crl: crl(now() + pckCrl, 0x18),
      pck_certificate_chain: quote.machine,
    }
  }
  const verify = (bytes: Uint8Array, collateral: FakeCollateral, nowSecs: number) => {
    const quote = parse(bytes)
    const tcb = JSON.parse(collateral.tcb_info) as { fmspc: string; nextUpdate: string; minTcb: number }
    if (nowSecs > Date.parse(tcb.nextUpdate) / 1000) throw new Error('TCBInfo expired')
    if (tcb.fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    if (tcb.minTcb < service.minTcb) throw new Error('No matching TCB level found')
    // The real library prefers the collateral's chain, and checks this machine's signature with it.
    if (collateral.pck_certificate_chain !== quote.machine) throw new Error('Signature is invalid for qe_report in quote')
    return { status: 'UpToDate', report: { asTd10: () => null } }
  }
  return {
    default: {
      ...actual.default,
      Quote: { parse },
      intel: { getFmspc: (quote: FakeQuote) => Buffer.from(quote.fmspc, 'hex'), getCa: () => 'platform' },
      getCollateral,
      verify,
      getCollateralAndVerify: async (bytes: Uint8Array) => verify(bytes, await getCollateral('', bytes), now()),
    },
  }
})

const quote = (fmspc = '00', machine = 'machine-a', extra: Partial<FakeQuote> = {}) =>
  new Uint8Array(Buffer.from(JSON.stringify({ fmspc, machine, ...extra })))

let verifyQuote: VerifyQuoteFn
let runVerify: typeof RunVerify
const check = (bytes = quote()) => verifyQuote(bytes, undefined, now())

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START * 1000 })
  Object.assign(service, { fetches: 0, down: false, minTcb: 0, nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY, rootCrl: 30 * DAY, pckCrl: 30 * DAY } })
  // A fresh module, and so an empty cache, per test.
  vi.resetModules()
  ;({ defaultVerifyQuote: verifyQuote } = await import('./caps/tee-tdx.js'))
  ;({ runVerify } = await import('./verifier.js'))
})
afterEach(() => { vi.useRealTimers() })

const later = (secs: number) => vi.setSystemTime(Date.now() + secs * 1000)

describe('TDX collateral cache', () => {
  it('fetches collateral once for repeated checks of the same platform', async () => {
    await check()
    later(300)
    service.down = true
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(1)
  })

  it('shares collateral between machines of one platform, each with its own certificate chain', async () => {
    await check(quote('00', 'machine-a'))
    await expect(check(quote('00', 'machine-b'))).resolves.toMatchObject({ collateral: { pck_certificate_chain: 'machine-b' } })
    expect(service.fetches).toBe(1)
  })

  it('fetches again for another platform', async () => {
    await check(quote('00'))
    await check(quote('01'))
    expect(service.fetches).toBe(2)
  })

  it.each(['tcb', 'qe', 'rootCrl', 'pckCrl'] as const)('fetches again once the %s next update has passed', async (part) => {
    service.nextUpdate[part] = HOUR
    await check()
    later(HOUR - 1)
    await check()
    expect(service.fetches).toBe(1)
    later(1)
    await check()
    expect(service.fetches).toBe(2)
  })

  it('fetches again after a day, however far off the next update is', async () => {
    await check()
    later(DAY - 1)
    await check()
    expect(service.fetches).toBe(1)
    later(1)
    await check()
    expect(service.fetches).toBe(2)
  })

  it('does not cache a failed fetch', async () => {
    service.down = true
    await expect(check()).rejects.toThrow('Failed to fetch TCB info: 503')
    service.down = false
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
  })

  it('does not cache collateral that is already expired', async () => {
    service.nextUpdate.tcb = -1
    await expect(check()).rejects.toThrow('TCBInfo expired')
    service.nextUpdate.tcb = 30 * DAY
    service.nextUpdate.pckCrl = -1
    await check()
    await check()
    expect(service.fetches).toBe(3)
  })

  it('does not cache collateral whose CRL has no next update', async () => {
    service.nextUpdate.rootCrl = undefined
    await check()
    await check()
    expect(service.fetches).toBe(2)
  })

  it('fetches fresh collateral when the cached one does not verify the quote, and keeps the fresh one', async () => {
    await check()
    service.minTcb = 1
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
    await check()
    expect(service.fetches).toBe(2)
  })

  it('keeps the cached collateral when a quote fails with fresh collateral too', async () => {
    await check()
    service.down = true
    service.minTcb = 1
    await expect(check()).rejects.toThrow('Failed to fetch TCB info: 503')
    service.minTcb = 0
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('keeps a bounded number of platforms and drops the oldest', async () => {
    const platform = (i: number) => quote(i.toString(16).padStart(12, '0'))
    for (let i = 0; i <= 32; i++) await check(platform(i))
    expect(service.fetches).toBe(33)
    await check(platform(32))
    await check(platform(1))
    expect(service.fetches).toBe(33)
    await check(platform(0))
    expect(service.fetches).toBe(34)
  })

  it('verifies a quote that names no platform without the cache', async () => {
    await check(quote('00', 'machine-a', { encryptedPpid: true }))
    await expect(check(quote('00', 'machine-a', { encryptedPpid: true }))).resolves.toMatchObject({ collateral: { pck_certificate_chain: 'machine-a' } })
    expect(service.fetches).toBe(2)
  })
})

describe('TDX collateral in the verdict', () => {
  const verdict = (evidence: Record<string, Uint8Array>) => runVerify({
    peerId: 'f'.repeat(40),
    verifierId: VERIFIER_ID,
    attestPath: ATTEST_PATH,
    fetchFromSeller: async () => ({ statusCode: 200, headers: {}, body: encodeAttestResponse(evidence) }),
  })

  it('returns the collateral each quote was verified with, fetched or cached, enough to verify it again', async () => {
    const evidence = { [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) }
    const fetched = await verdict(evidence)
    const cached = await verdict(evidence)
    expect(service.fetches).toBe(1)
    expect(cached.metadata).toStrictEqual(fetched.metadata)
    const { [NODE_TEE_CAP_ID]: collateral } = cached.metadata?.['tdxCollateral'] as Record<string, unknown>
    // Stored as JSON and verified again without the service.
    service.down = true
    await expect(verifyQuote(quote(), JSON.parse(JSON.stringify(collateral)), now())).resolves.toMatchObject({ status: 'UpToDate', collateral })
    expect(service.fetches).toBe(1)
  })

  it('returns no collateral when the quote did not verify', async () => {
    service.down = true
    expect((await verdict({ [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) })).metadata).toBeUndefined()
  })
})
