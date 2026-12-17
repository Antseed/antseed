/**
 * Seller model-verification results per pool. The verification registry scales every settlement's
 * seller and buyer points, and pool rewards follow those points, so a pool's APR moves with them.
 *
 * Verdict counts come from one cached Antscan read for every provider. The multiplier is the
 * registry's `agentMultipliers(agentId).sellerBps`, every enabled module's live effect combined,
 * shown while `policyActive` is true. Those reads go in one multicall per view load.
 */

import { Interface } from 'ethers';
import { multicallRead, VERIFICATION_REGISTRY_ABI, type MulticallRequest } from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolVerification, PoolView } from '../api-types.js';
import type { IndexedVerifications } from './indexer.js';

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);

/** The verification registry's seller multipliers for one view load. */
export interface V2Multipliers {
  /** Whether settlements apply the multipliers now; false is the registry's shadow mode. */
  policyActive: boolean;
  /** Seller multiplier in bps by agent id; an agent whose read failed is left out. */
  agents: Map<number, number>;
}

/**
 * `policyActive()` and `agentMultipliers(agentId)` for every agent, in one multicall; null when the
 * registry is not configured or the read fails.
 */
export async function loadV2Multipliers(ctx: AntsContext, agentIds: readonly number[]): Promise<V2Multipliers | null> {
  const target = ctx.chain.verificationRegistryAddress;
  if (!target) return null;
  const ids = [...new Set(agentIds.filter(id => Number.isSafeInteger(id) && id > 0))];
  const requests: MulticallRequest[] = [
    { target, iface: REGISTRY_IFACE, method: 'policyActive', args: [] },
    ...ids.map(id => ({ target, iface: REGISTRY_IFACE, method: 'agentMultipliers', args: [id] })),
  ];
  let results: Array<unknown[] | null>;
  try { results = await multicallRead(ctx.requirePools().provider, requests); } catch { return null; }
  const policyActive = results[0]?.[0];
  if (typeof policyActive !== 'boolean') return null;
  const agents = new Map<number, number>();
  ids.forEach((id, index) => {
    const sellerBps = results[index + 1]?.[0];
    if (sellerBps !== undefined) agents.set(id, Number(sellerBps));
  });
  return { policyActive, agents };
}

/** Antscan's page for one service of one agent. */
export function verificationServiceUrl(baseUrl: string, agentId: number, serviceHash: string): string {
  return `${baseUrl.replace(/\/$/, '')}/verification-service/${agentId}~${serviceHash.toLowerCase()}`;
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
  return {
    sameCount: provider.sameCount,
    diffCount: provider.diffCount,
    pointsMultiplierBps: v2?.policyActive ? v2.agents.get(agentId) ?? null : null,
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
