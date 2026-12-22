/**
 * Seller model-verification results per pool. The verification registry scales every settlement's
 * seller and buyer points, and pool rewards follow those points, so a pool's APR moves with them.
 *
 * Verdict counts come from one cached Antscan read for every provider. The multiplier is the
 * registry's `agentMultipliers(agentId).sellerBps`, every enabled module's live effect combined,
 * shown while `policyActive` is true. Until the cutover to V2, while the V1 points policy is still
 * registered, it is computed from the verdict counts with that policy's rates instead. Those reads go
 * in one multicall per view load.
 */

import { Interface } from 'ethers';
import { verificationPointsMultiplierBps, type VerificationPointsRates } from '@antseed/node';
import {
  agentMultipliersRequest, buildLivePolicyPlan, multicallRead, resolveLivePolicyState,
  POINTS_POLICY_REGISTRY_ABI, type MulticallRequest,
} from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolVerification, PoolView } from '../api-types.js';
import type { IndexedVerifications } from './indexer.js';

const POINTS_POLICY_REGISTRY_IFACE = new Interface(POINTS_POLICY_REGISTRY_ABI);
const V1_POLICY_IFACE = new Interface(['function bonusBps() view returns (uint256)', 'function penaltyBps() view returns (uint256)']);

/** The V1 points policy's rates while it is still registered; null after the cutover, or when unread or not configured. */
export async function loadV1Rates(ctx: AntsContext): Promise<VerificationPointsRates | null> {
  const { verificationPointsPolicyAddress: policy, pointsPolicyRegistryAddress: registry } = ctx.chain;
  if (!policy || !registry) return null;
  try {
    const [registered, bonus, penalty] = await multicallRead(ctx.requirePools().provider, [
      { target: registry, iface: POINTS_POLICY_REGISTRY_IFACE, method: 'isPolicyRegistered', args: [policy] },
      { target: policy, iface: V1_POLICY_IFACE, method: 'bonusBps' },
      { target: policy, iface: V1_POLICY_IFACE, method: 'penaltyBps' },
    ]);
    const bonusBps = bonus?.[0], penaltyBps = penalty?.[0];
    return registered?.[0] === true && typeof bonusBps === 'bigint' && typeof penaltyBps === 'bigint' ? { bonusBps, penaltyBps } : null;
  } catch { return null; }
}

/** Seller multipliers as the live V1 policy computes them from the indexed verdict counts. */
export function v1Multipliers(verifications: IndexedVerifications | null, rates: VerificationPointsRates): PointsMultipliers {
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
 * `policyActive()`, live `usageAccounting.pointsPolicy()` settlement check, and
 * `agentMultipliers(agentId)` for every agent, in one multicall on the common path;
 * null when the registry is not configured or the live policy state cannot be read.
 */
export async function loadV2Multipliers(ctx: AntsContext, agentIds: readonly number[]): Promise<PointsMultipliers | null> {
  const target = ctx.chain.verificationRegistryAddress;
  if (!target) return null;
  let results: Array<unknown[] | null>;
  let policyPlan: ReturnType<typeof buildLivePolicyPlan>;
  let provider: ReturnType<AntsContext['requirePools']>['provider'];
  const ids = [...new Set(agentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  try {
    provider = ctx.requirePools().provider;
    policyPlan = buildLivePolicyPlan({
      verificationRegistry: target,
      ...(ctx.chain.usageAccountingAddress ? { usageAccounting: ctx.chain.usageAccountingAddress } : {}),
      ...(ctx.chain.pointsPolicyRegistryAddress ? { pointsPolicyRegistry: ctx.chain.pointsPolicyRegistryAddress } : {}),
    });
    const requests: MulticallRequest[] = [
      ...policyPlan.requests,
      ...ids.map(id => agentMultipliersRequest(policyPlan.verificationRegistry, id)),
    ];
    results = await multicallRead(provider, requests);
  } catch { return null; }
  const policy = await resolveLivePolicyState(results, policyPlan, (follow) => multicallRead(provider, follow));
  if (policy.state === 'unknown') return null;
  const agentOffset = policyPlan.requests.length;
  const agents = new Map<number, number>();
  ids.forEach((id, index) => {
    const sellerBps = results[index + agentOffset]?.[0];
    if (sellerBps !== undefined) agents.set(id, Number(sellerBps));
  });
  return { policyActive: policy.state === 'active', agents };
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
