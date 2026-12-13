/**
 * Seller model-verification results per pool. The verification points policy scales every
 * settlement's seller and buyer points by one multiplier from the seller agent's live SAME
 * and DIFF verdicts, and pool rewards follow those points, so a pool's APR moves with them.
 *
 * Verdict counts come from one cached Antscan read for every provider; the policy's two
 * rates are read on-chain at most once an hour, inside a multicall the pools view already runs.
 *
 * With the V2 verification contracts (M005) configured, the multiplier is no longer computed here:
 * it is the verification registry's `agentMultipliers(agentId).sellerBps`, the product of every
 * enabled module's live effect, and it applies only while the V2 points policy is active. Those
 * reads go in one multicall per view load.
 */

import { Interface } from 'ethers';
import { getChainConfig, verificationPointsMultiplierBps, type VerificationPointsRates } from '@antseed/node';
import { multicallRead, VERIFICATION_POINTS_POLICY_V2_ABI, VERIFICATION_REGISTRY_ABI, type MulticallRequest } from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolVerification, PoolView } from '../api-types.js';
import type { IndexedVerifications } from './indexer.js';

export const VERIFICATION_POLICY_IFACE = new Interface([
  'function bonusBps() view returns (uint256)',
  'function penaltyBps() view returns (uint256)',
]);

/** How long the policy rates stay cached; they change only by an owner transaction. */
export const RATES_TTL_MS = 60 * 60_000;

export type VerificationRates = VerificationPointsRates;

/** The policy multiplier in bps, exactly as `AntseedVerificationPointsPolicy.points` computes it. */
export function pointsMultiplierBps(sameCount: number, diffCount: number, rates: VerificationRates): number {
  return verificationPointsMultiplierBps(sameCount, diffCount, rates);
}

/**
 * The verification points policy for this chain: the configured address, else the built-in one
 * when this config uses the built-in usage accounting the policy is bound to (hosts that list
 * contract fields one by one may not pass the policy through yet).
 */
export function verificationPolicyAddress(ctx: AntsContext): string | null {
  if (ctx.chain.verificationPointsPolicyAddress) return ctx.chain.verificationPointsPolicyAddress;
  const builtIn = getChainConfig(ctx.chain.chainId);
  const accounting = ctx.chain.usageAccountingAddress?.toLowerCase();
  return builtIn.chainId === ctx.chain.chainId && builtIn.evmChainId === ctx.chain.evmChainId
    && !!accounting && accounting === builtIn.usageAccountingAddress?.toLowerCase()
    ? builtIn.verificationPointsPolicyAddress ?? null : null;
}

const rateCache = new WeakMap<AntsContext, { address: string; at: number; rates: VerificationRates | null }>();

/** The last policy rates read for this chain; null when never read, unreadable, or no policy is configured. */
export function verificationRates(ctx: AntsContext): VerificationRates | null {
  const address = verificationPolicyAddress(ctx)?.toLowerCase();
  const entry = rateCache.get(ctx);
  return address && entry?.address === address ? entry.rates : null;
}

/**
 * Claim the hourly `bonusBps()` / `penaltyBps()` read. Returns null while the cached rates are
 * fresh (or another view already claimed the read), otherwise a callback taking the two batched
 * results (null = failed). The claim keeps earlier rates visible until the read lands, and the
 * cache lives outside the context memos so refreshes after a transaction do not re-read.
 */
export function claimVerificationRatesRead(ctx: AntsContext, now = Date.now()): ((bonus: unknown[] | null, penalty: unknown[] | null) => void) | null {
  const address = verificationPolicyAddress(ctx)?.toLowerCase();
  if (!address) return null;
  const entry = rateCache.get(ctx);
  if (entry && entry.address === address && now - entry.at < RATES_TTL_MS) return null;
  const claim = { address, at: now, rates: entry?.address === address ? entry.rates : null };
  rateCache.set(ctx, claim);
  return (bonus, penalty) => {
    const b = bonus?.[0], p = penalty?.[0];
    if (rateCache.get(ctx) !== claim) return;
    claim.rates = typeof b === 'bigint' && typeof p === 'bigint' ? { bonusBps: b, penaltyBps: p } : claim.rates;
  };
}

/** Antscan's page for one service of one agent. */
export function verificationServiceUrl(baseUrl: string, agentId: number, serviceHash: string): string {
  return `${baseUrl.replace(/\/$/, '')}/verification-service/${agentId}~${serviceHash.toLowerCase()}`;
}

/** The V2 registry's multipliers for the agents of one view load, read on-chain. */
export interface V2Multipliers {
  /** Whether the V2 points policy applies the multipliers now. */
  policyActive: boolean;
  agents: Map<number, { sellerBps: number; buyerBps: number; anyFault: boolean }>;
  /** The on-chain read failed: no multiplier is shown, never M003's rates in its place. */
  unread?: boolean;
}

const NEUTRAL_BPS = 10_000;

/** The V2 registry and points policy of this chain, when both are configured. */
export function verificationV2Addresses(ctx: AntsContext): { registry: string; policy: string } | null {
  const registry = ctx.chain.verificationRegistryAddress;
  const policy = ctx.chain.verificationPointsPolicyV2Address;
  return registry && policy ? { registry, policy } : null;
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const POLICY_V2_IFACE = new Interface(VERIFICATION_POINTS_POLICY_V2_ABI);

/**
 * `policyActive()` and `agentMultipliers(agentId)` for every agent, in one multicall; null when V2 is
 * not configured. A failed read is `unread` (no multiplier shown): on a V2 chain M003's rates no longer
 * describe the points, so they never stand in. An agent whose read fails is left out.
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
  const unread: V2Multipliers = { policyActive: false, agents: new Map(), unread: true };
  try { results = await multicallRead(ctx.requirePools().provider, requests); } catch { return unread; }
  const active = results[0]?.[0];
  if (typeof active !== 'boolean') return unread;
  const agents = new Map<number, { sellerBps: number; buyerBps: number; anyFault: boolean }>();
  ids.forEach((id, index) => {
    const row = results[index + 1];
    const seller = row?.[0], buyer = row?.[1], fault = row?.[2];
    if ((typeof seller === 'bigint' || typeof seller === 'number') && (typeof buyer === 'bigint' || typeof buyer === 'number') && typeof fault === 'boolean') {
      agents.set(id, { sellerBps: Number(seller), buyerBps: Number(buyer), anyFault: fault });
    }
  });
  return { policyActive: active, agents };
}

/**
 * The pool's verification line, or undefined when there is nothing to show: no SAME or DIFF
 * verdict, no V2 billing fault, TEE attestation or captive penalty, and a neutral V2 multiplier.
 */
export function poolVerification(
  agentId: number,
  verifications: IndexedVerifications | null,
  rates: VerificationRates | null,
  v2: V2Multipliers | null = null,
): PoolVerification | undefined {
  const provider = verifications?.providers.get(agentId);
  const multipliers = v2?.agents.get(agentId) ?? provider?.multipliers;
  const billingFaults = provider?.billing?.services.filter(service => service.verdict === 'FAULT') ?? [];
  const hasVerdicts = !!provider && (provider.sameCount > 0 || provider.diffCount > 0);
  const hasV2 = billingFaults.length > 0 || !!provider?.tee || !!provider?.captive
    || (!!multipliers && (multipliers.sellerBps !== NEUTRAL_BPS || multipliers.buyerBps !== NEUTRAL_BPS || multipliers.anyFault));
  if (!hasVerdicts && !hasV2) return undefined;
  const link = (service: { service: string; serviceHash: string }) => ({
    service: service.service,
    url: verificationServiceUrl(verifications?.baseUrl ?? '', agentId, service.serviceHash),
  });
  const sameCount = provider?.sameCount ?? 0;
  const diffCount = provider?.diffCount ?? 0;
  // V2: the registry's multiplier while the V2 policy is active (none otherwise); M003: the policy rates.
  const pointsMultiplierBps = v2
    ? (v2.policyActive ? (v2.agents.get(agentId)?.sellerBps ?? null) : null)
    : rates ? verificationPointsMultiplierBps(sameCount, diffCount, rates) : null;
  const verification: PoolVerification = {
    sameCount,
    diffCount,
    pointsMultiplierBps,
    sameServices: provider?.services.filter(service => service.verdict === 'SAME').map(link) ?? [],
    diffServices: provider?.services.filter(service => service.verdict === 'DIFF').map(link) ?? [],
  };
  if (billingFaults.length > 0) verification.billingFaultServices = billingFaults.map(link);
  if (multipliers) verification.multipliers = { ...multipliers };
  if (provider?.tee) verification.tee = { ...provider.tee };
  if (provider?.captive) verification.captive = { ...provider.captive };
  return verification;
}

/**
 * Set `verification` on each view. A missing or failed Antscan read leaves the views untouched,
 * unless the V2 multipliers were read on-chain: those alone still describe the pool.
 */
export function attachVerification(views: PoolView[], verifications: IndexedVerifications | null, rates: VerificationRates | null, v2: V2Multipliers | null = null): void {
  if (!verifications && !v2) return;
  for (const view of views) {
    const verification = poolVerification(view.agentId, verifications, rates, v2);
    if (verification) view.verification = verification;
    else if (verifications) delete view.verification;
  }
}

/** Every provider's verdicts from the indexer, or null when it has none or the read fails. */
export async function loadVerifications(ctx: AntsContext): Promise<IndexedVerifications | null> {
  const indexer = ctx.indexer();
  if (!indexer?.verifications) return null;
  try { return await indexer.verifications(); } catch { return null; }
}
