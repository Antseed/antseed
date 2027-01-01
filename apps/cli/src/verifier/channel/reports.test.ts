import assert from 'node:assert/strict'
import test from 'node:test'
import { INTEGRITY_CHECK, INTEGRITY_VERDICT, VERIFIER_VERDICT, integrityFlag, modelHash, serviceHash, type ModelAuditedEvent } from '@antseed/node/payments'
import { readModuleReports } from '../module-reports.js'
import type { ReportEvent } from '../pending-confirmations.js'
import { billingCheckFlags, modelCheckFlag, raisedBillingFlags } from '../publish/projection.js'
import type { V2ReportSource } from '../run-chain.js'
import { firstFlagReader, createPublishedFlagReader } from '../same-check.js'
import { auditsToSend, isThirdOpinion, mayAuditorSend, needsChannel, withoutUnsentDiffs } from './bundle.js'
import { ANSWER_SECONDS, LAPSE_SECONDS, hasLapsed, isChannelReport, openAudits, withChannelReports, type ChannelReports, type SignedServiceAudit } from './reports.js'
import { randomHash } from './state.test-support.js'

const MODEL = 'kimi-k3'
const EPOCH = 7
const START = 1_000_000
const NOW = START + 200_000
const END = START + 604_800
const [A, B, C] = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002', '0x3000000000000000000000000000000000000003'] as const
const QUESTIONS = 1

const audit = (auditor: string, finishedAt: number, verdict: number = VERIFIER_VERDICT.DIFF, agentId = '1', checks = verdict === VERIFIER_VERDICT.DIFF ? QUESTIONS : 0): SignedServiceAudit<'kbf'> => ({
  kind: 'kbf', auditor, epoch: EPOCH, modelHash: modelHash(MODEL), evidenceHash: randomHash(), finishedAt, signature: `0x${'11'.repeat(65)}`,
  serviceResults: [{ agentId, serviceHash: serviceHash(MODEL), verdict, checks, ...(checks === QUESTIONS ? { raised: { kbf: checks } } : {}) }],
})

/** The chain with these audits on it, each in the block of its time: block n is `START + n`. */
function chain(sent: ReadonlyArray<{ audit: SignedServiceAudit<'kbf'>; at: number }> = []): V2ReportSource {
  const services = sent.flatMap(({ audit: { auditor, modelHash: model, evidenceHash, serviceResults }, at }) => serviceResults.map((row, logIndex): ReportEvent => ({
    agentId: BigInt(row.agentId), serviceHash: row.serviceHash, modelHash: model, auditor, reporter: auditor, verdict: row.verdict as ReportEvent['verdict'],
    checkFlags: row.checks, round: 0, reports: 1, required: row.verdict === VERIFIER_VERDICT.DIFF ? 2 : 1, blockNumber: at - START, logIndex, transactionHash: evidenceHash,
  })))
  const models = sent.map(({ audit: { auditor, modelHash: model, evidenceHash }, at }): ModelAuditedEvent => ({
    modelHash: model, auditor, epoch: BigInt(EPOCH), evidenceHash, evidenceUri: 'ipfs://bafy', resultCount: 1, blockNumber: at - START, logIndex: 9, transactionHash: evidenceHash,
  }))
  return {
    label: 'KBF V2', contractAddress: A, deploymentBlock: 0,
    provider: { getBlock: async (block) => ({ timestamp: START + Number(block) }), getNetwork: async () => ({ chainId: 1n }) },
    firstBlockAtOrAfter: async () => 0,
    queryServiceAudits: async () => services,
    queryModelAudits: async (filter, from = 0) => models.filter((event) => event.blockNumber >= from && (!filter.auditor || filter.auditor === event.auditor)),
    reportRound: async () => 0,
    serviceStatusByHash: async () => ({ verdict: VERIFIER_VERDICT.NONE, epoch: 0n, flags: 0, modelHash: '' }),
    recordedStatus: async () => ({ verdict: VERIFIER_VERDICT.NONE, epoch: 0n, flags: 0, modelHash: '', updatedAt: 0 }),
    requiredDiffReports: async () => 2,
    confirmationRoster: async () => ({ auditors: [A, B, C], payoutByAuditor: new Map() }),
    payoutOf: async (auditor) => auditor,
    agentOperators: async () => new Map(),
    revokedAuditors: async () => new Set(),
    checkFlags: modelCheckFlag, raisedFlags: modelCheckFlag,
  } as V2ReportSource
}

const channel = (overrides: Partial<ChannelReports> = {}): ChannelReports => {
  const audits = overrides.audits ?? []
  return {
    now: NOW, audits, answers: [], turns: [], sharedAt: Object.fromEntries(audits.map((entry) => [entry.evidenceHash, entry.finishedAt])),
    lastPostAt: new Map([[A, NOW], [B, NOW], [C, NOW]]), ...overrides,
  }
}
const answer = (auditor: string, answeredAt: number): ChannelReports['answers'][number] => ({
  kind: 'kbf', auditor, to: A, modelHash: modelHash(MODEL), agentId: '1', serviceHash: serviceHash(MODEL), verdict: VERIFIER_VERDICT.UNDETERMINED, checks: 0, answeredAt,
})
const withChannel = (source: V2ReportSource, reports: ChannelReports) => (
  withChannelReports(source, reports, { epoch: BigInt(EPOCH), startedAt: START, endsAt: END })
)
const read = (source: V2ReportSource, now = NOW) => readModuleReports(source, { epoch: EPOCH, epochStartedAt: START, now, auditor: B, auditedModels: [MODEL] })
const confirmer = async (source: V2ReportSource, now = NOW) => (await read(source, now)).pending[0]?.confirmer ?? null

test('a DIFF only the channel has waits for a confirmer as one on-chain does, and names its checks itself', async () => {
  const shared = audit(A, NOW - 7_200)
  const source = withChannel(chain(), channel({ audits: [shared] }))
  const inChannel = await read(source)
  const onChain = await read(chain([{ audit: shared, at: shared.finishedAt }]))
  assert.equal(inChannel.pending.length, 1)
  assert.deepEqual(inChannel.pending, onChain.pending)

  const event = inChannel.events[0]!
  assert.ok(isChannelReport(event))
  const flag = await firstFlagReader(createPublishedFlagReader(source, async () => { throw new Error('nothing is published yet') }))(event, 1n, serviceHash(MODEL))
  assert.deepEqual([flag.auditor, flag.evidenceHash, flag.reportedAt, flag.checks, flag.evidenceUri], [A, shared.evidenceHash, shared.finishedAt, ['kbf'], undefined])
})

test('an audit that has landed on-chain counts once, from when it was shared', async () => {
  const shared = audit(A, NOW - 80_000)
  const { events, reports } = await read(withChannel(chain([{ audit: shared, at: NOW - 100 }]), channel({ audits: [shared] })))
  assert.equal(events.length, 1)
  assert.equal(events[0]!.reportedAt, shared.finishedAt)
  // The confirmer's turn did not start again with the block.
  const turns = [...reports.values()][0]!
  assert.deepEqual([...turns.sharedAt!.values()], [shared.finishedAt])
  // Also once the channel no longer lists it, and while the channel is down.
  const later = await read(withChannel(chain([{ audit: shared, at: NOW - 100 }]), channel({ sharedAt: { [shared.evidenceHash]: shared.finishedAt }, lastPostAt: new Map() })))
  assert.equal(later.events[0]!.reportedAt, shared.finishedAt)
})

test('an older signed audit is not open any more after a newer report of its auditor on the same seller', async () => {
  const old = audit(A, NOW - 5_000)
  const otherSeller = audit(A, NOW - 5_000, VERIFIER_VERDICT.DIFF, '2')
  const source = chain([{ audit: audit(A, NOW - 100, VERIFIER_VERDICT.SAME), at: NOW - 100 }])
  assert.deepEqual(await openAudits(source, [old, otherSeller], 0), [otherSeller])
  const before = chain([{ audit: audit(A, NOW - 9_000, VERIFIER_VERDICT.SAME), at: NOW - 9_000 }])
  assert.deepEqual(await openAudits(before, [old], 0), [old])
})

test('the confirmer is an auditor in reach: an undecided or silent one is passed over', async () => {
  const shared = audit(A, NOW - 7_200)
  const first = await confirmer(withChannel(chain(), channel({ audits: [shared] })))
  assert.ok(first === B || first === C)
  const other = first === B ? C : B
  assert.equal(await confirmer(withChannel(chain(), channel({ audits: [shared], answers: [answer(first, NOW - 60)] }))), other, 'undecided')
  const silent = new Map([[A, NOW], [first, NOW - 3_600], [other, NOW]])
  assert.equal(await confirmer(withChannel(chain(), channel({ audits: [shared], lastPostAt: silent }))), other, 'an hour without a post')
  const unknown = new Map([[A, NOW], [other, NOW]])
  assert.equal(await confirmer(withChannel(chain(), channel({ audits: [shared], lastPostAt: unknown }))), other, 'never posted, so it cannot know')
  // On-chain everybody can see the DIFF, so one without the channel is asked as before.
  const onChain = chain([{ audit: shared, at: shared.finishedAt }])
  assert.equal(await confirmer(withChannel(onChain, channel({ lastPostAt: unknown }))), first)
})

test('a confirmer that took a report on keeps it when the one it stands in for comes back, for its whole window', async () => {
  const shared = audit(A, NOW - 7_200)
  const row = { modelHash: modelHash(MODEL), agentId: '1', serviceHash: serviceHash(MODEL) }
  const turn = (auditor: string, since: number) => ({ kind: 'kbf' as const, ...row, auditor, since })
  const asked = async (overrides: Partial<ChannelReports>, now = NOW) => confirmer(withChannel(chain(), channel({ audits: [shared], ...overrides })), now)
  const first = (await asked({}))!
  const other = first === B ? C : B
  const turns = [turn(first, NOW - 7_000), turn(other, NOW - 3_000)]
  assert.equal(await asked({ turns }), other, 'the last one to take it on')
  assert.equal(await asked({ turns, lastPostAt: new Map([[A, NOW], [first, NOW], [other, NOW - 3_600]]) }), first, 'unless it went offline')
  assert.equal(await asked({ turns, answers: [answer(other, NOW)] }), first, 'or stayed undecided')
  assert.equal(await asked({ turns: [turn(other, NOW - 12 * 3_600)] }), first, 'or its time is up')
  assert.equal(await asked({ turns: [{ ...turn(other, NOW), agentId: '2' }] }), first, 'another seller\'s turn')
  // Counted from the report it would be this one's turn again.
  assert.equal(await asked({ turns: [turn(first, NOW - 12 * 3_600)] }), other, 'once its time is up the next one is asked')
  assert.equal(await asked({ turns: [turn(first, NOW - 24 * 3_600)] }), first, 'and it again when that one takes nothing on')
  assert.equal(await asked({ turns: [turn(first, NOW - 12 * 3_600)], answers: [answer(other, NOW)] }), first, 'or when nobody else is left')
})

test('an overdue audit that nobody could send counts for two more hours, then the next auditor is asked', async () => {
  const lost = audit(A, NOW - 100_000)
  const alone = chain([{ audit: audit(B, NOW - 90_000), at: NOW - 13_000 }])
  const offline = new Map([[A, NOW - 90_000], [B, NOW], [C, NOW]])
  const lapsesAt = lost.finishedAt + ANSWER_SECONDS + LAPSE_SECONDS
  const at = async (now: number) => confirmer(withChannel(alone, channel({ now, audits: [lost], lastPostAt: offline })))
  assert.equal(await at(lapsesAt - 1), null)
  assert.equal(await at(lapsesAt), C)
  assert.deepEqual(await withChannel(alone, channel({ now: lapsesAt, audits: [lost] })).queryModelAudits({ auditor: A }), [])
})

test('what two auditors settled before an audit was shared makes it a third opinion', async () => {
  const third = async (last: SignedServiceAudit<'kbf'>, before: SignedServiceAudit<'kbf'>[], source = chain()) => (
    isThirdOpinion(last, await read(withChannel(source, channel({ audits: [last, ...before] }))))
  )
  const [first, second] = [audit(A, NOW - 7_200), audit(C, NOW - 600)]
  const same = audit(B, NOW - 60, VERIFIER_VERDICT.SAME)
  assert.equal(await third(same, [first]), false, 'the answer to the DIFF')
  assert.equal(await third(same, [first, second]), true, 'it would clear the DIFF that the two confirm')
  assert.equal(await third(second, [first, audit(B, NOW - 700, VERIFIER_VERDICT.SAME)]), true, 'the two disagree')
  assert.equal(await third(first, [second, same]), false, 'they came later')
  assert.equal(await third(audit(B, NOW - 7_300, VERIFIER_VERDICT.SAME), [], chain([{ audit: first, at: NOW - 50 }, { audit: second, at: NOW - 50 }])), true, 'on-chain it is settled for good')
  assert.equal(await third(same, [first, audit(C, NOW - 600, VERIFIER_VERDICT.DIFF, '1', 2)]), false, 'two checks, each waiting for a second auditor')
  assert.equal(await third(audit(B, NOW - 60, VERIFIER_VERDICT.SAME, '2'), [first, second]), false, 'another seller')
  assert.equal(await third(audit(A, NOW - 60, VERIFIER_VERDICT.SAME), [first, second]), false, 'its own report is not another opinion')
})

test('audits that lapsed settle nothing and answer nothing', async () => {
  const lapsed = [audit(A, NOW - 100_000), audit(C, NOW - 99_000)]
  for (const verdict of [VERIFIER_VERDICT.SAME, VERIFIER_VERDICT.DIFF]) {
    const later = audit(B, NOW - 60, verdict)
    const reports = await read(withChannel(chain(), channel({ audits: [...lapsed, later] })))
    assert.deepEqual(reports.events.map(({ auditor }) => auditor), [B])
    assert.equal(isThirdOpinion(later, reports), false)
    assert.equal(auditsToSend([later], { kbf: reports }, NOW, END).length, verdict === VERIFIER_VERDICT.SAME ? 1 : 0, 'a DIFF waits for an answer')
  }
})

const [INPUT, CACHE, TOKENIZER] = [INTEGRITY_CHECK.INPUT_OVERBILL, INTEGRITY_CHECK.IMPOSSIBLE_CACHE, INTEGRITY_CHECK.TOKENIZER].map(integrityFlag) as [number, number, number]
const billingAudit = (
  auditor: string, finishedAt: number, faultFlags: number, verdict: number = INTEGRITY_VERDICT.FAULT, raised: Record<string, number> = { billing: faultFlags }, agentId = '1',
): SignedServiceAudit<'billing'> => {
  const { serviceResults: [row], ...rest } = audit(auditor, finishedAt, verdict, agentId)
  return { ...rest, kind: 'billing', serviceResults: [{ agentId, serviceHash: row!.serviceHash, verdict, faultFlags, raised }] }
}
/** The billing audits without any report, and the check bits the owner has switched on and made observe-only. */
const billingChain = (checks = { enabled: INPUT | CACHE | TOKENIZER, observe: INPUT }): V2ReportSource => ({
  ...chain(), label: 'billing', checkFlags: billingCheckFlags, raisedFlags: raisedBillingFlags,
  checkMasks: async () => ({ ...checks, requiredByCheck: [2, 2, 2, 2, 1].map((required, bit) => ((checks.observe & (1 << bit)) !== 0 ? 1 : required)) }),
})

test('a billing FAULT in the channel is a report on the billing audits alone, and only its own check answers it', async () => {
  const first = billingAudit(A, NOW - 7_200, CACHE | INPUT)
  const [diff, undecided] = [audit(C, NOW - 60), { ...answer(B, NOW - 60), kind: 'billing' as const, checks: INPUT }]
  const shared = channel({ audits: [first, diff], answers: [undecided], turns: [{ ...undecided, since: NOW - 60 }] })

  const { events, pending } = await read(withChannel(billingChain(), shared))
  assert.deepEqual(events.map(({ auditor, checkFlags, observedFlags }) => [auditor, checkFlags, observedFlags]), [[A, CACHE, INPUT], [B, 0, INPUT]])
  assert.deepEqual([pending[0]?.waitingChecks, pending[0]?.confirmer], [CACHE, C], 'nobody is asked about an observe-only bit')
  const kbf = withChannel(chain(), shared)
  assert.deepEqual([(await read(kbf)).events.map(({ auditor }) => auditor), kbf.turns], [[C], []])

  const flag = await firstFlagReader(createPublishedFlagReader(withChannel(billingChain(), shared), async () => ''))(events[0]!, 1n, serviceHash(MODEL))
  assert.deepEqual([flag.checks, flag.checkFlags], [['billing'], CACHE])

  // The tests that flagged, not all that could have, and of those the ones behind the bits that wait.
  const testsNamed = async (raised: Record<string, number>) => {
    const source = withChannel(billingChain({ enabled: INPUT | CACHE, observe: 0 }), channel({ audits: [billingAudit(A, NOW - 7_200, CACHE | INPUT, INTEGRITY_VERDICT.FAULT, raised)] }))
    const [event] = (await read(source)).events
    return (await firstFlagReader(createPublishedFlagReader(source, async () => ''))({ ...event!, checkFlags: INPUT }, 1n, serviceHash(MODEL))).checks
  }
  assert.deepEqual(await testsNamed({ billing: CACHE | INPUT }), ['billing'])
  assert.deepEqual(await testsNamed({ billing: CACHE, 'input-overhead': INPUT }), ['input-overhead'])
  await assert.rejects(testsNamed({}), /does not say which tests flagged/)

  const ready = async (audits: SignedServiceAudit<'billing'>[]) => (
    auditsToSend(audits, { billing: await read(withChannel(billingChain(), channel({ audits }))) }, NOW, END).map((bundle) => bundle.audits)
  )
  assert.deepEqual(await ready([first, billingAudit(B, NOW - 60, TOKENIZER | INPUT)]), [], 'an observe-only bit in common confirms nothing')
  for (const second of [billingAudit(B, NOW - 60, CACHE | TOKENIZER), billingAudit(B, NOW - 60, INPUT, INTEGRITY_VERDICT.CLEAN)]) {
    assert.deepEqual(await ready([first, second]), [[first, second]])
  }
})

test('nobody is asked to confirm a tokenizer FAULT, and it waits only for what its evidence shows', async () => {
  const [alone, beside] = [billingAudit(A, NOW - 60, TOKENIZER, undefined, { tokens: TOKENIZER }), billingAudit(A, NOW - 60, TOKENIZER | CACHE)]
  const { events, pending, reports } = await read(withChannel(billingChain(), channel({ audits: [alone] })))
  assert.deepEqual(events.map((event) => [event.reports, event.required]), [[1, 1]])
  assert.deepEqual(pending, [])
  // An observe-only finding beside it needs nobody either (`v2BillingSource`).
  const observed = billingAudit(A, NOW - 60, TOKENIZER | INPUT)
  assert.deepEqual(auditsToSend([observed], { billing: await read(withChannel(billingChain(), channel({ audits: [observed] }))) }, NOW, END).map((bundle) => bundle.audits), [[observed]])
  const diff = audit(A, NOW - 60)
  const kbf = await read(withChannel(chain(), channel({ audits: [diff] })))
  assert.deepEqual(auditsToSend([alone], { billing: { reports, pending } }, NOW, END).map((bundle) => bundle.audits), [[alone]])
  assert.deepEqual(auditsToSend([alone, diff], { kbf, billing: { reports, pending } }, NOW, END), [], 'the same audit found a DIFF, which waits')

  // The other check of a report still waits by itself, against its own number.
  const both = await read(withChannel(billingChain(), channel({ audits: [beside] })))
  assert.deepEqual([both.pending[0]?.waitingChecks, both.pending[0]?.waiting], [CACHE, [{ verdict: 'DIFF', reports: 1, required: 2 }]])
  assert.deepEqual(auditsToSend([beside], { billing: both }, NOW, END), [], 'so the audit with both waits')

  // Two others had settled the seller: a third opinion is dropped, but never a tokenizer FAULT.
  const settled = [billingAudit(A, NOW - 9_000, CACHE), billingAudit(B, NOW - 5_000, CACHE)]
  for (const [late, isThird] of [[billingAudit(C, NOW - 60, CACHE), true], [billingAudit(C, NOW - 60, TOKENIZER), false], [billingAudit(C, NOW - 60, TOKENIZER | INPUT), false]] as const) {
    assert.equal(isThirdOpinion(late, await read(withChannel(billingChain(), channel({ audits: [...settled, late] })))), isThird)
  }
})

test('a model waits for the answers on both contracts, and once it is overdue what waits for nothing goes with it', async () => {
  const [diff, fault] = [audit(A, NOW - 9_000), billingAudit(A, NOW - 8_000, CACHE)]
  const ready = async (answers: SignedServiceAudit[], now = NOW) => {
    const shared = channel({ now, audits: [diff, fault, ...answers] })
    const [kbf, billing] = await Promise.all([chain(), billingChain()].map(async (source) => read(withChannel(source, shared), now)))
    return auditsToSend(shared.audits, { kbf, billing }, now, END).map((bundle) => bundle.audits)
  }
  const [sameDiff, clean] = [audit(B, NOW - 60), billingAudit(C, NOW - 30, 0, INTEGRITY_VERDICT.CLEAN)]
  assert.deepEqual(await ready([sameDiff]), [], 'its evidence would show the FAULT')
  assert.deepEqual(await ready([clean]), [])
  assert.deepEqual(await ready([sameDiff, clean]), [[diff, fault, sameDiff, clean]])
  assert.deepEqual(await ready([sameDiff], diff.finishedAt + ANSWER_SECONDS), [[diff, sameDiff]])
})

test('an audit that waits for nothing itself waits with its auditor\'s audit of the same seller on the other contract', async () => {
  const older = audit(A, NOW - ANSWER_SECONDS)
  const ready = async (rest: SignedServiceAudit[], now = NOW) => {
    const shared = channel({ now, audits: [older, ...rest] })
    const [kbf, billing] = await Promise.all([chain(), billingChain()].map(async (source) => read(withChannel(source, shared), now)))
    return auditsToSend(shared.audits, { kbf, billing }, now, END).map((bundle) => bundle.audits)
  }
  const [same, fault] = [audit(A, NOW - 3_600, VERIFIER_VERDICT.SAME, '2'), billingAudit(A, NOW - 3_600, CACHE, INTEGRITY_VERDICT.FAULT, undefined, '2')]
  assert.deepEqual(await ready([same, fault]), [[older]], 'the evidence of the SAME shows the FAULT')
  const [clean, diff] = [billingAudit(A, NOW - 3_600, 0, INTEGRITY_VERDICT.CLEAN, {}, '2'), audit(A, NOW - 3_600, VERIFIER_VERDICT.DIFF, '2')]
  assert.deepEqual(await ready([clean, diff]), [[older]], 'and that of the CLEAN the DIFF')
  assert.deepEqual(await ready([same, { ...fault, auditor: B }]), [[older, same]], 'another auditor\'s evidence is its own')
  assert.deepEqual(await ready([same, billingAudit(A, NOW - 3_600, CACHE)]), [[older, same]], 'another seller')
  assert.deepEqual(await ready([same, fault], fault.finishedAt + ANSWER_SECONDS), [[older, same, fault]], 'it ends with the FAULT\'s day')
})

test('a billing audit signed before the owner changed a check it names counts no longer', async () => {
  const [fault, clean] = [billingAudit(A, NOW - 60, CACHE | INPUT), billingAudit(B, NOW - 60, INPUT, INTEGRITY_VERDICT.CLEAN)]
  const open = async (checks: { enabled: number; observe: number }) => {
    const source = billingChain(checks)
    const { events } = await read(withChannel(source, channel({ audits: [fault, clean] })))
    const audits = await openAudits(source, [fault, clean], 0)
    assert.deepEqual(events.map(({ auditor }) => auditor), audits.map(({ auditor }) => auditor))
    return audits
  }
  const enabled = INPUT | CACHE
  assert.deepEqual(await open({ enabled, observe: INPUT }), [fault, clean])
  assert.deepEqual(await open({ enabled, observe: INPUT | CACHE }), [clean], 'no bit of the FAULT has a penalty now')
  assert.deepEqual(await open({ enabled, observe: 0 }), [fault], 'what the CLEAN names is a FAULT now')
  assert.deepEqual(await open({ enabled: CACHE, observe: 0 }), [], 'the contract refuses a disabled bit')
})

test('an audit can be sent for two hours once it is overdue, also one shared in the last day of the epoch', () => {
  const lastDay = END - ANSWER_SECONDS
  for (const [finishedAt, overdue] of [[NOW, NOW + ANSWER_SECONDS], [lastDay - 60, lastDay], [lastDay + 9_000, lastDay + 9_000]] as const) {
    assert.deepEqual([-1, 0].map((late) => hasLapsed({ finishedAt }, overdue + LAPSE_SECONDS + late, END)), [false, true])
  }
})

test('both opinions of a channel DIFF end the asking, whichever way the second one goes', async () => {
  for (const verdict of [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.SAME]) {
    const { pending } = await read(withChannel(chain(), channel({ audits: [audit(A, NOW - 7_200), audit(B, NOW - 60, verdict)] })))
    assert.equal(pending.find((entry) => entry.confirmer)?.confirmer ?? null, null)
  }
})

test('a model is held for a DIFF nobody reported yet, and for an answer to the channel, but not in the last day', () => {
  const day = END - ANSWER_SECONDS
  const confirmation = { auditor: A, evidenceHash: '0x', reportedAt: 1, firstChecks: ['kbf' as const], ownChecks: ['kbf' as const], sameCheck: 'kbf' as const }
  const published = { ...confirmation, evidenceUri: 'ipfs://bafy' }
  assert.equal(needsChannel([{ verdict: 'SAME' }, { verdict: 'UNDETERMINED' }], day - 1, END), false)
  assert.equal(needsChannel([{ verdict: 'SAME' }, { verdict: 'DIFF' }], day - 1, END), true)
  assert.equal(needsChannel([{ verdict: 'DIFF' }], day, END), false)
  assert.equal(needsChannel([{ verdict: 'DIFF', confirmation: published }], day - 1, END), false, 'it completes a DIFF on-chain')
  assert.equal(needsChannel([{ verdict: 'SAME', confirmation }], day, END), true, 'it goes out with the audit it answers')
})

test('audits of a model go out together once every DIFF is answered, or the overdue one alone', async () => {
  const soon = START + 90_000 - 5_000
  const ready = async (audits: SignedServiceAudit<'kbf'>[], now: number, answers: ChannelReports['answers'] = []) => {
    const reports = await read(withChannel(chain(), channel({ now, audits, answers, lastPostAt: new Map([[A, now], [B, now], [C, now]]) })), now)
    return auditsToSend(audits, { kbf: reports }, now, END).map((bundle) => bundle.audits)
  }
  const first = audit(A, START + 1_000)
  assert.deepEqual(await ready([first], soon), [])
  assert.deepEqual(await ready([first], soon, [answer(B, soon)]), [], 'an undecided answer decides nothing')
  for (const verdict of [VERIFIER_VERDICT.DIFF, VERIFIER_VERDICT.SAME, VERIFIER_VERDICT.UNDETERMINED]) {
    const second = audit(B, START + 9_000, verdict)
    assert.deepEqual(await ready([second, first], soon), [[first, second]], 'the first one first')
  }
  const before = audit(B, START + 500, VERIFIER_VERDICT.UNDETERMINED)
  assert.deepEqual(await ready([before, first], soon), [], 'an UNDETERMINED from before the DIFF answers nothing')
  const otherCheck = audit(B, START + 9_000, VERIFIER_VERDICT.DIFF, '1', 2)
  assert.deepEqual(await ready([first, otherCheck], soon), [], 'another check confirms nothing')

  assert.deepEqual(await ready([first], first.finishedAt + ANSWER_SECONDS - 1), [])
  const later = audit(B, START + 80_000, VERIFIER_VERDICT.DIFF, '2')
  assert.deepEqual(await ready([first, later], first.finishedAt + ANSWER_SECONDS), [[first]], 'the later one still has its own day')
  const late = audit(A, END - ANSWER_SECONDS - 600)
  assert.deepEqual(await ready([late], END - ANSWER_SECONDS), [[late]], 'a day before the epoch ends nobody waits')
})

test('once the second auditor signed an UNDETERMINED, nobody else is asked about the DIFF', async () => {
  const [first, second] = [audit(A, NOW - 7_200), audit(B, NOW - 60, VERIFIER_VERDICT.UNDETERMINED)]
  const reports = await read(withChannel(chain(), channel({ audits: [first, second] })))
  assert.deepEqual(reports.pending.map((entry) => entry.confirmer), [null])
  const [bundle] = auditsToSend([first, second], { kbf: reports }, NOW, END)
  assert.deepEqual([bundle!.audits, bundle!.readyAt], [[first, second], second.finishedAt])
  assert.deepEqual([A, B, C].filter((auditor) => mayAuditorSend(bundle!, auditor, [A, B, C], NOW)), [B], 'the second one sends both')
})

test('an UNDETERMINED never goes out before the DIFF it answers', async () => {
  const [t0, later] = [START + 1_000, START + 12_000]
  const overdue = audit(A, t0)
  const withTwo = { ...audit(A, later, VERIFIER_VERDICT.DIFF, '2'), serviceResults: ['2', '3'].flatMap((agentId) => audit(A, later, VERIFIER_VERDICT.DIFF, agentId).serviceResults) }
  const undecided = { ...audit(B, later + 9_000, VERIFIER_VERDICT.UNDETERMINED, '2'), undecidedOn: [withTwo.evidenceHash] }
  const audits = [overdue, withTwo, undecided]
  const now = t0 + ANSWER_SECONDS
  const reports = await read(withChannel(chain(), channel({ now, audits })), now)
  assert.deepEqual(auditsToSend(audits, { kbf: reports }, now, END).map((bundle) => bundle.audits), [[overdue]], 'the DIFF on seller 2 still waits for seller 3')
  assert.deepEqual(auditsToSend(audits, { kbf: reports }, now + 11_000, END).map((bundle) => bundle.audits), [audits])

  assert.deepEqual(withoutUnsentDiffs([undecided], () => false), [], 'its audit lapsed, lost its role, or is in no post any more')
  assert.deepEqual(withoutUnsentDiffs([undecided], (hash) => hash === withTwo.evidenceHash), [undecided], 'it is on-chain')
  const unrelated = audit(B, later + 9_000, VERIFIER_VERDICT.UNDETERMINED, '2')
  assert.deepEqual(withoutUnsentDiffs([unrelated], () => false), [unrelated], 'one that answers nobody waits for nobody')
  const chained = { ...audit(C, later + 20_000, VERIFIER_VERDICT.UNDETERMINED), undecidedOn: [undecided.evidenceHash] }
  assert.deepEqual(withoutUnsentDiffs([undecided, chained], () => false), [], 'what answers one left out stays too')
})

test('a DIFF goes out alone at once when somebody answered without settling it and nobody is left who could', async () => {
  const first = audit(A, NOW - 7_200)
  const turn = (auditor: string, since: number) => ({ kind: 'kbf' as const, modelHash: modelHash(MODEL), agentId: '1', serviceHash: serviceHash(MODEL), auditor, since })
  const ready = async (overrides: Partial<ChannelReports>, source: Partial<V2ReportSource> = {}, audits = [first]) => {
    const reports = await read(withChannel({ ...chain(), ...source }, channel({ audits, ...overrides })))
    return auditsToSend(audits, { kbf: reports }, NOW, END)
  }
  const two = { confirmationRoster: async () => ({ auditors: [A, B], payoutByAuditor: new Map() }) }
  const answers = [answer(B, NOW - 60)]
  assert.deepEqual((await ready({}, two)).length, 0, 'nobody answered yet')
  const [alone] = await ready({ answers }, two)
  assert.deepEqual(alone!.audits, [first])
  assert.deepEqual([A, B].filter((auditor) => mayAuditorSend(alone!, auditor, [A, B], NOW)), [A], 'its author sends it')
  assert.equal((await ready({}, two, [first, audit(B, NOW - 60, VERIFIER_VERDICT.DIFF, '1', 2)])).length, 1, 'another check is an answer too')

  // With a third auditor, as long as it could still answer.
  assert.equal((await ready({ answers })).length, 0, 'it has not looked yet')
  assert.equal((await ready({ answers: [...answers, answer(C, NOW - 30)] })).length, 1, 'it answered as well')
  const offline = new Map([[A, NOW], [B, NOW], [C, NOW - 3_600]])
  assert.equal((await ready({ answers, lastPostAt: offline })).length, 1, 'it is out of reach')
  assert.equal((await ready({ answers, lastPostAt: offline, turns: [turn(C, NOW - 5_000)] })).length, 0, 'it took it on, so it may only be asleep')
  assert.equal((await ready({ answers, lastPostAt: offline, turns: [turn(C, NOW - 12 * 3_600)] })).length, 1, 'its turn is over')
  const operator = { owner: C, operator: C } as never
  assert.equal((await ready({ answers }, { agentOperators: async () => new Map([[1n, operator]]) })).length, 1, 'it runs the seller itself')
})

test('the newest author sends, and one more auditor may with every hour the audits stay unsent', () => {
  const bundle = { audits: [audit(A, 100), audit(B, 1_000)], readyAt: 1_000 }
  const senders = (now: number, online: string[]) => [A, B, C].filter((auditor) => mayAuditorSend(bundle, auditor, online, now))
  assert.deepEqual(senders(990, [A, B, C]), [B])
  assert.deepEqual(senders(1_000 + 3_600, [A, B, C]), [A, B])
  assert.deepEqual(senders(1_000 + 7_200, [A, B, C]), [A, B, C])
  assert.deepEqual(senders(1_000, [C]), [C], 'both authors are offline')
})
