import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { encodeTeeTdxEvidence, NODE_TEE_CAP_ID, PROVIDER_TEE_CAP_ID, type VerifyQuoteFn, type replayTdxVerification as ReplayTdxVerification } from './caps/tee-tdx.js'
import { crl, der, generalizedTime, signJson, testPki, utcTime } from './intel-collateral.fixture.js'
import { evmAddressFromPrivateKey, signerFromPrivateKey } from './caps/seller-bound.js'
import { appCompose, bootEvents, referenceCompose, testBuilds } from './dstack-build.fixture.js'
import { ATTEST_PATH, VERIFIER_ID, bundleDigest, computeReportData, decodeAttestRequest, encodeAttestResponse, sellerBoundPreimage } from './shared.js'
import type { runVerify as RunVerify } from './verifier.js'

const HOUR = 3600
const DAY = 24 * HOUR
const START = Date.UTC(2030, 0, 1) / 1000

const PKI = testPki(START - 365 * DAY)
/** The same names under a root that isn't Intel's. */
const OTHER_PKI = testPki(START - 365 * DAY)

interface FakeQuote { fmspc: string; machine: string; ca?: 'platform' | 'processor'; encryptedPpid?: boolean; forged?: boolean; level?: number; qeSvn?: number; reportData?: string }
interface FakeCollateral {
  tcb_info: string
  tcb_info_signature: number[]
  tcb_info_issuer_chain: string
  qe_identity: string
  qe_identity_signature: number[]
  qe_identity_issuer_chain: string
  root_ca_crl: number[]
  pck_crl: number[] | string
  pck_crl_issuer_chain: string
  pck_certificate_chain: string | null
}

/** The stub collateral service: what it answers with, and how often it was asked. */
const service = vi.hoisted(() => ({
  fetches: 0,
  down: false,
  /** Seconds from now to each part's next update. */
  nextUpdate: { tcb: 0, qe: 0, rootCrl: 0, pckCrl: 0 },
  /** Replaces parts of the answer. */
  parts: {} as Partial<FakeCollateral>,
  /** Intel's policy: the status of each TCB level of the platform, and when it was issued. */
  levels: {} as Record<number, string>,
  issued: 0,
  /** The lowest version of Intel's quoting enclave that the QE identity allows. */
  minQeSvn: 0,
  /** The machines the PCK CRL revokes, and when that CRL was issued. */
  revoked: [] as string[],
  crlIssued: 0,
  /** The authorities the root CRL revokes, and when that CRL was issued. */
  rootRevoked: [] as string[],
  rootCrlIssued: 0,
  /** How long a fetch takes. */
  fetchSecs: 0,
  /** An answer already prepared waits for this before it arrives. */
  hold: undefined as Promise<void> | undefined,
}))

// What a quote with report data measures: an approved seller build (testBuilds).
const APP = appCompose(referenceCompose())
const BOOT = bootEvents(APP)

const now = () => Math.floor(Date.now() / 1000)
const later = (secs: number) => vi.setSystemTime(Date.now() + secs * 1000)
const iso = (secs: number) => new Date(secs * 1000).toISOString().replace('.000', '')

/** The stub's certificate chain. As with a real one, it says which machine and platform it is for, and who issued it. */
const chainOf = ({ machine, fmspc, ca = 'platform' }: FakeQuote) => [machine, fmspc, ca].join('/')
const text = (value: string) => [...Buffer.from(value)]

// The library with a stub quote format and collateral service. As in 0.5.4, verify ignores a CRL's dates and
// signature. It leaves the other signatures out too, so nothing here relies on it to check them.
vi.mock('@phala/dcap-qvl', () => {
  const parse = (bytes: Uint8Array) => {
    const quote = JSON.parse(Buffer.from(bytes).toString()) as FakeQuote
    return {
      ...quote,
      header: { isSgx: () => false },
      rawCertChain: () => {
        if (quote.encryptedPpid) throw new Error('Unsupported cert type: 3')
        return Buffer.from(chainOf(quote))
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
    const pckCa = quote.ca === 'processor' ? PKI.processorCa : PKI.platformCa
    const tcbInfo = JSON.stringify({ id: 'TDX', fmspc: quote.fmspc, issueDate: iso(service.issued), nextUpdate: iso(now() + tcb), levels: service.levels })
    const qeIdentity = JSON.stringify({ id: 'TD_QE', issueDate: iso(service.issued), nextUpdate: iso(now() + qe), minSvn: service.minQeSvn })
    const answer: FakeCollateral = {
      tcb_info: tcbInfo,
      tcb_info_signature: signJson(PKI.tcbSigner, tcbInfo),
      tcb_info_issuer_chain: PKI.tcbSigner.chain,
      qe_identity: qeIdentity,
      qe_identity_signature: signJson(PKI.tcbSigner, qeIdentity),
      qe_identity_issuer_chain: PKI.tcbSigner.chain,
      root_ca_crl: crl(PKI.root, service.rootCrlIssued, utcTime(now() + rootCrl), service.rootRevoked),
      pck_crl: crl(pckCa, service.crlIssued, generalizedTime(now() + pckCrl), service.revoked),
      pck_crl_issuer_chain: pckCa.chain,
      pck_certificate_chain: chainOf(quote),
      ...service.parts,
    }
    await hold
    return answer
  }
  const certificates = (chain: string) => chain.split('-----BEGIN CERTIFICATE-----').length - 1
  const verify = (bytes: Uint8Array, collateral: FakeCollateral, nowSecs: number) => {
    const quote = parse(bytes)
    // It wants the signer's issuer in the chain too, even when that is the root.
    if (certificates(collateral.tcb_info_issuer_chain) < 2) throw new Error('Certificate chain is too short for TCB Info')
    if (certificates(collateral.qe_identity_issuer_chain) < 2) throw new Error('Certificate chain is too short for QE Identity')
    const tcb = JSON.parse(collateral.tcb_info) as { fmspc: string; nextUpdate: string; levels: Record<number, string> }
    if (nowSecs > Date.parse(tcb.nextUpdate) / 1000) throw new Error('TCBInfo expired')
    if (tcb.fmspc !== quote.fmspc) throw new Error('Fmspc mismatch')
    // It looks for every certificate of the chain in both CRLs.
    const crls = [collateral.root_ca_crl, collateral.pck_crl as number[]].map((bytes) => Buffer.from(bytes))
    if ([quote.machine, quote.ca ?? 'platform'].some((name) => crls.some((bytes) => bytes.includes(`revoked:${name}`)))) throw new Error('Certificate is revoked')
    // The real library prefers the collateral's chain, and checks this machine's signature with it.
    if (collateral.pck_certificate_chain !== chainOf(quote)) throw new Error('Signature is invalid for qe_report in quote')
    const { minSvn } = JSON.parse(collateral.qe_identity) as { minSvn: number }
    if ((quote.qeSvn ?? 0) < minSvn) throw new Error(`QE ISVSVN ${quote.qeSvn ?? 0} is below minimum required ${minSvn} from QE Identity`)
    if (quote.forged) throw new Error('ISV enclave report signature is invalid')
    // Like the library, it judges the TCB last, and throws for some of its verdicts.
    const status = tcb.levels[quote.level ?? 0]
    if (status === undefined) throw new Error('No matching TCB level found')
    if (status === 'Revoked') throw new Error('TCB status is invalid: Revoked')
    const td = quote.reportData && {
      mrTd: Buffer.alloc(48, 7), rtMr0: Buffer.alloc(48), rtMr1: Buffer.alloc(48), rtMr2: Buffer.alloc(48), rtMr3: BOOT.rtmr3,
      reportData: Buffer.from(quote.reportData, 'hex'), tdAttributes: Buffer.alloc(8),
    }
    return { status, report: { asTd10: () => td || null } }
  }
  return {
    default: {
      constants: { TRUSTED_ROOT_CA_DER: PKI.root.der },
      Quote: { parse },
      // As in the library, both look only at the certificate chain.
      intel: {
        getFmspc: ({ rawCertChain }: { rawCertChain(): Buffer }) => Buffer.from(rawCertChain().toString().split('/')[1]!, 'hex'),
        getCa: ({ rawCertChain }: { rawCertChain(): Buffer }) => rawCertChain().toString().split('/')[2]!,
      },
      getCollateral,
      verify,
    },
  }
})

const quote = (fmspc = '00', machine = 'machine-a', extra: Partial<FakeQuote> = {}) =>
  new Uint8Array(Buffer.from(JSON.stringify({ fmspc, machine, ...extra })))

let verifyQuote: VerifyQuoteFn
let runVerify: typeof RunVerify
let replay: typeof ReplayTdxVerification
const check = (bytes = quote()) => verifyQuote(bytes, undefined, now())

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: START * 1000 })
  Object.assign(service, { fetches: 0, down: false, levels: { 0: 'UpToDate' }, issued: START - DAY, revoked: [], crlIssued: START - DAY, rootRevoked: [], rootCrlIssued: START - DAY, fetchSecs: 0, hold: undefined, minQeSvn: 0, parts: {}, nextUpdate: { tcb: 30 * DAY, qe: 30 * DAY, rootCrl: 30 * DAY, pckCrl: 30 * DAY } })
  // A fresh module, and so an empty cache, per test.
  vi.resetModules()
  ;({ defaultVerifyQuote: verifyQuote, replayTdxVerification: replay } = await import('./caps/tee-tdx.js'))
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
    await expect(check(quote('00', 'machine-b'))).resolves.toMatchObject({ verifiedWith: { collateral: { pck_certificate_chain: 'machine-b/00/platform' } } })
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

  it.each([['tcb', 'tcbInfo'], ['qe', 'qeIdentity'], ['rootCrl', 'rootCrl'], ['pckCrl', 'pckCrl']] as const)('neither passes a quote with nor caches collateral whose %s is already expired', async (part, name) => {
    service.nextUpdate[part] = -1
    await expect(check()).rejects.toThrow(`no current collateral signed by Intel: ${name}`)
    service.nextUpdate[part] = 30 * DAY
    await check()
    expect(service.fetches).toBe(2)
  })

  it('completes an answer that has an expired part with the genuine one it knows', async () => {
    service.nextUpdate.tcb = -1
    await expect(check()).rejects.toThrow('no current collateral signed by Intel: tcbInfo')
    Object.assign(service.nextUpdate, { tcb: 30 * DAY, pckCrl: -1 })
    await check()
    await check()
    expect(service.fetches).toBe(2)
  })

  it('reads the next update of a CRL in hex too', async () => {
    service.parts = { pck_crl: Buffer.from(crl(PKI.platformCa, START - DAY, utcTime(START + HOUR))).toString('hex') }
    await check()
    later(HOUR - 1)
    await check()
    expect(service.fetches).toBe(1)
    later(1)
    service.parts = {}
    await check()
    expect(service.fetches).toBe(2)
  })

  it.each([
    ['has no next update', crl(PKI.platformCa, START - DAY)],
    ['is empty', []],
    ['is not DER', text('-----BEGIN X509 CRL-----')],
    ['is cut off', crl(PKI.platformCa, START - DAY, utcTime(START + DAY)).slice(0, 60)],
    ['has a next update that is not a date', crl(PKI.platformCa, START - DAY, der(0x17, Buffer.from('301301000000Z')))],
    ['has a next update from the last century', crl(PKI.platformCa, START - DAY, der(0x17, Buffer.from('991231235959Z')))],
  ])('neither passes a quote with nor caches collateral whose CRL %s', async (_case, unreadable) => {
    service.parts = { pck_crl: unreadable }
    await expect(check()).rejects.toThrow('no current collateral signed by Intel: pckCrl')
    service.parts = {}
    await check()
    expect(service.fetches).toBe(2)
  })

  const olderCrl = (issuer: typeof PKI.root) => crl(issuer, START - DAY, utcTime(START + 30 * DAY))
  it.each<[string, 'rootCrl' | 'pckCrl', Partial<FakeCollateral>]>([
    ['an older PCK CRL', 'pckCrl', { pck_crl: olderCrl(PKI.platformCa) }],
    ['an unreadable PCK CRL', 'pckCrl', { pck_crl: [] }],
    ["a PCK CRL that isn't Intel's", 'pckCrl', { pck_crl: crl(OTHER_PKI.platformCa, START, utcTime(START + 30 * DAY)) }],
    ['an older root CRL', 'rootCrl', { root_ca_crl: olderCrl(PKI.root) }],
    ['an unreadable root CRL', 'rootCrl', { root_ca_crl: [] }],
  ])('does not forget a revocation when its CRL runs out and the service has %s', async (_case, name, replacement) => {
    const revocation = name === 'pckCrl' ? { revoked: ['machine-c'], crlIssued: START - HOUR } : { rootRevoked: ['machine-c'], rootCrlIssued: START - HOUR }
    Object.assign(service, revocation)
    service.nextUpdate[name] = HOUR
    await check()
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    later(HOUR)
    service.parts = replacement
    for (const machine of ['machine-c', 'machine-a']) {
      await expect(check(quote('00', machine))).rejects.toThrow(`no current collateral signed by Intel: ${name}`)
    }
    service.parts = {}
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('does not go back to an older TCB policy when the newer one runs out', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START - HOUR })
    service.nextUpdate.tcb = HOUR
    await check()
    later(HOUR)
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START - DAY })
    await expect(check(quote('00', 'machine-b', { level: 1 }))).rejects.toThrow('no current collateral signed by Intel: tcbInfo')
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
      Object.assign(service, { levels, issued: START })
      await check(otherLevel).catch(() => {})
      expect(service.fetches).toBe(2)
      await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
    })

  it('drops the superseded policy when the newer one cannot be cached', async () => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate', 1: 'OutOfDate' }, issued: START, parts: { pck_crl: [] } })
    await check(otherLevel)
    await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
  })

  it('does not replace a newer policy with an older one', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START })
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate', 1: 'OutOfDate' }, issued: START - 1 })
    await check(otherLevel)
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
  })

  it('does not pass a quote with a refresh that is older than the cached policy', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START })
    await check()
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START - 1 })
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    expect(service.fetches).toBe(2)
  })

  it.each<[string, Partial<typeof service>, string]>([
    ['finds the quote out of date', { levels: { 0: 'UpToDate', 1: 'OutOfDate' } }, 'OutOfDate'],
    ['has no level for the quote', { levels: { 0: 'UpToDate' } }, 'No matching TCB level found'],
    ['revokes the level of the quote', { levels: { 0: 'UpToDate', 1: 'Revoked' } }, 'TCB status is invalid: Revoked'],
    ['needs a newer quoting enclave', { levels: { 0: 'UpToDate', 1: 'UpToDate' }, minQeSvn: 5 }, 'QE ISVSVN 0 is below minimum required 5'],
    ['revokes the machine', { levels: { 0: 'UpToDate', 1: 'UpToDate' }, revoked: ['machine-b'], crlIssued: START }, 'Certificate is revoked'],
  ])('judges a first check by a newer answer that arrived before its own and %s', async (_case, newer, verdict) => {
    const outcome = (result: Promise<{ status: string }>) => result.then(({ status }) => status, (err: Error) => err.message)
    let release = () => {}
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START - 1, hold: new Promise<void>((resolve) => { release = resolve }) })
    const slow = outcome(check(otherLevel))
    await vi.waitFor(() => expect(service.fetches).toBe(1))
    Object.assign(service, { issued: START, hold: undefined, ...newer })
    expect(await outcome(check(otherLevel))).toContain(verdict)
    release()
    expect(await slow).toContain(verdict)
    // Nor did the older answer get into the cache.
    expect(await outcome(check(otherLevel))).toContain(verdict)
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
    service.parts = { pck_crl: [] }
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
  })

  /** A newer PCK CRL that leaves out the revocation, and is not Intel's or not for this platform. */
  const newerCrl = (issuer: typeof PKI.root, thisUpdate = START - 10) => crl(issuer, thisUpdate, utcTime(START + 30 * DAY))
  it.each<[string, () => Partial<FakeCollateral>]>([
    ['is signed with another key', () => ({ pck_crl: newerCrl(OTHER_PKI.platformCa) })],
    ["comes with a chain to a root that isn't Intel's", () => ({ pck_crl: newerCrl(OTHER_PKI.platformCa), pck_crl_issuer_chain: OTHER_PKI.platformCa.chain })],
    ['is signed by a certificate that is no authority', () => ({ pck_crl: newerCrl(PKI.tcbSigner), pck_crl_issuer_chain: PKI.tcbSigner.chain })],
    ["is another authority's", () => ({ pck_crl: newerCrl(PKI.processorCa), pck_crl_issuer_chain: PKI.processorCa.chain })],
    ['is not valid yet', () => ({ pck_crl: newerCrl(PKI.platformCa, START + HOUR) })],
    ['was changed outside its signed part', () => ({ pck_crl: [0x31, ...newerCrl(PKI.platformCa).slice(1)] })],
    ['was changed after signing', () => ({ pck_crl: Buffer.from(newerCrl(PKI.platformCa)).toString('latin1').replace('300131', '300130').split('').map((c) => c.charCodeAt(0)) })],
  ])('ignores a newer CRL that %s', async (_case, parts) => {
    // With a cached CRL, it does not bring a revoked machine back.
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START - HOUR })
    await check()
    service.parts = parts()
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    // Without one, it is not cached, and the correct CRL counts as soon as the service has it.
    await check(quote('01'))
    service.parts = {}
    await expect(check(quote('01', 'machine-c'))).rejects.toThrow('Certificate is revoked')
  })

  it.each<[string, (json: string) => Partial<FakeCollateral>]>([
    ['is not signed by Intel', (json) => ({ tcb_info: json, tcb_info_signature: signJson(OTHER_PKI.tcbSigner, json) })],
    ['is signed with the certificate of a machine', (json) => ({ tcb_info: json, tcb_info_signature: signJson(PKI.machine, json), tcb_info_issuer_chain: PKI.machine.chain })],
    ['is for another platform', (json) => { const other = json.replace('"fmspc":"00"', '"fmspc":"01"'); return { tcb_info: other, tcb_info_signature: signJson(PKI.tcbSigner, other) } }],
  ])('ignores a newer TCB info that %s', async (_case, part) => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await check()
    service.parts = part(JSON.stringify({ id: 'TDX', fmspc: '00', issueDate: iso(START), nextUpdate: iso(START + 30 * DAY), levels: { 0: 'UpToDate', 1: 'UpToDate' } }))
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(2)
  })

  it('drops the superseded QE identity when a refresh finds the quoting enclave below its minimum', async () => {
    service.levels = { 0: 'UpToDate', 1: 'OutOfDate' }
    await check()
    Object.assign(service, { minQeSvn: 5, issued: START })
    await expect(check(otherLevel)).rejects.toThrow('QE ISVSVN 0 is below minimum required 5')
    await expect(check()).rejects.toThrow('QE ISVSVN 0 is below minimum required 5')
    await expect(check(quote('00', 'machine-c', { qeSvn: 5 }))).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('drops the superseded policy even when the quote that asked for the refresh is forged', async () => {
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate' }, issued: START })
    await expect(check(quote('00', 'machine-b', { forged: true }))).rejects.toThrow('ISV enclave report signature is invalid')
    await expect(check()).resolves.toMatchObject({ status: 'OutOfDate' })
  })

  const processorQuote = quote('01', 'machine-d', { ca: 'processor' })
  it.each<[string, Partial<FakeQuote>, Partial<typeof service>, string]>([
    ['root CRL', { ca: 'processor' }, { rootRevoked: ['platform'], rootCrlIssued: START }, 'Certificate is revoked'],
    ['PCK CRL', {}, { revoked: ['machine-a'], crlIssued: START }, 'Certificate is revoked'],
    ['QE identity', { qeSvn: 5 }, { minQeSvn: 5, issued: START }, 'QE ISVSVN 0 is below minimum required 5'],
  ])('applies a newer %s to every platform it is for, whichever platform brought it', async (_part, extra, newer, verdict) => {
    await check()
    await check(quote('01', 'machine-d', extra))
    const older = { ...service }
    Object.assign(service, newer)
    // A quote that fails asks for a refresh of the second platform.
    await expect(check(quote('01', 'machine-d', { ...extra, forged: true }))).rejects.toThrow('ISV enclave report signature is invalid')
    Object.assign(service, older)
    await expect(check()).rejects.toThrow(verdict)
    await expect(check(quote('01', 'machine-d', extra))).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('uses what another platform brought without a fetch', async () => {
    await check()
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await check(quote('01'))
    service.down = true
    const { verifiedWith } = await check()
    expect(Buffer.from((verifiedWith?.collateral as FakeCollateral).pck_crl as number[]).includes('revoked:machine-c')).toBe(true)
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Failed to fetch TCB info: 503')
  })

  it('keeps the CRLs of the two authorities apart', async () => {
    await check()
    Object.assign(service, { revoked: ['machine-a'], crlIssued: START })
    await check(processorQuote)
    service.down = true
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    await expect(check(processorQuote)).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('does not extend the day of a part that another platform fetched first', async () => {
    service.crlIssued = START
    await check()
    later(20 * HOUR)
    service.crlIssued = START - DAY
    await check(quote('01'))
    later(4 * HOUR - 1)
    await check(quote('01'))
    expect(service.fetches).toBe(2)
    later(1)
    await check(quote('01'))
    expect(service.fetches).toBe(3)
  })

  it('does not drop a platform for others whose quotes fail', async () => {
    await check()
    for (let i = 1; i <= 40; i++) await expect(check(quote(i.toString(16).padStart(2, '0'), 'machine-b', { forged: true }))).rejects.toThrow('ISV enclave report signature is invalid')
    service.down = true
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
  })

  it('does not take up a new platform from a forged quote', async () => {
    await expect(check(quote('01', 'machine-b', { forged: true }))).rejects.toThrow('ISV enclave report signature is invalid')
    await check(quote('01'))
    expect(service.fetches).toBe(2)
  })

  it('does not extend the day of a cached part when a refresh brings an older one', async () => {
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'OutOfDate' }, issued: START })
    await check()
    later(DAY - HOUR)
    Object.assign(service, { levels: { 0: 'UpToDate', 1: 'UpToDate' }, issued: START - 1 })
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
    later(HOUR - 1)
    await check()
    expect(service.fetches).toBe(2)
    later(1)
    await check()
    expect(service.fetches).toBe(3)
    // Past its day it needs a fetch each time, but it is still Intel's newest word.
    await expect(check(otherLevel)).resolves.toMatchObject({ status: 'OutOfDate' })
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

  // Its certificate chain is not in the quote and comes with the collateral.
  const encrypted = (machine: string, extra: Partial<FakeQuote> = {}) => quote('00', machine, { encryptedPpid: true, ...extra })
  it('fetches for every quote without a certificate chain', async () => {
    await check()
    await check(encrypted('machine-a'))
    await expect(check(encrypted('machine-a'))).resolves.toMatchObject({ verifiedWith: { collateral: { pck_certificate_chain: 'machine-a/00/platform' } } })
    expect(service.fetches).toBe(3)
  })

  it.each<[string, Partial<typeof service>, string]>([
    ['PCK CRL', { revoked: ['machine-c'], crlIssued: START }, 'Certificate is revoked'],
    ['root CRL', { rootRevoked: ['machine-c'], rootCrlIssued: START }, 'Certificate is revoked'],
    ['QE identity', { minQeSvn: 5, issued: START }, 'QE ISVSVN 0 is below minimum required 5'],
    ['TCB info', { levels: { 0: 'UpToDate' }, issued: START }, 'No matching TCB level found'],
  ])('judges a quote without a certificate chain by a newer known %s too', async (_part, newer, verdict) => {
    const older = { ...service, levels: { 0: 'UpToDate', 1: 'UpToDate' } }
    Object.assign(service, newer)
    await check(quote('00', 'machine-a', { qeSvn: 5 }))
    Object.assign(service, older)
    await expect(check(encrypted('machine-c', { level: 1 }))).rejects.toThrow(verdict)
  })

  it('remembers what came for a quote without a certificate chain', async () => {
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await expect(check(encrypted('machine-c'))).rejects.toThrow('Certificate is revoked')
    Object.assign(service, { revoked: [], crlIssued: START - DAY })
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
  })

  it('rejects a quote for which no certificate chain comes either', async () => {
    service.parts = { pck_certificate_chain: null }
    await expect(check(encrypted('machine-a'))).rejects.toThrow('no PCK certificate chain')
  })
})

/** The service's answer now, as a seller would get it, without the buyer asking. */
const answerNow = async (bytes = quote()) => {
  const { default: dcap } = await import('@phala/dcap-qvl')
  const answer = await dcap.getCollateral('', Buffer.from(bytes)) as unknown as FakeCollateral
  service.fetches -= 1
  return answer
}

describe('TDX collateral from the seller', () => {
  it('verifies a quote with it, without a fetch', async () => {
    await expect(verifyQuote(quote(), await answerNow(), now())).resolves.toMatchObject({ status: 'UpToDate' })
    const withoutChain = quote('00', 'machine-a', { encryptedPpid: true })
    await expect(verifyQuote(withoutChain, await answerNow(withoutChain), now())).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(0)
  })

  it.each<[string, string, Partial<Record<keyof FakeCollateral, unknown>>]>([
    ['an expired PCK CRL', 'pckCrl', { pck_crl: crl(PKI.platformCa, START - DAY, utcTime(START)) }],
    ['an unreadable PCK CRL', 'pckCrl', { pck_crl: [] }],
    ['no PCK CRL', 'pckCrl', { pck_crl: undefined }],
    ["a PCK CRL that isn't Intel's", 'pckCrl', { pck_crl: crl(OTHER_PKI.platformCa, START - DAY, utcTime(START + DAY)) }],
    ['an expired root CRL', 'rootCrl', { root_ca_crl: crl(PKI.root, START - DAY, utcTime(START)) }],
    ['a changed TCB info', 'tcbInfo', { tcb_info: '{}' }],
  ])('rejects a quote that comes with %s', async (_case, part, changed) => {
    const collateral = { ...await answerNow(), ...changed }
    await expect(verifyQuote(quote(), collateral, now())).rejects.toThrow(`no current collateral signed by Intel: ${part}`)
  })

  it.each([[null], ['collateral'], [1], [[]]])('rejects a quote that comes with %j', async (collateral) => {
    await expect(verifyQuote(quote(), collateral, now())).rejects.toThrow('no current collateral signed by Intel: tcbInfo, qeIdentity, pckCrl, rootCrl')
  })

  it.each<[string, Partial<typeof service>, string]>([
    ['PCK CRL', { revoked: ['machine-c'], crlIssued: START }, 'Certificate is revoked'],
    ['root CRL', { rootRevoked: ['machine-c'], rootCrlIssued: START }, 'Certificate is revoked'],
    ['TCB info', { levels: { 1: 'UpToDate' }, issued: START }, 'No matching TCB level found'],
  ])('judges the quote by a newer known %s instead', async (_part, newer, verdict) => {
    const superseded = await answerNow(quote('00', 'machine-c'))
    Object.assign(service, newer)
    await check(quote('00', 'machine-a', { level: 'levels' in newer ? 1 : 0 }))
    await expect(verifyQuote(quote('00', 'machine-c'), superseded, now())).rejects.toThrow(verdict)
  })

  it('remembers a newer part from it', async () => {
    await check()
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await verifyQuote(quote(), await answerNow(), now())
    service.down = true
    await expect(check()).resolves.toMatchObject({ status: 'UpToDate' })
    Object.assign(service, { down: false, revoked: [], crlIssued: START - DAY })
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
  })

  it.each(['tcb_info_issuer_chain', 'qe_identity_issuer_chain'] as const)('keeps verifying when the %s in it leaves out the root', async (field) => {
    await check()
    const [signer] = PKI.tcbSigner.chain.split(/(?<=-----END CERTIFICATE-----\n)/)
    const collateral = { ...await answerNow(), [field]: signer }
    service.down = true
    await expect(verifyQuote(quote(), collateral, now())).resolves.toMatchObject({ status: 'UpToDate' })
    await expect(check(quote('00', 'machine-b'))).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(1)
  })

  it('does not take it for a fetch', async () => {
    const older = await answerNow()
    // On its own it is not enough to check other quotes of the platform.
    await verifyQuote(quote(), older, now())
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    await expect(check(quote('00', 'machine-c'))).rejects.toThrow('Certificate is revoked')
    expect(service.fetches).toBe(1)
    // Nor does it extend the day of the parts that were fetched.
    later(20 * HOUR)
    await verifyQuote(quote(), await answerNow(), now())
    later(4 * HOUR - 1)
    await check()
    expect(service.fetches).toBe(1)
    later(1)
    await check()
    expect(service.fetches).toBe(2)
  })
})

describe('replay of an earlier check', () => {
  const recorded = async () => {
    const { verifiedWith } = await check()
    return JSON.parse(JSON.stringify(verifiedWith)) as { collateral: FakeCollateral; verifiedAt: number }
  }

  it('is not affected by what is known since', async () => {
    const record = await recorded()
    Object.assign(service, { revoked: ['machine-a'], crlIssued: START })
    await expect(check(quote('00', 'machine-a', { forged: true }))).rejects.toThrow('Certificate is revoked')
    await expect(replay(quote(), record)).resolves.toMatchObject({ status: 'UpToDate', verifiedWith: record })
  })

  it('does not change what is known', async () => {
    const older = await recorded()
    Object.assign(service, { revoked: ['machine-c'], crlIssued: START })
    const newer = { collateral: await answerNow(), verifiedAt: START }
    await expect(replay(quote(), newer)).resolves.toMatchObject({ status: 'UpToDate' })
    await expect(replay(quote('00', 'machine-c'), older)).resolves.toMatchObject({ status: 'UpToDate' })
    // Still the older CRL, from the cache.
    await expect(check(quote('00', 'machine-c'))).resolves.toMatchObject({ status: 'UpToDate' })
    expect(service.fetches).toBe(1)
  })

  it('needs collateral that was genuine and current at the time of the check', async () => {
    const { collateral, verifiedAt } = await recorded()
    await expect(replay(quote(), { collateral: { ...collateral, pck_crl: [] }, verifiedAt })).rejects.toThrow('no current collateral signed by Intel: pckCrl')
    await expect(replay(quote(), { collateral, verifiedAt: verifiedAt + 31 * DAY })).rejects.toThrow('no current collateral signed by Intel')
  })
})

describe('a round with two TDX quotes', () => {
  const PRIVATE_KEY = '03'.repeat(32)
  const PEER = evmAddressFromPrivateKey(PRIVATE_KEY)
  const CHANNEL = 'c'.repeat(64)
  beforeEach(() => { process.env['ANTSEED_VERIFIER_NODE_BUILDS'] = JSON.stringify(testBuilds('07'.repeat(48))) })
  afterEach(() => { delete process.env['ANTSEED_VERIFIER_NODE_BUILDS'] })

  /** The node's machine is of platform 00 and has a certificate of the platform CA. */
  const round = async (provider = { fmspc: '01', ca: 'processor' as 'platform' | 'processor', level: 0 }) => {
    const result = await runVerify({
      peerId: PEER,
      verifierId: VERIFIER_ID,
      attestPath: ATTEST_PATH,
      fetchFromSeller: async ({ body }) => {
        const { nonce } = decodeAttestRequest(body ?? new Uint8Array())
        const reportData = Buffer.from(computeReportData(nonce, PEER, CHANNEL)).toString('hex')
        const bundle = {
          [NODE_TEE_CAP_ID]: encodeTeeTdxEvidence(quote('00', 'machine-a', { reportData }), undefined, undefined, { eventLog: BOOT.eventLog, appCompose: APP }),
          [PROVIDER_TEE_CAP_ID]: encodeTeeTdxEvidence(quote(provider.fmspc, 'machine-d', { ...provider, reportData })),
        }
        const signature = await signerFromPrivateKey(PRIVATE_KEY)(sellerBoundPreimage(nonce, bundleDigest(bundle), PEER))
        return { statusCode: 200, headers: {}, channelBinding: CHANNEL, body: encodeAttestResponse({ ...bundle, 'seller-bound': signature }) }
      },
    })
    const records = result.metadata?.['tdxCollateral'] as Record<string, { collateral: FakeCollateral; verifiedAt: number }>
    return { ok: result.ok, node: result.claims.find(({ claim }) => claim.includes(NODE_TEE_CAP_ID)), records }
  }

  it('fails the node when the provider quote brings a CRL that revokes its authority', async () => {
    // The node's platform is cached, so only the provider's quote asks the service.
    await check()
    Object.assign(service, { rootRevoked: ['platform'], rootCrlIssued: START })
    const { ok, node, records } = await round()
    expect(service.fetches).toBe(2)
    expect(node).toMatchObject({ ok: false, detail: 'quote verification failed: Certificate is revoked' })
    expect(ok).toBe(false)
    expect(Object.keys(records)).toEqual([PROVIDER_TEE_CAP_ID])
  })

  it('fails the node when the provider quote brings a TCB info by which it is out of date', async () => {
    await check()
    Object.assign(service, { levels: { 0: 'OutOfDate', 1: 'UpToDate' }, issued: START })
    const { ok, node, records } = await round({ fmspc: '00', ca: 'platform', level: 1 })
    expect(service.fetches).toBe(2)
    expect(node).toMatchObject({ ok: false, detail: 'TCB status not acceptable: OutOfDate' })
    expect(ok).toBe(false)
    expect(records[NODE_TEE_CAP_ID]!.collateral.tcb_info).toBe(records[PROVIDER_TEE_CAP_ID]!.collateral.tcb_info)
  })

  it('records the newer collateral when the node still passes', async () => {
    await check()
    Object.assign(service, { rootRevoked: ['another'], rootCrlIssued: START, fetchSecs: 2 })
    const { ok, node, records } = await round()
    expect(node).toMatchObject({ ok: true })
    expect(ok).toBe(true)
    expect(records[NODE_TEE_CAP_ID]!.verifiedAt).toBe(START + 2)
    expect(records[NODE_TEE_CAP_ID]!.collateral.root_ca_crl).toEqual(records[PROVIDER_TEE_CAP_ID]!.collateral.root_ca_crl)
  })

  it('leaves the earlier check alone when nothing newer came', async () => {
    await check()
    service.fetchSecs = 2
    const { ok, records } = await round()
    expect(ok).toBe(true)
    expect(records[NODE_TEE_CAP_ID]!.verifiedAt).toBe(START)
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
    await expect(verifyQuote(quote(), stored.collateral, now())).rejects.toThrow('no current collateral signed by Intel')
    await expect(replay(quote(), stored)).resolves.toMatchObject({ status: 'UpToDate', verifiedWith: stored })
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
