import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { EpochHealth, RunHealth, SubmitHealth, VerifierHealthV1, WatchHealth } from '../../verifier/health.js'
import { checkVerifier, createVerifierReader, verifierSummary, type VerifierSnapshot } from './verifier.js'

const NOW = Date.UTC(2026, 10, 10, 12)
const MINUTE = 60_000
const HOUR = 60 * MINUTE

const watch = (change: Partial<WatchHealth> = {}): WatchHealth => ({
  pid: 42, intervalMs: 10 * MINUTE, startedAt: NOW - HOUR, lastTickStartedAt: NOW - 3 * MINUTE, lastTickFinishedAt: NOW - 2 * MINUTE, tickCount: 3, ...change,
})
const run = (change: Partial<RunHealth> = {}): RunHealth => ({
  at: NOW, ok: false, kind: 'failed', consecutiveRpcErrors: 0, message: 'the run stopped with an error', failedModels: [], depositShortfall: null, ...change,
})
const submit = (change: Partial<SubmitHealth> = {}): SubmitHealth => ({
  at: NOW, ok: true, kind: 'ok', consecutiveStuckTicks: 0, consecutiveRpcErrors: 0, pendingTxCount: 0, message: null,
  ethBalanceWei: '5000000000000000', auditorAddress: '0xauditor', gasOut: null, unsentPreviousEpoch: null, ...change,
})
const epoch = (change: Partial<EpochHealth> = {}): EpochHealth => ({
  epoch: '7', endsAt: NOW / 1_000 + 24 * 3_600, unsubmittedModels: [], confirmation: null, ...change,
})
const snapshot = (sections: Partial<VerifierHealthV1>, watchAlive = true): VerifierSnapshot => ({ health: { version: 1, updatedAt: NOW - 2 * MINUTE, ...sections }, watchAlive })
const incidents = (sections: Partial<VerifierHealthV1>, alive = true) => checkVerifier(snapshot(sections, alive), NOW).issues.map((issue) => issue.incident)
const recoveries = (sections: Partial<VerifierHealthV1>, alive = true) => checkVerifier(snapshot(sections, alive), NOW).recovered.map((entry) => entry.type)

test('a host has a verifier while a watch holds the lock or once one has recorded itself', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-gateway-verifier-'))
  try {
    const evidenceDir = join(dir, 'verifier', 'evidence')
    const read = (alive: boolean, env: NodeJS.ProcessEnv = {}) => createVerifierReader({ dataDir: dir, env, alive: () => alive })()
    assert.equal(await read(true), null)
    await mkdir(evidenceDir, { recursive: true })
    await writeFile(join(evidenceDir, '.watch.lock'), JSON.stringify({ pid: 42 }))
    assert.deepEqual(await read(true), { health: null, watchAlive: true, unmonitored: true })
    assert.equal(await read(false), null, 'a lock a dead process left')

    // A `verifier run` by hand is no verifier service.
    await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, run: run() }))
    assert.equal(await read(false), null)
    await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, watch: watch() }))
    assert.equal((await read(false))?.watchAlive, false, 'a crashed watch is still reported')
    await rm(join(evidenceDir, '.watch.lock'))
    for (const pid of [0, -1, '42']) {
      await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, watch: { ...watch(), pid } }))
      assert.equal((await read(true))?.watchAlive, false, `${pid} is no process id`)
    }
    await writeFile(join(evidenceDir, 'health.json'), '{')
    await assert.rejects(read(true), 'an unreadable file does not mean there is no verifier')
    await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, watch: watch() }))

    assert.equal(await createVerifierReader({ dataDir: join(dir, 'other'), env: {}, alive: () => true })(), null)
    assert.ok(await createVerifierReader({ dataDir: join(dir, 'other'), env: { ANTSEED_VERIFIER_DATA_DIR: dir }, alive: () => true })())
    assert.ok(await createVerifierReader({ dataDir: join(dir, 'other'), config: { evidenceDir }, env: {}, alive: () => true })())

    // Configured verifier before watch has ever run: available for alert setup without firing verifier.stopped.
    const fresh = join(dir, 'fresh')
    assert.equal(await createVerifierReader({ dataDir: fresh, config: {}, env: {}, alive: () => false })(), null, 'empty default config is no verifier')
    assert.deepEqual(
      await createVerifierReader({ dataDir: fresh, config: { referenceEndpoint: { baseUrl: 'https://ref.example/v1' } }, env: {}, alive: () => false })(),
      { health: null, watchAlive: false },
    )
    assert.deepEqual(
      await createVerifierReader({ dataDir: fresh, config: { keystore: '/path/to/ks' }, env: {}, alive: () => false })(),
      { health: null, watchAlive: false },
    )
    assert.deepEqual(
      await createVerifierReader({ dataDir: fresh, config: { auditor: '0x0000000000000000000000000000000000000001' }, env: {}, alive: () => false })(),
      { health: null, watchAlive: false },
    )
    assert.deepEqual(
      await createVerifierReader({ dataDir: fresh, env: { ANTSEED_VERIFIER_DATA_DIR: fresh }, alive: () => false })(),
      { health: null, watchAlive: false },
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stopped: a dead process, or no tick for two intervals; a long tick gets longer', () => {
  assert.deepEqual(recoveries({ watch: watch() }), ['verifier.running'])
  assert.deepEqual(incidents({ watch: watch() }, false), ['verifier.stopped'])
  const idle = (ms: number) => incidents({ watch: watch({ lastTickStartedAt: NOW - ms - 1, lastTickFinishedAt: NOW - ms }) })
  assert.deepEqual(idle(19 * MINUTE), [])
  assert.deepEqual(idle(21 * MINUTE), ['verifier.stopped'])
  const ticking = (ms: number) => checkVerifier({
    health: { version: 1, updatedAt: NOW - ms, watch: watch({ lastTickStartedAt: NOW - ms, lastTickFinishedAt: null }) }, watchAlive: true,
  }, NOW).issues.length
  const message = (alive: boolean) => checkVerifier(snapshot({ watch: watch({ lastTickStartedAt: 0, lastTickFinishedAt: 1 }) }, alive), NOW).issues[0]!.message
  assert.match(message(true), / Restart antseed verifier watch\.$/, 'the stuck process still holds the lock')
  assert.match(message(false), / Start antseed verifier watch again\.$/)
  assert.equal(ticking(80 * MINUTE), 0)
  assert.equal(ticking(100 * MINUTE), 1)
  // A long active tick stays healthy while actual audit/build progress keeps arriving.
  const longTickWithProgress = checkVerifier({
    health: {
      version: 1,
      updatedAt: NOW - 10 * MINUTE,
      watch: watch({ lastTickStartedAt: NOW - 150 * MINUTE, lastTickFinishedAt: null, lastProgressAt: NOW - 10 * MINUTE }),
    },
    watchAlive: true,
  }, NOW)
  assert.deepEqual(longTickWithProgress.issues, [])
  assert.deepEqual(longTickWithProgress.recovered.map((entry) => entry.type), ['verifier.running'])
  // An unrelated snapshot write (`updatedAt`) or an earlier tick's progress does not hide a stalled live process.
  const stalledWithFreshUpdatedAt = checkVerifier({
    health: {
      version: 1,
      updatedAt: NOW - MINUTE,
      watch: watch({ lastTickStartedAt: NOW - 100 * MINUTE, lastTickFinishedAt: null, lastProgressAt: NOW - 120 * MINUTE }),
    },
    watchAlive: true,
  }, NOW)
  assert.deepEqual(stalledWithFreshUpdatedAt.issues.map((issue) => issue.incident), ['verifier.stopped'])
  assert.deepEqual(incidents({ watch: watch({ once: true }) }, false), [], '--once is gone between ticks on purpose')
  assert.deepEqual(recoveries({ watch: watch({ once: true }) }, false), [], '--once never falsely resolves verifier.stopped')
  assert.deepEqual(recoveries({ watch: watch({ once: true }) }, true), [], 'a running --once tick is not a continuous watch')
})

test('runs: a shortfall, a failure, and RPC errors only from the second in a row', () => {
  const check = (change: Partial<RunHealth>) => {
    const { issues, recovered, closed } = checkVerifier(snapshot({ run: run(change) }), NOW)
    return [issues.map(({ incident }) => incident), recovered.map(({ type }) => type), closed]
  }
  const rpc = { kind: 'rpc_error' as const, consecutiveRpcErrors: 1 }
  assert.deepEqual(check({ kind: 'deposit_shortfall', depositShortfall: 'x' }), [['verifier.deposit_shortfall'], [], []])
  assert.deepEqual(check({}), [['verifier.run_failed'], ['verifier.deposit_ok'], []], 'a failure for another reason keeps no covered shortfall open')
  assert.deepEqual(check(rpc), [[], ['verifier.deposit_ok'], []], 'one RPC error says nothing of an open failure')
  assert.deepEqual(check({ ...rpc, depositShortfall: '$2.00 needed' }), [['verifier.deposit_shortfall'], [], []], 'nor of an open shortfall: the run stopped before it read the deposit')
  assert.deepEqual(check({ ...rpc, consecutiveRpcErrors: 2 })[0], ['verifier.run_failed'])
  assert.deepEqual(check({ ok: true, kind: 'ok' }), [[], ['verifier.deposit_ok'], ['verifier.run_failed']], 'a failure that is over closes quietly')
  assert.equal(
    checkVerifier(snapshot({ run: run() }), NOW).issues[0]!.message,
    'The run stopped with an error. See the output of verifier watch, or antseed verifier logs on its host.',
  )
})

test('gas: low under 0.001 ETH, out when a submit could not pay, unknown when unread', () => {
  const gas = (change: Partial<SubmitHealth>) => {
    const { issues, closed, recovered } = checkVerifier(snapshot({ submit: submit({ kind: 'rpc_error', ok: false, ...change }) }), NOW)
    return [issues.map(({ type }) => type), closed, recovered.map(({ type }) => type)]
  }
  assert.deepEqual(gas({ ethBalanceWei: '999999999999999' }), [['verifier.gas_low'], ['verifier.gas_out'], []])
  assert.deepEqual(gas({ ethBalanceWei: '1000000000000000' }), [[], [], ['verifier.gas_ok']])
  assert.deepEqual(gas({ gasOut: { balanceWei: '5000000000000000' } }), [['verifier.gas_out'], ['verifier.gas_low'], []], 'out of gas for a dearer transaction')
  assert.deepEqual(gas({ ethBalanceWei: 'abc' }), [[], [], []])
  assert.deepEqual(gas({ ethBalanceWei: null }), [[], [], []])

  // Whose wallet a keystore holds is not known for sure, so no alert names its address.
  for (const change of [{ ethBalanceWei: '1' }, { gasOut: { balanceWei: '1' } }]) {
    const [issue] = checkVerifier(snapshot({ submit: submit(change) }), NOW).issues
    assert.doesNotMatch(JSON.stringify(issue), /0xauditor|auditor_address/)
    assert.match(issue!.message, /Top up ETH on Base in the wallet of your separate approved auditor keystore \(verifier\.keystore\).*not the buyer’s wallet/)
  }

  // When submit fell back to the buyer signing identity, gas alerts never direct ETH to that hot wallet.
  const buyerGasLow = checkVerifier(snapshot({
    submit: submit({ ethBalanceWei: '500000000000000', auditorAddress: '0xbuyer', usesBuyerIdentity: true }),
  }), NOW).issues
  assert.equal(buyerGasLow.length, 1)
  assert.equal(buyerGasLow[0]!.type, 'verifier.gas_low')
  assert.ok(!('auditor_address' in buyerGasLow[0]!.data))
  assert.doesNotMatch(buyerGasLow[0]!.message, /0xbuyer|Send ETH on Base to/)
  assert.match(buyerGasLow[0]!.message, /separate approved auditor keystore/)

  const buyerGasOut = checkVerifier(snapshot({
    submit: submit({ ok: false, kind: 'gas_out', gasOut: { balanceWei: '0' }, ethBalanceWei: '0', auditorAddress: '0xbuyer', usesBuyerIdentity: true }),
  }), NOW).issues
  assert.equal(buyerGasOut.length, 1)
  assert.equal(buyerGasOut[0]!.type, 'verifier.gas_out')
  assert.ok(!('auditor_address' in buyerGasOut[0]!.data))
  assert.doesNotMatch(buyerGasOut[0]!.message, /0xbuyer|Send ETH on Base to/)
  assert.match(buyerGasOut[0]!.message, /separate approved auditor keystore/)
})

test('submits: failed, stuck or unreachable twice in a row, and an epoch\'s lost results', () => {
  const failing = (change: Partial<SubmitHealth>) => incidents({ submit: submit({ ok: false, message: 'x', ...change }) })
  assert.deepEqual(failing({ kind: 'failed' }), ['verifier.submit_failed'])
  assert.deepEqual(failing({ kind: 'stuck_tx', consecutiveStuckTicks: 1 }), [])
  assert.deepEqual(failing({ kind: 'stuck_tx', consecutiveStuckTicks: 2 }), ['verifier.submit_failed'])
  assert.deepEqual(failing({ kind: 'rpc_error', consecutiveRpcErrors: 1 }), [])
  assert.deepEqual(failing({ kind: 'rpc_error', consecutiveRpcErrors: 2 }), ['verifier.submit_failed'])
  assert.deepEqual(checkVerifier(snapshot({ submit: submit() }), NOW).closed, ['verifier.submit_failed'])
  assert.deepEqual(incidents({ submit: submit({ unsentPreviousEpoch: { epoch: '6', summary: 'model-a' } }) }), ['verifier.epoch_unsent:6'])
})

test('deadlines: unsent models in the last 2 hours and a confirmation in its last 3, each its own incident', () => {
  const at = NOW / 1_000
  const check = (change: Partial<EpochHealth>) => checkVerifier(snapshot({ epoch: epoch(change) }), NOW).issues
  const ends = (hours: number, models = ['model-a']) => check({ endsAt: at + hours * 3_600, unsubmittedModels: models })
  assert.deepEqual([ends(3), ends(1, []), ends(-1)], [[], [], []])
  assert.deepEqual(ends(2).map(({ incident }) => incident), ['verifier.deadline_risk:7'])
  // Says what to do, in the message Telegram, email and webhooks all carry.
  assert.equal(ends(1)[0]!.message, 'Epoch 7 ends in 1 h 0 min and 1 model is not submitted: model-a. '
    + 'Send finished results with antseed verifier submit; if audits are still open, finish them with antseed verifier run first.')
  assert.match(ends(1, ['model-a', 'model-b'])[0]!.message, /2 models are not submitted: model-a, model-b\. /)

  const confirms = (left: number, checkedAgo = 0, lag = 0) => check({
    confirmation: { endsAt: at - checkedAgo + left, checkedAt: NOW - checkedAgo * 1_000, chainNow: at - checkedAgo - lag },
  })
  assert.deepEqual(confirms(4 * 3_600), [])
  assert.deepEqual(confirms(4 * 3_600, 2 * 3_600).map(({ incident }) => incident), ['verifier.deadline_risk:7:confirmation'], 'counted down since the scan')
  assert.equal(confirms(3_600)[0]!.message, 'A DIFF waits for this auditor’s confirmation, due in 1 h 0 min. '
    + 'Confirm it with antseed verifier run, then send it with antseed verifier submit.')
  assert.equal(confirms(3_600, 0, 60)[0]!.data['confirmation_remaining_seconds'], 3_660, 'in chain time, which the RPC may report late')
  assert.deepEqual(confirms(3_600, 2 * 3_600), [], 'another auditor\'s turn now')
  assert.deepEqual(check({ confirmation: { endsAt: null, checkedAt: NOW, chainNow: at } }), [], 'none waits')
  assert.deepEqual(
    check({ endsAt: at + 3_600, unsubmittedModels: ['model-a'], confirmation: { endsAt: at + 3_600, checkedAt: NOW, chainNow: at } }).map(({ incident }) => incident),
    ['verifier.deadline_risk:7', 'verifier.deadline_risk:7:confirmation'],
  )
})

test('the console summary lists the issues without their data', () => {
  assert.deepEqual(verifierSummary(snapshot({ watch: watch(), epoch: epoch() }), NOW), { running: true, lastTickAt: NOW - 2 * MINUTE, epoch: '7', issues: [] })
  const stopped = verifierSummary(snapshot({ watch: watch() }, false), NOW)
  assert.equal(stopped.running, false)
  assert.deepEqual(Object.keys(stopped.issues[0]!), ['code', 'severity', 'title', 'message'])
  assert.deepEqual(verifierSummary({ health: null, watchAlive: true }, NOW), { running: true, lastTickAt: null, epoch: null, issues: [] })
  assert.deepEqual(verifierSummary({ health: null, watchAlive: false }, NOW), { running: false, notStarted: true, lastTickAt: null, epoch: null, issues: [] })
  assert.deepEqual(checkVerifier({ health: null, watchAlive: false }, NOW), { issues: [], recovered: [], closed: [] })
  const trialFailed = verifierSummary(snapshot({ run: run() }, false), NOW)
  assert.equal(trialFailed.running, false)
  assert.equal(trialFailed.notStarted, true)
  assert.deepEqual(trialFailed.issues.map((issue) => issue.code), ['verifier.run_failed'])

  const oneShotDone = verifierSummary(snapshot({ watch: watch({ once: true }), epoch: epoch() }, false), NOW)
  assert.deepEqual(oneShotDone, { running: false, idle: true, lastTickAt: NOW - 2 * MINUTE, epoch: '7', issues: [] })
  const oneShotRunning = verifierSummary(snapshot({ watch: watch({ once: true }), epoch: epoch() }, true), NOW)
  assert.deepEqual(oneShotRunning, { running: true, lastTickAt: NOW - 2 * MINUTE, epoch: '7', issues: [] })
})

test('a watch that holds the lock without a record of its own runs unmonitored, whatever an earlier watch recorded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-gateway-verifier-'))
  try {
    const evidenceDir = join(dir, 'verifier', 'evidence')
    await mkdir(evidenceDir, { recursive: true })
    const read = async (pids: number[]) => (await createVerifierReader({ dataDir: dir, env: {}, alive: (pid) => pids.includes(pid) })())!
    // A watch of this CLI (42) crashed long ago; one of an older CLI (43) was started since.
    const stale = watch({ lastTickStartedAt: NOW - 50 * HOUR, lastTickFinishedAt: NOW - 49 * HOUR })
    await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, watch: stale, run: run(), epoch: epoch() }))
    await writeFile(join(evidenceDir, '.watch.lock'), JSON.stringify({ pid: 43 }))

    const legacy = await read([43])
    const { issues, recovered } = checkVerifier(legacy, NOW)
    assert.deepEqual(issues.map((issue) => issue.type), ['verifier.run_failed'], 'what runs recorded still counts')
    assert.deepEqual(recovered.find((entry) => entry.type === 'verifier.running')?.incidents, ['verifier.stopped'])
    const summary = verifierSummary(legacy, NOW)
    assert.deepEqual([summary.running, summary.unmonitored, summary.notStarted, summary.lastTickAt, summary.epoch], [true, true, undefined, null, '7'])

    // Without any snapshot, too.
    await rm(join(evidenceDir, 'health.json'))
    assert.deepEqual(verifierSummary(await read([43]), NOW), { running: true, unmonitored: true, lastTickAt: null, epoch: null, issues: [] })
    assert.deepEqual(checkVerifier(await read([43]), NOW).recovered.map((entry) => entry.type), ['verifier.running'])

    // A monitored watch, and one that is gone with its lock left behind.
    await writeFile(join(evidenceDir, 'health.json'), JSON.stringify({ version: 1, updatedAt: NOW, watch: watch() }))
    assert.equal(verifierSummary(await read([42, 43]), NOW).unmonitored, undefined)
    assert.deepEqual(checkVerifier(await read([]), NOW).issues.map((issue) => issue.type), ['verifier.stopped'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
