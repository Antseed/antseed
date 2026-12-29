import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { resolveChainConfig } from '@antseed/node'
import {
  AUDITOR_ROLE, TEE_LEVEL, VERIFICATION_REWARDS_OFF, VERIFIER_VERDICT, multicallRead, readLiveVerificationPolicyState,
  type EpochBoundariesClient, type ModuleSlot, type TeeAttestationAuditsClient, type VerificationV2Suite,
} from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { requireTeeVerificationSuite, requireVerificationSuite } from '../../payment-utils.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { waitingNones } from './exchange-tee.js'
import { getGlobalOptions } from '../types.js'
import { describeChecks } from '../../../verifier/publish/billing.js'
import { recordEpochBoundary } from '../../../verifier/publish/boundaries.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'
import type { PublishOutcome } from '../../../verifier/publish/outcome.js'
import { attestTeeFromProxy, attestTeeSellers } from '../../../verifier/publish/tee-live.js'
import { submitTeeAttestation, type TeeLevelVerdictLike } from '../../../verifier/publish/tee.js'

/**
 * The V2 verification work beside the audits (`verifier submit`): `verifier epoch` records and shows epoch boundaries,
 * `verifier tee` reports and shows TEE attestations, both of which `verifier watch` does too, and `verifier v2-status`
 * shows how the contracts and this auditor are set.
 */

interface ChainOptions { rpcUrl?: string }

async function boundarySuite(config: AntseedConfig, options: ChainOptions): Promise<VerificationV2Suite & { boundaries: EpochBoundariesClient }> {
  const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
  if (!suite.boundaries) {
    throw new Error(`The epoch boundaries contract is not configured for chain \`${config.payments!.crypto!.chainId}\`. Set epochBoundariesAddress in payments.crypto.`)
  }
  await suite.assertWiring()
  return suite as VerificationV2Suite & { boundaries: EpochBoundariesClient }
}

async function latestBlockTime(suite: VerificationV2Suite): Promise<number> {
  const block = await suite.provider.getBlock('latest')
  if (!block) throw new Error('could not read the latest block')
  return block.timestamp
}

export function parseEpoch(value: string | undefined): bigint | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value.trim())) throw new Error(`invalid epoch: ${value}`)
  return BigInt(value.trim())
}

function print(prefix: string, result: PublishOutcome): void {
  const line = `${prefix}: ${result.reason}${result.transactionHash ? ` (${result.transactionHash})` : ''}`
  if (result.status === 'sent') console.log(chalk.green(line))
  else if (result.status === 'refused') console.warn(chalk.yellow(line))
  else console.log(chalk.dim(line))
}

const percent = (bps: number): string => `${bps / 100}%`

/** One registry slot as `verifier v2-status` prints it: the limits the registry clamps the module's effect to. */
function slotLine(name: string, slotPlusOne: number, slot: ModuleSlot | null): string {
  if (!slot) return `  ${name} slot: none`
  return `  ${name} slot ${slotPlusOne - 1}: ${slot.enabled ? 'enabled' : 'disabled'}; lowest cap seller ${percent(slot.minSellerCapBps)}, buyer ${percent(slot.minBuyerCapBps)}; `
    + `highest bonus seller ${percent(slot.maxSellerBonusBps)}, buyer ${percent(slot.maxBuyerBonusBps)}; ${slot.canRevokeBonuses ? 'can' : 'cannot'} revoke bonuses`
}

async function readSlot(suite: VerificationV2Suite, module: string): Promise<{ slotPlusOne: number; slot: ModuleSlot | null }> {
  const slotPlusOne = await suite.registry.moduleSlotPlusOne(module)
  return { slotPlusOne, slot: slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1) }
}

const teeLevelName = (level: number): string => Object.entries(TEE_LEVEL).find(([, value]) => value === level)?.[0] ?? `level ${level}`

/** The TEE attestation module's settings and slot, or that this deployment has none. */
export async function teeModuleStatus(suite: VerificationV2Suite, auditor: string): Promise<string[]> {
  const { tee } = suite
  if (!tee) return ['TEE attestation audits: not configured']
  const epoch = await suite.registry.currentEpoch()
  const [canAct, teeAuditors, quorum, validity, node, fullStack, { slotPlusOne, slot }] = await Promise.all([
    suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.TEE_ATTESTATION), suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.TEE_ATTESTATION),
    tee.quorum(), tee.validityEpochs(), tee.nodeSellerBonusBps(), tee.fullStackSellerBonusBps(), readSlot(suite, tee.contractAddress),
  ])
  return [
    `TEE attestation audits ${tee.contractAddress}: reports needed ${quorum}; an attestation holds ${validity} epoch(s); seller and buyer bonus NODE ${percent(node)}, FULL_STACK ${percent(fullStack)}`,
    slotLine('TEE', slotPlusOne, slot),
    `  ${teeAuditors.length} auditor(s) with the TEE role in epoch ${epoch}; ${auditor} ${canAct ? 'holds' : 'does not hold'} it`,
  ]
}

/** What `verifier tee status --agent` prints for one agent: its attestation, and what this auditor reported. */
export async function teeAgentStatus(suite: VerificationV2Suite & { tee: TeeAttestationAuditsClient }, agentId: bigint, auditor: string): Promise<string> {
  const { tee } = suite
  const epoch = await tee.currentEpoch()
  const payout = await suite.auditorRegistry.payoutOfAt(auditor, epoch)
  const [latest, live, round, attested, revoked] = await Promise.all([
    tee.latestAttestation(agentId), tee.isTeeVerified(agentId), tee.currentRound(agentId),
    tee.hasReported(agentId, false, payout), tee.hasReported(agentId, true, payout),
  ])
  const standing = latest.level === TEE_LEVEL.NONE
    ? 'no attestation'
    : `${teeLevelName(latest.level)} of ${latest.owner} from epoch ${latest.auditedEpoch}, ${live ? `live until epoch ${latest.validUntilEpoch}`
      : epoch >= latest.validUntilEpoch ? `expired in epoch ${latest.validUntilEpoch}` : 'not live (the agent has another owner now)'}`
  const own = [attested ? 'attested' : null, revoked ? 'reported NONE' : null].filter(Boolean).join(' and ')
  return `Agent ${agentId}: ${standing}; round ${round}; this auditor ${own || 'reported nothing'} in epoch ${epoch}`
}

function parseAgentIds(value: string): bigint[] {
  return value.split(',').map((part) => {
    if (!/^[1-9]\d*$/.test(part.trim())) throw new Error(`invalid agent id: ${part}`)
    return BigInt(part.trim())
  })
}

function parseAgentId(value: string): bigint {
  const [agentId, ...rest] = parseAgentIds(value)
  if (rest.length > 0) throw new Error(`--agent takes one agent id, not ${value}`)
  return agentId!
}

/** What `verifier v2-status` prints: this auditor's standing, then each contract's settings. */
export async function verificationStatus(
  suite: VerificationV2Suite,
  auditor: string,
  options?: { pointsPolicyRegistry?: string; usageAccounting?: string },
): Promise<string[]> {
  const audit = suite.addresses.kbfAuditsV2
  const epoch = await suite.registry.currentEpoch()
  const readLivePolicy = async () => {
    try {
      return await readLiveVerificationPolicyState(
        {
          verificationRegistry: suite.addresses.verificationRegistry,
          ...(options?.usageAccounting ? { usageAccounting: options.usageAccounting } : {}),
          ...(options?.pointsPolicyRegistry ? { pointsPolicyRegistry: options.pointsPolicyRegistry } : {}),
        },
        (requests) => multicallRead(suite.provider, requests),
      )
    } catch {
      return null
    }
  }
  const [
    roles, payout, listed, kbfAuditors, nonce,
    policyActive, livePolicy, { slotPlusOne, slot },
    claimDelay, firstEpoch, rewardsStart, kbfIsAudit, shareCap, maxCredits,
    same, diff, undetermined, replacement, validity,
  ] = await Promise.all([
    suite.auditorRegistry.roles(auditor), suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.auditorRegistry.auditorCount(),
    suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF), suite.auditorRegistry.revocationNonce(),
    suite.registry.policyActive(), readLivePolicy(), readSlot(suite, audit),
    suite.rewards.claimDelayEpochs(), suite.rewards.firstEpoch(), suite.rewards.rewardsStartEpoch(), suite.rewards.isAudit(audit),
    suite.rewards.maxAuditorShareBpsAt(epoch), suite.rewards.maxCreditsPerAuditorPerEpoch(),
    suite.kbf.requiredReports(VERIFIER_VERDICT.SAME), suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    suite.kbf.requiredReports(VERIFIER_VERDICT.UNDETERMINED), suite.kbf.diffReplacementReports(), suite.kbf.validityEpochs(),
  ])
  const multiplierState = !policyActive
    ? 'not applied (policy inactive)'
    : livePolicy?.policyRegistered === false
      ? 'not applied (detached from settlement points policy)'
      : livePolicy?.state === 'active'
        ? 'active'
        : 'registration unknown (policy active on registry, settlement registration could not be verified)'
  return [
    `Auditor: ${auditor} (${(roles & AUDITOR_ROLE.KBF) !== 0 ? 'holds' : 'does not hold'} the KBF role; payout ${payout})`,
    `Auditor registry ${suite.auditorRegistry.contractAddress}: ${listed} auditor(s), ${kbfAuditors.length} with the KBF role; revocation nonce ${nonce}`,
    `Registry ${suite.addresses.verificationRegistry}: epoch ${epoch}; multipliers ${multiplierState}`,
    slotLine('KBF', slotPlusOne, slot),
    `Rewards ${suite.addresses.verificationRewards}: one pool per epoch shared by every audit's credits; claimable ${claimDelay} epoch(s) after an epoch ends; `
      + `first epoch ${firstEpoch}; ${rewardsStart === VERIFICATION_REWARDS_OFF ? 'rewards off' : `paid from epoch ${rewardsStart}`}; `
      + `KBF ${kbfIsAudit ? 'credits the pool' : 'stopped'}; per auditor at most ${percent(shareCap)} of an epoch and ${maxCredits} credits`,
    `KBF audits ${audit}: reports needed SAME ${same}, DIFF ${diff} per check, UNDETERMINED ${undetermined}, to replace a DIFF ${replacement}; a verdict holds ${validity} epoch(s)`,
    ...describeModelChecks().map((line) => `  ${line}`),
    ...await boundariesStatus(suite, epoch),
    ...await billingStatus(suite, auditor, epoch),
    ...await teeModuleStatus(suite, auditor),
  ]
}

async function boundariesStatus(suite: VerificationV2Suite, epoch: bigint): Promise<string[]> {
  if (!suite.boundaries) return []
  const block = await suite.boundaries.epochStartBlock(epoch)
  return [`Epoch boundaries ${suite.addresses.epochBoundaries}: epoch ${epoch}'s first block ${block === 0n ? 'is not recorded yet' : `is ${block}`}`]
}

async function billingStatus(suite: VerificationV2Suite, auditor: string, epoch: bigint): Promise<string[]> {
  const { billing } = suite
  const audit = suite.addresses.billingAudits
  if (!billing || !audit) return []
  const [
    canAct, slotPlusOne, isAudit,
    clean, fault, undetermined, replacement, validity, checks,
  ] = await Promise.all([
    suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.BILLING), suite.registry.moduleSlotPlusOne(audit), suite.rewards.isAudit(audit),
    billing.requiredCleanReports(), billing.requiredFaultReports(), billing.requiredUndeterminedReports(),
    billing.faultReplacementReports(), billing.validityEpochs(), describeChecks(suite),
  ])
  const slot = slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1)
  return [
    `Billing audits ${audit}: this auditor ${canAct ? 'holds' : 'does not hold'} the billing role; billing ${isAudit ? 'credits the pool' : 'stopped'}`,
    slotLine('billing', slotPlusOne, slot),
    `  reports needed CLEAN ${clean}, FAULT ${fault} per check, UNDETERMINED ${undetermined}, to replace a FAULT ${replacement}; a verdict holds ${validity} epoch(s)`,
    ...checks.map((line) => `  ${line}`),
  ]
}

/** What `verifier epoch show` prints of one epoch's boundary. */
export async function epochBoundaryLines(boundaries: EpochBoundariesClient, epoch: bigint): Promise<string[]> {
  const [start, block] = await Promise.all([boundaries.epochStartTime(epoch), boundaries.epochStartBlock(epoch)])
  const lines = [`Epoch ${epoch}: starts at ${new Date(Number(start) * 1000).toISOString()}`]
  if (block === 0n) return [...lines, 'First block: not recorded']
  lines.push(`First block: ${block} (${await boundaries.epochStartBlockHash(epoch)})`)
  const next = await boundaries.epochStartBlock(epoch + 1n)
  return [...lines, next === 0n ? 'Last block: not known until the next epoch\'s first block is recorded' : `Last block: ${next - 1n}`]
}

export function registerVerifierV2Commands(verifier: Command): void {
  const epochCmd = verifier.command('epoch').description('The epoch boundaries: each epoch\'s first block, proven on chain')
  epochCmd
    .command('record')
    .description('Record an epoch\'s first block on the epoch boundaries contract, when it is this auditor\'s turn')
    .option('--epoch <n>', 'the epoch to record (default: the current one)')
    .option('--force', 'record without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { epoch?: string; keystore?: string; force?: boolean }, command: Command) => {
      const target = parseEpoch(options.epoch)
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = await boundarySuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const result = await recordEpochBoundary({
        suite, signer: wallet, now: await latestBlockTime(suite), force: options.force === true, ...(target !== undefined ? { epoch: target } : {}),
      })
      const line = `epoch boundary: ${result.reason}${result.transactionHash ? ` (${result.transactionHash})` : ''}`
      if (result.status === 'sent') console.log(chalk.green(line))
      else if (result.status === 'refused') console.warn(chalk.yellow(line))
      else console.log(chalk.dim(line))
      if (result.status === 'refused') process.exitCode = 1
    })
  epochCmd
    .command('show')
    .description('Show an epoch\'s start time and its recorded first block')
    .option('--epoch <n>', 'the epoch (default: the current one)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: ChainOptions & { epoch?: string }, command: Command) => {
      const target = parseEpoch(options.epoch)
      const config = await loadConfig(getGlobalOptions(command).config)
      const suite = await boundarySuite(config, options)
      for (const line of await epochBoundaryLines(suite.boundaries, target ?? await suite.registry.currentEpoch())) console.log(line)
    })
  registerTeeCommands(verifier)

  verifier
    .command('v2-status')
    .description('Show the verification contracts\' settings and this auditor\'s role and payout address')
    .option('--auditor <address>', 'the auditor address (default: verifier.auditor or the data-dir identity)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: { auditor?: string; rpcUrl?: string }, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
      await suite.assertRewardsWiring()
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      const chain = config.payments?.crypto ? resolveChainConfig(config.payments.crypto) : null
      for (const line of await verificationStatus(suite, address, {
        ...(chain?.usageAccountingAddress ? { usageAccounting: chain.usageAccountingAddress } : {}),
        ...(chain?.pointsPolicyRegistryAddress ? { pointsPolicyRegistry: chain.pointsPolicyRegistryAddress } : {}),
      })) console.log(line)
    })
}

interface TeeOptions { keystore?: string; rpcUrl?: string }

function registerTeeCommands(verifier: Command): void {
  /** The suite with the TEE module, checked, and the auditor's signer. */
  const context = async (options: TeeOptions, command: Command) => {
    const globals = getGlobalOptions(command)
    const config = await loadConfig(globals.config)
    const suite = requireTeeVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
    await suite.assertTeeWiring()
    const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
    const { dataDir } = globals
    const evidenceDir = config.verifier?.evidenceDir ?? join(dataDir, 'verifier', 'evidence')
    return { suite, wallet, dataDir, evidenceDir, nones: waitingNones({ suite, signer: wallet, config, dataDir, evidenceDir }) }
  }
  const tee = verifier.command('tee').description('Report and show TEE attestations (AntseedTeeAttestationAudits)')
  tee
    .command('attest')
    .description('Check sellers\' TEEs through the running buyer now and report the level each check supports; a failed check of an attested seller goes to the other auditors first (`verifier exchange`)')
    .option('--peer <peerId>', 'check this seller; the report is for its on-chain agent')
    .option('--all', 'check every discovered seller that advertises a TEE, those this auditor already attested in the current round once a day, and those whose NONE waits for the other auditors not at all; `verifier watch` runs this')
    .option('--agent <id>', 'with --peer: refuse unless this is the seller\'s on-chain agent, or one it moved to another wallet with a live attestation, which the check can then only revoke')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: TeeOptions & { peer?: string; all?: boolean; agent?: string }, command: Command) => {
      if (Boolean(options.peer) === (options.all === true)) throw new Error('pass either --peer <peerId> or --all')
      if (options.all && options.agent) throw new Error('--agent goes with --peer, not with --all')
      const agentId = options.agent === undefined ? undefined : parseAgentId(options.agent)
      const { suite, wallet, dataDir, evidenceDir, nones } = await context(options, command)
      if (options.all) {
        const { standing, sellers } = await attestTeeSellers({
          suite, signer: wallet, dataDir, evidenceDir, nones, onResult: (peerId, result) => print(`${peerId} TEE`, result),
        })
        print('TEE attestations', standing)
        if (sellers.some((seller) => seller.status === 'refused')) process.exitCode = 1
        return
      }
      const result = await attestTeeFromProxy({
        suite, signer: wallet, dataDir, evidenceDir, nones, peerId: options.peer!, ...(agentId !== undefined ? { agentId } : {}),
      })
      if (result.recordPath) console.log(chalk.dim(`evidence: ${result.recordPath}`))
      print(`${result.agentId !== undefined ? `agent ${result.agentId}` : options.peer} TEE`, result)
      if (result.status === 'refused') process.exitCode = 1
    })
  tee
    .command('submit')
    .description('Report an agent\'s TEE level from a verification result file')
    .requiredOption('--agent <id>', 'the agent id')
    .requiredOption('--result <file>', 'JSON with level (0 NONE, 1 NODE, 2 FULL_STACK), imageDigest (null for a NONE), reason, inconclusive, upstreamAbsent (for a NODE while a FULL_STACK is live), and the agentId, owner, epoch and round it was observed for; its canonical hash is the evidence hash')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: TeeOptions & { agent: string; result: string }, command: Command) => {
      const agentId = parseAgentId(options.agent)
      const record = JSON.parse(await readFile(options.result, 'utf8')) as TeeLevelVerdictLike | null
      if (typeof record?.level !== 'number') throw new Error(`${options.result} has no numeric level`)
      const { suite, wallet, nones } = await context(options, command)
      const result = await submitTeeAttestation({ suite, signer: wallet, agentId, verdict: record, evidenceHash: canonicalHashBytes32(record), hold: nones.hold })
      if (result.level !== TEE_LEVEL.NONE && (result.status === 'sent' || result.status === 'already')) await nones.drop(agentId)
      print(`agent ${agentId} TEE`, result)
      if (result.status === 'refused') process.exitCode = 1
    })
  tee
    .command('status')
    .description('Show the TEE attestation settings and, with --agent, each agent\'s attestation; signs nothing')
    .option('--agent <ids>', 'show these agent ids, comma-separated')
    .option('--auditor <address>', 'the auditor address (default: verifier.auditor or the data-dir identity)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: { agent?: string; auditor?: string; rpcUrl?: string }, command: Command) => {
      const agentIds = options.agent === undefined ? [] : parseAgentIds(options.agent)
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireTeeVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
      await suite.assertTeeWiring()
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      for (const line of await teeModuleStatus(suite, address)) console.log(line)
      for (const agentId of agentIds) console.log(await teeAgentStatus(suite, agentId, address))
    })
}
