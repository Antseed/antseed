import chalk from 'chalk'
import type { Command } from 'commander'
import type { AbstractSigner } from 'ethers'
import { AUDITOR_ROLE, VERIFICATION_REWARDS_OFF, VERIFIER_VERDICT, type EpochBoundariesClient, type VerificationV2Suite } from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import type { AntseedConfig } from '../../../config/types.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'
import { describeChecks } from '../../../verifier/publish/billing.js'
import { recordEpochBoundary } from '../../../verifier/publish/boundaries.js'
import { settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'
import type { PublishOutcome } from '../../../verifier/publish/outcome.js'

/**
 * The V2 verification work beside the audits (`verifier submit`): `verifier epoch` records and shows epoch boundaries,
 * `verifier duties` records this epoch's and settles unpaid reward remainders, which `verifier watch` runs too, and
 * `verifier v2-status` shows how the contracts are set.
 */

interface ChainOptions { rpcUrl?: string; keystore?: string; force?: boolean }

async function wiredSuite(config: AntseedConfig, options: ChainOptions): Promise<VerificationV2Suite> {
  const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
  await suite.assertWiring()
  return suite
}

async function boundarySuite(config: AntseedConfig, options: ChainOptions): Promise<VerificationV2Suite & { boundaries: EpochBoundariesClient }> {
  const suite = await wiredSuite(config, options)
  if (!suite.boundaries) {
    throw new Error(`The epoch boundaries contract is not configured for chain \`${config.payments!.crypto!.chainId}\`. Set epochBoundariesAddress in payments.crypto.`)
  }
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

/**
 * Records the current epoch's first block, where the boundaries contract is configured, then settles every claimable
 * epoch's unpaid reward remainder, oldest first: each when it is this auditor's turn. The boundary comes first, since it
 * is provable for only minutes.
 */
export async function runDuties(input: {
  suite: VerificationV2Suite
  signer: AbstractSigner
  force?: boolean
}): Promise<PublishOutcome[]> {
  const { suite, signer } = input
  const now = await latestBlockTime(suite)
  const force = input.force === true
  const results: PublishOutcome[] = []
  if (suite.boundaries) results.push(await isolated('epoch boundary', () => recordEpochBoundary({ suite, signer, now, force })))
  const [current, first, delay] = await Promise.all([
    suite.registry.currentEpoch(), suite.rewards.firstEpoch(), suite.rewards.claimDelayEpochs(),
  ])
  for (const epoch of remainderEpochs({ current, first, delay: BigInt(delay) })) {
    results.push(await isolated(`rewards epoch ${epoch}`, () => (
      settleRewardsRemainder({ suite, signer, epoch, now, force })
    )))
  }
  return results
}

const percent = (bps: number): string => `${bps / 100}%`

/** One audit contract's slot in the registry and its guardrails. */
function slotLine(name: string, slotPlusOne: number, slot: Awaited<ReturnType<VerificationV2Suite['registry']['moduleSlot']>> | null): string {
  if (!slot) return `  ${name} slot: none`
  return `  ${name} slot ${slotPlusOne - 1}: ${slot.enabled ? 'enabled' : 'disabled'}; lowest cap seller ${percent(slot.minSellerCapBps)}, buyer ${percent(slot.minBuyerCapBps)}; `
    + `highest bonus seller ${percent(slot.maxSellerBonusBps)}, buyer ${percent(slot.maxBuyerBonusBps)}; ${slot.canRevokeBonuses ? 'can' : 'cannot'} revoke bonuses`
}

/** What `verifier v2-status` prints: this auditor's standing, then each contract's settings. */
export async function verificationStatus(suite: VerificationV2Suite, auditor: string): Promise<string[]> {
  const audit = suite.addresses.kbfAuditsV2
  const epoch = await suite.registry.currentEpoch()
  const [
    roles, payout, listed, kbfAuditors, nonce,
    policyActive, slotPlusOne,
    claimDelay, firstEpoch, rewardsStart, kbfIsAudit, shareCap, maxCredits,
    same, diff, undetermined, replacement, validity,
  ] = await Promise.all([
    suite.auditorRegistry.roles(auditor), suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.auditorRegistry.auditorCount(),
    suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF), suite.auditorRegistry.revocationNonce(),
    suite.registry.policyActive(), suite.registry.moduleSlotPlusOne(audit),
    suite.rewards.claimDelayEpochs(), suite.rewards.firstEpoch(), suite.rewards.rewardsStartEpoch(), suite.rewards.isAudit(audit),
    suite.rewards.maxAuditorShareBpsAt(epoch), suite.rewards.maxCreditsPerAuditorPerEpoch(),
    suite.kbf.requiredReports(VERIFIER_VERDICT.SAME), suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    suite.kbf.requiredReports(VERIFIER_VERDICT.UNDETERMINED), suite.kbf.diffReplacementReports(), suite.kbf.validityEpochs(),
  ])
  const slot = slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1)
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
    ...await boundariesStatus(suite, epoch),
    ...await billingStatus(suite, auditor, epoch),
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
    .action(async (options: ChainOptions & { epoch?: string }, command: Command) => {
      const target = parseEpoch(options.epoch)
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = await boundarySuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const result = await recordEpochBoundary({
        suite, signer: wallet, now: await latestBlockTime(suite), force: options.force === true, ...(target !== undefined ? { epoch: target } : {}),
      })
      print('epoch boundary', result)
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

  verifier
    .command('duties')
    .description('Record this epoch\'s first block and settle the unpaid reward remainders of claimable epochs, when it is this auditor\'s turn')
    .option('--force', 'act without waiting for this auditor\'s turn')
    .option('--keystore <path>', 'sign with this encrypted JSON keystore')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .option('--yes', 'accepted for `verifier watch`; duties never prompt')
    .option('--skip-version-check', 'accepted for `verifier watch`; the duties follow the contracts, not the audit rules, so there is no release check')
    .action(async (options: ChainOptions, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = await wiredSuite(config, options)
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const results = await runDuties({ suite, signer: wallet, force: options.force === true })
      if (results.every((entry) => entry.status === 'skipped' || entry.status === 'already')) console.log(chalk.dim('No duty to do now.'))
      if (results.some((entry) => entry.status === 'refused')) process.exitCode = 1
    })

  verifier
    .command('v2-status')
    .description('Show the verification contracts\' settings and this auditor\'s role and payout address')
    .option('--auditor <address>', 'the auditor address (default: verifier.auditor or the data-dir identity)')
    .option('--rpc-url <url>', 'Base JSON-RPC URL override')
    .action(async (options: { auditor?: string; rpcUrl?: string }, command: Command) => {
      const globals = getGlobalOptions(command)
      const config = await loadConfig(globals.config)
      const suite = await wiredSuite(config, options)
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      for (const line of await verificationStatus(suite, address)) console.log(line)
    })
}
