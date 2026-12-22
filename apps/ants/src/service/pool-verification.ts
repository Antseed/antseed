/**
 * Seller model-verification results per pool. The verification registry scales every settlement's
 * seller and buyer points, and pool rewards follow those points, so a pool's APR moves with them.
 *
 * Verdict counts come from one cached Antscan read for every provider. The multiplier is the
 * registry's `agentMultipliers(agentId).sellerBps`, every enabled module's live effect combined,
 * shown while `policyActive` is true. Until the cutover to V2, while the V1 points policy is still
 * registered, it is computed from the verdict counts with that policy's rates instead.
 */

import { Interface } from 'ethers';
import { verificationPointsMultiplierBps, type VerificationPointsRates } from '@antseed/node';
import {
  agentMultipliersRequest, buildLivePolicyPlan, isPolicyRegisteredRequest, multicallRead, resolveLivePolicyState,
  type MulticallRequest,
} from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolVerification, PoolView } from '../api-types.js';
import type { IndexedVerifications } from './indexer.js';

const V1_POLICY_IFACE = new Interface(['function bonusBps() view returns (uint256)', 'function penaltyBps() view returns (uint256)']);

/** Seller multipliers as the live V1 policy computes them from the indexed verdict counts. */
function v1Multipliers(verifications: IndexedVerifications | null, rates: VerificationPointsRates): PointsMultipliers {
  return {
    policyActive: true,
    agents: new Map([...(verifications?.providers ?? [])].map(([agentId, provider]) => (
      [agentId, verificationPointsMultiplierBps(provider.sameCount, provider.diffCount, rates)]
    ))),
  };
}

/** Seller points multipliers for one view load. */
export interface PointsMultipliers {
  /** Whether settlements apply the multipliers now (registry active AND selected by live usage accounting policy). */
  policyActive: boolean;
  /** Seller multiplier in bps by agent id; an agent whose read failed is left out. */
  agents: Map<number, number>;
}

/**
 * The multipliers settlements apply now, V1's or V2's, from one multicall on the common path, so both
 * sides of the cutover come from the same block: while the V1 points policy is registered, its rates over
 * the indexed verdict counts; then `agentMultipliers(agentId)` with `policyActive()` and the live
 * `usageAccounting.pointsPolicy()` settlement check. Null when neither is configured or readable.
 */
export async function loadMultipliers(
  ctx: AntsContext, agentIds: readonly number[], verifications: Promise<IndexedVerifications | null> | null = null,
): Promise<PointsMultipliers | null> {
  const {
    verificationRegistryAddress: target, usageAccountingAddress: usageAccounting,
    pointsPolicyRegistryAddress: pointsPolicyRegistry, verificationPointsPolicyAddress: v1Policy,
  } = ctx.chain;
  const ids = [...new Set(agentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  try {
    const plan = target ? buildLivePolicyPlan({
      verificationRegistry: target, ...(usageAccounting ? { usageAccounting } : {}), ...(pointsPolicyRegistry ? { pointsPolicyRegistry } : {}),
    }) : null;
    const v1Requests: MulticallRequest[] = v1Policy && pointsPolicyRegistry ? [
      isPolicyRegisteredRequest(pointsPolicyRegistry, v1Policy),
      { target: v1Policy, iface: V1_POLICY_IFACE, method: 'bonusBps' },
      { target: v1Policy, iface: V1_POLICY_IFACE, method: 'penaltyBps' },
    ] : [];
    const requests = [
      ...v1Requests, ...(plan ? [...plan.requests, ...ids.map(id => agentMultipliersRequest(plan.verificationRegistry, id))] : []),
    ];
    if (requests.length === 0) return null;
    const { provider } = ctx.requirePools();
    const results = await multicallRead(provider, requests);
    if (v1Requests.length > 0 && results[0]?.[0] === true) {
      const bonusBps = results[1]?.[0], penaltyBps = results[2]?.[0];
      if (typeof bonusBps !== 'bigint' || typeof penaltyBps !== 'bigint') return null;
      return v1Multipliers(await verifications, { bonusBps, penaltyBps });
    }
    if (!plan) return null;
    const policy = await resolveLivePolicyState(results, plan, (follow) => multicallRead(provider, follow), v1Requests.length);
    if (policy.state === 'unknown') return null;
    const agents = new Map<number, number>();
    ids.forEach((id, index) => {
      const sellerBps = results[v1Requests.length + plan.requests.length + index]?.[0];
      if (sellerBps !== undefined) agents.set(id, Number(sellerBps));
    });
    return { policyActive: policy.state === 'active', agents };
  } catch { return null; }
}

/** Antscan's page for one service of one agent. */
export function verificationServiceUrl(baseUrl: string, agentId: number, serviceHash: string): string {
  return `${baseUrl.replace(/\/$/, '')}/verification-service/${agentId}~${serviceHash.toLowerCase()}`;
}

/**
 * The pool's verification summary, or undefined when the seller has neither indexed SAME/DIFF
 * verdicts nor an active non-neutral on-chain multiplier.
 */
export function poolVerification(
  agentId: number,
  verifications: IndexedVerifications | null,
  multipliers: PointsMultipliers | null,
): PoolVerification | undefined {
  const provider = verifications?.providers.get(agentId);
  const pointsMultiplierBps = multipliers?.policyActive ? multipliers.agents.get(agentId) ?? null : null;
  if (!verifications || !provider || !(provider.sameCount > 0 || provider.diffCount > 0)) {
    if (pointsMultiplierBps === null || pointsMultiplierBps === 10_000) return undefined;
    return {
      sameCount: 0,
      diffCount: 0,
      pointsMultiplierBps,
      sameServices: [],
      diffServices: [],
    };
  }
  const { baseUrl } = verifications;
  const link = (service: { service: string; serviceHash: string }) => ({
    service: service.service,
    url: verificationServiceUrl(baseUrl, agentId, service.serviceHash),
  });
  return {
    sameCount: provider.sameCount,
    diffCount: provider.diffCount,
    pointsMultiplierBps,
    sameServices: provider.services.filter(service => service.verdict === 'SAME').map(link),
    diffServices: provider.services.filter(service => service.verdict === 'DIFF').map(link),
  };
}

/**
 * Set `verification` on each view. When indexed verdicts are unavailable (Antscan lag/failure) or
 * absent for a seller, any active non-neutral on-chain multiplier is still attached.
 */
export function attachVerification(views: PoolView[], verifications: IndexedVerifications | null, multipliers: PointsMultipliers | null): void {
  if (!verifications && !multipliers?.policyActive) return;
  for (const view of views) {
    const verification = poolVerification(view.agentId, verifications, multipliers);
    if (verification) view.verification = verification;
    else delete view.verification;
  }
}

/** Every provider's verdicts from the indexer, or null when it has none or the read fails. */
export async function loadVerifications(ctx: AntsContext): Promise<IndexedVerifications | null> {
  const indexer = ctx.indexer();
  if (!indexer?.verifications) return null;
  try { return await indexer.verifications(); } catch { return null; }
}
