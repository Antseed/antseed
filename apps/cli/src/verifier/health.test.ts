import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { ReceiptWaitTimeoutError } from '@antseed/node/payments'
import { checkVerifier } from '../gateway/alerts/verifier.js'
import { acquirePidFileLock, LockHeldError } from './atomic-files.js'
import {
  addModelAuditProblems, epochHealth, healthReason, isAuditorCausedUndecided, isRpcError, readVerifierHealth, earliestConfirmation, readVerifierHealthFile, recordDepositPause, recordDepositSufficient,
  recordRunHealth, recordStepExit, recordSubmitHealth, recordUnsentPreviousEpoch, recordWatchProgress, updateVerifierHealth, verifierHealthPath, verifierRunLockPath, type ConfirmationScan, type RunAuditProblems, type SubmitReport,
} from './health.js'
import { ChainUnreadableError, PinnedProviderMismatchError } from './errors.js'
import { ReferenceEndpointError } from './model-reference.js'
import { PreRunError } from './pre-run-checks.js'

const NONE: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
const coded = (message: string, code: string) => Object.assign(new Error(message), { code })

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'antseed-verifier-health-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const run = async () => (await readVerifierHealth(dir))!.run!
const submit = async () => (await readVerifierHealth(dir))!.submit!

test('sections are merged, and an unreadable or newer snapshot reads as none', async () => {
  assert.equal(await readVerifierHealth(dir), null)
  const watch = { pid: 1, intervalMs: 60_000, startedAt: 1, lastTickStartedAt: 1, lastTickFinishedAt: null, tickCount: 0 }
  await updateVerifierHealth(dir, () => ({ watch }), 10)
  await recordRunHealth(dir, NONE, 20)
  const health = (await readVerifierHealth(dir))!
  assert.deepEqual(health.watch, watch)
  assert.equal(health.updatedAt, 20)
  assert.equal(health.run!.ok, true)
  await writeFile(verifierHealthPath(dir), '{"version":2}')
  assert.equal(await readVerifierHealth(dir), null)
  await writeFile(verifierHealthPath(dir), 'nope')
  assert.equal(await readVerifierHealth(dir), null)
})

test('a snapshot that cannot be written never throws', async () => {
  await writeFile(join(dir, 'file'), '')
  await recordRunHealth(join(dir, 'file', 'evidence'), NONE)
  await recordSubmitHealth(join(dir, 'file', 'evidence'), { errors: [] })
})

test('the snapshot says what kind of problem it is, in fixed words, and repeats nothing of an error or a reference response', async () => {
  const PRIVATE = 'PRIVATE'
  const text = `${PRIVATE} https://rpc.${PRIVATE}.example/v2/key /home/${PRIVATE}/bank.json 0x${'ab'.repeat(32)}`
  const reference = new ReferenceEndpointError(402, null, `insufficient credit for ${text}`)
  assert.equal(healthReason(new Error('probe bank build failed', { cause: reference }), 'other'), 'reference endpoint HTTP 402')
  assert.equal(
    healthReason(new PinnedProviderMismatchError('model-a', PRIVATE, ['provider-a']), 'other'),
    'the reference endpoint answered from a provider outside the pinned ones',
  )
  assert.equal(healthReason(coded(`${text} timed out`, 'TIMEOUT'), 'other'), 'the Base RPC did not answer')
  assert.equal(healthReason(new Error(text), 'other'), 'other')

  const snapshot = async () => {
    const health = (await readVerifierHealth(dir))!
    const raw = await readFile(verifierHealthPath(dir), 'utf8') + JSON.stringify(checkVerifier({ health, watchAlive: true }, Date.now()))
    assert.doesNotMatch(raw, /PRIVATE|abab/)
    return health
  }
  await recordRunHealth(dir, { ...NONE, error: new Error(text) })
  assert.equal((await snapshot()).run!.message, 'the run stopped with an error')
  // A failed audit keeps only the text of its error.
  const problems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
  for (const [model, reason, code] of [
    ['model-a', `reference endpoint 401: invalid key ${text}`, 'audit_failed'], ['model-b', text, 'audit_failed'], ['model-c', text, 'policy_rejected'],
  ] as const) addModelAuditProblems(problems, { model, results: [], failures: [{ agentId: '1', reason, outcomeReason: { code, summary: reason } as never }] })
  assert.deepEqual([...problems.failedModels.values()], [
    'reference endpoint HTTP 401', 'an audit could not complete on the auditor side', "the buyer's routing policy refused a seller",
  ])
  await recordRunHealth(dir, problems)
  assert.equal((await snapshot()).run!.message, 'model-a: reference endpoint HTTP 401 (and 2 more model(s))')

  for (const [stage, message] of [
    ['publish', 'model-a: the audit evidence could not be published to IPFS'], ['transaction', 'model-a: the submission transaction failed'],
    ['held', 'model-a: some results are not sent yet; the next submit prepares them again'], ['other', 'model-a: the submit stopped with an error'],
  ] as const) {
    await recordSubmitHealth(dir, { errors: [{ stage, model: 'model-a', error: new Error(text) }] })
    assert.equal((await snapshot()).submit!.message, message)
  }
})

test('an RPC failure is found in the causes too, and a refused buyer connection is none', () => {
  assert.equal(isRpcError(new Error('could not read', { cause: coded('x', 'TIMEOUT') })), true)
  assert.equal(isRpcError(new ChainUnreadableError('x')), true)
  assert.equal(isRpcError(coded('connect', 'ECONNREFUSED')), false)
})

test('runs: shortfall, repeated RPC errors, other failures and recovery', async () => {
  await recordRunHealth(dir, {
    ...NONE, error: new PreRunError({ problems: ['deposit: $2.00 needed'], depositShortfall: '$2.00 needed', chainUnreadable: false }),
  })
  assert.deepEqual([(await run()).kind, (await run()).depositShortfall, (await run()).message], ['deposit_shortfall', '$2.00 needed', '$2.00 needed'])

  await recordRunHealth(dir, { ...NONE, error: new ChainUnreadableError('no chain') })
  await recordRunHealth(dir, {
    ...NONE, error: new PreRunError({ problems: ['no chain'], depositShortfall: null, chainUnreadable: true }),
  })
  assert.deepEqual([(await run()).kind, (await run()).consecutiveRpcErrors], ['rpc_error', 2])

  await recordRunHealth(dir, { ...NONE, error: new Error('buyer proxy is not connected') })
  assert.deepEqual([(await run()).kind, (await run()).consecutiveRpcErrors, (await run()).message], ['failed', 0, 'the run stopped with an error'])

  await recordRunHealth(dir, { failedModels: new Map([['model-a', 'no bank'], ['model-b', 'x']]), depositShortfall: null })
  assert.deepEqual((await run()).failedModels, ['model-a', 'model-b'])
  assert.equal((await run()).message, 'model-a: no bank (and 1 more model(s))')

  await recordDepositSufficient(dir)
  await recordRunHealth(dir, NONE)
  assert.deepEqual([(await run()).ok, (await run()).message], [true, null])
})

test('a run that finds the data dir busy leaves the last outcome alone', async () => {
  const busy = new LockHeldError('/x/.run.lock', null)
  await recordRunHealth(dir, { ...NONE, error: busy }, 5)
  assert.equal((await run()).ok, true)
  await recordRunHealth(dir, { ...NONE, error: new Error('broken') }, 10)
  await recordRunHealth(dir, { ...NONE, error: busy }, 20)
  assert.deepEqual([(await run()).kind, (await run()).at], ['failed', 20])
})

test('only what the operator can fix fails a run: not a seller\'s own failure, nor a model nobody sells', () => {
  const failure = (agentId: string | null, code: string, reason: string, extra = {}) => ({
    agentId, reason, outcomeReason: { code, summary: reason, ...extra } as never,
  })
  const problems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
  for (const outcome of [
    { model: 'seller-down', results: [], failures: [failure('1', 'request_timeout', 'timed out')] },
    { model: 'unsold', results: [], failures: [failure(null, 'audit_failed', 'no peers advertise it')] },
    { model: 'ours', results: [], failures: [failure('1', 'policy_rejected', 'refused by our policy')] },
  ]) addModelAuditProblems(problems, outcome)
  assert.deepEqual([...problems.failedModels], [['ours', "the buyer's routing policy refused a seller"]])
  assert.equal(problems.depositShortfall, null)
})

test('auditor-caused UNDETERMINED results fail the model; seller-side, legitimate undecided and pending extensions do not', () => {
  const timedOut = {
    agentId: '1', status: 'UNDETERMINED' as const,
    outcomeReason: { code: 'deadline_exceeded', summary: 'seller audit reached its time limit of 3600000ms' } as never,
  }
  const confirmTimedOut = {
    agentId: '2', status: 'UNDETERMINED' as const,
    outcomeReason: { code: 'confirmation_undecided', summary: 'confirmation undecided' } as never,
    undecidedCause: { code: 'deadline_exceeded', summary: 'seller audit deadline exceeded after 600000ms' } as never,
  }
  const sellerBroken = {
    agentId: '3', status: 'UNDETERMINED' as const,
    outcomeReason: { code: 'deadline_exceeded', summary: 'seller sent no answer for 600000ms' } as never,
  }
  const legitUndecided = {
    agentId: '4', status: 'UNDETERMINED' as const,
    outcomeReason: { code: 'undecided', summary: 'close call' } as never,
  }
  const pendingExtension = {
    agentId: '5', status: 'UNDETERMINED' as const, extensionPending: { reason: 'close call', since: '2026-11-01T00:00:00.000Z' },
    outcomeReason: { code: 'deadline_exceeded', summary: 'seller audit reached its time limit of 3600000ms' } as never,
  }

  assert.equal(isAuditorCausedUndecided(timedOut), true)
  assert.equal(isAuditorCausedUndecided(confirmTimedOut), true)
  assert.equal(isAuditorCausedUndecided(sellerBroken), false)
  assert.equal(isAuditorCausedUndecided(legitUndecided), false)
  assert.equal(isAuditorCausedUndecided(pendingExtension), false)

  const problems: RunAuditProblems = { failedModels: new Map(), depositShortfall: null }
  addModelAuditProblems(problems, { model: 'timed-out', results: [timedOut], failures: [] })
  addModelAuditProblems(problems, { model: 'confirm-timed-out', results: [confirmTimedOut], failures: [] })
  addModelAuditProblems(problems, { model: 'seller-undecided', results: [sellerBroken, legitUndecided, pendingExtension], failures: [] })
  assert.deepEqual([...problems.failedModels], [
    ['timed-out', 'an audit could not complete on the auditor side'],
    ['confirm-timed-out', 'an audit could not complete on the auditor side'],
  ])
})

test('recordWatchProgress stamps lastProgressAt only during an active watch tick', async () => {
  await recordWatchProgress(dir, 100)
  assert.equal(await readVerifierHealth(dir), null, 'does not fabricate a watch section')

  const active = { pid: 1, intervalMs: 60_000, startedAt: 10, lastTickStartedAt: 50, lastTickFinishedAt: 40, tickCount: 1 }
  await updateVerifierHealth(dir, () => ({ watch: active }), 50)
  await recordWatchProgress(dir, 120)
  assert.equal((await readVerifierHealth(dir))!.watch!.lastProgressAt, 120)

  await updateVerifierHealth(dir, ({ watch }) => ({ watch: { ...watch!, lastTickFinishedAt: 130 } }), 130)
  await recordWatchProgress(dir, 200)
  assert.equal((await readVerifierHealth(dir))!.watch!.lastProgressAt, 120, 'idle watch ignores progress stamps')
})

test('submits: gas, stuck transactions, RPC errors and other failures', async () => {
  const failed = { stage: 'publish' as const, error: new Error('PINATA_JWT is required') }
  await recordSubmitHealth(dir, { errors: [failed], auditorAddress: '0xauditor', ethBalanceWei: 5n })
  assert.deepEqual([(await submit()).kind, (await submit()).ethBalanceWei], ['failed', '5'])

  // Out of gas outranks another model's failure, but only a transaction runs out of it: a publication service has its own 402.
  await recordSubmitHealth(dir, { errors: [{ stage: 'publish', error: coded('HTTP 402: insufficient funds', 'INSUFFICIENT_FUNDS') }] })
  assert.equal((await submit()).kind, 'failed')
  for (const error of [coded('cannot pay', 'INSUFFICIENT_FUNDS'), new Error('insufficient funds for gas * price + value')]) {
    await recordSubmitHealth(dir, { errors: [failed, { stage: 'transaction', error }] })
    assert.deepEqual([(await submit()).kind, (await submit()).message], ['gas_out', 'the auditor wallet cannot pay for gas'])
  }

  await recordSubmitHealth(dir, { errors: [], pendingTxCount: 2 })
  await recordSubmitHealth(dir, { errors: [{ stage: 'transaction', error: new ReceiptWaitTimeoutError(['0x01'], 1) }] })
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveStuckTicks, (await submit()).pendingTxCount], ['stuck_tx', 2, 1])

  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new Error('wrapped', { cause: coded('x', 'SERVER_ERROR') }) }] })
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveRpcErrors, (await submit()).consecutiveStuckTicks], ['rpc_error', 2, 0])

  // Another submit has the data dir: the last outcome stands.
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new Error('ignored') }], skipped: true }, 99)
  assert.deepEqual([(await submit()).kind, (await submit()).at], ['rpc_error', 99])

  await recordSubmitHealth(dir, { errors: [] })
  assert.deepEqual([(await submit()).ok, (await submit()).consecutiveRpcErrors], [true, 0])
})

test('a run paused for lack of deposit is short of it at once, and keeps its last outcome', async () => {
  const alerts = async () => checkVerifier({ health: await readVerifierHealth(dir), watchAlive: true }, 100)
  await recordDepositPause(dir, '$1.00 must be free')
  assert.deepEqual((await alerts()).issues.map(({ type }) => type), ['verifier.deposit_shortfall'])
  await recordDepositSufficient(dir)
  assert.deepEqual((await alerts()).recovered.map(({ type }) => type), ['verifier.deposit_ok'])
  await recordRunHealth(dir, { ...NONE, failedModels: new Map([['model-a', 'x']]) }, 50)
  await recordDepositPause(dir, '$1.00 must be free')
  assert.deepEqual([(await run()).kind, (await run()).at], ['failed', 50])
})

test('an exchange ends only a failure of its own or one it disproves, and counts with the submit of its tick as one try', async () => {
  const MINUTE = 60_000
  const exchange = (report: Partial<SubmitReport>, minute: number) => recordSubmitHealth(dir, { errors: [], exchange: { workingModels: new Set() }, ...report }, minute * MINUTE)
  const failure = (stage: 'publish' | 'exchange', error: Error = new Error('x')) => ({ errors: [{ stage, error }] })
  const alerts = async (minute: number) => checkVerifier({ health: await readVerifierHealth(dir), watchAlive: true }, minute * MINUTE).issues.map(({ type }) => type)

  await exchange({}, 1)
  assert.equal((await submit()).kind, 'ok')
  await exchange(failure('publish'), 10)
  assert.deepEqual([(await submit()).kind, await alerts(10)], ['failed', ['verifier.submit_failed']])
  await recordSubmitHealth(dir, { errors: [], idle: true }, 11 * MINUTE)
  assert.equal((await submit()).kind, 'failed', 'a submit with nothing to send leaves it')
  await exchange({}, 20)
  assert.equal((await submit()).kind, 'ok')

  // A submit's failure is the submit's to end, also when an exchange fails in between.
  await recordSubmitHealth(dir, failure('publish'), 21 * MINUTE)
  await exchange(failure('exchange'), 30)
  await exchange({ sent: true }, 40)
  assert.deepEqual([(await submit()).kind, (await submit()).message], ['failed', 'the audit evidence could not be published to IPFS'])
  await recordSubmitHealth(dir, { errors: [], sent: true }, 41 * MINUTE)

  const unread = failure('exchange', coded('timeout', 'TIMEOUT'))
  await exchange(unread, 50)
  await recordSubmitHealth(dir, unread, 51 * MINUTE)
  assert.deepEqual([(await submit()).consecutiveRpcErrors, await alerts(51)], [1, []], 'one tick is one try')
  await exchange(unread, 60)
  assert.deepEqual([(await submit()).consecutiveRpcErrors, await alerts(60)], [2, ['verifier.submit_failed']], 'also while a long run holds up the submit')
  await exchange({}, 70)
  assert.equal((await submit()).kind, 'ok')

  await exchange({ pendingTxCount: 1 }, 80)
  await exchange({}, 90)
  assert.equal((await submit()).kind, 'stuck_tx', 'it did not look')
  await exchange({ sent: true }, 100)
  assert.equal((await submit()).kind, 'ok')
})

test('an exchange lists what is unsubmitted, and leaves the models a run works on as they were', async () => {
  const epoch = { epoch: '7', endsAt: 1_000 }
  await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { ...epoch, unsubmittedModels: ['model-a', 'Model-B'] }) }))
  await recordSubmitHealth(dir, { errors: [], epoch, unsubmittedModels: ['model-c'], exchange: { workingModels: new Set(['model-b']) } })
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.unsubmittedModels, ['model-c', 'Model-B'])
})

test('of two contracts the first confirmation to end counts, and an unread one leaves the last known', () => {
  const scan = (endsAt: number | null) => ({ endsAt, checkedAt: 1, chainNow: 1 })
  assert.equal(earliestConfirmation([scan(null), scan(9), scan(5)])!.endsAt, 5)
  assert.equal(earliestConfirmation([scan(5), scan(null)])!.endsAt, 5)
  assert.equal(earliestConfirmation([scan(null), scan(null)])!.endsAt, null)
  assert.equal(earliestConfirmation([scan(5), undefined]), undefined)
  assert.equal(earliestConfirmation([]), undefined)
})

test('lost results are settled once this epoch\'s are sent, and kept until the epoch after is over', async () => {
  const lost = { epoch: '4', summary: 'model-a: failed' }
  const epoch = { epoch: '5', endsAt: 9_000 }
  // The submit that finds them does not clear them, whatever else it does.
  await recordSubmitHealth(dir, { errors: [], epoch, sent: true, unsentPreviousEpoch: lost })
  assert.deepEqual((await submit()).unsentPreviousEpoch, lost)
  await recordSubmitHealth(dir, { errors: [], epoch })
  assert.deepEqual((await submit()).unsentPreviousEpoch, lost)
  await recordSubmitHealth(dir, { errors: [], epoch, sent: true })
  assert.deepEqual((await submit()).unsentPreviousEpoch, { ...lost, settled: true })
  await recordSubmitHealth(dir, { errors: [], epoch })
  assert.deepEqual((await submit()).unsentPreviousEpoch, { ...lost, settled: true })

  await recordSubmitHealth(dir, { errors: [], skipped: true, unsentPreviousEpoch: lost })
  assert.deepEqual((await submit()).unsentPreviousEpoch, lost, 'a dry run is told only once too')
  await recordSubmitHealth(dir, { errors: [], epoch: { epoch: '6', endsAt: 99_000 } })
  assert.equal((await submit()).unsentPreviousEpoch, null)
})

test('a submit that ends in a later epoch than it began takes nothing from what is known of that one', async () => {
  const old = { epoch: '7', endsAt: 1_000 }
  const confirmation: ConfirmationScan = { endsAt: 1_900, checkedAt: 1_100_000, chainNow: 1_100 }
  await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '8', endsAt: 2_000, addUnsubmittedModels: ['model-c'], confirmation }) }))
  const before = (await readVerifierHealth(dir))!.epoch
  const lost = { epoch: '7', summary: 'x' }
  await recordUnsentPreviousEpoch(dir, lost)
  await recordSubmitHealth(dir, { errors: [], epoch: old, unsubmittedModels: [], runsReadAt: 1, sent: true, unsentPreviousEpoch: { epoch: '6', summary: 'y' } })
  assert.deepEqual((await readVerifierHealth(dir))!.epoch, before)
  assert.deepEqual((await submit()).unsentPreviousEpoch, lost, 'nor its notice')
  await recordSubmitHealth(dir, { errors: [], epoch: old, unsubmittedModels: [], sent: true })
  assert.deepEqual((await submit()).unsentPreviousEpoch, lost, 'a submit of the lost epoch itself does not settle it')
  // Epochs are numbers, not text.
  assert.equal(epochHealth({ ...before!, epoch: '9' }, { epoch: '10', endsAt: 3_000 }).epoch, '10')
})

test('what is known of an epoch is kept within it and dropped with it', () => {
  const confirmation: ConfirmationScan = { endsAt: 61, checkedAt: 1_000, chainNow: 1 }
  const first = epochHealth(undefined, { epoch: '7', endsAt: 100, addUnsubmittedModels: ['model-a'], confirmation }, 5)
  assert.deepEqual(first, { epoch: '7', endsAt: 100, unsubmittedModels: ['model-a'], unsubmittedAddedAt: { 'model-a': 5 }, confirmation })
  const merged = epochHealth(first, { epoch: '7', endsAt: 100, addUnsubmittedModels: ['MODEL-A', 'model-b'] }, 6)
  assert.deepEqual(merged, { ...first, unsubmittedModels: ['model-a', 'model-b'], unsubmittedAddedAt: { 'model-a': 6, 'model-b': 6 } })
  assert.deepEqual(epochHealth(merged, { epoch: '7', endsAt: 100, unsubmittedModels: ['model-b'] }).unsubmittedModels, ['model-b'])
  assert.deepEqual(epochHealth(merged, { epoch: '8', endsAt: 200 }), { epoch: '8', endsAt: 200, unsubmittedModels: [], unsubmittedAddedAt: {}, confirmation: null })
})

test('a step that crashed without recording anything counts as failed; one that recorded its outcome does not', async () => {
  await recordStepExit(dir, 'run', 0, 10)
  assert.equal(await readVerifierHealth(dir), null)
  await recordStepExit(dir, 'run', 134, 10, 20)
  assert.equal((await run()).kind, 'failed')
  assert.equal((await run()).message, 'the run stopped with an error')
  await recordRunHealth(dir, NONE, 40)
  await recordStepExit(dir, 'run', 1, 30, 50)
  assert.equal((await run()).ok, true)
  await recordSubmitHealth(dir, { errors: [], ethBalanceWei: 7n }, 60)
  await recordStepExit(dir, 'submit', 1, 70, 80)
  assert.equal((await submit()).kind, 'failed')
  assert.equal(JSON.parse(await readFile(verifierHealthPath(dir), 'utf8')).version, 1)
})

test('concurrent writers keep each other\'s sections', async () => {
  const watch = { pid: 1, intervalMs: 60_000, startedAt: 1, lastTickStartedAt: 1, lastTickFinishedAt: null, tickCount: 0 }
  await Promise.all([
    updateVerifierHealth(dir, () => ({ watch })),
    updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '7', endsAt: 100 }) })),
    recordRunHealth(dir, NONE),
    recordSubmitHealth(dir, { errors: [] }),
  ])
  const health = (await readVerifierHealth(dir))!
  assert.deepEqual([health.watch?.pid, health.epoch?.epoch, health.run?.ok, health.submit?.ok], [1, '7', true, true])
})

test('a run that fails before it tries the lock leaves the active run\'s outcome alone', async () => {
  await recordRunHealth(dir, NONE, 1)
  const lock = await acquirePidFileLock(verifierRunLockPath(dir))
  const failRun = () => recordRunHealth(dir, { ...NONE, error: new Error('unknown model') }, 3)
  await failRun()
  assert.equal((await run()).ok, true)
  await lock.release()
  await failRun()
  assert.equal((await run()).kind, 'failed')
})

test('a submit with no run to send clears only an RPC error: any other failure stands', async () => {
  const idle = { errors: [], idle: true, epoch: { epoch: '9', endsAt: 100 }, unsubmittedModels: [] }
  await recordSubmitHealth(dir, { errors: [{ stage: 'publish', error: new Error('PINATA_JWT is required') }], unsentPreviousEpoch: { epoch: '4', summary: 'x' } })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).kind, (await submit()).message], [false, 'failed', 'the audit evidence could not be published to IPFS'])
  assert.equal((await submit()).unsentPreviousEpoch, null, 'the epoch after the lost one is over too')
  assert.equal((await readVerifierHealth(dir))!.epoch!.epoch, '9')
  await recordSubmitHealth(dir, { errors: [], pendingTxCount: 1 })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveStuckTicks], ['stuck_tx', 1])
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).pendingTxCount], [false, 1], 'also with an RPC error after it')
  await recordSubmitHealth(dir, { errors: [], sent: true })
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).consecutiveRpcErrors], [true, 0])
})

test('a balance a submit did not read keeps the last one of the same wallet', async () => {
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xa', ethBalanceWei: 5n })
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new ChainUnreadableError('x') }] })
  assert.deepEqual([(await submit()).ethBalanceWei, (await submit()).auditorAddress], ['5', '0xa'])
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xb', ethBalanceWei: null })
  assert.deepEqual([(await submit()).ethBalanceWei, (await submit()).auditorAddress], [null, '0xb'])

  // Falling back to the buyer signing identity marks usesBuyerIdentity.
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xbuyer', auditorUsesBuyerIdentity: true, ethBalanceWei: 3n })
  assert.deepEqual([(await submit()).auditorAddress, (await submit()).usesBuyerIdentity, (await submit()).ethBalanceWei], ['0xbuyer', true, '3'])
  // Switching from buyer identity to a separate keystore resets stale balance.
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xsep', auditorUsesBuyerIdentity: false, ethBalanceWei: null })
  assert.deepEqual([(await submit()).auditorAddress, (await submit()).usesBuyerIdentity, (await submit()).ethBalanceWei], ['0xsep', undefined, null])
})

test('an epoch that is no number never stops a submit from being recorded', async () => {
  await recordSubmitHealth(dir, { errors: [], unsentPreviousEpoch: { epoch: 'unknown', summary: 'x' } })
  await recordSubmitHealth(dir, { errors: [{ stage: 'other', error: new Error('broken') }], epoch: { epoch: '9', endsAt: 100 } })
  assert.equal((await submit()).kind, 'failed')
})

test('readVerifierHealthFile throws on corrupted JSON while readVerifierHealth returns null', async () => {
  await writeFile(verifierHealthPath(dir), '{broken')
  await assert.rejects(() => readVerifierHealthFile(dir))
  assert.equal(await readVerifierHealth(dir), null)
})

test('out of gas stands across other errors until a send went through or more ETH than at the failure is read', async () => {
  const outOfGas = { stage: 'transaction' as const, error: coded('insufficient funds for gas', 'INSUFFICIENT_FUNDS') }
  const other = { stage: 'publish' as const, error: new Error('PINATA_JWT is required') }
  const wallet = { auditorAddress: '0xa', ethBalanceWei: 1_500_000_000_000_000n }
  const out = { balanceWei: '1500000000000000' }
  const after = async (report: Parameters<typeof recordSubmitHealth>[1]) => { await recordSubmitHealth(dir, report); return (await submit()).gasOut }

  // Above the low level, but not enough for this transaction.
  assert.deepEqual(await after({ errors: [outOfGas], ...wallet }), out)
  assert.deepEqual(await after({ errors: [{ stage: 'other', error: coded('rpc down', 'TIMEOUT') }] }), out, 'no balance read')
  assert.deepEqual(await after({ errors: [other], ...wallet }), out, 'the same balance')
  assert.equal(await after({ errors: [other], ...wallet, ethBalanceWei: 5_000_000_000_000_000n }), null, 'topped up')

  await after({ errors: [outOfGas], ...wallet })
  assert.equal(await after({ errors: [], ...wallet, ethBalanceWei: 1n, sent: true }), null, 'a send that went through paid for its gas')
  // One model of a batch was sent, another failed: over once enough is left, whatever failed besides.
  for (const [failure, left, expected] of [[other, 1_400_000_000_000_000n, null], [other, 1n, out], [other, null, out], [outOfGas, 1_400_000_000_000_000n, { balanceWei: '1400000000000000' }]] as const) {
    await after({ errors: [outOfGas], ...wallet })
    assert.deepEqual(await after({ errors: [failure], ...wallet, ethBalanceWei: left, sent: true }), expected)
  }

  // Sent, but the balance after it could not be read: the last one is spent, so it says nothing about the ETH that is left.
  await after({ errors: [outOfGas], ...wallet })
  assert.equal(await after({ errors: [], ...wallet, ethBalanceWei: null, sent: true }), null)
  const gas = async () => {
    const { issues, recovered, closed } = checkVerifier({ health: await readVerifierHealth(dir), watchAlive: true }, Date.now())
    return JSON.stringify([issues, recovered, closed]).includes('gas_')
  }
  assert.deepEqual([(await submit()).ethBalanceWei, await gas()], [null, false], 'the open alert stays as it is')
  await after({ errors: [], ...wallet, idle: true })
  assert.equal(await gas(), true, 'over with the next reading')

  // Out of gas while the balance could not be read: a later reading alone is no proof of a top-up.
  await after({ errors: [outOfGas], auditorAddress: '0xb' })
  assert.deepEqual(await after({ errors: [], auditorAddress: '0xb', ethBalanceWei: 5_000_000_000_000_000n, idle: true }), { balanceWei: null })
  assert.equal((await submit()).kind, 'gas_out')
  // The same key read from the data dir first and from a keystore then is the same wallet.
  await after({ errors: [outOfGas], ...wallet, auditorUsesBuyerIdentity: true })
  assert.deepEqual(await after({ errors: [], ...wallet, auditorUsesBuyerIdentity: false, idle: true }), out)
})

test('a run and a submit that scan side by side keep the later scan, whichever writes last', async () => {
  const epoch = { epoch: '7', endsAt: 10_000 }
  const older: ConfirmationScan = { endsAt: 9_000, checkedAt: 100_000, chainNow: 100 }
  const newer: ConfirmationScan = { endsAt: null, checkedAt: 200_000, chainNow: 200 }
  const saved = async () => (await readVerifierHealth(dir))!.epoch!
  const byRun = (confirmation: ConfirmationScan) => updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { ...epoch, confirmation, addUnsubmittedModels: ['model-run'] }) }))
  const bySubmit = (confirmation: ConfirmationScan) => recordSubmitHealth(dir, { errors: [], epoch, confirmation, unsubmittedModels: ['model-submit'] })
  for (const [first, last, models] of [[bySubmit, byRun, ['model-submit', 'model-run']], [byRun, bySubmit, ['model-submit']]] as const) {
    await updateVerifierHealth(dir, () => ({ epoch: undefined }))
    await first(newer)
    await last(older)
    const { confirmation, unsubmittedModels } = await saved()
    assert.deepEqual({ confirmation, unsubmittedModels }, { confirmation: newer, unsubmittedModels: models }, 'the older scan is dropped, the rest of its write is kept')
  }
  await updateVerifierHealth(dir, () => ({ epoch: undefined }))
  await byRun(older)
  await recordSubmitHealth(dir, { errors: [], epoch })
  assert.deepEqual((await saved()).confirmation, older, 'a submit without a scan changes nothing')
  await bySubmit(newer)
  assert.deepEqual((await saved()).confirmation, newer)
  // Another epoch's scan is no measure for this one.
  await updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { epoch: '8', endsAt: 20_000, confirmation: older }) }))
  assert.deepEqual((await saved()).confirmation, older)
})

test('a model a run adds while a submit is under way stays pending after it', async () => {
  const epoch = { epoch: '7', endsAt: 10_000 }
  const add = (model: string, now: number) => updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { ...epoch, addUnsubmittedModels: [model] }, now) }))
  const pending = async () => (await readVerifierHealth(dir))!.epoch!.unsubmittedModels
  await add('model-a', 100)
  // The submit reads the runs at 200 and sends model-a; model-b's run ends before the submit does.
  await add('model-b', 300)
  await recordSubmitHealth(dir, { errors: [], epoch, unsubmittedModels: [], runsReadAt: 200, sent: true }, 400)
  assert.deepEqual(await pending(), ['model-b'])
  // Sent before, audited again meanwhile.
  await add('Model-B', 500)
  await recordSubmitHealth(dir, { errors: [], epoch, unsubmittedModels: [], runsReadAt: 450, sent: true }, 600)
  assert.deepEqual(await pending(), ['model-b'])
  await recordSubmitHealth(dir, { errors: [], epoch, unsubmittedModels: [], runsReadAt: 700, sent: true }, 800)
  assert.deepEqual(await pending(), [])
})

test('a snapshot whose lock stays taken is left as it is, and the write says so', async () => {
  await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '7', endsAt: 10_000, unsubmittedModels: ['model-a'] }) }))
  const before = await readFile(verifierHealthPath(dir), 'utf8')
  const lock = await acquirePidFileLock(join(dir, '.health.lock'))
  try {
    assert.equal(await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '8', endsAt: 20_000 }) })), false)
    assert.equal(await readFile(verifierHealthPath(dir), 'utf8'), before)
  } finally {
    await lock.release()
  }
  assert.equal(await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '8', endsAt: 20_000 }) })), true, 'free again')
})
