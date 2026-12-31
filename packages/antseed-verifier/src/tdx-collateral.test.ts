import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { VerifyQuoteFn } from './caps/tee-tdx.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

interface FakeQuote { fmspc: string; machine: string; ca: string; encryptedPpid?: boolean }
interface FakeCollateral { tcb_info: string; qe_identity: string; pck_certificate_chain: string }

/** The stub PCCS: how often it was asked, and what it answers with. */
const pccs = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Intel's verdict on every machine of a platform. */
  status: '',
  /** Machines whose certificate is revoked. */
  revoked: [] as string[],
  /** Seconds from now to the next update of each document. */
  nextUpdate: { tcb: 0, qe: 0 },
  /** An answer already prepared waits for this before it arrives. */
  hold: undefined as Promise<void> | undefined,
}))

const now = () => Math.floor(Date.now() / 1000)
const later = (secs: number) => vi.setSystemTime(Date.now() + secs * 1000)

vi.mock('@phala/dcap-qvl', () => {
  const chainOf = ({ machine, fmspc, ca }: FakeQuote) => [machine, fmspc, ca].join('/')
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
    if (pccs.down) throw new Error('Failed to fetch TCB info: 503')
    const quote = parse(bytes)
    const nextUpdate = (secs: number) => new Date((now() + secs) * 1000).toISOString()
    const answer = {
      tcb_info: JSON.stringify({ fmspc: quote.fmspc, status: pccs.status, revoked: pccs.revoked, nextUpdate: nextUpdate(pccs.nextUpdate.tcb) }),
      qe_identity: JSON.stringify({ nextUpdate: nextUpdate(pccs.nextUpdate.qe) }),
      pck_certificate_chain: chainOf(quote),
    }
    await pccs.hold
    return answer
  }
  const verify = (bytes: Uint8Array, collateral: FakeCollateral) => {
    const quote = parse(bytes)
    const { fmspc, status, revoked } = JSON.parse(collateral.tcb_info) as { fmspc: string; status: string; revoked: string[] }
    if (fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    // The real library checks this machine's signature with the collateral's chain.
    if (collateral.pck_certificate_chain !== chainOf(quote)) throw new Error('Signature is invalid for qe_report in quote')
    if (revoked.includes(quote.machine)) throw new Error('Certificate is revoked')
    return { status, report: { asTd10: () => null } }
  }
  return {
    default: {
      PHALA_PCCS_URL: 'https://pccs.example',
      Quote: { parse },
      intel: {
        getFmspc: ({ rawCertChain, fmspc }: ReturnType<typeof parse>) => { rawCertChain(); return Buffer.from(fmspc, 'hex') },
        getCa: ({ ca }: FakeQuote) => ca,
      },
      getCollateral,
      verify,
      getCollateralAndVerify: async (bytes: Uint8Array) => verify(bytes, await getCollateral('', bytes)),
    },
  }
})

const quote = (over: Partial<FakeQuote> = {}) =>
  new Uint8Array(Buffer.from(JSON.stringify({ fmspc: '00', machine: 'machine-a', ca: 'platform', ...over })))

let verifyQuote: VerifyQuoteFn
/** Check a quote that came without collateral. */
const check = (over: Partial<FakeQuote> = {}) => verifyQuote(quote(over), undefined, now())

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START * 1000 })
  Object.assign(pccs, { fetches: 0, down: false, status: 'UpToDate', revoked: [], nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY }, hold: undefined })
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
    const fromSeller = (status: string) => ({
      tcb_info: JSON.stringify({ fmspc: '00', status, revoked: [], nextUpdate: new Date((START + 30 * DAY) * 1000).toISOString() }),
      qe_identity: JSON.stringify({ nextUpdate: new Date((START + 30 * DAY) * 1000).toISOString() }),
      pck_certificate_chain: 'machine-a/00/platform',
    })
    await expect(verifyQuote(quote(), fromSeller('UpToDate'), now())).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(0)
    await check()
    expect(pccs.fetches).toBe(1)
    await expect(verifyQuote(quote(), fromSeller('OutOfDate'), now())).resolves.toMatchObject({ status: 'OutOfDate' })
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(pccs.fetches).toBe(1)
  })

  describe('with overlapping fetches for one platform', () => {
    const outcomeOf = (result: ReturnType<typeof check>) => result.then(({ status }) => status, (err: Error) => err.message)
    /** Start a check that fetches the service's present answer, which only arrives once `arrive` is called. */
    const startCheck = async () => {
      let release = () => {}
      pccs.hold = new Promise((resolve) => { release = resolve })
      const { fetches } = pccs
      const outcome = outcomeOf(check())
      while (pccs.fetches === fetches) await new Promise(setImmediate)
      return { arrive: () => { release(); return outcome } }
    }
    /** Two checks at once, the second started a second later, each with its own state of the service. */
    const startTwo = async (first: Partial<typeof pccs>, second: Partial<typeof pccs>) => {
      Object.assign(pccs, first)
      const one = await startCheck()
      later(1)
      Object.assign(pccs, second)
      return [one, await startCheck()] as const
    }

    it.each([
      ['OutOfDate', 'started last', 'arrives first'],
      ['OutOfDate', 'started last', 'arrives last'],
      ['OutOfDate', 'started first', 'arrives first'],
      ['OutOfDate', 'started first', 'arrives last'],
      ['Certificate is revoked', 'started last', 'arrives first'],
      ['Certificate is revoked', 'started last', 'arrives last'],
    ])('does not reuse the passing answer when the one that says %s %s and %s', async (verdict, started, arrives) => {
      const passing = { status: 'UpToDate', revoked: [] }
      const rejecting = verdict === 'OutOfDate' ? { status: verdict } : { revoked: ['machine-a'] }
      const last = started === 'started last'
      const [one, two] = last ? await startTwo(passing, rejecting) : await startTwo(rejecting, passing)
      const [pass, reject] = last ? [one, two] : [two, one]
      if (arrives === 'arrives first') {
        expect(await reject.arrive()).toBe(verdict)
        expect(await pass.arrive()).toBe('UpToDate')
      } else {
        expect(await pass.arrive()).toBe('UpToDate')
        expect(await reject.arrive()).toBe(verdict)
      }
      Object.assign(pccs, { ...rejecting, hold: undefined })
      expect(await outcomeOf(check())).toBe(verdict)
      later(23 * HOUR)
      expect(await outcomeOf(check())).toBe(verdict)
      expect(pccs.fetches).toBe(4)
    })

    it.each([[0, 1], [1, 0]])('still caches when both pass (arriving %i, %i)', async (...order) => {
      const checks = await startTwo({}, {})
      pccs.hold = undefined
      for (const i of order) expect(await checks[i]!.arrive()).toBe('UpToDate')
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
