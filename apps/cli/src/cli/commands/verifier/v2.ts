import type { Command } from 'commander'
import { resolveChainConfig } from '@antseed/node'
import {
  AUDITOR_ROLE, VERIFICATION_REWARDS_OFF, VERIFIER_VERDICT, multicallRead, readLiveVerificationPolicyState,
  type VerificationV2Suite,
} from '@antseed/node/payments'
import { loadConfig } from '../../../config/loader.js'
import { requireVerificationSuite } from '../../payment-utils.js'
import { resolveAuditorAddress } from './auditor-identity.js'
import { getGlobalOptions } from '../types.js'
import { describeChecks } from '../../../verifier/publish/billing.js'
import { describeModelChecks } from '../../../verifier/publish/kbf-v2.js'

/** `verifier v2-status` shows how the V2 verification contracts and this auditor are set. */

const percent = (bps: number): string => `${bps / 100}%`

/** One audit contract's slot in the registry and its guardrails. */
function slotLine(name: string, slotPlusOne: number, slot: Awaited<ReturnType<VerificationV2Suite['registry']['moduleSlot']>> | null): string {
  if (!slot) return `  ${name} slot: none`
  return `  ${name} slot ${slotPlusOne - 1}: ${slot.enabled ? 'enabled' : 'disabled'}; lowest cap seller ${percent(slot.minSellerCapBps)}, buyer ${percent(slot.minBuyerCapBps)}; `
    + `highest bonus seller ${percent(slot.maxSellerBonusBps)}, buyer ${percent(slot.maxBuyerBonusBps)}; ${slot.canRevokeBonuses ? 'can' : 'cannot'} revoke bonuses`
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
    policyActive, livePolicy, slotPlusOne,
    claimDelay, firstEpoch, rewardsStart, kbfIsAudit, shareCap, maxCredits,
    same, diff, undetermined, replacement, validity,
  ] = await Promise.all([
    suite.auditorRegistry.roles(auditor), suite.auditorRegistry.payoutOfAt(auditor, epoch), suite.auditorRegistry.auditorCount(),
    suite.auditorRegistry.auditorsAt(epoch, AUDITOR_ROLE.KBF), suite.auditorRegistry.revocationNonce(),
    suite.registry.policyActive(), readLivePolicy(), suite.registry.moduleSlotPlusOne(audit),
    suite.rewards.claimDelayEpochs(), suite.rewards.firstEpoch(), suite.rewards.rewardsStartEpoch(), suite.rewards.isAudit(audit),
    suite.rewards.maxAuditorShareBpsAt(epoch), suite.rewards.maxCreditsPerAuditorPerEpoch(),
    suite.kbf.requiredReports(VERIFIER_VERDICT.SAME), suite.kbf.requiredReports(VERIFIER_VERDICT.DIFF),
    suite.kbf.requiredReports(VERIFIER_VERDICT.UNDETERMINED), suite.kbf.diffReplacementReports(), suite.kbf.validityEpochs(),
  ])
  const slot = slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1)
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
    ...await billingStatus(suite, auditor, epoch),
  ]
}

async function billingStatus(suite: VerificationV2Suite, auditor: string, epoch: bigint): Promise<string[]> {
  const { billing } = suite
  const audit = suite.addresses.billingAudits
  if (!billing || !audit) return []
  const [
    canAct, slotPlusOne, isAudit,
    clean, undetermined, replacement, validity, checks,
  ] = await Promise.all([
    suite.auditorRegistry.canActAt(auditor, epoch, AUDITOR_ROLE.BILLING), suite.registry.moduleSlotPlusOne(audit), suite.rewards.isAudit(audit),
    billing.requiredCleanReports(), billing.requiredUndeterminedReports(),
    billing.faultReplacementReports(), billing.validityEpochs(), describeChecks(suite),
  ])
  const slot = slotPlusOne === 0 ? null : await suite.registry.moduleSlot(slotPlusOne - 1)
  return [
    `Billing audits ${audit}: this auditor ${canAct ? 'holds' : 'does not hold'} the billing role; billing ${isAudit ? 'credits the pool' : 'stopped'}`,
    slotLine('billing', slotPlusOne, slot),
    `  reports needed CLEAN ${clean}, UNDETERMINED ${undetermined}, to replace a FAULT ${replacement}, for a FAULT per check as listed; a verdict holds ${validity} epoch(s)`,
    ...checks.map((line) => `  ${line}`),
  ]
}

export function registerVerifierV2Commands(verifier: Command): void {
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
