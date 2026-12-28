import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import { BaseWallet, getAddress } from 'ethers'
import { AUDITOR_ROLE, modelHash } from '@antseed/node/payments'
import pkg from '../../../../package.json' with { type: 'json' }
import { loadConfig } from '../../../config/loader.js'
import { readVerifierRunManifest, readVerifierStatus, secondsSinceProgress } from '../../../verifier/audit-artifacts.js'
import { isPidFileLocked, type FileLock } from '../../../verifier/atomic-files.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { postState, readPosts, type AuditorChannel } from '../../../verifier/channel/channel.js'
import { publicKeyFromTransactions } from '../../../verifier/channel/chain-keys.js'
import type { AuditorState } from '../../../verifier/channel/messages.js'
import { loadOwnState, ownStateDirectory, saveOwnState, type OwnState } from '../../../verifier/channel/own-state.js'
import { channelRelays } from '../../../verifier/channel/settings.js'
import type { ChannelStore } from '../../../verifier/channel/store.js'
import { channelView } from '../../../verifier/channel/view.js'
import { requireCurrentVerifier } from '../../../verifier/release-check.js'
import { v2ReportSource } from '../../../verifier/run-chain.js'
import { testPublicationFor } from '../../../verifier/test-publication.js'
import { asError } from '../../../verifier/utils.js'
import { requireCryptoConfig, requireVerificationSuite } from '../../payment-utils.js'
import { getGlobalOptions } from '../types.js'
import { resolveAuditorSigner } from './auditor-identity.js'
import { dropHeld, type ExchangeContext, type ExchangeModule } from './exchange-context.js'
import { kbfExchange } from './exchange-kbf.js'
import { verifierTestTiming } from './run.js'
import { acquireSubmitLock } from './submit-workflow.js'

/**
 * `verifier exchange`: one round with the other auditors over the auditor channel. It reads their posts, signs and holds
 * this auditor's finished audits that need another auditor, posts its state, and sends the audits that are answered or
 * have waited long enough. `verifier watch` runs it on its own timer, also while a long `run` goes on.
 */
const MODULES: readonly ExchangeModule[] = [kbfExchange]

interface ExchangeOptions {
  publishIpfs?: boolean
  rpcUrl?: string
  keystore?: string
  skipVersionCheck?: boolean
}

export function registerVerifierExchangeCommand(verifier: Command): void {
  verifier
    .command('exchange')
    .description('Exchange findings with the other auditors once: share finished audits with a DIFF, read theirs, and submit the ones that are answered (`verifier watch` does this by itself)')
    .option('--no-publish-ipfs', 'do not publish audit evidence to IPFS; audits with a DIFF are then not shared either (by default it is pinned to Pinata; needs PINATA_JWT)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore instead of verifier.keystore or the data-dir identity')
    .option('--skip-version-check', 'exchange even if the latest release audits differently from this CLI, or the check cannot be made')
    .action(async (options: ExchangeOptions, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const relays = channelRelays(config.verifier)
      if (!relays) {
        console.log(chalk.dim('The auditor channel is off (verifier.channel.enabled): nothing to exchange.'))
        return
      }
      await requireCurrentVerifier({
        command: 'exchange',
        currentVersion: pkg.version,
        skip: options.skipVersionCheck === true,
        strictWhenUnavailable: true,
        warn: (text) => console.warn(chalk.yellow(text)),
      })
      const testTiming = verifierTestTiming(config, options.rpcUrl)
      const overrides = options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}
      const evidenceDir = config.verifier?.evidenceDir ?? join(globals.dataDir, 'verifier', 'evidence')
      const { wallet: signer, address } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, keystoreFlag: options.keystore })
      const testPublication = config.verifier?.testPublication
        ? testPublicationFor(config.verifier.testPublication, requireCryptoConfig(config, overrides).rpcUrl)
        : null
      const jwt = process.env['PINATA_JWT']?.trim()
      if (options.publishIpfs !== false && !testPublication && !jwt) {
        throw new Error('PINATA_JWT is required to publish audit evidence to IPFS; set it, or pass --no-publish-ipfs')
      }
      // `submit` and `exchange` prepare and send the same audits: one at a time.
      const lock = await waitForSubmitLock(evidenceDir)
      if (!lock) {
        console.warn(chalk.yellow('A `verifier submit` or `exchange` is still running on this data dir; the next exchange tries again.'))
        process.exitCode = 1
        return
      }
      process.once('exit', () => lock.releaseSync())
      const failed = await exchange({
        config, relays, signer, auditor: getAddress(address), dataDir: globals.dataDir, evidenceDir, testTiming,
        banksDir: config.verifier?.banksDir ?? join(globals.dataDir, 'verifier', 'banks'),
        suite: requireVerificationSuite(config, overrides),
        target: options.publishIpfs === false ? null
          : testPublication ? { kind: 'local-test', directory: testPublication.directory } : { kind: 'pinata', jwt: jwt! },
        ...(testPublication ? { testGatewayUrl: testPublication.gatewayUrl } : {}),
        ...(options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}),
      })
      if (failed) process.exitCode = 1
    })
}

const LOCK_WAIT_MS = 10 * 60_000

async function waitForSubmitLock(evidenceDir: string): Promise<FileLock | null> {
  for (const until = Date.now() + LOCK_WAIT_MS; ;) {
    const lock = await acquireSubmitLock(evidenceDir)
    if (lock || Date.now() >= until) return lock
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
}

type ExchangeInput = Pick<ExchangeContext,
  'config' | 'suite' | 'signer' | 'auditor' | 'dataDir' | 'evidenceDir' | 'banksDir' | 'target' | 'testGatewayUrl' | 'rpcUrl' | 'testTiming'
> & { relays: readonly string[] }

/** One exchange. Returns whether a part of it failed; every part is tried, and the next exchange tries again. */
async function exchange(input: ExchangeInput): Promise<boolean> {
  const { suite, signer, auditor, evidenceDir } = input
  await suite.assertWiring()
  await suite.refreshAuditorRegistry?.()
  const epoch = await suite.registry.currentEpoch()
  if (!await suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.KBF)) {
    throw new Error(`${auditor} does not hold the KBF auditor role in epoch ${epoch}`)
  }
  if (!(signer instanceof BaseWallet)) throw new Error('the auditor channel needs the signer\'s own key')
  const [startedAt, endsAt] = (await Promise.all([suite.registry.epochStartTime(epoch), suite.registry.epochStartTime(epoch + 1n)])).map(Number) as [number, number]
  const now = () => chainNow(suite.provider)
  const chainId = Number((await suite.provider.getNetwork()).chainId)
  const registry = suite.auditorRegistry.contractAddress
  const ownDirectory = ownStateDirectory(input.dataDir, chainId, registry)
  const own = await openOwnState(ownDirectory, auditor, Number(epoch), await now())
  const save = () => saveOwnState(ownDirectory, own)
  await save()

  const source = v2ReportSource(suite, epoch, { dataDir: input.dataDir })
  const channel: AuditorChannel = {
    key: signer.signingKey, chainId, registry, epoch: own.epoch, relays: input.relays, dataDir: input.dataDir,
    // Whatever its role: all modules share the channel.
    auditors: [...new Set((await Promise.all(Object.values(AUDITOR_ROLE).map((role) => suite.auditorRegistry.auditorsAt(epoch, role)))).flat())],
    publicKeyOf: async (address) => publicKeyFromTransactions(suite.provider, address, await source.queryModelAudits({ auditor: address }, source.deploymentBlock)),
  }
  let store: ChannelStore
  const read = async () => {
    const result = await readPosts(channel, await now())
    store = result.store
    reportRelays('read', result.relays)
    const back = new Set(store.posts[auditor]?.state.audits.map((audit) => audit.evidenceHash))
    if (own.audits.every((held) => held.shared || !back.has(held.audit.evidenceHash))) return
    for (const held of own.audits) if (back.has(held.audit.evidenceHash)) held.shared = true
    await save()
  }
  const context: ExchangeContext = {
    ...input, window: { epoch, startedAt, endsAt }, now, own, ownDirectory, save, read,
    view: async () => channelView(own, store, await now()),
    workingModels: () => workingModels(evidenceDir),
  }
  /** Posts what this auditor holds and reads it back, which is what shows that the channel works. */
  const share = async () => {
    // Of two posts of one second the readers could keep the older one.
    const at = Math.max(await now(), (store.posts[auditor]?.createdAt ?? 0) + 1)
    for (const held of own.audits) if (!held.shared) held.audit.finishedAt = at
    await save()
    const posted = await postState(channel, await currentState(context, at), at)
    reportRelays('post', posted.relays)
    if (posted.dropped > 0) console.warn(chalk.yellow(`${posted.dropped} entries did not fit into this post; the next one carries them.`))
    if (posted.unreached.length > 0) console.log(chalk.dim(`${posted.unreached.length} auditor(s) cannot read this auditor's posts yet: they never sent a transaction or a post.`))
    await read()
  }

  let failed = false
  const attempt = async (what: string, step: () => Promise<void>) => {
    try {
      await step()
    } catch (error) {
      failed = true
      console.warn(chalk.yellow(`Exchange: could not ${what} (${asError(error).message}); the next exchange tries again.`))
    }
  }
  await read()
  for (const module of MODULES) await attempt('check which of the held audits are on-chain', () => module.settle(context))
  await attempt('post', share)
  if ((await context.view()).usable) {
    const before = heldCount(own)
    for (const module of MODULES) await attempt('prepare finished audits', () => module.hold(context))
    if (heldCount(own) !== before) await attempt('post', share)
    for (const module of MODULES) await attempt('send the audits that are ready', () => module.send(context))
  } else {
    console.warn(chalk.yellow('The auditor channel does not work now, so `verifier submit` sends every audit as it is.'))
    // Nobody was told about these: `submit` prepares and sends them itself.
    await dropHeld(context, (held) => !held.shared)
  }
  const { progress } = await context.view()
  console.log(chalk.dim(`Auditor channel: ${progress.size} of ${channel.auditors.length} auditor(s) posted this epoch; ${own.audits.length} of this auditor's audits wait there.`))
  return failed
}

function heldCount(own: OwnState): number {
  return own.audits.length + own.answers.length
}

async function openOwnState(directory: string, auditor: string, epoch: number, now: number): Promise<OwnState> {
  const own = await loadOwnState(directory, epoch)
  if (own?.auditor === auditor) return own
  // Another epoch's or auditor's: nothing of it can still be sent from here.
  await rm(directory, { recursive: true, force: true })
  return { version: 1, auditor, epoch, startedAt: now, audits: [], answers: [] }
}

async function currentState(context: ExchangeContext, now: number): Promise<AuditorState> {
  const idle = await secondsSinceProgress(context.evidenceDir)
  return {
    progressAt: Math.max(context.own.startedAt, idle === null ? 0 : now - idle),
    working: [...await context.workingModels() ?? []].map(modelHash),
    audits: context.own.audits.map(({ audit }) => audit),
    // A DIFF in `audits` asks for its confirmation by itself.
    requests: [],
    answers: context.own.answers,
  }
}

async function workingModels(evidenceDir: string): Promise<Set<string> | null> {
  if (!await isPidFileLocked(join(evidenceDir, '.run.lock'))) return new Set()
  const status = await readVerifierStatus(evidenceDir).catch(() => null)
  // A run that is still planning has not named its models yet.
  if (status?.state !== 'running' || !status.models) return null
  const manifest = await readVerifierRunManifest(evidenceDir, status.runId).catch(() => null)
  const finished = new Set(manifest?.models.map(({ model }) => model.toLowerCase()))
  return new Set(status.models.map((model) => model.toLowerCase()).filter((model) => !finished.has(model)))
}

function reportRelays(what: 'read' | 'post', relays: ReadonlyArray<{ relay: string; error: string | null }>): void {
  const down = relays.filter(({ error }) => error !== null)
  if (down.length === 0) return
  const line = `Auditor channel: ${what} failed on ${down.length} of ${relays.length} connections (${down.map(({ relay, error }) => `${relay}: ${error}`).join('; ')})`
  console.log(down.length === relays.length ? chalk.yellow(line) : chalk.dim(line))
}
