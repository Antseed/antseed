import type { Command } from 'commander'
import { spawn } from 'node:child_process'
import chalk from 'chalk'
import { loadConfig } from '../../../config/loader.js'
import { acquirePidFileLock } from '../../../verifier/atomic-files.js'
import { channelEnabled } from '../../../verifier/channel/settings.js'
import { promptHidden } from '../../prompt-hidden.js'
import { getAddress } from 'ethers'
import { keystoreAddress, loadKeystoreSigner } from './auditor-identity.js'
import { Exchanger } from './exchange.js'
import { parseIpfsGateway } from './ipfs-gateway.js'
import { RUN_TUNING_OPTIONS, auditEpochReader, chainClock, runTuningArgs, validateRunTuningOptions, verifierTestTiming, type RunOptions } from './run.js'
import { describeTestTiming } from '../../../verifier/test-timing.js'
import { resolveAuditEpochWindow } from '../../../verifier/audit-epoch.js'
import { asError } from '../../../verifier/utils.js'
import { recordStepExit, updateVerifierHealth, VERIFIER_WATCH_ENV, verifierEvidenceDir, verifierWatchLockPath, type WatchHealth } from '../../../verifier/health.js'
import { getGlobalOptions, type GlobalOptions } from '../types.js'
import { createVerificationSuite } from '../../payment-utils.js'

/** Besides its own options, `watch` takes `run`'s tuning options (`RUN_TUNING_OPTIONS`) for every tick's run. */
interface WatchOptions extends Pick<RunOptions,
  'enroll' | 'maxEnrollmentRequests' | 'ignorePreRunChecks' | 'maxRounds' | 'confirm'> {
  interval: string
  once?: boolean
  /** `--no-submit` sets this to false: every tick runs only `run`, and nothing is signed. */
  submit?: boolean
  auditor?: string
  keystore?: string
  rpcUrl?: string
  /** `--no-publish-ipfs` sets this to false. */
  publishIpfs?: boolean
  ipfsGateway?: string
  skipVersionCheck?: boolean
}

export const DEFAULT_WATCH_INTERVAL_MINUTES = 10

export type WatchStep = 'run' | 'exchange' | 'submit' | 'tee'

/** Longest time between two exchanges with the other auditors, whatever the ticks do. */
const EXCHANGE_INTERVAL_MS = 10 * 60_000

/**
 * The steps of every tick: `run`, `exchange` (with the auditor channel on), then `submit`, or only `run` with
 * `--no-submit`. With the TEE attestation module configured, a submitting tick ends with `tee`, so unreachable sellers
 * delay none of that tick's model audits, only the next exchange and tick.
 */
export function watchSteps(
  options: Pick<WatchOptions, 'submit'>, on: { channel?: boolean; tee?: boolean } = {},
): readonly WatchStep[] {
  if (options.submit === false) return ['run']
  return [
    'run', ...(on.channel ? ['exchange'] as const : []), 'submit',
    ...(on.tee ? ['tee'] as const : []),
  ]
}

/** Runs `exchange` after every `delayMs` until `signal` aborts. A failed one says so itself, and the next one tries again. */
export async function runExchangeLoop(input: {
  delayMs: () => Promise<number>
  signal: AbortSignal
  exchange: () => Promise<unknown>
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<void> {
  for (;;) {
    await input.sleep(await input.delayMs(), input.signal)
    if (input.signal.aborted) return
    await input.exchange()
  }
}

/**
 * The steps that are a `verifier` subcommand in a child process of this CLI: `run` audits this auditor's
 * assigned models and the reports waiting for its confirmation, `submit` sends whatever this epoch's runs
 * produced that is not on-chain yet, and `tee` is `tee attest --all`. `exchange` runs in this process, which the
 * other auditors reach (`Exchanger`).
 */
export function watchStepArgs(step: Exclude<WatchStep, 'exchange'>, globals: Pick<GlobalOptions, 'config' | 'dataDir' | 'verbose'>, options: WatchOptions): string[] {
  const args = ['--data-dir', globals.dataDir, '--config', globals.config, ...(globals.verbose ? ['--verbose'] : []), 'verifier', step]
  if (step === 'tee') {
    args.push('attest', '--all')
    if (options.keystore) args.push('--keystore', options.keystore)
    if (options.rpcUrl) args.push('--rpc-url', options.rpcUrl)
    return args
  }
  if (options.skipVersionCheck) args.push('--skip-version-check')
  if (options.ipfsGateway) args.push('--ipfs-gateway', options.ipfsGateway)
  if (step === 'run') {
    // Run's own defaults (rounds, enrollment budget) apply to whatever watch was not given.
    if (options.auditor) args.push('--auditor', options.auditor)
    args.push(...runTuningArgs(options))
    return args
  }
  args.push('--yes')
  if (options.publishIpfs === false) args.push('--no-publish-ipfs')
  if (options.keystore) args.push('--keystore', options.keystore)
  if (options.rpcUrl) args.push('--rpc-url', options.rpcUrl)
  return args
}

/**
 * Runs `steps` (default `run` then `submit`) every `intervalMs` until `signal` aborts (or once). A failed step is
 * logged and the loop goes on: `run` exits non-zero whenever a model had no sellers, and the next
 * tick retries whatever is left. Every tick sees the reports other auditors submitted since the
 * last one, so a DIFF waiting for this auditor's confirmation is audited within one interval.
 * Returns the ticks run and the steps that failed in the last one (what `--once` exits on).
 */
export async function runWatchLoop(input: {
  intervalMs: number
  once: boolean
  /** Each tick's steps, in order (`watchSteps`); default `run` then `submit`. */
  steps?: readonly WatchStep[]
  signal: AbortSignal
  step: (step: WatchStep) => Promise<number>
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  log: (line: string) => void
  now?: () => Date
  /** How long to wait before the next tick; default `intervalMs` (see `nextWatchTickDelayMs`). */
  nextDelayMs?: () => Promise<number>
  /** Called before each tick's steps and after them. */
  onTick?: (phase: 'started' | 'finished', tick: number) => Promise<void>
}): Promise<{ ticks: number; failed: WatchStep[] }> {
  const now = input.now ?? (() => new Date())
  let ticks = 0
  let failed: WatchStep[] = []
  while (!input.signal.aborted) {
    ticks += 1
    failed = []
    input.log(chalk.bold(`\n[${now().toISOString()}] verifier watch: tick ${ticks}`))
    await input.onTick?.('started', ticks)
    for (const step of input.steps ?? (['run', 'submit'] as const)) {
      if (input.signal.aborted) break
      const code = await input.step(step)
      if (code !== 0 && !input.signal.aborted) {
        failed.push(step)
        input.log(chalk.yellow(input.once
          ? `verifier ${step} exited with ${code}`
          : `verifier ${step} exited with ${code}; the next tick retries what is left`))
      }
    }
    await input.onTick?.('finished', ticks)
    if (input.once || input.signal.aborted) break
    const delayMs = input.nextDelayMs ? await input.nextDelayMs() : input.intervalMs
    input.log(chalk.dim(delayMs < input.intervalMs
      ? `Next tick in ${Math.max(1, Math.round(delayMs / 60_000))} minute(s), when the next epoch has started.`
      : `Next tick in ${Math.round(delayMs / 60_000)} minute(s).`))
    await input.sleep(delayMs, input.signal)
  }
  return { ticks, failed }
}

/** After the epoch ends, the next tick waits this long, so the chain's next block is in the new epoch. */
export const NEXT_EPOCH_GRACE_SECONDS = 30

/**
 * The wait before the next tick: the interval, or less when the epoch ends sooner, so the new
 * epoch's audits start right after it begins instead of up to one interval later. Late in an epoch
 * `run` opens no new audit window (`MIN_SECONDS_FOR_ANOTHER_ROUND`); this is the other half.
 */
export function nextWatchTickDelayMs(intervalMs: number, epochEndsAt: number, nowSeconds: number): number {
  const untilNextEpochMs = (epochEndsAt - nowSeconds + NEXT_EPOCH_GRACE_SECONDS) * 1_000
  return untilNextEpochMs > 0 ? Math.min(intervalMs, untilNextEpochMs) : intervalMs
}

/**
 * The auditor `run` plans for. `run` has no `--keystore`, so a keystore given only to `watch` would
 * leave `run` assigning models and confirmations to the data-dir identity while `submit` signs as
 * the keystore: pass the keystore's address as `--auditor` instead. A keystore in the config
 * (`verifier.keystore`) needs nothing, since `run` reads it itself.
 */
export function resolveWatchAuditor(
  options: Pick<WatchOptions, 'auditor' | 'keystore'>,
  keystoreSigner: string | undefined,
): string | undefined {
  if (options.auditor || !options.keystore) return options.auditor
  return keystoreSigner
}

/**
 * The keystore `watch` unlocks at start (`unlockWatchKeystore`), or none. Without `--no-submit` it is
 * the one `submit` signs with: `--keystore`, then `verifier.keystore`. With it nothing is signed, so
 * nothing is unlocked and no password is asked. `run` then finds the auditor without one: `--auditor`,
 * `verifier.auditor`, or the address `verifier.keystore` records (`resolveAuditorAddress`). Refused
 * when the auditor could only be learned by unlocking a keystore: `--keystore` without `--auditor`
 * (watch would pass its address to `run`), or a `verifier.keystore` that does not record its address.
 */
export async function watchKeystoreToUnlock(
  options: Pick<WatchOptions, 'submit' | 'auditor' | 'keystore'>,
  config: { keystore?: string; auditor?: string } | undefined,
  recordedAddress: (keystore: string) => Promise<string | null> = keystoreAddress,
): Promise<string | undefined> {
  if (options.submit !== false) return options.keystore ?? config?.keystore
  if (options.keystore && !options.auditor) {
    throw new Error('--no-submit signs nothing, so --keystore is not unlocked to learn the auditor; pass --auditor <address> instead')
  }
  if (!options.auditor && !config?.auditor && config?.keystore && !(await recordedAddress(config.keystore))) {
    throw new Error(`verifier.keystore ${config.keystore} does not record its address, and --no-submit signs nothing, so it is not unlocked to learn it; pass --auditor <address> or set verifier.auditor`)
  }
  return undefined
}

/**
 * Unlocks the keystore `submit` will sign with once, when `watch` starts, so a wrong password (or a
 * keystore that signs as another auditor than `--auditor` or `verifier.auditor`) stops `watch` at
 * once instead of at the first submit, after a whole run. Returns the signer's address.
 */
export async function unlockWatchKeystore(
  keystore: string,
  expected: { auditor?: string; configAuditor?: string },
  unlock: (keystore: string) => Promise<{ address: string }> = loadKeystoreSigner,
): Promise<string> {
  let address: string
  try {
    address = getAddress((await unlock(keystore)).address)
  } catch (error) {
    throw new Error(`could not unlock the keystore ${keystore} (${error instanceof Error ? error.message : String(error)}); check the password or ANTSEED_KEYSTORE_PASSWORD`)
  }
  for (const [from, auditor] of [['--auditor', expected.auditor], ['verifier.auditor', expected.configAuditor]] as const) {
    if (auditor && getAddress(auditor) !== address) {
      throw new Error(`${from} ${getAddress(auditor)} does not match the keystore ${keystore}, which signs as ${address}`)
    }
  }
  return address
}

export function parseWatchInterval(value: string): number {
  const minutes = Number(value)
  if (!Number.isFinite(minutes) || minutes < 1) throw new Error('--interval must be at least 1 minute')
  return Math.round(minutes * 60_000)
}

export function registerVerifierWatchCommand(verifier: Command): void {
  const watch = verifier
    .command('watch')
    .description('keep auditing: every interval, run this auditor\'s assigned models and the reports from other auditors waiting for its confirmation, then submit the results and the TEE attestations of an auditor with the TEE role (unless --no-submit); findings are exchanged with the other auditors every 10 minutes meanwhile. The others connect to this computer on TCP port 6883 (verifier.channel.port), which watch asks the router to open; its IP address is public and known as this auditor\'s')
    .option('--interval <minutes>', 'minutes between ticks', String(DEFAULT_WATCH_INTERVAL_MINUTES))
    .option('--once', 'run one tick (run, exchange, submit, then the TEE attestations) and exit, e.g. from cron')
    .option('--no-submit', 'only audit: every tick runs run and nothing is signed or submitted, so no keystore password is needed; send the results with `antseed verifier submit` before the epoch ends')
    .option('--auditor <address>', 'auditor address to assign models for (default: verifier.auditor, verifier.keystore, or the data-dir identity)')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore; the password is read from ANTSEED_KEYSTORE_PASSWORD or asked once at start')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override for submissions')
    .option('--no-publish-ipfs', 'do not publish audit evidence to IPFS (by default it is pinned to Pinata; needs PINATA_JWT)')
    .option('--ipfs-gateway <url>', 'read other auditors\' evidence only through this HTTP(S) IPFS gateway, in every step (default: try ipfs.io, then other public gateways)', parseIpfsGateway)
    .option('--skip-version-check', 'run even if the latest release audits differently from this CLI')
  for (const option of RUN_TUNING_OPTIONS) watch.option(option.flags, `run: ${option.description}`)
  watch
    .action(async (options: WatchOptions, command: Command) => {
      const intervalMs = parseWatchInterval(options.interval)
      validateRunTuningOptions(options)
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      // A dry run on a local fork may wait less than the rules (`verifier.testTiming`): refused here, before the first
      // tick, unless both the run's chain RPC and the submit's (`--rpc-url`) are on this machine.
      const testTiming = verifierTestTiming(config)
      if (options.submit !== false && options.rpcUrl) verifierTestTiming(config, options.rpcUrl)
      const submits = options.submit !== false
      const env: NodeJS.ProcessEnv = { ...process.env, [VERIFIER_WATCH_ENV]: submits ? '1' : 'no-submit' }
      // With --no-submit no tick signs, so no tick's run gets a password to unlock anything with.
      if (!submits) delete env['ANTSEED_KEYSTORE_PASSWORD']
      // Every tick signs in a child process, which has no terminal to ask on, so ask once here.
      const keystore = await watchKeystoreToUnlock(options, config.verifier)
      if (keystore && !env['ANTSEED_KEYSTORE_PASSWORD']) {
        env['ANTSEED_KEYSTORE_PASSWORD'] = await promptHidden(
          `Keystore password for ${keystore}: `,
          'the keystore needs a terminal to ask for the password, or set ANTSEED_KEYSTORE_PASSWORD.',
        )
        process.env['ANTSEED_KEYSTORE_PASSWORD'] = env['ANTSEED_KEYSTORE_PASSWORD']
      }
      const keystoreSigner = keystore
        ? await unlockWatchKeystore(keystore, { auditor: options.auditor, configAuditor: config.verifier?.auditor })
        : undefined
      if (keystoreSigner) console.log(chalk.dim(`Keystore unlocked: submits sign as ${keystoreSigner}`))
      const auditor = resolveWatchAuditor(options, keystoreSigner)
      if (auditor && !options.auditor) console.log(chalk.dim(`Auditing as ${auditor}, the address of ${options.keystore}`))
      const stepOptions: WatchOptions = { ...options, auditor }
      const channel = submits && channelEnabled(config.verifier)
      const evidenceDir = verifierEvidenceDir(config.verifier, globals.dataDir)
      const lock = await acquirePidFileLock(verifierWatchLockPath(evidenceDir))
      const controller = new AbortController()
      const exchanger = new Exchanger(stepOptions, globals, { listen: true, signal: controller.signal })
      const children = new Set<ReturnType<typeof spawn>>()
      const stop = (signal: NodeJS.Signals) => {
        // An exchange that sends an audit ends only once the transaction is mined: a second signal does not wait for it.
        if (controller.signal.aborted) process.exit(1)
        console.log(chalk.yellow(`\n${signal}: stopping after the current step`))
        controller.abort()
        void exchanger.close()
        for (const child of children) child.kill(signal)
      }
      const runChild = (step: Exclude<WatchStep, 'exchange'>) => new Promise<number>((resolve) => {
        console.log(chalk.cyan(`$ antseed verifier ${step}`))
        const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...watchStepArgs(step, globals, stepOptions)], {
          env,
          stdio: ['ignore', 'inherit', 'inherit'],
        })
        children.add(child)
        child.on('error', (error) => {
          children.delete(child)
          console.warn(chalk.yellow(`verifier ${step} could not start: ${error.message}`))
          resolve(1)
        })
        child.on('exit', (code, signal) => {
          children.delete(child)
          resolve(code ?? (signal ? 1 : 0))
        })
      })
      const spawnStep = async (step: Exclude<WatchStep, 'exchange'>): Promise<number> => {
        const stepStartedAt = Date.now()
        const code = await runChild(step)
        if (step !== 'tee' && !controller.signal.aborted) await recordStepExit(evidenceDir, step, code, stepStartedAt)
        return code
      }
      const exchange = async (): Promise<number> => {
        console.log(chalk.cyan('verifier exchange'))
        try {
          return await exchanger.round() ? 0 : 1
        } catch (error) {
          console.warn(chalk.yellow(`Exchange failed: ${asError(error).message}`))
          return 1
        }
      }
      // All steps but `run` send transactions of the same key, so they take turns; a long `run` holds up none of them.
      let sending: Promise<number> = Promise.resolve(0)
      const step = (name: WatchStep): Promise<number> => {
        if (name === 'run') return spawnStep(name)
        sending = sending.then(() => (controller.signal.aborted ? 0 : name === 'exchange' ? exchange() : spawnStep(name)))
        return sending
      }
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)
      const startedAt = Date.now()
      const health: WatchHealth = {
        pid: process.pid, intervalMs, startedAt, lastTickStartedAt: startedAt, lastTickFinishedAt: null, tickCount: 0,
        ...(options.once ? { once: true } : {}),
      }
      const recordHealth = () => updateVerifierHealth(evidenceDir, () => ({ watch: health }))
      try {
        await recordHealth()
        console.log(chalk.cyan(
          options.once ? 'verifier watch: one tick' : `verifier watch: a tick every ${Math.round(intervalMs / 60_000)} minute(s); stop with Ctrl-C`,
        ))
        if (testTiming) console.warn(chalk.yellow(describeTestTiming(testTiming)))
        if (!submits) {
          console.log(chalk.cyan('--no-submit: watch only audits; nothing is signed or submitted, and no keystore is unlocked.'))
          console.log(chalk.cyan(
            `The results wait in ${evidenceDir}: send them with \`antseed verifier submit\` in the same epoch, since results not submitted before the epoch ends are not recorded.`,
          ))
        }
        /** At most `longestMs`, and less when the epoch ends before. */
        const untilNext = async (longestMs: number): Promise<number> => {
          try {
            const { window } = await resolveAuditEpochWindow(() => auditEpochReader(config))
            return nextWatchTickDelayMs(longestMs, window.endsAt, await chainClock(config)())
          } catch {
            return longestMs
          }
        }
        // Before the first tick: until this auditor has posted, `submit` sends everything as if there were no channel.
        if (channel) await step('exchange')
        const exchanges = channel && options.once !== true
          ? runExchangeLoop({ delayMs: () => untilNext(EXCHANGE_INTERVAL_MS), signal: controller.signal, sleep: abortableSleep, exchange: () => step('exchange') })
          : null
        const { failed } = await runWatchLoop({
          intervalMs,
          once: options.once === true,
          steps: configuredWatchSteps(options, config, channel),
          signal: controller.signal,
          log: (line) => console.log(line),
          sleep: abortableSleep,
          onTick: async (phase, tick) => {
            if (phase === 'started') Object.assign(health, { lastTickStartedAt: Date.now(), lastProgressAt: null, tickCount: tick })
            else health.lastTickFinishedAt = Date.now()
            await recordHealth()
          },
          nextDelayMs: () => untilNext(intervalMs),
          step,
        })
        await exchanges
        // A continuous watch retries on its next tick; `--once` has none, so a failed step is the
        // command's failure (for cron and other supervisors to see).
        if (options.once && failed.length > 0) {
          console.warn(chalk.yellow(`verifier watch --once: ${failed.join(' and ')} failed`))
          process.exitCode = 1
        }
      } finally {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        await exchanger.close()
        await lock.release()
      }
    })
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

/** `watchSteps` for the contracts this chain has configured; a partial configuration is reported, not fatal. */
export function configuredWatchSteps(
  options: Pick<WatchOptions, 'submit' | 'rpcUrl'>, config: Parameters<typeof createVerificationSuite>[0], channel = false,
): readonly WatchStep[] {
  try {
    const suite = config.payments?.crypto ? createVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}) : null
    return watchSteps(options, { channel, tee: Boolean(suite?.tee) })
  } catch (error) {
    console.warn(chalk.yellow(`verifier tee is off: ${(error as Error).message}`))
    return watchSteps(options, { channel })
  }
}
