import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import chalk from 'chalk'
import type { Command } from 'commander'
import type { AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import { AUDITOR_ROLE, TEE_LEVEL, VERIFICATION_REWARDS_OFF, VERIFIER_VERDICT, type ModuleSlot, type TeeAttestationAuditsClient, type VerificationV2Suite } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import { requireTeeVerificationSuite, requireVerificationSuite } from '../../payment-utils.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'
import { submitTeeAttestation, type TeeLevelVerdictLike } from '../../../verifier/publish/tee.js'
import { attestTeeFromProxy, attestTeeSellers } from '../../../verifier/publish/tee-live.js'
import { settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'
import { payoutOf } from '../../../verifier/run-chain.js'
import type { PublishOutcome } from '../../../verifier/publish/outcome.js'

/**
 * The V2 verification work beside the model audits (`verifier submit`): `verifier duties` settles unpaid reward
 * remainders and `verifier tee attest --all` reports TEE attestations, which `verifier watch` runs too, and
 * `verifier v2-status` shows how the contracts are set.
 */

function print(prefix: string, result: PublishOutcome): void {
  const line = `${prefix}: ${result.reason}${result.transactionHash ? ` (${result.transactionHash})` : ''}`
  if (result.status === 'sent') console.log(chalk.green(line))
  else if (result.status === 'refused') console.warn(chalk.yellow(line))
  else console.log(chalk.dim(line))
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
 * One duty, on its own: one that throws is printed and reported as refused, and the ones after it still run (a failing
 * read of one epoch must not cost the tick the others).
 */
async function isolated(name: string, work: () => Promise<PublishOutcome>): Promise<PublishOutcome> {
  let result: PublishOutcome
  try {
    result = await work()
  } catch (error) {
    result = { status: 'refused', reason: `failed: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (result.status !== 'skipped') print(name, result)
  return result
}

/** Settles every claimable epoch's unpaid reward remainder, oldest first, when it is this auditor's turn. */
export async function runDuties(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  force?: boolean
}): Promise<PublishOutcome[]> {
  const { suite, signer } = input
  const [block, current, first, delay] = await Promise.all([
    suite.provider.getBlock('latest'), suite.registry.currentEpoch(), suite.rewards.firstEpoch(), suite.rewards.claimDelayEpochs(),
  ])
  if (!block) throw new Error('could not read the latest block')
  const results: PublishOutcome[] = []
  for (const epoch of remainderEpochs({ current, first, delay: BigInt(delay) })) {
    results.push(await isolated(`rewards epoch ${epoch}`, () => (
      settleRewardsRemainder({ suite, signer, epoch, now: block.timestamp, force: input.force === true })
    )))
  }
  return results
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
  const payout = await payoutOf(suite, epoch, auditor)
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
export async function verificationStatus(suite: VerificationV2Suite, auditor: string): Promise<string[]> {
  const audit = suite.addresses.kbfAuditsV2
  const epoch = await suite.registry.currentEpoch()
  const [
    roles, payout, listed, kbfAuditors, nonce,
    policyActive, { slotPlusOne, slot },
    claimDelay, firstEpoch, rewardsStart, kbfIsAudit, shareCap, maxCredits,
    same, diff, undetermined, replacement, validity,
  ] = await Promise.all([
    suite.auditorRegistry.roles(auditor), payoutOf(suite, epoch, auditor), suite.auditorRegistry.auditorCount(),
    suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF), suite.auditorRegistry.revocationNonce(),
    suite.registry.policyActive(), readSlot(suite, audit),
    suite.rewards.claimDelayEpochs(), suite.rewards.firstEpoch(), suite.rewards.rewardsStartEpoch(), suite.rewards.isAudit(audit),
    suite.rewards.maxAuditorShareBpsAt(epoch), suite.rewards.maxCreditsPerAuditorPerEpoch(),
    suite.kbf.requiredReports(VERIFIER_VERDICT.SAME), suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    suite.kbf.requiredReports(VERIFIER_VERDICT.UNDETERMINED), suite.kbf.diffReplacementReports(), suite.kbf.validityEpochs(),
  ])
  return [
    `Auditor: ${auditor} (${(roles & AUDITOR_ROLE.KBF) !== 0 ? 'holds' : 'does not hold'} the KBF role; payout ${payout})`,
    `Auditor registry ${suite.addresses.auditorRegistry}: ${listed} auditor(s), ${kbfAuditors.length} with the KBF role; revocation nonce ${nonce}`,
    `Registry ${suite.addresses.verificationRegistry}: epoch ${epoch}; multipliers ${policyActive ? 'active' : 'not applied (policy inactive)'}`,
    slotLine('KBF', slotPlusOne, slot),
    `Rewards ${suite.addresses.verificationRewards}: one pool per epoch shared by every audit's credits; claimable ${claimDelay} epoch(s) after an epoch ends; `
      + `first epoch ${firstEpoch}; ${rewardsStart === VERIFICATION_REWARDS_OFF ? 'rewards off' : `paid from epoch ${rewardsStart}`}; `
      + `KBF ${kbfIsAudit ? 'credits the pool' : 'stopped'}; per auditor at most ${percent(shareCap)} of an epoch and ${maxCredits} credits`,
    `KBF audits ${audit}: reports needed SAME ${same}, DIFF ${diff} per check, UNDETERMINED ${undetermined}, to replace a DIFF ${replacement}; a verdict holds ${validity} epoch(s)`,
    ...describeModelChecks().map((line) => `  ${line}`),
    ...await teeModuleStatus(suite, auditor),
  ]
}

export function registerVerifierV2Commands(verifier: Command): void {
  verifier
    .command('duties')
    .description('Settle the unpaid reward remainders of claimable epochs, when it is this auditor\'s turn')
    .option('--force', 'act without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--yes', 'accepted for `verifier watch`; duties never prompt')
    .option('--skip-version-check', 'accepted for `verifier watch`; the duties follow the contracts, not the audit rules, so there is no release check')
    .action(async (options: { force?: boolean; keystore?: string; rpcUrl?: string }, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
      await suite.assertWiring()
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const results = await runDuties({ suite, signer: wallet, force: options.force === true })
      if (results.every((entry) => entry.status === 'skipped' || entry.status === 'already')) console.log(chalk.dim('No reward remainder to settle.'))
      if (results.some((entry) => entry.status === 'refused')) process.exitCode = 1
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
      await suite.assertWiring()
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      for (const line of await verificationStatus(suite, address)) console.log(line)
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
    return { suite, wallet, dataDir: globals.dataDir, evidenceDir: config.verifier?.evidenceDir ?? join(globals.dataDir, 'verifier', 'evidence') }
  }
  const tee = verifier.command('tee').description('Report and show TEE attestations (AntseedTeeAttestationAudits)')
  tee
    .command('attest')
    .description('Check sellers\' TEEs through the running buyer now and report the level each check supports')
    .option('--peer <peerId>', 'check this seller; the report is for its on-chain agent')
    .option('--all', 'check every discovered seller that advertises a TEE and that this auditor has not attested yet; `verifier watch` runs this')
    .option('--agent <id>', 'with --peer: refuse unless this is the seller\'s on-chain agent, or one it moved to another wallet with a live attestation, which the check can then only revoke')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: TeeOptions & { peer?: string; all?: boolean; agent?: string }, command: Command) => {
      if (Boolean(options.peer) === (options.all === true)) throw new Error('pass either --peer <peerId> or --all')
      if (options.all && options.agent) throw new Error('--agent goes with --peer, not with --all')
      const agentId = options.agent === undefined ? undefined : parseAgentId(options.agent)
      const { suite, wallet, dataDir, evidenceDir } = await context(options, command)
      if (options.all) {
        const { standing, sellers } = await attestTeeSellers({
          suite, signer: wallet, dataDir, evidenceDir, onResult: (peerId, result) => print(`${peerId} TEE`, result),
        })
        print('TEE attestations', standing)
        if (sellers.some((seller) => seller.status === 'refused')) process.exitCode = 1
        return
      }
      const result = await attestTeeFromProxy({
        suite, signer: wallet, dataDir, evidenceDir, peerId: options.peer!, ...(agentId !== undefined ? { agentId } : {}),
      })
      if (result.recordPath) console.log(chalk.dim(`evidence: ${result.recordPath}`))
      print(`${result.agentId !== undefined ? `agent ${result.agentId}` : options.peer} TEE`, result)
      if (result.status === 'refused') process.exitCode = 1
    })
  tee
    .command('submit')
    .description('Report an agent\'s TEE level from a verification result file')
    .requiredOption('--agent <id>', 'the agent id')
    .requiredOption('--result <file>', 'JSON with level (0 NONE, 1 NODE, 2 FULL_STACK), imageDigest, reason and inconclusive, optionally agentId, owner and epoch; its canonical hash is the evidence hash')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: TeeOptions & { agent: string; result: string }, command: Command) => {
      const agentId = parseAgentId(options.agent)
      const record = JSON.parse(await readFile(options.result, 'utf8')) as TeeLevelVerdictLike | null
      if (typeof record?.level !== 'number') throw new Error(`${options.result} has no numeric level`)
      const { suite, wallet } = await context(options, command)
      const result = await submitTeeAttestation({ suite, signer: wallet, agentId, verdict: record, evidenceHash: canonicalHashBytes32(record) })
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
