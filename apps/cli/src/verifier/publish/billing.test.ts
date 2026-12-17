import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import {
  BILLING_CHECK, BILLING_MAX_RESULTS, BILLING_VERDICT, VERIFIER_VERDICT, billingFlag, modelHash,
  type BillingCheckConfig, type ServiceBillingAuditedEvent, type VerificationV2Suite,
} from '@antseed/node/payments'
import { canonicalJsonStringify } from '@antseed/fingerprints'
import type { CheckReading } from '../audit-checks.js'
import { resultTimeKey, type ModelAuditSellerResultV1, type PreparedModelAudit } from '../model-audit.js'
import type { ExcessivePriceRecordV1 } from '../methods/excessive-price/excessive-price.js'
import { sameCheckFilter, type PublishedFlagReader } from '../same-check.js'
import { attachExcessivePrice, excessivePriceOnlyAudit, prepareBilling, probeBillingEvents, splitBillingAudit } from './billing.js'
import { asServiceAudited, billingReportEvent, withEvidenceVariant } from './v2-common.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const SELLER_OWNER = getAddress('0x' + '9'.repeat(40))
const MODEL = 'example-model'
const SERVICE_HASH = '0x' + 'ab'.repeat(32)
const OFF: BillingCheckConfig = { enabled: false, penaltyBps: 0 }
const OBSERVE: BillingCheckConfig = { enabled: true, penaltyBps: 0 }
const cut = (penaltyBps: number): BillingCheckConfig => ({ enabled: true, penaltyBps })
const PRICE_BIT = billingFlag(BILLING_CHECK.EXCESSIVE_PRICE)

function fakeSuite(input: { checks: BillingCheckConfig[]; live?: Record<string, number> }) {
  return {
    registry: { isAuditWindowOpen: async () => true },
    auditorRegistry: { canActAt: async () => true, payoutOfAt: async () => SELF },
    agentOwners: async (ids: readonly bigint[]) => ids.map(() => SELLER_OWNER),
    billing: {
      checkConfigs: async () => input.checks,
      liveBillingVerdict: async (agentId: bigint) => input.live?.[agentId.toString()] ?? BILLING_VERDICT.NONE,
      reportRoundAt: async () => 0n,
      reportKey: async () => '0x' + '00'.repeat(32),
      reportOf: async () => ({ verdict: BILLING_VERDICT.NONE, faultFlags: 0 }),
    },
  } as unknown as VerificationV2Suite
}

function record(agentId: string, outcome: ExcessivePriceRecordV1['outcome'], overrides: Partial<ExcessivePriceRecordV1> = {}): ExcessivePriceRecordV1 {
  return {
    version: 1, kind: 'antseed-verifier-excessive-price', rule: 'excessive-price-v1' as ExcessivePriceRecordV1['rule'],
    epoch: '12', model: MODEL, agentId, service: MODEL, serviceHash: SERVICE_HASH,
    offer: {} as ExcessivePriceRecordV1['offer'], reference: {} as ExcessivePriceRecordV1['reference'],
    ratioBps: outcome === 'flag' ? 20_000 : 12_000,
    usage: { epoch: '11', modelVolume: '50', totalVolume: '100', shareBps: '5000', topUsed: true, serviceIds: [] },
    outcome, reason: outcome, ...overrides,
  }
}

function row(agentId: string): ModelAuditSellerResultV1 {
  return { agentId, peerId: '0x' + '2'.repeat(40), serviceHash: SERVICE_HASH, service: MODEL, auditedAt: 100 } as unknown as ModelAuditSellerResultV1
}

function audit(input: { rows?: string[]; part?: number; records?: ExcessivePriceRecordV1[]; readings?: Record<string, CheckReading[]> } = {}): PreparedModelAudit {
  const rows = (input.rows ?? []).map(row)
  return {
    key: MODEL, model: MODEL, modelHash: modelHash(MODEL), expectedEpoch: 12n,
    evidence: {
      version: 1, kind: 'antseed-verifier-model-audit-evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL,
      modelHash: modelHash(MODEL), part: input.part ?? 1, partCount: 2, references: [], results: rows, excluded: [],
      ...(input.records ? { excessivePrice: input.records } : {}),
    } as unknown as PreparedModelAudit['evidence'],
    evidenceHash: '0x' + '00'.repeat(32), evidencePath: '/evidence/x.json', results: [], references: [], auditEvidencePaths: [], referenceEvidence: [],
    readings: Object.fromEntries(Object.entries(input.readings ?? {}).map(([agentId, readings]) => [
      resultTimeKey(BigInt(agentId), SERVICE_HASH), { readings, questions: 'SAME', confirming: null, billing: { diffFindings: [], findings: [] } },
    ])) as PreparedModelAudit['readings'],
  }
}

const reading = (check: CheckReading['check'], outcome: CheckReading['outcome']): CheckReading => ({ check, subject: 'billing', outcome })
/** The contract's defaults: 10%, 50%, 50%, observe-only, 50%, 50%. */
const DEFAULT = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, cut(5_000), cut(5_000)]

test('a faulted seller that prices above the audit cap but under 1.2x cannot clear its fault by being skipped', async () => {
  // The audit skipped the seller (priced above its cap), and the price check passes (under 1.2x): nothing may go out,
  // since a bare UNDETERMINED or CLEAN would replace the live FAULT with no billing test behind it.
  for (const excessive of [OBSERVE, cut(1_000), cut(10_000)]) {
    const suite = fakeSuite({ checks: [cut(1_000), cut(5_000), cut(5_000), OBSERVE, excessive], live: { '7': BILLING_VERDICT.FAULT } })
    const prepared = await prepareBilling({ suite, self: SELF, audit: audit({ records: [record('7', 'pass')] }) })
    assert.equal(prepared.audit, null)
    assert.deepEqual(prepared.results, [])
    assert.match(prepared.dropped[0]!.reason, /not audited, and its excessive-price check is pass/)
  }
})

test('an unaudited seller gets a row only for a counted excessive-price flag', async () => {
  const records = [record('7', 'flag'), record('8', 'not-applicable'), record('9', 'inconclusive')]
  const fault = await prepareBilling({ suite: fakeSuite({ checks: DEFAULT }), self: SELF, audit: audit({ records }) })
  assert.deepEqual(fault.results, [{ agentId: 7n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.FAULT, faultFlags: PRICE_BIT }])
  assert.equal(fault.dropped.length, 2)
  // A disabled bit 4 sends nothing at all.
  const disabled = await prepareBilling({ suite: fakeSuite({ checks: [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OFF] }), self: SELF, audit: audit({ records }) })
  assert.equal(disabled.audit, null)
  // An observe-only bit 4 is an observation, which never goes out over a live FAULT.
  const observe = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE]
  const clean = await prepareBilling({ suite: fakeSuite({ checks: observe }), self: SELF, audit: audit({ records: [record('7', 'flag')] }) })
  assert.deepEqual(clean.results, [{ agentId: 7n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.UNDETERMINED, faultFlags: PRICE_BIT }])
  const faulted = await prepareBilling({ suite: fakeSuite({ checks: observe, live: { '7': BILLING_VERDICT.FAULT } }), self: SELF, audit: audit({ records: [record('7', 'flag')] }) })
  assert.equal(faulted.audit, null)
  assert.match(faulted.dropped[0]!.reason, /live billing FAULT/)
})

test('an observe-only price row never replaces a live CLEAN or a live FAULT', async () => {
  const observe = [cut(1_000), cut(5_000), cut(5_000), OBSERVE, OBSERVE]
  const noTests = [{ ...reading('billing', 'flag'), inactive: 'not on this network' } as unknown as CheckReading]
  for (const [live, name] of [[BILLING_VERDICT.CLEAN, 'CLEAN'], [BILLING_VERDICT.FAULT, 'FAULT']] as const) {
    const suite = fakeSuite({ checks: observe, live: { '7': live, '8': live } })
    // Seller 7 was not audited; seller 8 was, but no billing test ran: each row would be an observation alone.
    const prepared = await prepareBilling({
      suite, self: SELF, audit: audit({ rows: ['8'], records: [record('7', 'flag'), record('8', 'flag')], readings: { '8': noTests } }),
    })
    assert.equal(prepared.audit, null, name)
    assert.deepEqual(prepared.results, [])
    assert.deepEqual(prepared.dropped.map((drop) => [drop.agentId, drop.reason]), [
      [8n, `an observation alone is not sent over the seller's live billing ${name}`],
      [7n, `an observation alone is not sent over the seller's live billing ${name}`],
    ])
  }
  // A counted bit 4 (with a penalty) is a FAULT, not an observation: it still goes out over a live CLEAN.
  const counted = await prepareBilling({ suite: fakeSuite({ checks: DEFAULT, live: { '7': BILLING_VERDICT.CLEAN } }), self: SELF, audit: audit({ records: [record('7', 'flag')] }) })
  assert.deepEqual(counted.results.map((result) => result.verdict), [BILLING_VERDICT.FAULT])
})

test('billing rows are cut at the contract\'s limit after the price flags join: 256 audited + 1 flag, and 257 flags alone', async () => {
  assert.equal(BILLING_MAX_RESULTS, 256)
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, index) => String(from + index))
  const suite = fakeSuite({ checks: DEFAULT })
  const checkChunks = (chunks: ReturnType<typeof splitBillingAudit>, total: number) => {
    assert.deepEqual(chunks.map((chunk) => chunk.results.length), [256, total - 256])
    assert.deepEqual(chunks.map((chunk) => chunk.audit.results.length), [256, total - 256])
    // Every chunk is its own audit: key, evidence and evidence hash.
    assert.equal(new Set(chunks.map((chunk) => chunk.audit.key)).size, 2)
    assert.equal(new Set(chunks.map((chunk) => chunk.audit.evidencePath)).size, 2)
    assert.equal(new Set(chunks.map((chunk) => chunk.audit.evidenceHash)).size, 2)
    assert.deepEqual(chunks.map((chunk) => chunk.audit.evidence.billingChunk), [{ chunk: 1, chunkCount: 2 }, { chunk: 2, chunkCount: 2 }])
    // Sorted across the chunks, each row once.
    const all = chunks.flatMap((chunk) => chunk.results.map((result) => result.agentId))
    assert.equal(new Set(all).size, total)
    assert.deepEqual(all, [...all].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  }

  // A full part of 256 audited sellers, and one price flag on a seller no part audited.
  const audited = ids(1_000, 256)
  const full = await prepareBilling({
    suite, self: SELF,
    audit: audit({ rows: audited, records: [record('5000', 'flag')], readings: Object.fromEntries(audited.map((id) => [id, [reading('billing', 'pass')]])) }),
  })
  assert.equal(full.results.length, 257)
  checkChunks(splitBillingAudit(full.audit!, full.results), 257)

  // 257 price flags with no audited seller at all.
  const standalone = excessivePriceOnlyAudit({ evidenceDir: '/evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL, records: ids(1, 257).map((id) => record(id, 'flag')) })!
  const flags = await prepareBilling({ suite, self: SELF, audit: standalone })
  assert.equal(flags.results.length, 257)
  checkChunks(splitBillingAudit(flags.audit!, flags.results), 257)

  // An audit that fits is left as it is.
  const one = await prepareBilling({ suite, self: SELF, audit: audit({ records: [record('7', 'flag')] }) })
  const [same] = splitBillingAudit(one.audit!, one.results)
  assert.equal(same!.audit, one.audit)
})

test('a FAULT from the price flag alone skips the same-check; a held test FAULT still sends the price flag', async () => {
  const passed = [reading('billing', 'pass'), reading('input-overhead', 'pass')]
  const flagged = [reading('billing', 'pass'), reading('input-overhead', 'flag')]
  const asked: bigint[][] = []
  const prepared = await prepareBilling({
    suite: fakeSuite({ checks: DEFAULT }), self: SELF,
    audit: audit({ rows: ['7', '8'], records: [record('7', 'flag'), record('8', 'flag')], readings: { '7': passed, '8': flagged } }),
    // The same-check holds every test flag: the first auditor's evidence is not readable yet.
    sameCheck: async (_model, candidates) => {
      asked.push(candidates.map((candidate) => candidate.agentId))
      return candidates.map(() => ({ kind: 'hold', reason: 'the first report is too fresh' }) as never)
    },
  })
  // Seller 7's FAULT is bit 4 alone: public data, so the same-check is not asked about it.
  assert.deepEqual(asked, [[8n]])
  const byAgent = new Map(prepared.results.map((result) => [result.agentId, result]))
  assert.deepEqual(byAgent.get(7n), { agentId: 7n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.FAULT, faultFlags: PRICE_BIT })
  // Seller 8's test flag is held; its price flag goes out alone.
  assert.deepEqual(byAgent.get(8n), { agentId: 8n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.FAULT, faultFlags: PRICE_BIT })
})

test('inactive readings never count as billing tests', async () => {
  const inactive = [{ ...reading('billing', 'flag'), inactive: 'not on this network' } as unknown as CheckReading]
  const prepared = await prepareBilling({ suite: fakeSuite({ checks: DEFAULT }), self: SELF, audit: audit({ rows: ['7'], readings: { '7': inactive } }) })
  assert.equal(prepared.audit, null)
  assert.match(prepared.dropped[0]!.reason, /no billing test ran/)
})

test('a price flag goes with the part that audited the seller, or only the first part when none did', () => {
  const parts = [audit({ rows: ['7'], part: 1 }), audit({ rows: ['8'], part: 2 })]
  const records = [record('8', 'flag'), record('9', 'flag'), record('7', 'pass'), record('10', 'pass')]
  const [first, second] = attachExcessivePrice(parts, records)
  assert.deepEqual(first!.evidence.excessivePrice!.map((entry) => entry.agentId), ['7', '9'])
  assert.deepEqual(second!.evidence.excessivePrice!.map((entry) => entry.agentId), ['8'])
  // A part with nothing attached keeps its evidence hash: the one KBF V2 names.
  const untouched = attachExcessivePrice([audit({ rows: ['7'] })], [record('7', 'inconclusive')])
  assert.equal(untouched[0]!.evidenceHash, '0x' + '00'.repeat(32))
  assert.equal(untouched[0]!.evidencePath, '/evidence/x.json', 'and its file')
})

test('evidence that hashes differently gets its own file beside the original, with the same name every time', () => {
  const original = { ...audit({ rows: ['7'] }), evidencePath: '/evidence/x.evidence.json' }
  const withPrices = () => attachExcessivePrice([original], [record('7', 'pass')])[0]!
  const priced = withPrices()
  assert.equal(priced.evidencePath, `/evidence/x.excessive-price-${priced.evidenceHash.slice(2, 10)}.evidence.json`)
  assert.equal(withPrices().evidencePath, priced.evidencePath)
  assert.equal(original.evidencePath, '/evidence/x.evidence.json', 'the audit KBF V2 sends keeps its file')
  // The same evidence again keeps its path; other evidence never shares one.
  assert.equal(withEvidenceVariant(priced, { ...priced.evidence }, 'confirmations').evidencePath, priced.evidencePath)
  assert.notEqual(attachExcessivePrice([original], [record('7', 'flag')])[0]!.evidencePath, priced.evidencePath)
})

test('a top-used model none of whose sellers was audited still reports its flags', () => {
  const standalone = excessivePriceOnlyAudit({
    evidenceDir: '/evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL, records: [record('7', 'flag'), record('8', 'pass')],
  })!
  assert.deepEqual(standalone.evidence.results, [])
  assert.deepEqual(standalone.evidence.excessivePrice!.map((entry) => entry.agentId), ['7'])
  assert.equal(standalone.expectedEpoch, 12n)
  assert.equal(excessivePriceOnlyAudit({ evidenceDir: '/evidence', runId: 'run', epoch: '12', auditor: SELF, model: MODEL, records: [record('8', 'pass')] }), null)
})

test('a pending price-only billing report never suppresses an independent probe-based billing fault', async () => {
  const OTHER = getAddress('0x' + '5'.repeat(40))
  const INPUT_BIT = billingFlag(BILLING_CHECK.INPUT_OVERBILL)
  const CLAIM_BIT = billingFlag(BILLING_CHECK.CLAIM_OVERCHARGE)
  const TX = '0x' + 'cc'.repeat(32)
  const CID = 'bafypriceonlytest'

  // Auditor OTHER published a standalone excessive-price-only audit (evidence.results = [], evidence.excessivePrice = [flag]).
  const standalone = excessivePriceOnlyAudit({
    evidenceDir: '/evidence', runId: 'other-run', epoch: '12', auditor: OTHER, model: MODEL, records: [record('7', 'flag')],
  })!
  const priceOnlyEvent: ServiceBillingAuditedEvent = {
    agentId: 7n, serviceHash: SERVICE_HASH, auditor: OTHER, modelHash: modelHash(MODEL),
    verdict: BILLING_VERDICT.FAULT, faultFlags: PRICE_BIT, round: 0n,
    reports: 1, required: 2, blockNumber: 50, logIndex: 1, transactionHash: TX,
  }
  // Auditor SELF independently probed seller 7 and found a probe-based billing fault (input-overhead -> bit 0).
  const probeFaultAudit = audit({
    rows: ['7'],
    readings: { '7': [reading('billing', 'pass'), reading('input-overhead', 'flag')] },
  })

  // 1. Through `probeBillingEvents` (the submit-v2 fast path): price-only FAULTs are downgraded from DIFF to
  // UNDETERMINED so `sameCheckFilter` does not even need IPFS and never blocks the probe-based billing fault.
  let fetchedIpfs = false
  const failingIpfsReader: PublishedFlagReader = {
    modelAudits: async () => [],
    fetchText: async () => { fetchedIpfs = true; throw new Error('should not be fetched for price-only event') },
    reportRound: async () => 0,
    blockTimestamp: async () => 100,
  }
  const viaProbeFilter = await prepareBilling({
    suite: fakeSuite({ checks: DEFAULT }),
    self: SELF,
    audit: probeFaultAudit,
    sameCheck: sameCheckFilter({
      events: probeBillingEvents([billingReportEvent(priceOnlyEvent, CLAIM_BIT)]),
      auditor: SELF,
      reader: failingIpfsReader,
      allowPriceOnly: true,
    }),
  })
  assert.equal(fetchedIpfs, false, 'price-only on-chain event does not trigger IPFS fetch')
  assert.deepEqual(viaProbeFilter.results, [{
    agentId: 7n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.FAULT, faultFlags: INPUT_BIT,
  }])
  assert.deepEqual(viaProbeFilter.dropped, [])

  // Also check superseding: an earlier probe fault replaced by a later price-only fault by the same auditor does not linger.
  const superseded = probeBillingEvents([
    { ...priceOnlyEvent, faultFlags: INPUT_BIT, blockNumber: 49, logIndex: 1 },
    { ...priceOnlyEvent, faultFlags: PRICE_BIT | CLAIM_BIT, blockNumber: 50, logIndex: 2 },
  ].map((event) => billingReportEvent(event, CLAIM_BIT)))
  assert.deepEqual(superseded.map((e) => e.verdict), [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.UNDETERMINED])

  // 2. Directly through `same-check.ts` evidence reader (`allowPriceOnly: true`) with raw ServiceAuditedEvent:
  // reading the published `excessivePriceOnlyAudit` (results: [], excessivePrice: [flag]) succeeds without throwing
  // and does not hold or drop the independent probe-based billing fault.
  const publishedFiles = new Map<string, string>([
    ['publication.json', JSON.stringify({ kind: 'antseed-verifier-ipfs-publication', evidencePath: 'evidence.json' })],
    ['evidence.json', canonicalJsonStringify(standalone.evidence)],
  ])
  const publishedReader: PublishedFlagReader = {
    modelAudits: async () => [{
      modelHash: modelHash(MODEL), auditor: OTHER, epoch: 12n,
      evidenceHash: standalone.evidenceHash, evidenceUri: `ipfs://${CID}`,
      resultCount: 1, blockNumber: 50, logIndex: 2, transactionHash: TX,
    }],
    fetchText: async (cidPath) => {
      const text = publishedFiles.get(cidPath.slice(`${CID}/`.length))
      if (text === undefined) throw new Error(`missing ${cidPath}`)
      return text
    },
    reportRound: async () => 0,
    blockTimestamp: async () => 50,
  }
  const viaEvidenceReader = await prepareBilling({
    suite: fakeSuite({ checks: DEFAULT }),
    self: SELF,
    audit: probeFaultAudit,
    sameCheck: sameCheckFilter({
      events: [asServiceAudited(priceOnlyEvent)],
      auditor: SELF,
      reader: publishedReader,
      allowPriceOnly: true,
    }),
  })
  assert.deepEqual(viaEvidenceReader.results, [{
    agentId: 7n, serviceHash: SERVICE_HASH, verdict: BILLING_VERDICT.FAULT, faultFlags: INPUT_BIT,
  }])
  assert.deepEqual(viaEvidenceReader.dropped, [])

  // The default (`allowPriceOnly` unset) still holds if evidence has no DIFF entry in `results`.
  const legacyHeld = await prepareBilling({
    suite: fakeSuite({ checks: DEFAULT }),
    self: SELF,
    audit: probeFaultAudit,
    sameCheck: sameCheckFilter({
      events: [asServiceAudited(priceOnlyEvent)],
      auditor: SELF,
      reader: publishedReader,
    }),
  })
  assert.equal(legacyHeld.audit, null)
  assert.match(legacyHeld.dropped[0]!.reason, /has no result for agent 7/)
})
