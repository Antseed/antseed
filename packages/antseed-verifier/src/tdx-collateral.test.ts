import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { encodeTeeTdxEvidence, NODE_TEE_CAP_ID, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { ATTEST_PATH, VERIFIER_ID, encodeAttestResponse } from './shared.js'
import type { runVerify as RunVerify } from './verifier.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

interface FakeQuote { fmspc: string; machine: string; encryptedPpid?: boolean; tcb?: number }
interface FakeCollateral { tcb_info: string; qe_identity: string; root_ca_crl: number[]; pck_crl: number[] | string; pck_certificate_chain: string | null }

/** The stub collateral service: what it answers with, and how often it was asked. */
const service = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Seconds from now to each part's next update. */
  nextUpdate: { tcb: 0, qe: 0, rootCrl: 0, pckCrl: 0 },
  /** Replaces the PCK CRL. */
  pckCrl: undefined as number[] | string | undefined,
  /** The newest TCB the collateral knows: a quote with a newer one is OutOfDate. */
  tcb: 0,
  /** Raised, collateral fetched before no longer verifies any quote. */
  minTcb: 0,
}))

const now = () => Math.floor(Date.now() / 1000)
const iso = (secs: number) => new Date(secs * 1000).toISOString().replace('.000', '')

/** A DER element, with the long length form where it is needed. */
function der(tag: number, ...parts: number[][]): number[] {
  const content = parts.flat()
  return [tag, ...(content.length < 0x80 ? [content.length] : [0x82, content.length >> 8, content.length & 0xff]), ...content]
}
const text = (value: string) => [...Buffer.from(value)]
const utcTime = (secs: number) => der(0x17, text(iso(secs).replace(/[-:T]/g, '').slice(2)))
const generalizedTime = (secs: number) => der(0x18, text(iso(secs).replace(/[-:T]/g, '')))

/** A CRL laid out as Intel's, with extensions after its dates; without a next update when that is left out. */
function crl(nextUpdate: number[] = []): number[] {
  const algorithm = der(0x30, der(0x06, [0x2a]))
  const extensions = der(0xa0, der(0x30, der(0x30, der(0x06, [0x2a]), der(0x04, new Array<number>(200).fill(0)))))
  const list = der(0x30, der(0x02, [1]), algorithm, der(0x30), utcTime(START - DAY), nextUpdate, extensions)
  return der(0x30, list, algorithm, der(0x03, [0]))
}

// The library with a stub quote format and collateral service. As in 0.5.4, verify ignores a CRL's dates.
vi.mock('@phala/dcap-qvl', () => {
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
      tcb_info: JSON.stringify({ fmspc: quote.fmspc, nextUpdate: iso(now() + tcb), minTcb: service.minTcb, tcb: service.tcb }),
      qe_identity: JSON.stringify({ nextUpdate: iso(now() + qe) }),
      root_ca_crl: crl(utcTime(now() + rootCrl)),
      pck_crl: service.pckCrl ?? crl(generalizedTime(now() + pckCrl)),
      pck_certificate_chain: quote.machine,
    }
  }
  const verify = (bytes: Uint8Array, collateral: FakeCollateral, nowSecs: number) => {
    const quote = parse(bytes)
    const tcb = JSON.parse(collateral.tcb_info) as { fmspc: string; nextUpdate: string; minTcb: number; tcb: number }
    if (nowSecs > Date.parse(tcb.nextUpdate) / 1000) throw new Error('TCBInfo expired')
    if (tcb.fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    if (tcb.minTcb < service.minTcb) throw new Error('No matching TCB level found')
    // The real library prefers the collateral's chain, and checks this machine's signature with it.
    if (collateral.pck_certificate_chain !== quote.machine) throw new Error('Signature is invalid for qe_report in quote')
    return { status: (quote.tcb ?? 0) > tcb.tcb ? 'OutOfDate' : 'UpToDate', report: { asTd10: () => null } }
  }
  return {
    default: {
      Quote: { parse },
      intel: { getFmspc: (quote: FakeQuote) => Buffer.from(quote.fmspc, 'hex'), getCa: () => 'platform' },
      getCollateral,
      verify,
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
  Object.assign(service, { fetches: 0, down: false, minTcb: 0, tcb: 0, pckCrl: undefined, nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY, rootCrl: 30 * DAY, pckCrl: 30 * DAY } })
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

  it('reads the next update of a CRL in hex too', async () => {
    service.pckCrl = Buffer.from(crl(utcTime(START + HOUR))).toString('hex')
    await check()
    later(HOUR - 1)
    await check()
    expect(service.fetches).toBe(1)
    later(1)
    await check()
    expect(service.fetches).toBe(2)
  })

  it.each([
    ['has no next update', crl()],
    ['is empty', []],
    ['is not DER', text('-----BEGIN X509 CRL-----')],
    ['is cut off', crl(utcTime(START + DAY)).slice(0, 60)],
    ['has a next update that is not a date', crl(der(0x17, text('301301000000Z')))],
    ['has a next update from the last century', crl(der(0x17, text('991231235959Z')))],
  ])('does not cache collateral whose CRL %s', async (_case, unreadable) => {
    service.pckCrl = unreadable
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    await check()
    expect(service.fetches).toBe(2)
  })

  it('fetches fresh collateral when the cached one gives an unacceptable TCB status', async () => {
    await check()
    service.tcb = 1
    const updated = quote('00', 'machine-b', { tcb: 1 })
    await expect(check(updated)).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
    await check(updated)
    expect(service.fetches).toBe(2)
  })

  it('does not cache collateral that gives an unacceptable TCB status, and keeps the entry it has', async () => {
    const outdated = quote('00', 'machine-b', { tcb: 1 })
    await expect(check(outdated)).resolves.toMatchObject({ status: 'OutOfDate' })
    await check()
    expect(service.fetches).toBe(2)
    await expect(check(outdated)).resolves.toMatchObject({ status: 'OutOfDate' })
    expect(service.fetches).toBe(3)
    await check()
    expect(service.fetches).toBe(3)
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

  it('keeps the cached collateral intact when a caller changes the returned one', async () => {
    const evidence = { [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) }
    const returned = async () => ((await verdict(evidence)).metadata?.['tdxCollateral'] as Record<string, FakeCollateral>)[NODE_TEE_CAP_ID]!
    const fetched = await returned()
    const original = structuredClone(fetched)
    fetched.root_ca_crl.length = 0
    const cached = await returned()
    expect(cached).toStrictEqual(original)
    cached.root_ca_crl.length = 0
    expect(await returned()).toStrictEqual(original)
    expect(service.fetches).toBe(1)
  })

  it('returns no collateral when the quote did not verify', async () => {
    service.down = true
    expect((await verdict({ [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) })).metadata).toBeUndefined()
  })
})
