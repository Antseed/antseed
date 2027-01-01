import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import { BaseWallet, getAddress } from 'ethers'
import { AUDITOR_ROLE, modelHash } from '@antseed/node/payments'
import pkg from '../../../../package.json' with { type: 'json' }
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { readVerifierRunManifest, readVerifierStatus, secondsSinceProgress } from '../../../verifier/audit-artifacts.js'
import { copyDamagedAside, DamagedFileError, isPidFileLocked } from '../../../verifier/atomic-files.js'
import { listAuditWindows } from '../../../verifier/audit-window.js'
import { chainNow } from '../../../verifier/chain-clock.js'
import { postState, readPosts, type AuditorChannel } from '../../../verifier/channel/channel.js'
import type { AuditorState, SignedAudit } from '../../../verifier/channel/messages.js'
import { ChannelNetwork, type OutOfReach } from '../../../verifier/channel/network.js'
import { loadOwnState, ownStateDirectory, saveOwnState, type HeldAudit, type HeldNone, type OwnState } from '../../../verifier/channel/own-state.js'
import { hasLapsed } from '../../../verifier/channel/reports.js'
import { channelEnabled, channelNetworkOptions } from '../../../verifier/channel/settings.js'
import { channelStorePath, loadChannelStore, replaceDamagedStore } from '../../../verifier/channel/store.js'
import { channelView } from '../../../verifier/channel/view.js'
import { verifierEvidenceDir, verifierRunLockPath } from '../../../verifier/health.js'
import { configuredVerifierModels } from '../../../verifier/model-config.js'
import { requireCurrentVerifier } from '../../../verifier/release-check.js'
import { testPublicationFor } from '../../../verifier/test-publication.js'
import { asError } from '../../../verifier/utils.js'
import { requireCryptoConfig, requireVerificationSuite } from '../../payment-utils.js'
import { getGlobalOptions, type GlobalOptions } from '../types.js'
import { resolveAuditorSigner, type AuditorSigner } from './auditor-identity.js'
import { billingExchange } from './exchange-billing.js'
import { removePackages, stageErrorsOf, type ExchangeContext, type ExchangeModule } from './exchange-context.js'
import { kbfExchange } from './exchange-kbf.js'
import { teeExchange } from './exchange-tee.js'
import { parseIpfsGateway } from './ipfs-gateway.js'
import { verifierTestTiming } from './run.js'
import { recordSendHealth, reportSigner, shouldRecordSubmitHealth, type SendHealth } from './submit-health.js'
import { pendingTransactionCount, waitForSubmitLock } from './submit-workflow.js'

/**
 * `verifier exchange`: one round with the other auditors over the auditor channel. It reads their posts, signs and holds
 * this auditor's finished audits that need another auditor, posts its state, and sends the audits that are answered or
 * have waited long enough. `verifier watch` runs it on its own timer, also while a long `run` goes on.
 */
const MODULES: readonly ExchangeModule[] = [kbfExchange, billingExchange, teeExchange]

export interface ExchangeOptions {
  publishIpfs?: boolean
  ipfsGateway?: string
  rpcUrl?: string
  keystore?: string
  skipVersionCheck?: boolean
}

export function registerVerifierExchangeCommand(verifier: Command): void {
  verifier
    .command('exchange')
    .description('Exchange findings with the other auditors once: share finished audits with a DIFF or a billing FAULT and sellers that failed the TEE check, read theirs, and submit the ones that are answered (`verifier watch` does this by itself)')
    .option('--no-publish-ipfs', 'do not publish audit evidence to IPFS; audits with a DIFF or a FAULT are then not shared either (by default it is pinned to Pinata; needs PINATA_JWT)')
    .option('--ipfs-gateway <url>', 'read other auditors\' evidence only through this HTTP(S) IPFS gateway (default: try ipfs.io, then other public gateways)', parseIpfsGateway)
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore instead of verifier.keystore or the data-dir identity')
    .option('--skip-version-check', 'exchange even if the latest release audits differently from this CLI, or the check cannot be made')
    .action(async (options: ExchangeOptions, command: Command) => {
      const globals = getGlobalOptions(command)
      if (!channelEnabled((await loadConfig(globals.config)).verifier)) {
        console.log(chalk.dim('The auditor channel is off (verifier.channel.enabled): nothing to exchange.'))
        return
      }
      const exchanger = new Exchanger(options, globals, { listen: false })
      try {
        if (!await exchanger.round()) process.exitCode = 1
      } finally {
        await exchanger.close()
      }
    })
}

/**
 * The exchanges of one process, all with one signer and over one network, which opens with the first. With `listen` the
 * other auditors can call this one until `close`; without, it only calls them.
 */
export class Exchanger {
  private signer: AuditorSigner | null = null
  private opening: Promise<ChannelNetwork> | null = null
  private warned = ''

  constructor(
    private readonly options: ExchangeOptions,
    private readonly globals: Pick<GlobalOptions, 'config' | 'dataDir'>,
    private readonly mode: { listen: boolean; signal?: AbortSignal },
  ) {}

  /** One exchange. Returns whether all of it worked, and throws when it could not start. */
  async round(): Promise<boolean> {
    const { signal, listen } = this.mode
    const config = await loadConfig(this.globals.config)
    const health: SendHealth = { report: { errors: [], exchange: { workingModels: new Set() }, skipped: !shouldRecordSubmitHealth({ ...(this.options.keystore ? { keystore: this.options.keystore } : {}), fromWatch: listen }) } }
    const { report } = health
    try {
      return await this.exchangeOnce(config, health)
    } catch (error) {
      if (!signal?.aborted) report.errors.push(...stageErrorsOf(error))
      throw error
    } finally {
      // Stopped halfway, it proves nothing.
      if (!report.skipped && (!signal?.aborted || report.sent)) await recordSendHealth(verifierEvidenceDir(config.verifier, this.globals.dataDir), health)
    }
  }

  private async exchangeOnce(config: AntseedConfig, health: SendHealth): Promise<boolean> {
    const { options, globals: { dataDir }, mode: { signal } } = this
    await requireCurrentVerifier({
      // A running watch keeps this version until it is started again; its other steps are new processes.
      command: this.mode.listen ? 'watch' : 'exchange',
      currentVersion: pkg.version,
      skip: options.skipVersionCheck === true,
      strictWhenUnavailable: true,
      warn: (text) => console.warn(chalk.yellow(text)),
    })
    const testTiming = verifierTestTiming(config, options.rpcUrl)
    const overrides = options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}
    const evidenceDir = verifierEvidenceDir(config.verifier, dataDir)
    this.signer ??= await resolveAuditorSigner({ config: config.verifier, dataDir, keystoreFlag: options.keystore })
    const testPublication = config.verifier?.testPublication
      ? testPublicationFor(config.verifier.testPublication, requireCryptoConfig(config, overrides).rpcUrl)
      : null
    const network = await this.open(config)
    // `submit` and `exchange` prepare and send the same audits: one at a time.
    const lock = await waitForSubmitLock(evidenceDir, signal)
    if (!lock) {
      console.warn(chalk.yellow('A `verifier submit` or `exchange` is still running on this data dir; the next exchange tries again.'))
      health.report.skipped = true
      return false
    }
    try {
      const suite = requireVerificationSuite(config, overrides)
      reportSigner(health, suite, this.signer)
      const failed = await exchange({
        config, health, network, signer: this.signer.wallet, auditor: getAddress(this.signer.address), dataDir, evidenceDir, testTiming,
        banksDir: config.verifier?.banksDir ?? join(dataDir, 'verifier', 'banks'),
        suite,
        target: options.publishIpfs === false ? null
          : testPublication ? { kind: 'local-test', directory: testPublication.directory } : { kind: 'pinata', jwt: process.env['PINATA_JWT']?.trim() ?? '' },
        ipfsGateway: testPublication?.gatewayUrl ?? options.ipfsGateway,
        ...(options.rpcUrl ? { rpcUrl: options.rpcUrl } : {}),
        ...(signal ? { signal } : {}),
      })
      return !failed
    } finally {
      await lock.release()
    }
  }

  /** Ends every connection, also of a round that goes on. */
  async close(): Promise<void> {
    await (await this.opening)?.close()
  }

  private async open(config: AntseedConfig): Promise<ChannelNetwork> {
    const options = channelNetworkOptions({ config: config.verifier, network: config.network, dataDir: this.globals.dataDir })
    const first = !this.opening
    const network = await (this.opening ??= ChannelNetwork.open(this.mode.listen ? options : { ...options, port: null }))
    if (first && network.port !== null) {
      console.log(chalk.dim(
        `Auditor channel: the other auditors reach this one on TCP port ${network.port}. Its IP address is public and known as this auditor's, so audit sellers from another one.`,
      ))
    }
    const warnings = network.warnings.join('; ')
    if (warnings && warnings !== this.warned) console.warn(chalk.yellow(`Auditor channel: ${warnings}`))
    this.warned = warnings
    return network
  }
}

type ExchangeInput = Pick<ExchangeContext,
  'config' | 'suite' | 'signer' | 'auditor' | 'dataDir' | 'evidenceDir' | 'banksDir' | 'target' | 'ipfsGateway' | 'rpcUrl' | 'testTiming' | 'signal' | 'health'
> & { network: ChannelNetwork }

/** One exchange. Returns whether a part of it failed; every part is tried, and the next exchange tries again. */
async function exchange(input: ExchangeInput): Promise<boolean> {
  const { suite, signer, auditor, evidenceDir } = input
  await suite.assertWiring()
  await suite.refreshAuditorRegistry?.()
  const epoch = await suite.registry.currentEpoch()
  const holds = async (role: number) => suite.auditorRegistry.canActAt(auditor, epoch, role)
  if (!(await Promise.all(Object.values(AUDITOR_ROLE).map(holds))).includes(true)) {
    throw new Error(`${auditor} holds no auditor role in epoch ${epoch}`)
  }
  // While the owner has the billing audits in no registry slot, an auditor of theirs still passes the others' posts on.
  const attached = suite.integrity !== null && await suite.integrityAttached()
  const isAudited = ({ role }: ExchangeModule) => (role === AUDITOR_ROLE.INTEGRITY ? attached : role !== AUDITOR_ROLE.TEE_ATTESTATION || suite.tee !== null)
  const modules: ExchangeModule[] = []
  for (const module of MODULES) if (isAudited(module) && await holds(module.role)) modules.push(module)
  if (!(signer instanceof BaseWallet)) throw new Error('the auditor channel needs the signer\'s own key')
  const [startedAt, endsAt] = (await Promise.all([suite.registry.epochStartTime(epoch), suite.registry.epochStartTime(epoch + 1n)])).map(Number) as [number, number]
  const { report } = input.health
  report.epoch = { epoch: epoch.toString(), endsAt }
  const now = () => chainNow(suite.provider)
  const chainId = Number((await suite.provider.getNetwork()).chainId)
  const registry = suite.auditorRegistry.contractAddress
  const ownDirectory = ownStateDirectory(input.dataDir, chainId, registry)
  const channel: AuditorChannel = {
    key: signer.signingKey, chainId, registry, epoch: Number(epoch), network: input.network, dataDir: input.dataDir,
    // Whatever its role: all modules share the channel.
    auditors: [...new Set((await Promise.all(Object.values(AUDITOR_ROLE).map((role) => suite.auditorRegistry.auditorsAt(epoch, role)))).flat())],
  }
  const own = await openOwnState({ directory: ownDirectory, channel, auditor, now: await now(), models: configuredVerifierModels(input.config.verifier) })
  const save = () => saveOwnState(ownDirectory, own)
  await save()
  // Read from disk each time: the others also swap posts by calling, at any moment.
  const stored = () => loadChannelStore(channelStorePath(input.dataDir, chainId, registry), own.epoch)
  /** Notes which of the held audits another auditor has by now. One that lapsed is shared again. */
  const noteShared = async () => {
    const at = await now()
    // Two contracts' audits of the same results have the same evidence.
    const keyOf = ({ kind, evidenceHash }: SignedAudit) => `${kind}:${evidenceHash}`
    const back = new Set((await stored()).posts[auditor]?.state.audits.filter((audit) => !hasLapsed(audit, at, endsAt)).map(keyOf))
    const waiting = [...own.audits, ...own.nones]
    if (waiting.every((held) => held.shared || !back.has(keyOf(held.audit)))) return
    for (const held of waiting) if (back.has(keyOf(held.audit))) held.shared = true
    await save()
  }
  let unshared: HeldAudit[] = []
  let outOfReach: OutOfReach[] = []
  /** Swaps posts with everyone in reach, this auditor's newest among them. That another auditor then has the post is what shows that the channel works. */
  const share = async () => {
    const at = await now()
    for (const held of [...own.audits, ...own.nones]) if (!held.shared) held.audit.finishedAt = at
    await save()
    const posted = await postState(channel, await currentState(own, evidenceDir, at), at)
    outOfReach = posted.outOfReach
    if (posted.dropped > 0) console.warn(chalk.yellow(`${posted.dropped} entries did not fit into this post; the next one carries them.`))
    if (posted.unreached.length > 0) console.log(chalk.dim(`${posted.unreached.length} auditor(s) cannot read this auditor's posts yet: they were never in reach${whyOutOfReach(outOfReach.filter(({ auditor: other }) => posted.unreached.includes(other)))}.`))
    await noteShared()
  }
  const context: ExchangeContext = {
    ...input, window: { epoch, startedAt, endsAt }, now, own, ownDirectory, save, share,
    get unshared() { return unshared },
    billingWithDiff: [],
    unsubmitted: [],
    view: async () => channelView(own, await stored(), await now()),
    workingModels: () => workingModels(evidenceDir),
  }

  let failed = false
  const attempt = async (what: string, step: () => Promise<void>) => {
    if (input.signal?.aborted) return
    try {
      await step()
    } catch (error) {
      failed = true
      if (!input.signal?.aborted) report.errors.push(...stageErrorsOf(error))
      console.warn(chalk.yellow(`Exchange: could not ${what} (${asError(error).message}); the next exchange tries again.`))
    }
  }
  await noteShared()
  // Read before `settle` looks what is on-chain, as there.
  const isSending = own.audits.some((held) => !held.shared) && await pendingTransactionCount(suite, auditor) !== 0
  for (const module of modules) await attempt('check which of the held audits are on-chain', () => module.settle(context))
  // What no other auditor got is decided again on what the channel says now: another one may have answered in the meantime.
  if (!isSending) {
    unshared = own.audits.filter((held) => !held.shared)
    own.audits = own.audits.filter((held) => held.shared)
  }
  await attempt('post', share)
  if (input.signal?.aborted) return failed
  if ((await context.view()).usable) {
    // Billing first: a KBF audit whose evidence shows a FAULT is shared after the billing audit with it, or together with it.
    for (const module of [...modules].reverse()) await attempt('share finished audits', () => module.hold(context))
    for (const module of modules) await attempt('send the audits that are ready', () => module.send(context))
  } else {
    console.log(chalk.dim(`Auditor channel: no other auditor heard from this one in the last hour${whyOutOfReach(outOfReach)}, so \`verifier submit\` sends every audit that was not shared yet as it is.`))
  }
  await removePackages(own, unshared)
  // What is sent by now is no longer held. A module that could not look leaves the last known models.
  if (context.unsubmitted.length === modules.filter(({ role }) => role !== AUDITOR_ROLE.TEE_ATTESTATION).length) {
    report.unsubmittedModels = [...new Set([...context.unsubmitted.flat(), ...own.audits.map(({ model }) => model)])]
  }
  const { progress } = await context.view()
  console.log(chalk.dim(`Auditor channel: ${progress.size} of ${channel.auditors.length} auditor(s) posted this epoch; ${own.audits.length + own.nones.length} of this auditor's audits wait there.`))
  return failed
}

/** Printed only where nobody was in touch: an auditor without an open port is never found, and calls by itself. */
function whyOutOfReach(entries: readonly OutOfReach[]): string {
  if (entries.length === 0) return ''
  return ` (${entries.map(({ auditor, reason }) => `${auditor.slice(0, 10)}…: ${reason === 'not found' ? 'not found in the DHT' : 'no answer'}`).join(', ')})`
}

interface OwnFiles { directory: string; channel: AuditorChannel; auditor: string; now: number; models: readonly string[] }

/** What this auditor holds for the channel. A damaged file of it, or of the posts it read, is rebuilt and kept under another name. */
async function openOwnState(files: OwnFiles): Promise<OwnState> {
  const { directory, channel, auditor, now } = files
  const damageOf = (error: unknown): DamagedFileError => {
    if (error instanceof DamagedFileError) return error
    throw error
  }
  const storePath = channelStorePath(channel.dataDir, channel.chainId, channel.registry)
  const storeDamage = await loadChannelStore(storePath, channel.epoch).then(() => null, damageOf)
  let own = await loadOwnState(directory, channel.epoch).catch(damageOf)
  if (own === null || (!(own instanceof DamagedFileError) && own.auditor !== auditor)) {
    // Another epoch's or auditor's: nothing of it can still be sent from here.
    await rm(directory, { recursive: true, force: true })
    own = { version: 1, auditor, epoch: channel.epoch, startedAt: now, audits: [], nones: [], confirming: [], answers: [], unfetched: {} }
  }
  if (storeDamage) {
    let sharedAt: Record<string, number> = {}
    if (!(own instanceof DamagedFileError)) {
      // First, so that `submit` knows why the channel looks out of order (`assertChannelRebuilt`).
      own.rebuiltAt = now
      await saveOwnState(directory, own)
      sharedAt = Object.fromEntries([...own.audits, ...own.nones].filter(({ shared }) => shared).map(({ audit }) => [audit.evidenceHash, audit.finishedAt]))
    }
    const aside = await replaceDamagedStore(storePath, channel.epoch, sharedAt)
    console.warn(chalk.yellow(`Auditor channel: what this auditor read from the others was damaged and is read again from them (the damaged file is kept as ${aside}).`))
  }
  return own instanceof DamagedFileError ? await rebuildOwnState(files, own) : own
}

/**
 * Rebuilds a damaged state from this auditor's newest post that another auditor has: exactly the audits that wait for an
 * answer. What no other auditor got was never sent, and is prepared again from its results. Throws, and leaves the file as
 * it is, while no other auditor can be asked: an audit they have must not be forgotten here.
 */
async function rebuildOwnState({ directory, channel, auditor, now, models }: OwnFiles, damage: DamagedFileError): Promise<OwnState> {
  const others = channel.auditors.filter((other) => other !== auditor)
  const { store, outOfReach } = await readPosts(channel, now)
  const last = store.posts[auditor]?.state
  const inTouch = outOfReach.length < others.length || Object.keys(store.posts).some((other) => other !== auditor)
  if (!last && others.length > 0 && !inTouch) {
    throw new Error(`what this auditor holds for the auditor channel is damaged (${damage.path}) and no other auditor is in reach to rebuild it from; `
      + 'the next exchange tries again, and nothing is sent until then. If none comes back, move the file away: audits that were already shared can then go out without their confirmation')
  }
  const modelNames = new Map(models.map((model) => [modelHash(model).toLowerCase(), model]))
  const audits: HeldAudit[] = []
  const nones: HeldNone[] = []
  for (const audit of last?.audits ?? []) {
    if (audit.kind === 'tee') {
      nones.push({ audit, shared: true })
      continue
    }
    const model = modelNames.get(audit.modelHash) ?? audit.modelHash
    const packagePath = join(directory, `${audit.evidenceHash}.json.gz`)
    audits.push({ audit, shared: true, model, key: model, runId: '', evidencePath: '', packagePath: existsSync(packagePath) ? packagePath : null })
  }
  console.warn(chalk.yellow(`Auditor channel: what this auditor holds was damaged and is rebuilt from what the others have: ${audits.length + nones.length} shared audit(s) `
    + `(the damaged file is kept as ${await copyDamagedAside(damage.path)}).`))
  return {
    version: 1, auditor, epoch: channel.epoch, startedAt: last?.progressAt ?? now, audits, nones,
    confirming: last?.confirming ?? [], answers: last?.answers ?? [], unfetched: {}, rebuiltAt: now,
  }
}

async function currentState(own: OwnState, evidenceDir: string, now: number): Promise<AuditorState> {
  const idle = await secondsSinceProgress(evidenceDir)
  // Between two runs a model with sellers left still has its audit window open.
  const unfinished = (await listAuditWindows(evidenceDir, String(own.epoch))).filter(({ state }) => state === 'open').map(({ model }) => model.toLowerCase())
  return {
    progressAt: Math.max(own.startedAt, idle === null ? 0 : now - idle),
    working: [...new Set([...unfinished, ...await workingModels(evidenceDir, { confirmations: false }) ?? []])].map(modelHash),
    // A post has room for a number of audits, and a NONE is small.
    audits: [...own.nones, ...own.audits].map(({ audit }) => audit),
    confirming: own.confirming,
    answers: own.answers,
  }
}

/** `ExchangeContext.workingModels`; without `confirmations`, those the run audits as a whole. */
async function workingModels(evidenceDir: string, { confirmations = true } = {}): Promise<Set<string> | null> {
  if (!await isPidFileLocked(verifierRunLockPath(evidenceDir))) return new Set()
  const status = await readVerifierStatus(evidenceDir).catch(() => null)
  // A run that is still planning has not named its models yet.
  if (status?.state !== 'running' || !status.models) return null
  const manifest = await readVerifierRunManifest(evidenceDir, status.runId).catch(() => null)
  const finished = new Set([...manifest?.models.map(({ model }) => model) ?? [], ...confirmations ? [] : status.confirmationOnly ?? []].map((model) => model.toLowerCase()))
  return new Set(status.models.map((model) => model.toLowerCase()).filter((model) => !finished.has(model)))
}
