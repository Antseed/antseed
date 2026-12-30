import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { modelHash, serviceHash } from '@antseed/node/payments'
import { checkVerifier } from '../gateway/alerts/verifier.js'
import { acquirePidFileLock, LockHeldError, writeJsonAtomic } from './atomic-files.js'
import { readVerifierStatus, writeVerifierRunManifest, writeVerifierStatus, type VerifierRunManifestV1, type VerifierStatusV1 } from './audit-artifacts.js'
import {
  addModelAuditProblems, clearSubmittedModels, epochHealth, healthMessage, isAuditorCausedUndecided, isRpcError,
  readVerifierHealth, readVerifierHealthFile, recordDepositSufficient, recordFailedRunStatus, recordRunHealth, recordStepExit, recordSubmitHealth, recordWatchProgress,
  updateVerifierHealth, verifierHealthPath, verifierRunLockPath, type RunAuditProblems,
} from './health.js'
import { ChainUnreadableError, PinnedProviderMismatchError } from './errors.js'
import { confirmationTargetsByModel, confirmationTurns, type PendingConfirmation } from './pending-confirmations.js'
import { recordSubmittedRuns } from './epoch-submission-record.js'
import { testPublicationFor } from './test-publication.js'
import { testTimingFor } from './test-timing.js'
import { emptyAuditCostSummary } from './proxy-evidence.js'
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

test('messages carry no URLs, local paths, tokens or keys, and stay on one line', () => {
  const message = healthMessage(new Error(
    `rpc https://rpc.example.com/v2/secret-key failed\n  Bearer abc.def sk-aaaaaaaaaaaaaaaa eyJhbGci.eyJzdWIi.c2ln 0x${'ab'.repeat(32)}`,
  ))
  assert.equal(message, 'rpc [url] failed Bearer [redacted] [redacted] [redacted] [redacted]')
  assert.equal(healthMessage(new Error(`auditor wallet 0x${'aB'.repeat(20)} is not approved`)), 'auditor wallet [redacted] is not approved')
  assert.equal(healthMessage(Object.assign(new Error('long (transaction={...})'), { shortMessage: 'insufficient funds' })), 'insufficient funds')

  // Question-set read failures keep actionable advice without exposing the private bank path or raw OS error.
  const bankError = "openai/gpt-oss-120b: the probe bank for epoch 7 can't be used (ENOENT: open '/home/operator/private banks/epoch-7/questions.json' (errno -2)); "
    + 'move /home/operator/private banks/epoch-7 aside and run again to build a new one'
  const sanitizedBank = healthMessage(bankError)
  assert.equal(
    sanitizedBank,
    "openai/gpt-oss-120b: the probe bank for epoch 7 cannot be used; move the model's epoch probe bank folder aside and run again to build a new one",
  )
  assert.equal(sanitizedBank.includes('/home/operator'), false)
  assert.equal(sanitizedBank.includes('private banks'), false)

  // Arbitrary Unix, home and Windows paths plus URL origins are stripped, while model ids stay readable.
  const pathError = healthMessage(
    'model openai/gpt-oss-120b failed reading /var/lib/antseed/keystore.json, ~/.antseed/banks/qwen, C:\\Users\\op\\.antseed\\bank.json from http://127.0.0.1:8377/v1',
  )
  assert.equal(pathError, 'model openai/gpt-oss-120b failed reading [path], [path], [path] from [url]')

  // Upstream HTTP response bodies never enter health snapshots or outbound alerts, even if they echo opaque keys.
  const secret = 'opaque-provider-secret-999'
  assert.equal(
    healthMessage(new ReferenceEndpointError(401, null, `{"error":"invalid api key ${secret}"}`)),
    'reference endpoint returned HTTP 401; check the reference provider credentials',
  )
  assert.equal(
    healthMessage(new Error('probe bank build failed', { cause: new ReferenceEndpointError(402, null, `insufficient credit for ${secret}`) })),
    'reference endpoint returned HTTP 402; check reference provider credits or billing',
  )
  assert.equal(
    healthMessage(new ReferenceEndpointError(429, 5_000, `rate limit ${secret}`)),
    'reference endpoint returned HTTP 429 (rate limited)',
  )
  assert.equal(
    healthMessage(new ReferenceEndpointError(500, null, `internal trace ${secret}`)),
    'reference endpoint returned HTTP 500; see local verifier logs for details',
  )
  const stringifiedRef = healthMessage(`model-a: reference endpoint 403: forbidden ${secret}`)
  assert.equal(stringifiedRef, 'model-a: reference endpoint returned HTTP 403; check the reference provider credentials')
  assert.equal(stringifiedRef.includes(secret), false)

  const catalogError = healthMessage(`OpenRouter model catalog (https://openrouter.ai/api/v1/models) answered HTTP 401: invalid key ${secret}`)
  assert.equal(catalogError, 'OpenRouter model catalog returned HTTP 401; check the reference provider credentials')
  assert.equal(catalogError.includes(secret), false)

  const pinataError = healthMessage(`Pinata upload failed with HTTP 403: denied ${secret}`)
  assert.equal(pinataError, 'Pinata upload failed with HTTP 403; check PINATA_JWT')
  assert.equal(pinataError.includes(secret), false)
})

test('recordRunHealth strips upstream response bodies from per-model failures before writing health.json', async () => {
  const secret = 'opaque-provider-secret-777'
  await recordRunHealth(dir, {
    failedModels: new Map([['model-a', `reference endpoint 401: invalid key ${secret}`]]),
    depositShortfall: null,
  }, 100)
  const raw = await readFile(verifierHealthPath(dir), 'utf8')
  assert.equal(raw.includes(secret), false)
  assert.equal((await run()).message, 'model-a: reference endpoint returned HTTP 401; check the reference provider credentials')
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
  assert.deepEqual([(await run()).kind, (await run()).consecutiveRpcErrors, (await run()).message], ['failed', 0, 'buyer proxy is not connected'])

  await recordRunHealth(dir, { failedModels: new Map([['model-a', 'no bank'], ['model-b', 'x']]), depositShortfall: null })
  assert.deepEqual((await run()).failedModels, ['model-a', 'model-b'])
  assert.equal((await run()).message, 'model-a: no bank (and 1 more model(s))')

  await recordDepositSufficient(dir)
  await recordRunHealth(dir, NONE)
  assert.deepEqual([(await run()).ok, (await run()).message], [true, null])
})

test('a run that finds the data dir busy leaves the last outcome and its status alone', async () => {
  const busy = new LockHeldError('/x/.run.lock', null)
  await recordRunHealth(dir, { ...NONE, error: busy }, 5)
  assert.equal((await run()).ok, true)
  await recordRunHealth(dir, { ...NONE, error: new Error('broken') }, 10)
  await recordRunHealth(dir, { ...NONE, error: busy }, 20)
  assert.deepEqual([(await run()).kind, (await run()).at], ['failed', 20])
  await recordFailedRunStatus(dir, 0, busy)
  assert.equal(await readVerifierStatus(dir), null)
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
  assert.deepEqual([...problems.failedModels], [['ours', 'refused by our policy']])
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
    ['timed-out', 'seller audit reached its time limit of 3600000ms'],
    ['confirm-timed-out', 'seller audit deadline exceeded after 600000ms'],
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

test('a run that stops before its status is written leaves a failed one, keeping an unfinished run\'s id', async () => {
  await recordFailedRunStatus(dir, 1_000, new Error('buyer proxy is not connected'), 2_000)
  const first = (await readVerifierStatus(dir))!
  assert.deepEqual([first.state, first.message, first.epoch], ['failed', 'buyer proxy is not connected', 'unknown'])

  // An interrupted run: the next run finds its checkpoints by this id.
  await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '7', endsAt: 9_000 }) }))
  const interrupted: VerifierStatusV1 = { ...first, state: 'running', runId: '0xrun', epoch: '7', completedAt: null, auditsCompleted: 3 }
  await writeVerifierStatus(dir, interrupted)
  await recordFailedRunStatus(dir, 3_000, new Error('no chain'), 4_000)
  const kept = (await readVerifierStatus(dir))!
  assert.deepEqual([kept.runId, kept.auditsCompleted, kept.state, kept.message], ['0xrun', 3, 'failed', 'no chain'])

  // A finished one is another run: it is not marked failed.
  await writeVerifierStatus(dir, { ...interrupted, state: 'completed' })
  await recordFailedRunStatus(dir, 5_000, new Error('no chain'), 6_000)
  assert.notEqual((await readVerifierStatus(dir))!.runId, '0xrun')

  // So is one that finished with failed audits: its counts are not this run's.
  await writeVerifierStatus(dir, { ...interrupted, state: 'failed', completedAt: new Date(1).toISOString() })
  await writeVerifierRunManifest(dir, { version: 1, kind: 'antseed-verifier-run-manifest', runId: '0xrun', models: [] } as unknown as VerifierRunManifestV1)
  await recordFailedRunStatus(dir, 5_000, new Error('no chain'), 6_000)
  assert.deepEqual([(await readVerifierStatus(dir))!.runId === '0xrun', (await readVerifierStatus(dir))!.auditsCompleted], [false, 0])

  // The run's own failed status stands.
  const own: VerifierStatusV1 = { ...interrupted, state: 'failed', completedAt: new Date(8_000).toISOString(), message: 'own' }
  await writeVerifierStatus(dir, own)
  await recordFailedRunStatus(dir, 7_000, new Error('again'), 9_000)
  assert.equal((await readVerifierStatus(dir))!.message, 'own')
})

test('submits: gas, stuck transactions, RPC errors and other failures', async () => {
  await recordSubmitHealth(dir, { errors: [{ error: new Error('PINATA_JWT is required') }], auditorAddress: '0xauditor', ethBalanceWei: 5n })
  assert.deepEqual([(await submit()).kind, (await submit()).message, (await submit()).ethBalanceWei], ['failed', 'PINATA_JWT is required', '5'])

  // Out of gas outranks another model's failure, but only for transaction errors (never upload billing text).
  await recordSubmitHealth(dir, {
    errors: [{ stage: 'publish', error: coded('Pinata upload failed with HTTP 402: insufficient funds', 'INSUFFICIENT_FUNDS') }],
  })
  assert.equal((await submit()).kind, 'failed')
  await recordSubmitHealth(dir, { errors: [{ error: new Error('insufficient funds on billing account') }] })
  assert.equal((await submit()).kind, 'failed')
  await recordSubmitHealth(dir, { errors: [{ error: new Error('x') }, { error: coded('cannot pay', 'INSUFFICIENT_FUNDS') }] })
  assert.equal((await submit()).kind, 'gas_out')
  await recordSubmitHealth(dir, { errors: [{ stage: 'transaction', error: new Error('insufficient funds for gas * price + value') }] })
  assert.equal((await submit()).kind, 'gas_out')

  await recordSubmitHealth(dir, { errors: [], pendingTxCount: 2 })
  await recordSubmitHealth(dir, { errors: [], pendingTxCount: 2 })
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveStuckTicks, (await submit()).pendingTxCount], ['stuck_tx', 2, 2])

  await recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, { errors: [{ error: new Error('wrapped', { cause: coded('x', 'SERVER_ERROR') }) }] })
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveRpcErrors, (await submit()).consecutiveStuckTicks], ['rpc_error', 2, 0])

  // Another submit has the data dir: the last outcome stands.
  await recordSubmitHealth(dir, { errors: [{ error: new Error('ignored') }], skipped: true }, 99)
  assert.deepEqual([(await submit()).kind, (await submit()).at], ['rpc_error', 99])

  await recordSubmitHealth(dir, { errors: [] })
  assert.deepEqual([(await submit()).ok, (await submit()).consecutiveRpcErrors], [true, 0])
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

test('what is known of an epoch is kept within it and dropped with it', () => {
  const first = epochHealth(undefined, { epoch: '7', endsAt: 100, confirmations: [{ id: 'a', endsAt: 61 }] }, 1_000)
  assert.deepEqual(first, { epoch: '7', endsAt: 100, unsubmittedModels: [], confirmations: [{ id: 'a', endsAt: 61 }], confirmationCheckedAt: 1_000, confirmationChainNow: 1 })
  const submitted = epochHealth(first, { epoch: '7', endsAt: 100, unsubmittedModels: ['model-a'] }, 2_000)
  assert.deepEqual(submitted, { ...first, unsubmittedModels: ['model-a'] })
  assert.deepEqual(epochHealth(submitted, { epoch: '8', endsAt: 200 }, 3_000),
    { epoch: '8', endsAt: 200, unsubmittedModels: [], confirmationCheckedAt: null })
})

test('a step that crashed without recording anything counts as failed; one that recorded its outcome does not', async () => {
  await recordStepExit(dir, 'run', 0, 10)
  assert.equal(await readVerifierHealth(dir), null)
  await recordStepExit(dir, 'run', 134, 10, 20)
  assert.equal((await run()).kind, 'failed')
  assert.match((await run()).message!, /verifier run exited with 134/)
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

test('a run that fails before it tries the lock leaves the active run\'s status and outcome alone', async () => {
  await recordRunHealth(dir, NONE, 1)
  const active = { state: 'running', runId: '0xactive', epoch: '7', completedAt: null } as VerifierStatusV1
  await writeVerifierStatus(dir, active)
  const lock = await acquirePidFileLock(verifierRunLockPath(dir))
  const failRun = async () => {
    const error = new Error('unknown model')
    await recordFailedRunStatus(dir, 2, error)
    await recordRunHealth(dir, { ...NONE, error }, 3)
  }
  await failRun()
  assert.equal((await readVerifierStatus(dir))!.state, 'running')
  assert.equal((await run()).ok, true)
  await lock.release()
  await failRun()
  assert.equal((await readVerifierStatus(dir))!.state, 'failed')
  assert.equal((await run()).kind, 'failed')
})

test('a submit with no run to send clears only an RPC error: any other failure stands', async () => {
  const idle = { errors: [], idle: true, epoch: { epoch: '9', endsAt: 100 }, unsubmittedModels: [] }
  await recordSubmitHealth(dir, { errors: [{ error: new Error('PINATA_JWT is required') }], unsentPreviousEpoch: { epoch: '4', summary: 'x' } })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).kind, (await submit()).message], [false, 'failed', 'PINATA_JWT is required'])
  assert.equal((await submit()).unsentPreviousEpoch, null, 'the epoch after the lost one is over too')
  assert.equal((await readVerifierHealth(dir))!.epoch!.epoch, '9')
  await recordSubmitHealth(dir, { errors: [], pendingTxCount: 1 })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).kind, (await submit()).consecutiveStuckTicks], ['stuck_tx', 1])
  await recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).pendingTxCount], [false, 1], 'also with an RPC error after it')
  await recordSubmitHealth(dir, { errors: [], sent: true })
  await recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('x') }] })
  await recordSubmitHealth(dir, idle)
  assert.deepEqual([(await submit()).ok, (await submit()).consecutiveRpcErrors], [true, 0])
})

test('a balance a submit did not read keeps the last one of the same wallet', async () => {
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xa', ethBalanceWei: 5n })
  await recordSubmitHealth(dir, { errors: [{ error: new ChainUnreadableError('x') }] })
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
  await recordSubmitHealth(dir, { errors: [{ error: new Error('broken') }], epoch: { epoch: '9', endsAt: 100 } })
  assert.equal((await submit()).kind, 'failed')
})

test('readVerifierHealthFile throws on corrupted JSON while readVerifierHealth returns null', async () => {
  await writeFile(verifierHealthPath(dir), '{broken')
  await assert.rejects(() => readVerifierHealthFile(dir))
  assert.equal(await readVerifierHealth(dir), null)
})

test('epochHealth merges newly pending models within an epoch and resets on a new epoch', () => {
  const first = epochHealth(undefined, { epoch: '7', endsAt: 1_000, addUnsubmittedModels: ['model-a'] }, 10)
  assert.deepEqual(first.unsubmittedModels, ['model-a'])
  const merged = epochHealth(first, { epoch: '7', endsAt: 1_000, addUnsubmittedModels: ['MODEL-A', 'model-b'] }, 20)
  assert.deepEqual(merged.unsubmittedModels, ['model-a', 'model-b'])
  const reconciled = epochHealth(merged, { epoch: '7', endsAt: 1_000, unsubmittedModels: ['model-b'] }, 30)
  assert.deepEqual(reconciled.unsubmittedModels, ['model-b'])
  const nextEpoch = epochHealth(reconciled, { epoch: '8', endsAt: 2_000, addUnsubmittedModels: ['model-c'] }, 40)
  assert.deepEqual(nextEpoch.unsubmittedModels, ['model-c'])
})

test('recordSubmitHealth refreshes confirmation deadlines when provided and preserves them when omitted', async () => {
  await updateVerifierHealth(dir, () => ({
    epoch: epochHealth(undefined, { epoch: '7', endsAt: 10_000, confirmations: [{ id: 'a', endsAt: 1_800 }] }, 100),
  }), 100)
  await recordSubmitHealth(dir, { errors: [], epoch: { epoch: '7', endsAt: 10_000 }, unsubmittedModels: [] }, 200)
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.confirmations, [{ id: 'a', endsAt: 1_800 }])
  assert.equal((await readVerifierHealth(dir))!.epoch!.confirmationCheckedAt, 100)

  await recordSubmitHealth(dir, {
    errors: [], epoch: { epoch: '7', endsAt: 10_000 }, unsubmittedModels: [], confirmations: [], sent: true,
  }, 300)
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.confirmations, [{ id: 'a', endsAt: 1_800, over: 'settled' }])
  assert.equal((await readVerifierHealth(dir))!.epoch!.confirmationCheckedAt, 300)

  // Anchors confirmationCheckedAt to the observation timestamp instead of the later snapshot write time.
  await recordSubmitHealth(dir, {
    errors: [{ error: new Error('tx timed out') }], epoch: { epoch: '7', endsAt: 10_000 }, unsubmittedModels: ['model-a'],
    confirmations: [{ id: 'b', endsAt: 300 }], confirmationCheckedAt: 400,
  }, 1_000)
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.confirmations, [{ id: 'b', endsAt: 300 }, { id: 'a', endsAt: 1_800, over: 'settled' }])
  assert.equal((await readVerifierHealth(dir))!.epoch!.confirmationCheckedAt, 400)

  // A turn the chain is past by the scan was missed, not settled.
  await recordSubmitHealth(dir, {
    errors: [], epoch: { epoch: '7', endsAt: 10_000 }, confirmations: [], confirmationCheckedAt: 400_000,
  }, 500_000)
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.confirmations!.map(({ over }) => over), ['missed', 'settled'])
})

test('gas_out stays active across unrelated errors until a fresh top-up or successful send', async () => {
  // Failed for insufficient funds even though balance was above LOW_GAS_WEI (0.001 ETH).
  await recordSubmitHealth(dir, {
    errors: [{ error: coded('insufficient funds for gas', 'INSUFFICIENT_FUNDS') }],
    auditorAddress: '0xa',
    ethBalanceWei: 1_500_000_000_000_000n,
  }, 100)
  assert.deepEqual((await submit()).gasOut, { at: 100, balanceWei: '1500000000000000' })
  assert.equal((await submit()).ethBalanceAt, 100)

  // Next submit fails on initial RPC read before reading balance: gasOut stays active, ethBalanceAt stays stale.
  await recordSubmitHealth(dir, { errors: [{ error: coded('rpc down', 'TIMEOUT') }] }, 200)
  assert.equal((await submit()).kind, 'rpc_error')
  assert.equal((await submit()).ethBalanceWei, '1500000000000000')
  assert.equal((await submit()).ethBalanceAt, 100)
  assert.deepEqual((await submit()).gasOut, { at: 100, balanceWei: '1500000000000000' })

  // Same balance read before an unrelated error still does not clear gasOut.
  await recordSubmitHealth(dir, {
    errors: [{ error: new Error('PINATA_JWT is required') }],
    auditorAddress: '0xa',
    ethBalanceWei: 1_500_000_000_000_000n,
  }, 300)
  assert.equal((await submit()).ethBalanceAt, 300)
  assert.deepEqual((await submit()).gasOut, { at: 100, balanceWei: '1500000000000000' })

  // A fresh higher balance above LOW_GAS_WEI clears gasOut.
  await recordSubmitHealth(dir, {
    errors: [{ error: new Error('PINATA_JWT is required') }],
    auditorAddress: '0xa',
    ethBalanceWei: 5_000_000_000_000_000n,
  }, 400)
  assert.equal((await submit()).gasOut, null)
  assert.equal((await submit()).ethBalanceAt, 400)

  // A successful on-chain send also clears gasOut even if the balance did not increase.
  await recordSubmitHealth(dir, {
    errors: [{ error: coded('insufficient funds for gas', 'INSUFFICIENT_FUNDS') }],
    auditorAddress: '0xa',
    ethBalanceWei: 2_000_000_000_000_000n,
  }, 500)
  assert.ok((await submit()).gasOut !== null)
  await recordSubmitHealth(dir, {
    errors: [],
    auditorAddress: '0xa',
    ethBalanceWei: 1_800_000_000_000_000n,
    sent: true,
  }, 600)
  assert.equal((await submit()).gasOut, null)

  // Out of gas while the balance could not be read: a later reading alone is no proof of a top-up.
  const outOfGas = coded('insufficient funds for gas', 'INSUFFICIENT_FUNDS')
  await recordSubmitHealth(dir, { errors: [{ error: outOfGas }], auditorAddress: '0xb' }, 700)
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xb', ethBalanceWei: 5_000_000_000_000_000n, idle: true }, 800)
  assert.deepEqual([(await submit()).kind, (await submit()).gasOut], ['gas_out', { at: 700, balanceWei: null }])

  // Nor is an older, lower reading of the same signer the balance at the failure.
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xc', ethBalanceWei: 2_000_000_000_000_000n, sent: true }, 900)
  await recordSubmitHealth(dir, { errors: [{ error: outOfGas }], auditorAddress: '0xc' }, 1_000)
  await recordSubmitHealth(dir, { errors: [], auditorAddress: '0xc', ethBalanceWei: 5_000_000_000_000_000n, idle: true }, 1_100)
  const { recovered } = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, 1_100)
  assert.ok(!recovered.some((entry) => entry.type === 'verifier.gas_ok'))
  assert.equal((await submit()).kind, 'gas_out')

  // The same key read from the data dir first and from a keystore then is the same wallet, so the same balance is no top-up.
  const buyer = { auditorAddress: '0xd', ethBalanceWei: 1_500_000_000_000_000n }
  await recordSubmitHealth(dir, { errors: [{ error: outOfGas }], ...buyer, auditorUsesBuyerIdentity: true }, 1_200)
  await recordSubmitHealth(dir, { errors: [], ...buyer, auditorUsesBuyerIdentity: false, idle: true }, 1_300)
  const sameKey = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, 1_300)
  assert.deepEqual([sameKey.issues.map((issue) => issue.type), sameKey.recovered], [['verifier.gas_out'], []])
})

test('confirmationTurns names each confirmation this CLI can run and when its turn ends', () => {
  const servicesFor = (model: string) => (model === 'model-a' ? ['model-a', 'model-a-fast'] : [])
  const waiting = (model: string, service: string, turnEndsAt: number | null, round = 1) => ({
    mine: true, model, modelHash: modelHash(model), agentId: 7n, serviceHash: serviceHash(service), round, turnEndsAt,
  })
  assert.deepEqual(confirmationTurns([], servicesFor, 10_000), [])
  const turns = (entries: Parameters<typeof confirmationTurns>[0]) => confirmationTurns(entries, servicesFor, 10_000)
  assert.deepEqual(turns([
    waiting('model-a', 'model-a-unconfigured', 2_000), waiting('model-a', 'model-a', 6_000), waiting('model-b', 'model-b', 2_000),
  ]).map(({ endsAt }) => endsAt), [6_000], 'ignores unconfigured service reports for the same model and seller')
  assert.deepEqual(turns([waiting('model-a', 'model-a', null), waiting('model-a', 'model-a-fast', 20_000)]).map(({ endsAt }) => endsAt), [10_000, 10_000], 'the epoch ends every turn')
  const ids = turns([waiting('model-a', 'model-a', 1), waiting('model-a', 'model-a-fast', 1), waiting('model-a', 'model-a', 1, 2)]).map(({ id }) => id)
  assert.equal(new Set(ids).size, 3, 'another service or report round is another confirmation')
})

test('a submit that records no health of its own clears the models it sent, but only once every run is covered', async () => {
  const manifest = (runId: string) => ({
    version: 1, kind: 'antseed-verifier-run-manifest', runId, state: 'completed', epoch: '7', epochSource: 'onchain',
    startedAt: '2026-11-01T10:00:00.000Z', completedAt: '2026-11-01T11:00:00.000Z', models: [], modelOrder: [],
  }) as unknown as VerifierRunManifestV1
  const [first, second] = [`0x${'a'.repeat(64)}`, `0x${'b'.repeat(64)}`]
  const pending = async () => (await readVerifierHealth(dir))!.epoch!.unsubmittedModels
  await writeVerifierRunManifest(dir, manifest(first))
  await writeVerifierRunManifest(dir, manifest(second))
  await updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '7', endsAt: 1_000, unsubmittedModels: ['model-a', 'model-b'] }) }))

  await recordSubmittedRuns(dir, '7', [first])
  await clearSubmittedModels(dir, { epoch: '7', unsubmittedModels: ['model-a', 'model-b'] })
  assert.deepEqual(await pending(), ['model-a', 'model-b'], 'another run is still unsent')

  await recordSubmittedRuns(dir, '7', [second])
  await clearSubmittedModels(dir, { epoch: '6', unsubmittedModels: ['model-a', 'model-b'] })
  assert.deepEqual(await pending(), ['model-a', 'model-b'], 'another epoch changes nothing')
  await clearSubmittedModels(dir, { epoch: '7', unsubmittedModels: ['model-a'] })
  assert.deepEqual(await pending(), ['model-b'], 'a model audited during the submit stays listed')
})

test('the confirmation deadline counts every supported service of a seller, not only the one audited first', () => {
  const waiting = (service: string, turnEndsAt: number) => ({
    mine: true, model: 'model-a', agentId: 7n, serviceHash: serviceHash(service), modelHash: modelHash('model-a'), turnEndsAt,
  }) as PendingConfirmation
  const pending = [waiting('model-a', 9_000), waiting('model-a-fast', 3_000)]
  const servicesFor = () => ['model-a', 'model-a-fast']
  assert.equal(confirmationTargetsByModel(pending, servicesFor).get('model-a')!.size, 1, 'one confirmation per seller and model a run')
  assert.deepEqual(confirmationTurns(pending, servicesFor, 10_000).map(({ endsAt }) => endsAt), [9_000, 3_000])
  assert.deepEqual(confirmationTurns(pending.map((entry) => ({ ...entry, mine: false })), servicesFor, 10_000), [])
})

test('the snapshot names no RPC host: not the one a local-fork check refuses, nor one in a socket or TLS error', async () => {
  const rpc = 'https://rpc.private-host.example:8443/key'
  const refused = [
    () => testPublicationFor({ directory: '/d', gatewayUrl: 'http://127.0.0.1:1' }, rpc),
    () => testTimingFor({ sellerRetrySpacingSeconds: 1 }, rpc),
  ]
  for (const check of refused) {
    let error: unknown
    try { check() } catch (thrown) { error = thrown }
    assert.match((error as Error).message, /not rpc\.private-host\.example:8443\. Remove it/, 'the operator sees the host locally')
    await recordSubmitHealth(dir, { errors: [{ error }] })
    assert.match((await submit()).message!, /must be on this machine \(127\.0\.0\.1 or localhost\), not the configured RPC\. Remove it/)
    assert.doesNotMatch(await readFile(verifierHealthPath(dir), 'utf8'), /private-host/)
  }
  for (const message of [
    'getaddrinfo ENOTFOUND rpc.private-host.example',
    'connect ECONNREFUSED rpc.private-host.example:8443',
    "Hostname/IP does not match certificate's altnames: Host: rpc.private-host.example. is not in the cert's altnames: DNS:private-host.example",
  ]) assert.doesNotMatch(healthMessage(message), /private-host/, message)
  assert.equal(healthMessage('connect ECONNREFUSED 127.0.0.1:8377'), 'connect ECONNREFUSED 127.0.0.1:8377', 'this machine says which program is down')
  assert.match(healthMessage('the chain RPC must be on this machine (127.0.0.1 or localhost), not the default Base RPC'), /not the default Base RPC$/)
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

test('a submit of one run clears the models it finished, though an older run of the epoch was never submitted', async () => {
  const [older, latest] = [`0x${'a'.repeat(64)}`, `0x${'b'.repeat(64)}`]
  const writeRun = async (runId: string, hour: number, sellers: Record<string, string[]>) => {
    const at = `2026-11-01T${hour}:00:00.000Z`
    const models = await Promise.all(Object.entries(sellers).map(async ([model, peerIds]) => {
      const summaryPath = join(dir, `${runId}-${model}.summary.json`)
      await writeFile(summaryPath, JSON.stringify({
        version: 1, kind: 'antseed-verifier-model-summary', runId, epoch: '7', model, startedAt: at, completedAt: at, failures: [], skipped: [],
        cost: emptyAuditCostSummary(),
        results: peerIds.map((peerId) => ({ peerId, agentId: '7', service: model, status: 'SAME', auditId: `${runId}-${model}-${peerId}`, outcomeReason: null })),
      }))
      return { model, summaryPath }
    }))
    await writeVerifierRunManifest(dir, {
      version: 1, kind: 'antseed-verifier-run-manifest', runId, state: 'completed', epoch: '7', epochSource: 'onchain',
      startedAt: at, completedAt: at, models, modelOrder: Object.keys(sellers),
    } as unknown as VerifierRunManifestV1)
  }
  // model-a: the latest run replaced every result. model-b: one seller only has the older run's.
  await writeRun(older, 10, { 'model-a': ['p1'], 'model-b': ['p1', 'p2'] })
  await writeRun(latest, 12, { 'model-a': ['p1'], 'model-b': ['p1'] })
  const list = () => updateVerifierHealth(dir, () => ({ epoch: epochHealth(undefined, { epoch: '7', endsAt: 1_000, unsubmittedModels: ['model-a', 'model-b'] }) }))
  const pending = async () => (await readVerifierHealth(dir))!.epoch!.unsubmittedModels
  await list()
  await recordSubmittedRuns(dir, '7', [latest])
  await clearSubmittedModels(dir, { epoch: '7', unsubmittedModels: ['model-a', 'model-b'] }, { runIds: [latest], unsubmittedModels: [] })
  assert.deepEqual(await pending(), ['model-b'])
  await list()
  await clearSubmittedModels(dir, { epoch: '7', unsubmittedModels: ['model-a', 'model-b'] }, { runIds: [latest], unsubmittedModels: ['model-a'] })
  assert.deepEqual(await pending(), ['model-a', 'model-b'], 'a result this submit could not send keeps its model listed')
  await clearSubmittedModels(dir, { epoch: '7', unsubmittedModels: ['model-a', 'model-b'] }, { runIds: [older], unsubmittedModels: [] })
  assert.deepEqual(await pending(), [], 'nothing is left once both are on-chain')
})

test('the snapshot repeats no field of a reference response: not the provider that answered, nor why it stopped', async () => {
  const label = 'PRIVATE-PROVIDER-LABEL 9'
  const error = new PinnedProviderMismatchError('model-a', label, ['provider-a'])
  assert.match(error.message, /from provider PRIVATE-PROVIDER-LABEL 9, outside the pinned providers provider-a/, 'the operator sees it locally')
  const alerted = 'the reference endpoint answered from a provider outside the pinned ones; see local verifier logs for details'
  assert.equal(healthMessage(error), alerted)
  assert.equal(healthMessage(new Error(`enrollment failed: ${label}`, { cause: error })), alerted)
  // A failed audit keeps only the text of its error.
  await recordRunHealth(dir, { failedModels: new Map([['model-a', error.message]]), depositShortfall: null })
  const checked = checkVerifier({ health: (await readVerifierHealth(dir))!, watchAlive: true }, Date.now())
  assert.deepEqual(checked.issues.map((issue) => issue.message), [`model-a: ${alerted}.`])
  assert.doesNotMatch(await readFile(verifierHealthPath(dir), 'utf8') + JSON.stringify(checked), /PRIVATE/)
  assert.equal(healthMessage('reference endpoint returned no text content: {"finishReason":"PRIVATE"}'), 'reference endpoint returned no text content')
})

test('a run and a submit that scan side by side keep the later scan, whichever writes last', async () => {
  const epoch = { epoch: '7', endsAt: 10_000 }
  const older = { confirmations: [{ id: 'a', endsAt: 9_000 }], confirmationCheckedAt: 100_000, confirmationChainNow: 100 }
  const newer = { confirmations: [{ id: 'b', endsAt: 9_500 }], confirmationCheckedAt: 200_000, confirmationChainNow: 200 }
  const scans = async () => {
    const { confirmations, confirmationCheckedAt, confirmationChainNow, unsubmittedModels } = (await readVerifierHealth(dir))!.epoch!
    return [confirmations, confirmationCheckedAt, confirmationChainNow, unsubmittedModels]
  }
  const byRun = (scan: typeof older) => updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { ...epoch, ...scan, addUnsubmittedModels: ['model-run'] }, 300_000) }))
  const bySubmit = (scan: typeof older) => recordSubmitHealth(dir, { errors: [], epoch, ...scan, unsubmittedModels: ['model-submit'] }, 300_000)
  for (const [write, models] of [[byRun, ['model-submit', 'model-run']], [bySubmit, ['model-submit']]] as const) {
    await updateVerifierHealth(dir, () => ({ epoch: undefined }))
    await (write === byRun ? bySubmit : byRun)(newer)
    await write(older)
    assert.deepEqual(await scans(), [newer.confirmations, 200_000, 200, models], 'the older scan is dropped, the rest of its write is kept')
  }
  await updateVerifierHealth(dir, () => ({ epoch: undefined }))
  await byRun(older)
  await bySubmit(newer)
  assert.deepEqual((await scans()).slice(0, 3), [[...newer.confirmations, { ...older.confirmations[0], over: 'settled' }], 200_000, 200])
  // Another epoch's scan is no measure for this one.
  await updateVerifierHealth(dir, (current) => ({ epoch: epochHealth(current.epoch, { epoch: '8', endsAt: 20_000, ...older }) }))
  assert.deepEqual((await scans()).slice(0, 2), [older.confirmations, 100_000])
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

test('a newer result listed while a scoped submit clears its models stays listed', async () => {
  const epoch = { epoch: '7', endsAt: 10_000 }
  const list = (current: Parameters<typeof epochHealth>[0], models: string[], at: number) => epochHealth(current, { ...epoch, addUnsubmittedModels: models }, at)
  await updateVerifierHealth(dir, () => ({ epoch: list(undefined, ['model-a', 'model-b'], 100) }))
  const before = (await readVerifierHealth(dir))!
  // Held here, so the clear has checked what is covered (everything: no run is recorded) and waits to write.
  const lock = await acquirePidFileLock(join(dir, '.health.lock'))
  const clearing = clearSubmittedModels(dir, before.epoch!)
  await new Promise((resolve) => setTimeout(resolve, 100))
  await writeJsonAtomic(verifierHealthPath(dir), { ...before, epoch: list(before.epoch, ['Model-A'], 200) })
  await lock.release()
  await clearing
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.unsubmittedModels, ['model-a'])
  await clearSubmittedModels(dir, (await readVerifierHealth(dir))!.epoch!)
  assert.deepEqual((await readVerifierHealth(dir))!.epoch!.unsubmittedModels, [], 'cleared by the submit that saw it')
})
