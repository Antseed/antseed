import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import type { VerificationV2Suite } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { createUsageAccountingClient, createVerificationSuite, requireCryptoConfig } from '../../payment-utils.js'
import { resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'
import { recordEpochBoundary } from '../../../verifier/publish/boundaries.js'
import { runCaptiveAudits } from '../../../verifier/publish/captive.js'
import { submitTeeAttestation, type TeeLevelVerdictLike } from '../../../verifier/publish/tee.js'
import { attestTeeFromProxy } from '../../../verifier/publish/tee-live.js'
import { settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { describeChecks } from '../../../verifier/publish/billing.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'
import type { PublishOutcome } from '../../../verifier/publish/outcome.js'

/**
 * The V2 verification duties beside the model and billing audits (`verifier submit`): epoch boundaries, captive-base
 * audits, TEE attestations, settling unpaid reward remainders, and `verifier duties`, which `verifier watch` runs.
 */

interface ChainOptions { rpcUrl?: string; keystore?: string; force?: boolean }

function requireSuite(config: AntseedConfig, options: ChainOptions): VerificationV2Suite {
  const suite = createVerificationSuite(config, options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {})
  if (!suite) throw new Error('no V2 verification contracts are configured for this chain (payments.crypto: auditorRegistryAddress and the other eight)')
  return suite
}

async function chainNow(suite: VerificationV2Suite): Promise<number> {
  const block = await suite.provider.getBlock('latest')
  if (!block) throw new Error('could not read the latest block')
  return block.timestamp
}

function print(prefix: string, result: PublishOutcome): void {
  const line = `${prefix}: ${result.reason}${result.transactionHash ? ` (${result.transactionHash})` : ''}`
  if (result.status === 'sent') console.log(chalk.green(line))
  else if (result.status === 'refused') console.warn(chalk.yellow(line))
  else console.log(chalk.dim(line))
}

function parseEpoch(value: string | undefined): bigint | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value.trim())) throw new Error(`invalid epoch: ${value}`)
  return BigInt(value.trim())
}

function parseAgents(value: string | undefined): bigint[] | undefined {
  if (!value) return undefined
  return value.split(',').map((part) => {
    if (!/^\d+$/.test(part.trim())) throw new Error(`invalid agent id: ${part}`)
    return BigInt(part.trim())
  })
}

/** How many epochs back `verifier duties` looks for an unsettled reward remainder, past the claim delay. */
export const REMAINDER_LOOKBACK_EPOCHS = 8n

/** The epochs whose remainders a duties tick checks, oldest first: from the rewards' first epoch, at most the lookback. */
export function remainderEpochs(input: { current: bigint; first: bigint; delay: bigint }): bigint[] {
  const back = input.delay + REMAINDER_LOOKBACK_EPOCHS
  const from = input.current > back && input.current - back > input.first ? input.current - back : input.first
  const epochs: bigint[] = []
  for (let epoch = from; epoch < input.current; epoch += 1n) epochs.push(epoch)
  return epochs
}

/**
 * One duty, on its own: a duty that throws is printed and reported as refused, and the duties after it still run (a
 * failing boundary read must not cost the tick its captive audits or remainders).
 */
async function isolated(name: string, work: () => Promise<PublishOutcome[]>): Promise<PublishOutcome[]> {
  try {
    return await work()
  } catch (error) {
    const failed: PublishOutcome = { status: 'refused', reason: `failed: ${error instanceof Error ? error.message : String(error)}` }
    print(name, failed)
    return [failed]
  }
}

/** The duties one `verifier watch` tick runs: the boundary of this epoch, the captive audits of the last, remainders. */
export async function runDuties(input: {
  config: AntseedConfig
  suite: VerificationV2Suite
  signer: Awaited<ReturnType<typeof resolveAuditorSigner>>['wallet']
  force?: boolean
  /** `--rpc-url`: the usage-accounting reads go to the same RPC as the suite. */
  rpcUrl?: string
}): Promise<PublishOutcome[]> {
  const { suite, signer } = input
  const force = input.force === true
  const now = await chainNow(suite)
  const current = await suite.registry.currentEpoch()
  const results: PublishOutcome[] = []
  results.push(...await isolated('epoch boundary', async () => {
    const boundary = await recordEpochBoundary({ suite, signer, now, force })
    print('epoch boundary', boundary)
    return [boundary]
  }))
  if (current > 0n) {
    results.push(...await isolated(`captive epoch ${current - 1n}`, async () => {
      const crypto = requireCryptoConfig(input.config, input.rpcUrl ? { rpcUrl: input.rpcUrl } : {})
      const captive = await runCaptiveAudits({
        suite, usage: createUsageAccountingClient(input.config, input.rpcUrl), signer, epoch: current - 1n, now, force,
        ...(crypto.usageAccountingDeployBlock !== undefined ? { usageDeployBlock: crypto.usageAccountingDeployBlock } : {}),
        ...(input.config.verifier?.logQueryChunkBlocks ? { chunkBlocks: input.config.verifier.logQueryChunkBlocks } : {}),
      })
      print(`captive epoch ${current - 1n}`, captive.duty)
      for (const agent of captive.agents) print(`captive agent ${agent.agentId}`, agent)
      return [captive.duty, ...captive.agents]
    }))
  }
  // Every claimable epoch since the rewards started whose remainder is still unsettled, oldest first. The window is
  // the rewards' own claim delay: the registry's may be shorter, and would scan only epochs not yet claimable.
  results.push(...await isolated('rewards remainders', async () => {
    const [first, delay] = await Promise.all([suite.rewards.firstEpoch(), suite.rewards.claimDelayEpochs()])
    const settledNow: PublishOutcome[] = []
    for (const epoch of remainderEpochs({ current, first, delay: BigInt(delay) })) {
      if (!await suite.rewards.isClaimable(epoch) || await suite.rewards.epochRemainderSettled(epoch)) continue
      const settled = await settleRewardsRemainder({ suite, signer, epoch, now, force })
      if (settled.status !== 'skipped') print(`rewards epoch ${epoch}`, settled)
      settledNow.push(settled)
    }
    return settledNow
  }))
  return results
}

export function registerVerifierV2Commands(verifier: Command): void {
  const epoch = verifier.command('epoch').description('V2: the epoch boundaries other audits read their blocks from')
  epoch
    .command('record')
    .description('record this epoch\'s first block on the epoch boundaries contract, when it is this auditor\'s turn')
    .option('--epoch <n>', 'the epoch to record (default: the current one)')
    .option('--force', 'record without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { epoch?: string }, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireSuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const target = parseEpoch(options.epoch)
      const result = await recordEpochBoundary({ suite, signer: wallet, now: await chainNow(suite), force: options.force === true, ...(target !== undefined ? { epoch: target } : {}) })
      print('epoch boundary', result)
      if (result.status === 'refused') process.exitCode = 1
    })
  epoch
    .command('show')
    .description('show an epoch\'s recorded first block and block period')
    .option('--epoch <n>', 'the epoch (default: the current one)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { epoch?: string }, command: Command) => {
      const config = await loadConfig(getGlobalOptions(command).config)
      const suite = requireSuite(config, options)
      const target = parseEpoch(options.epoch) ?? await suite.registry.currentEpoch()
      const [start, block, hash] = await Promise.all([
        suite.boundaries.epochStartTime(target), suite.boundaries.epochStartBlock(target), suite.boundaries.epochStartBlockHash(target),
      ])
      console.log(`Epoch ${target}: starts at ${new Date(Number(start) * 1000).toISOString()}`)
      console.log(block === 0n ? 'First block: not recorded' : `First block: ${block} (${hash})`)
      const period = await suite.boundaries.epochPeriod(target).catch(() => null)
      console.log(period && period.startBlock !== 0n && period.endBlock !== 0n ? `Blocks: ${period.startBlock}..${period.endBlock}` : 'Blocks: not recorded (the next epoch\'s first block is needed)')
    })

  const captive = verifier.command('captive').description('V2: captive-base audits of a finished epoch')
  for (const [name, dryRun] of [['scan', true], ['submit', false]] as const) {
    captive
      .command(name)
      .description(dryRun ? 'find the sellers whose usage came from captive buyers in a finished epoch; sends nothing' : 'witness and finalize the captive-base audits of a finished epoch, when it is this auditor\'s turn')
      .option('--epoch <n>', 'the finished epoch (default: the last one)')
      .option('--agents <ids>', 'only these agent ids, comma-separated')
      .option('--force', 'submit without waiting for this auditor\'s turn')
      .option('--keystore <path>', 'sign with this encrypted JSON keystore')
      .option('--rpc-url <url>', 'Base JSON-RPC URL override')
      .action(async (options: ChainOptions & { epoch?: string; agents?: string }, command: Command) => {
        const globals = getGlobalOptions(command)
        const config = await loadConfig(globals.config)
        const suite = requireSuite(config, options)
        const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
        const current = await suite.registry.currentEpoch()
        const target = parseEpoch(options.epoch) ?? (current > 0n ? current - 1n : 0n)
        const agents = parseAgents(options.agents)
        const crypto = requireCryptoConfig(config, options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {})
        const result = await runCaptiveAudits({
          suite, usage: createUsageAccountingClient(config, options.rpcUrl ? String(options.rpcUrl) : undefined), signer: wallet, epoch: target, now: await chainNow(suite),
          force: options.force === true, dryRun,
          ...(agents ? { agents } : {}),
          ...(crypto.usageAccountingDeployBlock !== undefined ? { usageDeployBlock: crypto.usageAccountingDeployBlock } : {}),
          ...(config.verifier?.logQueryChunkBlocks ? { chunkBlocks: config.verifier.logQueryChunkBlocks } : {}),
        })
        print(`captive epoch ${target}`, result.duty)
        for (const agent of result.agents) print(`agent ${agent.agentId}`, agent)
        if ([result.duty, ...result.agents].some((entry) => entry.status === 'refused')) process.exitCode = 1
      })
  }

  verifier
    .command('tee')
    .description('V2: TEE attestations')
    .command('attest')
    .description('attest an agent\'s TEE level: from the running buyer\'s own check of a seller (--peer), or from a verification result file (--agent with --result)')
    .option('--peer <peerId>', 'check this seller through the running buyer now and report what its antseed-verifier claims support; the agent is the seller\'s on-chain agent')
    .option('--agent <id>', 'the agent id (required with --result; with --peer it must be the seller\'s agent)')
    .option('--result <file>', 'JSON with level (0 NONE, 1 NODE, 2 FULL_STACK), imageDigest, reason and inconclusive, optionally agentId, owner and epoch; its canonical hash is the evidence hash')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { agent?: string; result?: string; peer?: string }, command: Command) => {
      if (Boolean(options.peer) === Boolean(options.result)) throw new Error('pass either --peer <peerId> or --agent <id> with --result <file>')
      if (options.result && !options.agent) throw new Error('--result needs --agent <id>')
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireSuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const [agentId] = parseAgents(options.agent) ?? []
      if (options.peer) {
        const evidenceDir = config.verifier?.evidenceDir ?? join(globals.dataDir, 'verifier', 'evidence')
        const result = await attestTeeFromProxy({
          suite, signer: wallet, dataDir: globals.dataDir, evidenceDir, peerId: options.peer, ...(agentId !== undefined ? { agentId } : {}),
        })
        if (result.recordPath) console.log(chalk.dim(`evidence: ${result.recordPath}`))
        print(`${result.agentId !== undefined ? `agent ${result.agentId}` : options.peer} TEE`, result)
        if (result.status === 'refused') process.exitCode = 1
        return
      }
      const record = JSON.parse(await readFile(options.result!, 'utf8')) as TeeLevelVerdictLike
      if (typeof record.level !== 'number') throw new Error(`${options.result} has no numeric level`)
      const result = await submitTeeAttestation({ suite, signer: wallet, agentId: agentId!, verdict: record, evidenceHash: canonicalHashBytes32(record) })
      print(`agent ${agentId} TEE`, result)
      if (result.status === 'refused') process.exitCode = 1
    })

  verifier
    .command('duties')
    .description('V2: run this auditor\'s turn-based duties once: record the epoch boundary, the last epoch\'s captive audits, and settle reward remainders')
    .option('--force', 'act without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--yes', 'accepted for `verifier watch`; duties never prompt')
    .option('--skip-version-check', 'accepted for `verifier watch`; the duties follow the contracts, not the audit rules, so there is no release check')
    .action(async (options: ChainOptions, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireSuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const results = await runDuties({ config, suite, signer: wallet, force: options.force === true, ...(options.rpcUrl ? { rpcUrl: String(options.rpcUrl) } : {}) })
      if (results.some((entry) => entry.status === 'refused')) process.exitCode = 1
    })

  verifier
    .command('v2-status')
    .description('V2: this auditor\'s roles, the epoch, its audit window, the model checks on or off and the billing check penalties')
    .option('--auditor <address>', 'the auditor address (default: verifier.auditor or the data-dir identity)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { auditor?: string }, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireSuite(config, options)
      const { resolveAuditorAddress } = await import('./auditor-identity.js')
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      const current = await suite.registry.currentEpoch()
      const [roles, payout, grace, previousOpen] = await Promise.all([
        suite.auditorRegistry.rolesAt(address, current), suite.auditorRegistry.payoutOfAt(address, current),
        suite.registry.graceSeconds(), current > 0n ? suite.registry.isAuditWindowOpen(current - 1n) : Promise.resolve(false),
      ])
      console.log(`Auditor: ${address} (payout ${payout})`)
      console.log(`Epoch: ${current}; grace ${grace}s; epoch ${current - 1n} billing window ${previousOpen ? 'open' : 'closed'}`)
      console.log(`Roles: ${roles}`)
      for (const line of await describeModelChecks(suite)) console.log(`Model ${line}`)
      for (const line of await describeChecks(suite)) console.log(`Billing ${line}`)
    })
}
