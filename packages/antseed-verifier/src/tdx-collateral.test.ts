import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { encodeTeeTdxEvidence, NODE_TEE_CAP_ID, type VerifyQuoteFn } from './caps/tee-tdx.js'
import { ATTEST_PATH, VERIFIER_ID, encodeAttestResponse } from './shared.js'
import type { runVerify as RunVerify } from './verifier.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

interface FakeQuote { fmspc: string; machine: string; encryptedPpid?: boolean; forged?: boolean; level?: number }
interface FakeCollateral { tcb_info: string; qe_identity: string; root_ca_crl: number[]; pck_crl: number[] | string; pck_certificate_chain: string | null }

/** The stub collateral service: what it answers with, and how often it was asked. */
const service = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Seconds from now to each part's next update. */
  nextUpdate: { tcb: 0, qe: 0, rootCrl: 0, pckCrl: 0 },
  /** Replaces the PCK CRL. */
  pckCrl: undefined as number[] | string | undefined,
  /** Intel's policy: the status of each TCB level of the platform, and when it was issued. */
  levels: {} as Record<number, string>,
  issued: 0,
  /** The machines the PCK CRL revokes, and when that CRL was issued. */
  revoked: [] as string[],
  crlIssued: 0,
  /** How long a fetch takes. */
  fetchSecs: 0,
  /** An answer already prepared waits for this before it arrives. */
  hold: undefined as Promise<void> | undefined,
}))

const now = () => Math.floor(Date.now() / 1000)
const later = (secs: number) => vi.setSystemTime(Date.now() + secs * 1000)
const iso = (secs: number) => new Date(secs * 1000).toISOString().replace('.000', '')

/** A DER element, with the long length form where it is needed. */
function der(tag: number, ...parts: number[][]): number[] {
  const content = parts.flat()
  return [tag, ...(content.length < 0x80 ? [content.length] : [0x82, content.length >> 8, content.length & 0xff]), ...content]
}
const text = (value: string) => [...Buffer.from(value)]
const utcTime = (secs: number) => der(0x17, text(iso(secs).replace(/[-:T]/g, '').slice(2)))
const generalizedTime = (secs: number) => der(0x18, text(iso(secs).replace(/[-:T]/g, '')))

/** A CRL laid out as Intel's, with extensions after its dates; without a next update when that is left out. It names the revoked machines. */
function crl(nextUpdate: number[] = [], thisUpdate = START - DAY, revoked: string[] = []): number[] {
  const algorithm = der(0x30, der(0x06, [0x2a]))
  const extensions = der(0xa0, der(0x30, der(0x30, der(0x06, [0x2a]), der(0x04, new Array<number>(200).fill(0)))))
  const list = der(0x30, der(0x02, [1]), algorithm, der(0x30), utcTime(thisUpdate), nextUpdate, der(0x30, ...revoked.map((machine) => text(`revoked:${machine}`))), extensions)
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
    later(service.fetchSecs)
    const quote = parse(bytes)
    const { tcb, qe, rootCrl, pckCrl } = service.nextUpdate
    const { hold } = service
    const answer = {
      tcb_info: JSON.stringify({ fmspc: quote.fmspc, issueDate: iso(service.issued), nextUpdate: iso(now() + tcb), levels: service.levels }),
      qe_identity: JSON.stringify({ nextUpdate: iso(now() + qe) }),
      root_ca_crl: crl(utcTime(now() + rootCrl)),
      pck_crl: service.pckCrl ?? crl(generalizedTime(now() + pckCrl), service.crlIssued, service.revoked),
      pck_certificate_chain: quote.machine,
    }
    await hold
    return answer
  }
  const verify = (bytes: Uint8Array, collateral: FakeCollateral, nowSecs: number) => {
    const quote = parse(bytes)
    const tcb = JSON.parse(collateral.tcb_info) as { fmspc: string; nextUpdate: string; levels: Record<number, string> }
    if (nowSecs > Date.parse(tcb.nextUpdate) / 1000) throw new Error('TCBInfo expired')
    if (tcb.fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    if (Buffer.from(collateral.pck_crl as number[]).includes(`revoked:${quote.machine}`)) throw new Error('Certificate is revoked')
    // The real library prefers the collateral's chain, and checks this machine's signature with it.
    if (collateral.pck_certificate_chain !== quote.machine) throw new Error('Signature is invalid for qe_report in quote')
    if (quote.forged) throw new Error('ISV enclave report signature is invalid')
    // Like the library, it judges the TCB last, and throws for some of its verdicts.
    const status = tcb.levels[quote.level ?? 0]
    if (status === undefined) throw new Error('No matching TCB level found')
    if (status === 'Revoked') throw new Error('TCB status is invalid: Revoked')
    return { status, report: { asTd10: () => null } }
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
  Object.assign(service, { fetches: 0, down: false, levels: { 0: 'UpToDate' }, issued: START, revoked: [], crlIssued: START - DAY, fetchSecs: 0, hold: undefined, pckCrl: undefined, nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY, rootCrl: 30 * DAY, pckCrl: 30 * DAY } })
  // A fresh module, and so an empty cache, per test.
  vi.resetModules()
  ;({ defaultVerifyQuote: verifyQuote } = await import('./caps/tee-tdx.js'))
  ;({ runVerify } = await import('./verifier.js'))
})
afterEach(() => { vi.useRealTimers() })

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
    await expect(check(quote('00', 'machine-b'))).resolves.toMatchObject({ verifiedWith: { collateral: { pck_certificate_chain: 'machine-b' } } })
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

  /** A second TCB level of the same platform. */
  const otherLevel = quote('00', 'machine-b', { level: 1 })

  it.each([{ 0: 'UpToDate' }, { 0: 'UpToDate', 1: 'Revoked' }, { 0: 'UpToDate', 1: 'OutOfDate' }] as Record<number, string>[])(
    'lets fresh collateral decide when the cached one does not pass the quote (%j), and keeps the fresh one', async (levels) => {
      service.levels = levels
      await check()
      service.levels = { 0: 'UpToDate', 1: 'UpToDate' }
      await expect(check(otherLevel)).resolves.toMatchObject({ status: 'UpToDate' })
      expect(service.fetches).toBe(2)
      await check(otherLevel)
      await check()
      expect(service.fetches).toBe(2)
    })

  it.each([{ 0: 'OutOfDate', 1: 'OutOfDate' }, { 0: 'OutOfDate', 1: 'Revoked' }, { 0: 'OutOfDate' }] as Record<number, string>[])(
    'drops the superseded policy when a refresh does not pass the quote that asked for it (%j)', async (levels) => {
      service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
      await check()
      Object.assign(service, { levels, issued: START + 1 })
      await check(otherLevel).catch(() => {})
      expect(service.fetches).toBe(2)
      await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
    })

  it('drops the superseded policy when the newer one cannot be cached', async () => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate', 1: 'OutOfDate' }, issued: START + 1, pckCrl: [] })
    await check(otherLevel)
    await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
  })

  it('does not replace a newer policy with an older one', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START + 1 })
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate', 1: 'OutOfDate' }, issued: START })
    await check(otherLevel)
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
  })

  it('does not pass a quote with a refresh that is older than the cached policy', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START + 1 })
    await check()
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START })
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    expect(service.fetches).toBe(2)
  })

  it('judges by the newer policy when an older one arrives after it', async () => {
    let release = () => {}
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START, hold: new Promise<void>((resolve) => { release = resolve }) })
    const slow = check(otherLevel)
    await vi.waitFor(() => expect(service.fetches).toBe(1))
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START + 1, hold: undefined })
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    release()
    await expect(slow).resolves.toMatchObject({ status: 'OutOfDate' })
  })

  it('drops the superseded CRL when a refresh finds a revoked certificate', async () => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await check(quote('00', 'machine-a'))
    await check(quote('00', 'machine-c'))
    expect(service.fetches).toBe(1)
    Object.assign(service, { revoked: ['machine-b', 'machine-c'], crlIssued: START })
    await expect(check(otherLevel)).rejects.toThrow('Certificate is revoked')
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    // The service being down doesn't bring the old CRL back, and other machines still pass.
    service.down = true
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Failed to fetch TCB info: 503')
    await expect(check(quote('00', 'machine-a'))).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('does not pass a revoked machine with a refresh whose CRL is older than the cached one', async () => {
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await check()
    Object.assign(service, { revoked: [], crlIssued: START - DAY })
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    expect(service.fetches).toBe(2)
  })

  it('does not pass a revoked machine with a refresh whose CRL cannot be read', async () => {
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await check()
    service.pckCrl = []
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
  })

  it('asks again for every quote with an unacceptable TCB status, and reuses the collateral for others', async () => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    await check()
    expect(service.fetches).toBe(1)
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    await check()
    expect(service.fetches).toBe(2)
  })

  it('keeps the cached collateral when a refresh fails or its quote is forged', async () => {
    await check()
    service.down = true
    await expect(check(otherLevel)).rejects.toThrow('Failed to fetch TCB info: 503')
    service.down = false
    await expect(check(quote('00', 'machine-b', { forged: true }))).rejects.toThrow('ISV enclave report signature is invalid')
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(3)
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
    await expect(check(quote('00', 'machine-a', { encryptedPpid: true }))).resolves.toMatchObject({ verifiedWith: { collateral: { pck_certificate_chain: 'machine-a' } } })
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

  it('returns what each quote was verified with, enough to verify it again after the collateral expired', async () => {
    service.fetchSecs = 2
    const evidence = { [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) }
    const record = async () => ((await verdict(evidence)).metadata?.['tdxCollateral'] as Record<string, { collateral: FakeCollateral; verifiedAt: number }>)[NODE_TEE_CAP_ID]!
    const fetched = await record()
    // The time after the fetch, not the start of the round.
    expect(fetched.verifiedAt).toBe(START + 2)
    later(300)
    const cached = await record()
    expect(cached).toStrictEqual({ collateral: fetched.collateral, verifiedAt: START + 302 })
    expect(service.fetches).toBe(1)

    // Stored as JSON and verified again a month later, without the service.
    const stored = JSON.parse(JSON.stringify(cached)) as typeof cached
    service.down = true
    later(31 * DAY)
    await expect(verifyQuote(quote(), stored.collateral, now())).rejects.toThrow('TCBInfo expired')
    await expect(verifyQuote(quote(), stored.collateral, stored.verifiedAt)).resolves.toMatchObject({ status: 'UpToDate', verifiedWith: stored })
  })

  it('keeps the cached collateral intact when a caller changes the returned one', async () => {
    const evidence = { [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote()) }
    const returned = async () => ((await verdict(evidence)).metadata?.['tdxCollateral'] as Record<string, { collateral: FakeCollateral }>)[NODE_TEE_CAP_ID]!.collateral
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
