import chalk from 'chalk'
import type { Command } from 'commander'
import type { AbstractSigner } from 'ethers'
import { resolveChainConfig } from '@antseed/node'
import {
  AUDITOR_ROLE, PointsPolicyRegistryClient, VERIFICATION_REWARDS_OFF, VERIFIER_VERDICT,
  type VerificationV2Suite,
} from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import { resolveAuditorAddress, resolveAuditorSigner } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'
import { settleRewardsRemainder } from '../../../verifier/publish/rewards.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'
import type { PublishOutcome } from '../../../verifier/publish/outcome.js'

/**
 * The V2 verification work beside the model audits (`verifier submit`): `verifier duties` settles unpaid reward
 * remainders, which `verifier watch` runs too, and `verifier v2-status` shows how the contracts are set.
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
  const [current, first, delay] = await Promise.all([
    suite.registry.currentEpoch(), suite.rewards.firstEpoch(), suite.rewards.claimDelayEpochs(),
  ])
  const results: PublishOutcome[] = []
  for (const epoch of remainderEpochs({ current, first, delay: BigInt(delay) })) {
    results.push(await isolated(`rewards epoch ${epoch}`, () => (
      settleRewardsRemainder({ suite, signer, epoch, force: input.force === true })
    )))
  }
  return results
}

const percent = (bps: number): string => `${bps / 100}%`

/** What `verifier v2-status` prints: this auditor's standing, then each contract's settings. */
export async function verificationStatus(
  suite: VerificationV2Suite,
  auditor: string,
  options?: { pointsPolicyRegistry?: string },
): Promise<string[]> {
  const audit = suite.addresses.kbfAuditsV2
  const epoch = await suite.registry.currentEpoch()
  const checkRegistered = async (): Promise<boolean | null> => {
    if (!options?.pointsPolicyRegistry) return null
    try {
      const registry = new PointsPolicyRegistryClient({ rpcUrl: 'http://127.0.0.1:1', contractAddress: options.pointsPolicyRegistry }).withProvider(suite.provider)
      return await registry.isPolicyRegistered(suite.addresses.verificationRegistry)
    } catch {
      return null
    }
  }
  const [
    roles, payout, listed, kbfAuditors, nonce,
    policyActive, policyRegistered, slotPlusOne,
    claimDelay, firstEpoch, rewardsStart, kbfIsAudit, shareCap, maxCredits,
    same, diff, undetermined, replacement, validity,
  ] = await Promise.all([
    suite.auditorRegistry.roles(auditor), suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.auditorRegistry.auditorCount(),
    suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF), suite.auditorRegistry.revocationNonce(),
    suite.registry.policyActive(), checkRegistered(), suite.registry.moduleSlotPlusOne(audit),
    suite.rewards.claimDelayEpochs(), suite.rewards.firstEpoch(), suite.rewards.rewardsStartEpoch(), suite.rewards.isAudit(audit),
    suite.rewards.maxAuditorShareBpsAt(epoch), suite.rewards.maxCreditsPerAuditorPerEpoch(),
    suite.kbf.requiredReports(VERIFIER_VERDICT.SAME), suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    suite.kbf.requiredReports(VERIFIER_VERDICT.UNDETERMINED), suite.kbf.diffReplacementReports(), suite.kbf.validityEpochs(),
  ])
  const slot = slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1)
  const multiplierState = !policyActive
    ? 'not applied (policy inactive)'
    : policyRegistered === false
      ? 'not applied (detached from points policy registry)'
      : 'active'
  return [
    `Auditor: ${auditor} (${(roles & AUDITOR_ROLE.KBF) !== 0 ? 'holds' : 'does not hold'} the KBF role; payout ${payout})`,
    `Auditor registry ${suite.auditorRegistry.contractAddress}: ${listed} auditor(s), ${kbfAuditors.length} with the KBF role; revocation nonce ${nonce}`,
    `Registry ${suite.addresses.verificationRegistry}: epoch ${epoch}; multipliers ${multiplierState}`,
    slot
      ? `  KBF slot ${slotPlusOne - 1}: ${slot.enabled ? 'enabled' : 'disabled'}; lowest cap seller ${percent(slot.minSellerCapBps)}, buyer ${percent(slot.minBuyerCapBps)}; `
        + `highest bonus seller ${percent(slot.maxSellerBonusBps)}, buyer ${percent(slot.maxBuyerBonusBps)}; ${slot.canRevokeBonuses ? 'can' : 'cannot'} revoke bonuses`
      : '  KBF slot: none',
    `Rewards ${suite.addresses.verificationRewards}: one pool per epoch shared by every audit's credits; claimable ${claimDelay} epoch(s) after an epoch ends; `
      + `first epoch ${firstEpoch}; ${rewardsStart === VERIFICATION_REWARDS_OFF ? 'rewards off' : `paid from epoch ${rewardsStart}`}; `
      + `KBF ${kbfIsAudit ? 'credits the pool' : 'stopped'}; per auditor at most ${percent(shareCap)} of an epoch and ${maxCredits} credits`,
    `KBF audits ${audit}: reports needed SAME ${same}, DIFF ${diff} per check, UNDETERMINED ${undetermined}, to replace a DIFF ${replacement}; a verdict holds ${validity} epoch(s)`,
    ...describeModelChecks().map((line) => `  ${line}`),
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
      await suite.assertRewardsWiring()
      const { wallet } = await resolveAuditorSigner({ config: config.verifier, dataDir: globals.dataDir, ...(options.keystore ? { keystoreFlag: options.keystore } : {}) })
      const results = await runDuties({ suite, signer: wallet, force: options.force === true })
      if (results.every((entry) => entry.status === 'skipped' || entry.status === 'already')) console.log(chalk.dim('No reward remainder to settle.'))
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
      const suite = requireVerificationSuite(config, options.rpcUrl ? { rpcUrl: options.rpcUrl } : {})
      await suite.assertWiring()
      const { address } = await resolveAuditorAddress({ config: config.verifier, dataDir: globals.dataDir, ...(options.auditor ? { flag: options.auditor } : {}) })
      const chain = config.payments?.crypto ? resolveChainConfig(config.payments.crypto) : null
      for (const line of await verificationStatus(suite, address, {
        ...(chain?.pointsPolicyRegistryAddress ? { pointsPolicyRegistry: chain.pointsPolicyRegistryAddress } : {}),
      })) console.log(line)
    })
}
