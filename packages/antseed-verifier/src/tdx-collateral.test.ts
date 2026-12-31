import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { VerifyQuoteFn } from './caps/tee-tdx.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

interface FakeQuote { fmspc: string; machine: string; ca: string; encryptedPpid?: boolean }
interface FakeCollateral { tcb_info: string; qe_identity: string; pck_crl: number[]; root_ca_crl: number[]; pck_certificate_chain: string }

/** The stub PCCS: how often it was asked, and what it answers with. */
const pccs = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Intel's verdict on every machine of a platform. */
  status: '',
  /** Machines whose certificate the PCK CRLs revoke, and authorities whose certificate the root CA CRL revokes. */
  revoked: [] as string[],
  revokedCas: [] as string[],
  /** When the CRLs were issued. */
  crlIssued: 0,
  /** Seconds from now to the next update of each document. */
  nextUpdate: { tcb: 0, qe: 0, pckCrl: 0, rootCrl: 0 },
  /** Replaces documents of the answer. */
  documents: {} as Partial<FakeCollateral>,
  /** An answer already prepared waits for this before it arrives. */
  hold: undefined as Promise<void> | undefined,
}))

const now = () => Math.floor(Date.now() / 1000)
const later = (secs: number) => vi.setSystemTime(Date.now() + secs * 1000)

const der = (tag: number, ...parts: Uint8Array[]) => {
  const content = Buffer.concat(parts)
  const size = content.length
  return Buffer.concat([Buffer.from(size < 0x80 ? [tag, size] : [tag, 0x82, size >> 8, size & 0xff]), content])
}
/** An X.509 time: as RFC 5280 wants it, a UTCTime until 2049 and a GeneralizedTime from 2050 on. */
const derTime = (secs: number) => {
  const digits = new Date(secs * 1000).toISOString().replace(/[-:T]|\.000/g, '')
  return digits < '2050' ? der(0x17, Buffer.from(digits.slice(2))) : der(0x18, Buffer.from(digits))
}
/** The library returns a CRL as an array of its DER bytes. This one has the layout of Intel's, without a real signature. */
const crl = (nextUpdate: Uint8Array, revoked: string[] = [], version = [der(0x02, Buffer.from([1]))], issued = START) => {
  const algorithm = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
  const entries = revoked.map((name) => der(0x30, der(0x02, Buffer.from(`revoked:${name}`)), derTime(START)))
  const extensions = der(0xa0, der(0x30, Buffer.alloc(200)))
  const signed = der(0x30, ...version, algorithm, der(0x30), derTime(issued), nextUpdate, ...(entries.length ? [der(0x30, ...entries)] : []), extensions)
  return [...der(0x30, signed, algorithm, der(0x03, Buffer.alloc(65)))]
}

const chainOf = ({ machine, fmspc, ca }: FakeQuote) => [machine, fmspc, ca].join('/')
/** Collateral for a quote's platform, as Intel's documents say now. */
const collateralFor = (quote: FakeQuote, { status, revoked, revokedCas, crlIssued, nextUpdate, documents }: Omit<typeof pccs, 'hold' | 'fetches' | 'down'>): FakeCollateral => {
  const iso = (secs: number) => new Date((now() + secs) * 1000).toISOString()
  return {
    tcb_info: JSON.stringify({ fmspc: quote.fmspc, status, nextUpdate: iso(nextUpdate.tcb) }),
    qe_identity: JSON.stringify({ nextUpdate: iso(nextUpdate.qe) }),
    pck_crl: crl(derTime(now() + nextUpdate.pckCrl), revoked, undefined, crlIssued),
    root_ca_crl: crl(derTime(now() + nextUpdate.rootCrl), revokedCas, undefined, crlIssued),
    pck_certificate_chain: chainOf(quote),
    ...documents,
  }
}

// As in 0.5.4, verify looks for certificates in the CRLs but ignores their dates.
vi.mock('@phala/dcap-qvl', () => {
  const parse = (bytes: Uint8Array) => {
    const quote = JSON.parse(Buffer.from(bytes).toString()) as FakeQuote
    const rawCertChain = () => {
      if (quote.encryptedPpid) throw new Error('Unsupported cert type: 3')
      return Buffer.from(chainOf(quote))
    }
    return { ...quote, header: { isSgx: () => false }, rawCertChain }
  }
  const getCollateral = async (_url: string, bytes: Uint8Array) => {
    pccs.fetches += 1
    const answer = pccs.down ? undefined : collateralFor(parse(bytes), pccs)
    await pccs.hold
    if (!answer) throw new Error('Failed to fetch TCB info: 503')
    return answer
  }
  const verify = (bytes: Uint8Array, collateral: FakeCollateral) => {
    const quote = parse(bytes)
    const { fmspc, status } = JSON.parse(collateral.tcb_info) as { fmspc: string; status: string }
    if (fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    // The real library checks this machine's signature with the collateral's chain.
    if (collateral.pck_certificate_chain !== chainOf(quote)) throw new Error('Signature is invalid for qe_report in quote')
    const crls = [collateral.pck_crl, collateral.root_ca_crl].map((bytes) => Buffer.from(bytes ?? []))
    if ([quote.machine, quote.ca].some((name) => crls.some((bytes) => bytes.includes(`revoked:${name}`)))) throw new Error('Certificate is revoked')
    return { status, report: { asTd10: () => null } }
  }
  return {
    default: {
      PHALA_PCCS_URL: 'https://pccs.example',
      Quote: { parse },
      intel: {
        getFmspc: ({ rawCertChain, fmspc }: ReturnType<typeof parse>) => { rawCertChain(); return Buffer.from(fmspc, 'hex') },
        // As in the library, by the certificate chain, and 'processor' without one.
        getCa: ({ rawCertChain }: ReturnType<typeof parse>) => { try { return rawCertChain().toString().split('/')[2] } catch { return 'processor' } },
      },
      getCollateral,
      verify,
      getCollateralAndVerify: async (bytes: Uint8Array) => verify(bytes, await getCollateral('', bytes)),
    },
  }
})

const DEFAULT_QUOTE: FakeQuote = { fmspc: '00', machine: 'machine-a', ca: 'platform' }
const quote = (over: Partial<FakeQuote> = {}) => new Uint8Array(Buffer.from(JSON.stringify({ ...DEFAULT_QUOTE, ...over })))

let verifyQuote: VerifyQuoteFn
/** Check a quote that came without collateral. */
const check = (over: Partial<FakeQuote> = {}) => verifyQuote(quote(over), undefined, now())

const outcomeOf = (result: ReturnType<typeof check>) => result.then(({ status }) => status, (err: Error) => err.message)
/** Start a check that fetches the service's present answer, which only arrives once `arrive` is called. */
const startCheck = async (over: Partial<FakeQuote> = {}) => {
  let release = () => {}
  pccs.hold = new Promise((resolve) => { release = resolve })
  const { fetches } = pccs
  const outcome = outcomeOf(check(over))
  // Each try also moves the fake clock by the interval.
  await vi.waitFor(() => expect(pccs.fetches, 'fetches once the check has started its own').toBe(fetches + 1), { interval: 1 })
  return { arrive: () => { release(); return outcome } }
}
/** Two checks at once, the second started a second later, each with its own state of the service. */
const startTwo = async (first: Partial<typeof pccs>, second: Partial<typeof pccs>, over: Partial<FakeQuote> = {}) => {
  Object.assign(pccs, first)
  const one = await startCheck(over)
  later(1)
  Object.assign(pccs, second)
  return [one, await startCheck(over)] as const
}

/** Which of two overlapping checks gets its answer first. */
const ARRIVAL_ORDERS: readonly (readonly [0 | 1, 0 | 1])[] = [[0, 1], [1, 0]]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START * 1000 })
  Object.assign(pccs, { fetches: 0, down: false, status: 'UpToDate', revoked: [], revokedCas: [], crlIssued: START, nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY, pckCrl: 30 * DAY, rootCrl: 30 * DAY }, documents: {}, hold: undefined })
  // A fresh module, and so an empty cache, per test.
  vi.resetModules()
  ;({ defaultVerifyQuote: verifyQuote } = await import('./caps/tee-tdx.js'))
})
afterEach(() => { vi.useRealTimers() })

describe('TDX collateral cache', () => {
  it('fetches collateral once for repeated checks of the same platform', async () => {
    await check()
    pccs.down = true
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(1)
  })

  it('verifies each machine of a platform with its own certificate chain', async () => {
    await check({ machine: 'machine-a' })
    await expect(check({ machine: 'machine-b' })).resolves.toMatchObject({ status: 'UpToDate' })
    await expect(check({ machine: 'machine-a' })).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(1)
  })

  it.each([{ fmspc: '01' }, { ca: 'processor' }])('fetches separately for another platform: %j', async (other) => {
    await check()
    await check(other)
    await check()
    await check(other)
    expect(pccs.fetches).toBe(2)
  })

  it.each<[string, number, Partial<typeof pccs.nextUpdate>]>([
    ['the TCB info is due for an update', HOUR, { tcb: HOUR }],
    ['the QE identity is due for an update', HOUR, { qe: HOUR }],
    ['a day has passed', DAY, {}],
  ])('fetches again once %s', async (_when, secs, nextUpdate) => {
    Object.assign(pccs.nextUpdate, nextUpdate)
    await check()
    later(secs - 1)
    await check()
    expect(pccs.fetches).toBe(1)
    later(1)
    await check()
    expect(pccs.fetches).toBe(2)
  })

  it.each<[string, 'pckCrl' | 'rootCrl', Partial<typeof pccs>, number]>([
    ['PCK CRL', 'pckCrl', { revoked: ['machine-a'] }, START],
    ['root CA CRL', 'rootCrl', { revokedCas: ['platform'] }, START],
    ['PCK CRL (due in 2050)', 'pckCrl', { revoked: ['machine-a'] }, Date.UTC(2050, 0, 1) / 1000 - HOUR],
    ['root CA CRL (due in 2050)', 'rootCrl', { revokedCas: ['platform'] }, Date.UTC(2050, 0, 1) / 1000 - HOUR],
  ])('sees a new revocation once the %s is due for an update', async (_crl, name, revocation, start) => {
    vi.setSystemTime(start * 1000)
    pccs.nextUpdate[name] = HOUR
    await check()
    Object.assign(pccs, revocation)
    later(HOUR - 1)
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(1)
    later(1)
    await expect(check()).rejects.toThrow('Certificate is revoked')
    expect(pccs.fetches).toBe(2)
  })

  const due = derTime(START + 30 * DAY)
  it.each<[string, Partial<Record<keyof FakeCollateral, unknown>>]>([
    ['a PCK CRL without one', { pck_crl: crl(Buffer.alloc(0)) }],
    ['a root CA CRL without one', { root_ca_crl: crl(Buffer.alloc(0)) }],
    ['a PCK CRL without one, but with revoked certificates', { pck_crl: crl(Buffer.alloc(0), ['machine-c']) }],
    ['a CRL with a malformed one', { pck_crl: crl(der(0x17, Buffer.from('next month'))) }],
    ['a CRL with one in another form', { pck_crl: crl(der(0x18, Buffer.from('2030-02-01'))) }],
    ['a CRL with one of another type', { pck_crl: crl(der(0x0c, due.subarray(2))) }],
    ['a CRL that ends early', { root_ca_crl: crl(due).slice(0, 40) }],
    ['a CRL that is no DER sequence', { root_ca_crl: [0x31, ...crl(due).slice(1)] }],
    ['an empty CRL', { pck_crl: [] }],
    ['no root CA CRL', { root_ca_crl: undefined }],
    ['a TCB info without one', { tcb_info: JSON.stringify({ fmspc: '00', status: 'UpToDate' }) }],
    ['a QE identity with a malformed one', { qe_identity: JSON.stringify({ nextUpdate: 'next month' }) }],
  ])('verifies but does not cache when a next update cannot be read: %s', async (_case, documents) => {
    pccs.documents = { root_ca_crl: crl(due), ...documents } as typeof pccs.documents
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(2)
  })

  it('reads a CRL without a version', async () => {
    pccs.documents = { pck_crl: crl(due, [], []) }
    await check()
    await check()
    expect(pccs.fetches).toBe(1)
  })

  it('lets fresh collateral decide when the cached one rejects the quote', async () => {
    pccs.revoked = ['machine-b']
    await check()
    pccs.revoked = []
    await expect(check({ machine: 'machine-b' })).resolves.toMatchObject({ status: 'UpToDate' })
    await check()
    expect(pccs.fetches).toBe(2)
  })

  it('drops cached collateral that rejects a quote, and does not cache what replaces it when that fails too', async () => {
    pccs.revoked = ['machine-b']
    await check()
    await expect(check({ machine: 'machine-b' })).rejects.toThrow('Certificate is revoked')
    expect(pccs.fetches).toBe(2)
    pccs.status = 'OutOfDate'
    await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
    expect(pccs.fetches).toBe(3)
  })

  it('does not reuse collateral by which the TCB status is not acceptable', async () => {
    pccs.status = 'OutOfDate'
    await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
    pccs.status = 'UpToDate'
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(2)
  })

  it('refreshes when the policy no longer accepts the cached TCB status', async () => {
    pccs.status = 'SWHardeningNeeded'
    await check()
    pccs.status = 'UpToDate'
    vi.stubEnv('ANTSEED_VERIFIER_STRICT_TCB', 'true')
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    vi.unstubAllEnvs()
    expect(pccs.fetches).toBe(2)
  })

  it('neither uses the cache for a quote with collateral from the seller, nor caches that collateral', async () => {
    const fromSeller = (status: string) => collateralFor(DEFAULT_QUOTE, { ...pccs, status })
    await expect(verifyQuote(quote(), fromSeller('UpToDate'), now())).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(0)
    await check()
    expect(pccs.fetches).toBe(1)
    await expect(verifyQuote(quote(), fromSeller('OutOfDate'), now())).resolves.toMatchObject({ status: 'OutOfDate' })
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(1)
  })

  describe('when a quote that the cached collateral rejects needs a refresh', () => {
    beforeEach(async () => {
      pccs.revoked = ['machine-b']
      await check()
    })

    it('keeps the cached collateral for other quotes when the fetch fails', async () => {
      pccs.down = true
      await expect(check({ machine: 'machine-b' })).rejects.toThrow('Failed to fetch TCB info: 503')
      await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(2)
      later(DAY)
      await expect(check()).rejects.toThrow('Failed to fetch TCB info: 503')
    })

    it.each<[string, Partial<typeof pccs>, string]>([
      ['rejects the quote too', {}, 'Certificate is revoked'],
      ['passes the quote but cannot be cached', { revoked: [], documents: { qe_identity: '{}' } }, 'UpToDate'],
    ])('drops it when fresh collateral %s', async (_case, fresh, outcome) => {
      Object.assign(pccs, fresh)
      expect(await outcomeOf(check({ machine: 'machine-b' }))).toBe(outcome)
      pccs.down = true
      await expect(check()).rejects.toThrow('Failed to fetch TCB info: 503')
    })

    it.each(ARRIVAL_ORDERS)('drops it when one of two fetches brings fresh collateral and the later one fails (arriving %i, %i)', async (...order) => {
      const checks = await startTwo({ revoked: [] }, { down: true }, { machine: 'machine-b' })
      const outcomes = ['UpToDate', 'Failed to fetch TCB info: 503']
      for (const i of order) expect(await checks[i].arrive()).toBe(outcomes[i])
      await expect(check()).rejects.toThrow('Failed to fetch TCB info: 503')
    })
  })

  describe('with overlapping fetches for one platform', () => {
    // Only the TCB info differs: the CRLs are the same.
    const documents = { pck_crl: crl(due), root_ca_crl: crl(due) }
    const outOfDate = { verdict: 'OutOfDate', rejecting: { status: 'OutOfDate', documents } }
    const revoked = { verdict: 'Certificate is revoked', rejecting: { revoked: ['machine-a'] } }
    it.each<{ verdict: string; rejecting: Partial<typeof pccs>; startsLast: boolean; arrivesLast: boolean }>([
      { ...outOfDate, startsLast: true, arrivesLast: false },
      { ...outOfDate, startsLast: true, arrivesLast: true },
      { ...outOfDate, startsLast: false, arrivesLast: false },
      { ...outOfDate, startsLast: false, arrivesLast: true },
      { ...revoked, startsLast: true, arrivesLast: false },
      { ...revoked, startsLast: true, arrivesLast: true },
    ])('does not reuse the passing answer when the other one says $verdict (starts last: $startsLast, arrives last: $arrivesLast)', async ({ verdict, rejecting, startsLast, arrivesLast }) => {
      const passing = { status: 'UpToDate', revoked: [], documents: rejecting.documents ?? {} }
      const [one, two] = startsLast ? await startTwo(passing, rejecting) : await startTwo(rejecting, passing)
      // Once a newer CRL is known, the older answer doesn't count and the check asks again.
      const pass = { ...(startsLast ? one : two), outcome: rejecting.revoked && !arrivesLast ? verdict : 'UpToDate' }
      const reject = { ...(startsLast ? two : one), outcome: verdict }
      for (const { arrive, outcome } of arrivesLast ? [pass, reject] : [reject, pass]) expect(await arrive()).toBe(outcome)
      Object.assign(pccs, { ...rejecting, hold: undefined })
      const { fetches } = pccs
      expect(await outcomeOf(check())).toBe(verdict)
      later(23 * HOUR)
      expect(await outcomeOf(check())).toBe(verdict)
      expect(pccs.fetches).toBe(fetches + 2)
    })

    it.each(ARRIVAL_ORDERS)('still caches when both pass (arriving %i, %i)', async (...order) => {
      const checks = await startTwo({}, {})
      pccs.hold = undefined
      for (const i of order) expect(await checks[i].arrive()).toBe('UpToDate')
      pccs.down = true
      await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(2)
    })

    it('caches again after one of them failed to fetch', async () => {
      const [passing, failing] = await startTwo({}, { down: true })
      expect(await failing.arrive()).toBe('Failed to fetch TCB info: 503')
      expect(await passing.arrive()).toBe('UpToDate')
      Object.assign(pccs, { down: false, hold: undefined })
      await check()
      const { fetches } = pccs
      await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(fetches)
    })
  })

  describe('with a CRL that several platforms share', () => {
    const other = { fmspc: '01', machine: 'machine-c' }

    it.each<[string, Partial<typeof pccs>, Partial<FakeQuote>, string]>([
      ['PCK CRL', { revoked: ['machine-a'], crlIssued: START + HOUR }, other, 'UpToDate'],
      ['PCK CRL issued in the same second', { revoked: ['machine-a'] }, other, 'UpToDate'],
      ['PCK CRL that revokes the other machine too', { revoked: ['machine-a', 'machine-c'], crlIssued: START + HOUR }, other, 'Certificate is revoked'],
      ['root CA CRL', { revokedCas: ['platform'], crlIssued: START + HOUR }, { ...other, ca: 'processor' }, 'UpToDate'],
    ])('sees a revocation in a newer %s that another platform brought', async (_crl, revocation, otherQuote, outcome) => {
      await check()
      later(HOUR)
      Object.assign(pccs, revocation)
      expect(await outcomeOf(check(otherQuote))).toBe(outcome)
      await expect(check()).rejects.toThrow('Certificate is revoked')
      expect(pccs.fetches).toBe(3)
    })

    it('keeps the collateral of platforms with another PCK CA', async () => {
      await check({ ca: 'processor' })
      const { root_ca_crl } = collateralFor(DEFAULT_QUOTE, pccs)
      later(HOUR)
      Object.assign(pccs, { revoked: ['machine-a'], crlIssued: START + HOUR, documents: { root_ca_crl } })
      await check(other)
      pccs.down = true
      await expect(check({ ca: 'processor' })).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(2)
    })

    it.each([START + 1, START])('keeps newer collateral when an older answer for another platform arrives late (issued at %i)', async (crlIssued) => {
      const older = await startCheck(other)
      later(1)
      Object.assign(pccs, { revoked: ['machine-b'], crlIssued, hold: undefined })
      await check()
      expect(await older.arrive()).toBe('UpToDate')
      pccs.down = true
      await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(3)
    })

    it.each<[string, Partial<FakeQuote>, number]>([
      ['a newer CRL', {}, START + 1],
      ['another CRL issued in the same second', {}, START],
      ['a newer CRL (quote without a certificate chain)', { encryptedPpid: true }, START + 1],
    ])('asks again when another platform brought %s while the answer was on its way', async (_crl, over, crlIssued) => {
      const older = await startCheck(over)
      later(1)
      Object.assign(pccs, { revoked: ['machine-a'], crlIssued, hold: undefined })
      await check(other)
      expect(await older.arrive()).toBe('Certificate is revoked')
      expect(pccs.fetches).toBe(3)
    })

    it('does not pass an older answer that arrives at the same moment as a newer one', async () => {
      const older = await startCheck()
      Object.assign(pccs, { revoked: ['machine-a'], crlIssued: START + 1 })
      later(1)
      const newer = await startCheck(other)
      expect(await Promise.all([newer.arrive(), older.arrive()])).toEqual(['UpToDate', 'Certificate is revoked'])
    })

    it.each<[string, Partial<typeof pccs>]>([
      ['an older one', { crlIssued: START }],
      ['one that cannot be read', { documents: { pck_crl: [] } }],
    ])('fails when the service keeps answering with %s', async (_crl, answer) => {
      pccs.crlIssued = START + 1
      later(1)
      await check(other)
      Object.assign(pccs, answer)
      await expect(check()).rejects.toThrow('older CRL')
      expect(pccs.fetches).toBe(3)
      // It isn't held against the platform that has the newer one.
      await expect(check(other)).resolves.toMatchObject({ status: 'UpToDate' })
      expect(pccs.fetches).toBe(3)
    })

    // Only one of the two CRLs changes.
    it.each<[string, Partial<typeof pccs>, Partial<FakeQuote>, Partial<FakeCollateral>]>([
      ['PCK CRL', { revoked: ['machine-a'] }, other, { root_ca_crl: crl(due) }],
      ['root CA CRL', { revokedCas: ['platform'] }, { ...other, ca: 'processor' }, { pck_crl: crl(due) }],
    ])('sees a revocation in a newer %s that a quote without a certificate chain brought', async (_crl, revocation, otherQuote, documents) => {
      pccs.documents = documents
      await check()
      later(HOUR)
      Object.assign(pccs, { ...revocation, crlIssued: START + HOUR })
      await check({ ...otherQuote, encryptedPpid: true })
      await expect(check()).rejects.toThrow('Certificate is revoked')
      expect(pccs.fetches).toBe(3)
    })

    const issued = (at: number, nextUpdate = due) => crl(nextUpdate, [], undefined, at)
    it.each<[string, Partial<FakeCollateral>, string]>([
      ['a PCK CRL issued in the future', { pck_crl: issued(START + 10 * DAY) }, 'older CRL'],
      ['a root CA CRL issued in the future', { root_ca_crl: issued(START + 10 * DAY) }, 'older CRL'],
      ['a PCK CRL that has run out', { pck_crl: issued(START + 1, derTime(START + 2)) }, 'older CRL'],
      ['newer CRLs that the library rejects', { pck_crl: issued(START + HOUR), root_ca_crl: issued(START + HOUR), tcb_info: '{"fmspc":"ff"}' }, 'Fmspc mismatch'],
    ])('keeps caching after an answer with %s', async (_answer, documents, outcome) => {
      await check()
      later(HOUR)
      pccs.documents = documents
      const answer = await outcomeOf(check(other))
      pccs.down = true
      await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
      expect(answer).toContain(outcome)
    })

    it('uses the genuine CRL after a first answer with one issued in the future', async () => {
      pccs.documents = { pck_crl: issued(START + 10 * DAY) }
      await check()
      pccs.documents = {}
      await check(other)
      pccs.down = true
      await expect(check(other)).resolves.toMatchObject({ status: 'UpToDate' })
    })
  })

  it('fetches each time for a quote without a certificate chain', async () => {
    await check({ encryptedPpid: true })
    await expect(check({ encryptedPpid: true })).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(2)
  })

  it('keeps the 32 platforms used last', async () => {
    const platform = (i: number) => ({ fmspc: i.toString(16).padStart(2, '0') })
    for (let i = 0; i < 32; i++) await check(platform(i))
    await check(platform(0))
    expect(pccs.fetches).toBe(32)
    await check(platform(32))
    await check(platform(0))
    expect(pccs.fetches).toBe(33)
    await check(platform(1))
    expect(pccs.fetches).toBe(34)
  })
})
