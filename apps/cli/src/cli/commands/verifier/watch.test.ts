import assert from 'node:assert/strict'
import test from 'node:test'
import { Command } from 'commander'
import type { AntseedConfig } from '../../../config/types.js'
import { NEXT_EPOCH_GRACE_SECONDS, configuredWatchSteps, nextWatchTickDelayMs, parseWatchInterval, registerVerifierWatchCommand, resolveWatchAuditor, runExchangeLoop, runWatchLoop, unlockWatchKeystore, watchKeystoreToUnlock, watchStepArgs, watchSteps, type WatchStep } from './watch.js'

const GLOBALS = { config: '/cfg/config.json', dataDir: '/data', verbose: false }

test('watch runs then submits every tick, keeps going after a failed step, and stops when aborted', async () => {
  const controller = new AbortController()
  const steps: string[] = []
  const sleeps: number[] = []
  const codes: Record<WatchStep, number[]> = { 'epoch record': [], run: [1, 0, 0], exchange: [], submit: [0, 1, 0], tee: [] }
  const logs: string[] = []
  const { ticks } = await runWatchLoop({
    intervalMs: 600_000,
    once: false,
    signal: controller.signal,
    log: (line) => logs.push(line),
    step: async (step) => {
      steps.push(step)
      return codes[step].shift() ?? 0
    },
    sleep: async (ms) => {
      sleeps.push(ms)
      if (sleeps.length === 3) controller.abort()
    },
  })
  assert.equal(ticks, 3)
  assert.deepEqual(steps, ['run', 'submit', 'run', 'submit', 'run', 'submit'])
  assert.deepEqual(sleeps, [600_000, 600_000, 600_000])
  assert.equal(logs.filter((line) => /exited with 1/.test(line)).length, 2)
})

test('watch --once runs one tick without sleeping', async () => {
  const steps: string[] = []
  const { ticks, failed } = await runWatchLoop({
    intervalMs: 60_000,
    once: true,
    signal: new AbortController().signal,
    log: () => {},
    step: async (step) => { steps.push(step); return 0 },
    sleep: async () => { throw new Error('no sleep with --once') },
  })
  assert.equal(ticks, 1)
  assert.deepEqual(steps, ['run', 'submit'])
  assert.deepEqual(failed, [])
})

test('watch --once reports a failed submit, so the command exits non-zero', async () => {
  const logs: string[] = []
  const { failed } = await runWatchLoop({
    intervalMs: 60_000,
    once: true,
    signal: new AbortController().signal,
    log: (line) => logs.push(line),
    step: async (step) => (step === 'submit' ? 1 : 0),
    sleep: async () => { throw new Error('no sleep with --once') },
  })
  assert.deepEqual(failed, ['submit'])
  assert.ok(logs.some((line) => /verifier submit exited with 1/.test(line)))
  assert.ok(!logs.some((line) => /next tick/.test(line)), 'there is no next tick to promise')
})

test('a continuous watch reports only the last tick\'s failures', async () => {
  const controller = new AbortController()
  const codes: Record<WatchStep, number[]> = { 'epoch record': [], run: [0, 0], exchange: [], submit: [1, 0], tee: [] }
  const { ticks, failed } = await runWatchLoop({
    intervalMs: 60_000,
    once: false,
    signal: controller.signal,
    log: () => {},
    step: async (step) => codes[step].shift() ?? 0,
    sleep: async () => { if (codes.submit.length === 1) return; controller.abort() },
  })
  assert.equal(ticks, 2)
  assert.deepEqual(failed, [])
})

test('an abort during run skips that tick\'s submit', async () => {
  const controller = new AbortController()
  const steps: string[] = []
  await runWatchLoop({
    intervalMs: 60_000,
    once: false,
    signal: controller.signal,
    log: () => {},
    step: async (step) => { steps.push(step); controller.abort(); return 130 },
    sleep: async () => {},
  })
  assert.deepEqual(steps, ['run'])
})

test('each step forwards the global options and only its own flags', () => {
  const options = {
    interval: '10', auditor: '0xabc', keystore: '~/ks', rpcUrl: 'http://rpc', publishIpfs: false,
    maxEnrollmentRequests: '400', skipVersionCheck: true,
  }
  assert.deepEqual(watchStepArgs('run', GLOBALS, options), [
    '--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'run',
    '--skip-version-check', '--auditor', '0xabc', '--max-enrollment-requests', '400',
  ])
  // Nothing given: the tick's run uses run's own defaults (3 rounds, 2000 requests per build).
  assert.deepEqual(watchStepArgs('run', GLOBALS, { interval: '10', enroll: true, confirm: true }), [
    '--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'run',
  ])
  assert.deepEqual(watchStepArgs('run', GLOBALS, {
    interval: '10', maxRounds: '5', ignorePreRunChecks: true, enroll: false, confirm: false,
  }), [
    '--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'run',
    '--no-enroll', '--ignore-pre-run-checks', '--max-rounds', '5', '--no-confirm',
  ])
  assert.deepEqual(watchStepArgs('submit', { ...GLOBALS, verbose: true }, options), [
    '--data-dir', '/data', '--config', '/cfg/config.json', '--verbose', 'verifier', 'submit',
    '--skip-version-check', '--yes', '--no-publish-ipfs', '--keystore', '~/ks', '--rpc-url', 'http://rpc',
  ])
  assert.deepEqual(watchStepArgs('submit', GLOBALS, { interval: '10' }), [
    '--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'submit', '--yes',
  ])
  assert.deepEqual(watchStepArgs('epoch record', GLOBALS, options), [
    '--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'epoch', 'record', '--keystore', '~/ks', '--rpc-url', 'http://rpc',
  ])
})

test('with the epoch boundaries configured, a tick that submits records the boundary first, and one that signs nothing never does', () => {
  assert.deepEqual(watchSteps({}, { channel: false, boundaries: true }), ['epoch record', 'run', 'submit'])
  assert.deepEqual(watchSteps({}, { channel: true, boundaries: true }), ['epoch record', 'run', 'exchange', 'submit'])
  assert.deepEqual(watchSteps({ submit: false }, { channel: true, boundaries: true }), ['run'])
})

test('watch forwards --ipfs-gateway to each step, including --once and --no-submit', () => {
  const gateway = 'https://gateway.example.com/ipfs'
  for (const flags of [[], ['--once'], ['--no-submit'], ['--once', '--no-submit']]) {
    const verifier = new Command('verifier')
    registerVerifierWatchCommand(verifier)
    const watch = verifier.commands.find((command) => command.name() === 'watch')!
    watch.parseOptions([...flags, '--ipfs-gateway', gateway + '/', '--no-publish-ipfs'])
    const options = watch.opts<Parameters<typeof watchStepArgs>[2]>()
    const args = watchSteps(options, { channel: false, boundaries: false }).map((step) => watchStepArgs(step as 'run' | 'submit', GLOBALS, options))
    const base = ['--data-dir', GLOBALS.dataDir, '--config', GLOBALS.config, 'verifier']
    assert.deepEqual(args, [
      [...base, 'run', '--ipfs-gateway', gateway],
      ...(flags.includes('--no-submit') ? [] : [[...base, 'submit', '--ipfs-gateway', gateway, '--yes', '--no-publish-ipfs']]),
    ])
  }
})

test('watch unlocks the keystore at start: a wrong password or another auditor stops it at once', async () => {
  const signer = '0x1000000000000000000000000000000000000001'
  const unlocked = async () => ({ address: signer.toUpperCase().replace('0X', '0x') })
  assert.equal(await unlockWatchKeystore('~/ks', {}, unlocked), signer)
  assert.equal(await unlockWatchKeystore('~/ks', { auditor: signer, configAuditor: signer }, unlocked), signer)
  await assert.rejects(
    unlockWatchKeystore('~/ks', {}, async () => { throw new Error('incorrect password') }),
    /could not unlock the keystore ~\/ks \(incorrect password\); check the password/,
  )
  const other = '0x2000000000000000000000000000000000000002'
  await assert.rejects(unlockWatchKeystore('~/ks', { auditor: other }, unlocked), /--auditor 0x2000.* does not match the keystore ~\/ks, which signs as 0x1000/)
  await assert.rejects(unlockWatchKeystore('~/ks', { configAuditor: other }, unlocked), /verifier\.auditor 0x2000.* does not match/)
})

test('a keystore given to watch decides the auditor the run step plans for', async () => {
  const signer = '0x1000000000000000000000000000000000000001'
  assert.equal(resolveWatchAuditor({ keystore: '~/ks' }, signer), signer)
  assert.equal(resolveWatchAuditor({ keystore: '~/ks', auditor: '0xabc' }, signer), '0xabc', '--auditor wins')
  assert.equal(resolveWatchAuditor({}, undefined), undefined, 'run resolves verifier.keystore or the data-dir identity itself')
  const auditor = resolveWatchAuditor({ keystore: '~/ks' }, signer)
  assert.deepEqual(watchStepArgs('run', GLOBALS, { interval: '10', keystore: '~/ks', auditor }).slice(-2), ['--auditor', signer])
  assert.ok(!watchStepArgs('run', GLOBALS, { interval: '10' }).includes('--max-rounds'), 'run\'s own rounds by default')
})

test('the next tick waits the interval, or until just after the epoch ends when that is sooner', () => {
  const interval = 10 * 60_000
  assert.equal(nextWatchTickDelayMs(interval, 10_000, 10_000 - 3_600), interval)
  assert.equal(nextWatchTickDelayMs(interval, 10_000, 10_000 - 120), (120 + NEXT_EPOCH_GRACE_SECONDS) * 1_000)
  assert.equal(nextWatchTickDelayMs(interval, 10_000, 10_000 + 600), interval, 'an epoch that already ended: the interval')
})

test('watch waits the delay it is given between ticks', async () => {
  const controller = new AbortController()
  const sleeps: number[] = []
  await runWatchLoop({
    intervalMs: 600_000, once: false, signal: controller.signal, log: () => undefined,
    step: async () => 0,
    nextDelayMs: async () => 150_000,
    sleep: async (ms) => { sleeps.push(ms); controller.abort() },
  })
  assert.deepEqual(sleeps, [150_000])
})

test('the interval is in minutes and at least one', () => {
  assert.equal(parseWatchInterval('10'), 600_000)
  assert.equal(parseWatchInterval('1.5'), 90_000)
  assert.throws(() => parseWatchInterval('0'), /at least 1 minute/)
  assert.throws(() => parseWatchInterval('soon'), /at least 1 minute/)
})

test('watch registers its options', () => {
  const verifier = new Command('verifier')
  registerVerifierWatchCommand(verifier)
  const watch = verifier.commands.find((command) => command.name() === 'watch')!
  assert.deepEqual(watch.options.map((option) => option.long), [
    '--interval', '--once', '--no-submit', '--auditor', '--keystore', '--rpc-url', '--no-publish-ipfs', '--ipfs-gateway', '--skip-version-check',
    // run's tuning options, without watch-side defaults, so run's own defaults apply
    '--no-enroll', '--max-enrollment-requests', '--ignore-pre-run-checks', '--max-rounds', '--no-confirm',
  ])
  assert.equal(watch.options.find((option) => option.long === '--max-rounds')!.defaultValue, undefined)
})

test('watch --no-submit runs only run, on every tick, and no tick mentions a submit', async () => {
  const controller = new AbortController()
  const steps: string[] = []
  const logs: string[] = []
  let sleeps = 0
  const { ticks } = await runWatchLoop({
    intervalMs: 600_000,
    once: false,
    steps: watchSteps({ submit: false }, { channel: true, boundaries: true }),
    signal: controller.signal,
    log: (line) => logs.push(line),
    step: async (step) => { steps.push(step); return 0 },
    sleep: async () => { sleeps += 1; if (sleeps === 3) controller.abort() },
  })
  assert.equal(ticks, 3)
  assert.deepEqual(steps, ['run', 'run', 'run'])
  assert.ok(!logs.some((line) => /submit/.test(line)), 'no tick line mentions a submit')
  assert.deepEqual(watchSteps({}, { channel: false, boundaries: false }), ['run', 'submit'], 'without the auditor channel nothing is exchanged')
  assert.deepEqual(watchSteps({}, { channel: true, boundaries: false }), ['run', 'exchange', 'submit'], 'a DIFF is shared before submit looks at it')
})

test('watch --once --no-submit runs one run and exits with its result', async () => {
  const steps: string[] = []
  const { ticks, failed } = await runWatchLoop({
    intervalMs: 60_000,
    once: true,
    steps: watchSteps({ submit: false }, { channel: true, boundaries: true }),
    signal: new AbortController().signal,
    log: () => {},
    step: async (step) => { steps.push(step); return 1 },
    sleep: async () => { throw new Error('no sleep with --once') },
  })
  assert.equal(ticks, 1)
  assert.deepEqual(steps, ['run'])
  assert.deepEqual(failed, ['run'])
})

test('watch --no-submit unlocks no keystore and asks no password, also with verifier.keystore in the config', async () => {
  const signer = '0x1000000000000000000000000000000000000001'
  const recorded = async () => signer
  const unrecorded = async () => null
  const config = { keystore: '~/ks', auditor: signer }
  // Without the flag: the keystore submit signs with, as before.
  assert.equal(await watchKeystoreToUnlock({}, config, recorded), '~/ks')
  assert.equal(await watchKeystoreToUnlock({ submit: true, keystore: '~/flag-ks' }, config, recorded), '~/flag-ks')
  assert.equal(await watchKeystoreToUnlock({ submit: true }, undefined, recorded), undefined)
  // With it: nothing to unlock, whatever the config holds.
  assert.equal(await watchKeystoreToUnlock({ submit: false }, config, recorded), undefined)
  assert.equal(await watchKeystoreToUnlock({ submit: false }, { keystore: '~/ks' }, recorded), undefined, 'run reads the address the keystore records')
  assert.equal(await watchKeystoreToUnlock({ submit: false, auditor: signer }, { keystore: '~/ks' }, unrecorded), undefined)
  assert.equal(await watchKeystoreToUnlock({ submit: false, keystore: '~/ks', auditor: signer }, undefined, unrecorded), undefined, '--keystore is not used')
  assert.equal(await watchKeystoreToUnlock({ submit: false }, undefined, unrecorded), undefined)
  // A config keystore that does not record its address would have to be unlocked to learn it.
  await assert.rejects(
    watchKeystoreToUnlock({ submit: false }, { keystore: '~/ks' }, unrecorded),
    /verifier\.keystore ~\/ks does not record its address.*--no-submit signs nothing.*--auditor <address>/,
  )
})

test('watch --no-submit refuses --keystore without --auditor instead of unlocking it', async () => {
  for (const config of [undefined, { auditor: '0x1000000000000000000000000000000000000001' }]) {
    await assert.rejects(
      watchKeystoreToUnlock({ submit: false, keystore: '~/ks' }, config, async () => { throw new Error('read nothing') }),
      /--no-submit signs nothing, so --keystore is not unlocked to learn the auditor; pass --auditor <address> instead/,
    )
  }
})

test('a submitting watch ends each tick with the TEE attestations only when their module is configured', () => {
  assert.deepEqual(watchSteps({}, { tee: true }), ['run', 'submit', 'tee'])
  assert.deepEqual(watchSteps({}, { boundaries: true, tee: true }), ['epoch record', 'run', 'submit', 'tee'])
  assert.deepEqual(watchSteps({ submit: false }, { tee: true }), ['run'], 'nothing is signed with --no-submit')
  const address = (digit: string) => `0x${digit.repeat(40)}`
  const core = {
    auditorRegistryAddress: address('1'), verificationRegistryAddress: address('2'), verificationRewardsAddress: address('3'), kbfAuditsV2Address: address('4'),
  }
  const steps = (crypto: Record<string, string>) => configuredWatchSteps({}, (
    { payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1', ...crypto } } } as unknown as AntseedConfig
  ))
  assert.deepEqual(steps({}), ['run', 'submit'])
  assert.deepEqual(steps(core), ['run', 'submit'], 'a deployment without the TEE module')
  assert.deepEqual(steps({ ...core, teeAttestationAuditsAddress: address('5') }), ['run', 'submit', 'tee'])
})

test('a TEE module without its core is reported, and watch goes on without either', (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined)
  const config = { payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1', teeAttestationAuditsAddress: `0x${'5'.repeat(40)}` } } }
  assert.deepEqual(configuredWatchSteps({}, config as unknown as AntseedConfig), ['run', 'submit'])
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /verifier tee are off: .*partly configured; missing auditorRegistryAddress/)
})

test('the TEE step is `tee attest --all` with the signing options and nothing else', () => {
  assert.deepEqual(watchStepArgs('tee', GLOBALS, {
    interval: '10', keystore: '~/ks', rpcUrl: 'http://rpc', skipVersionCheck: true, publishIpfs: false, auditor: '0xabc',
  }), ['--data-dir', '/data', '--config', '/cfg/config.json', 'verifier', 'tee', 'attest', '--all', '--keystore', '~/ks', '--rpc-url', 'http://rpc'])
  assert.deepEqual(watchStepArgs('tee', { ...GLOBALS, verbose: true }, { interval: '10' }).slice(-5), ['--verbose', 'verifier', 'tee', 'attest', '--all'])
})

test('the exchange has its own timer, goes on after a failure and ends with the watch', async () => {
  const controller = new AbortController()
  const sleeps: number[] = []
  let exchanges = 0
  await runExchangeLoop({
    delayMs: async () => (sleeps.length === 1 ? 150_000 : 600_000),
    signal: controller.signal,
    exchange: async () => { exchanges += 1; return 1 },
    sleep: async (ms) => { sleeps.push(ms); if (sleeps.length === 3) controller.abort() },
  })
  assert.deepEqual(sleeps, [600_000, 150_000, 600_000], 'the wait is worked out anew each time: an epoch may end before')
  assert.equal(exchanges, 2)
})
