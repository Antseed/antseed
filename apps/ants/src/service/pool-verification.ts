/**
 * Seller model-verification results per pool. The verification points policy scales every
 * settlement's seller and buyer points, and pool rewards follow those points, so a pool's APR
 * moves with them.
 *
 * Verdict counts come from one cached Antscan read for every provider. The multiplier is the
 * verification registry's `agentMultipliers(agentId).sellerBps`, every enabled module's live effect
 * combined, shown while the points policy is active. Those reads go in one multicall per view load.
 */

import { Interface } from 'ethers';
import { multicallRead, VERIFICATION_POINTS_POLICY_V2_ABI, VERIFICATION_REGISTRY_ABI, type MulticallRequest } from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolVerification, PoolView } from '../api-types.js';
import type { IndexedVerifications } from './indexer.js';

/** Antscan's page for one service of one agent. */
export function verificationServiceUrl(baseUrl: string, agentId: number, serviceHash: string): string {
  return `${baseUrl.replace(/\/$/, '')}/verification-service/${agentId}~${serviceHash.toLowerCase()}`;
}

/** The verification registry's seller multipliers (bps, by agent id) for one view load, read on-chain. */
export interface V2Multipliers {
  /** Whether the points policy applies the multipliers now. */
  policyActive: boolean;
  agents: Map<number, number>;
}

/** The verification registry and points policy of this chain, when both are configured. */
export function verificationV2Addresses(ctx: AntsContext): { registry: string; policy: string } | null {
  const registry = ctx.chain.verificationRegistryAddress;
  const policy = ctx.chain.verificationPointsPolicyV2Address;
  return registry && policy ? { registry, policy } : null;
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const POLICY_V2_IFACE = new Interface(VERIFICATION_POINTS_POLICY_V2_ABI);

/**
 * `policyActive()` and `agentMultipliers(agentId)` for every agent, in one multicall; null when the
 * contracts are not configured or the read fails. An agent whose read fails is left out.
 */
export async function loadV2Multipliers(ctx: AntsContext, agentIds: readonly number[]): Promise<V2Multipliers | null> {
  const v2 = verificationV2Addresses(ctx);
  if (!v2) return null;
  const ids = [...new Set(agentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  const requests: MulticallRequest[] = [
    { target: v2.policy, iface: POLICY_V2_IFACE, method: 'policyActive', args: [] },
    ...ids.map(id => ({ target: v2.registry, iface: REGISTRY_IFACE, method: 'agentMultipliers', args: [id] })),
  ];
  let results: Array<unknown[] | null>;
  try { results = await multicallRead(ctx.requirePools().provider, requests); } catch { return null; }
  const active = results[0]?.[0];
  if (typeof active !== 'boolean') return null;
  const agents = new Map<number, number>();
  ids.forEach((id, index) => {
    const seller = results[index + 1]?.[0];
    if (typeof seller === 'bigint' || typeof seller === 'number') agents.set(id, Number(seller));
  });
  return { policyActive: active, agents };
}

/** The pool's verification line, or undefined when the seller has no SAME or DIFF verdict. */
export function poolVerification(
  agentId: number,
  verifications: IndexedVerifications,
  v2: V2Multipliers | null,
): PoolVerification | undefined {
  const provider = verifications.providers.get(agentId);
  if (!provider || (provider.sameCount === 0 && provider.diffCount === 0)) return undefined;
  const link = (service: { service: string; serviceHash: string }) => ({
    service: service.service,
    url: verificationServiceUrl(verifications.baseUrl, agentId, service.serviceHash),
  });
  const { sameCount, diffCount } = provider;
  // The registry's multiplier counts only while the policy applies it; unknown when it was not read.
  const pointsMultiplierBps = v2?.policyActive ? (v2.agents.get(agentId) ?? null) : null;
  return {
    sameCount,
    diffCount,
    pointsMultiplierBps,
    sameServices: provider.services.filter(service => service.verdict === 'SAME').map(link),
    diffServices: provider.services.filter(service => service.verdict === 'DIFF').map(link),
  };
}

/** Set `verification` on each view; a missing or failed Antscan read leaves the views untouched. */
export function attachVerification(views: PoolView[], verifications: IndexedVerifications | null, v2: V2Multipliers | null): void {
  if (!verifications) return;
  for (const view of views) {
    const verification = poolVerification(view.agentId, verifications, v2);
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
