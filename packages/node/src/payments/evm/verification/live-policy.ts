import { Interface, ZeroAddress, getAddress } from 'ethers';
import type { MulticallRequest } from '../multicall.js';
import { POINTS_POLICY_REGISTRY_ABI } from '../points-policy-registry-client.js';
import { USAGE_ACCOUNTING_ABI } from '../usage-accounting-client.js';
import { VERIFICATION_REGISTRY_ABI } from './verification-registry-client.js';

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const USAGE_ACCOUNTING_IFACE = new Interface(USAGE_ACCOUNTING_ABI);
const POINTS_POLICY_REGISTRY_IFACE = new Interface(POINTS_POLICY_REGISTRY_ABI);

export interface LivePolicyTarget {
  verificationRegistry: string;
  /** `AntseedUsageAccounting` address. When omitted, resolved from `verificationRegistry.usageAccounting()`. */
  usageAccounting?: string;
  /** Configured `AntseedPointsPolicyRegistry` hint so the common path stays a single multicall round trip. */
  pointsPolicyRegistry?: string;
}

export interface LivePolicyPlan {
  verificationRegistry: string;
  usageAccounting?: string;
  pointsPolicyRegistry?: string;
  requests: MulticallRequest[];
  policyActiveIndex: number;
  livePolicyIndex: number | null;
  usageAccountingIndex: number | null;
  configuredRegisteredIndex: number | null;
}

export interface LivePolicyResolution {
  /**
   * - `active`: `verificationRegistry.policyActive()` is true and `usageAccounting.pointsPolicy()` applies it.
   * - `inactive`: `policyActive()` is false, or `usageAccounting.pointsPolicy()` does not include it.
   * - `unknown`: `policyActive()` was not false, and live settlement registration could not be verified.
   */
  state: 'active' | 'inactive' | 'unknown';
  policyActive: boolean | null;
  policyRegistered: boolean | null;
}

export type MulticallFollowUp = (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;

/**
 * Builds the multicall requests needed to determine whether `AntseedUsageAccounting` currently
 * applies `verificationRegistry` on settlements. When `usageAccounting` and `pointsPolicyRegistry`
 * are supplied and still match on-chain, `resolveLivePolicyState` finishes with zero extra round trips.
 */
export function buildLivePolicyPlan(target: LivePolicyTarget): LivePolicyPlan {
  const verificationRegistry = getAddress(target.verificationRegistry);
  const usageAccounting = target.usageAccounting ? getAddress(target.usageAccounting) : undefined;
  const pointsPolicyRegistry = target.pointsPolicyRegistry ? getAddress(target.pointsPolicyRegistry) : undefined;
  const requests: MulticallRequest[] = [
    { target: verificationRegistry, iface: REGISTRY_IFACE, method: 'policyActive', args: [] },
  ];
  const policyActiveIndex = 0;
  let livePolicyIndex: number | null = null;
  let usageAccountingIndex: number | null = null;
  let configuredRegisteredIndex: number | null = null;
  if (usageAccounting) {
    livePolicyIndex = requests.push({
      target: usageAccounting,
      iface: USAGE_ACCOUNTING_IFACE,
      method: 'pointsPolicy',
      args: [],
    }) - 1;
  } else {
    usageAccountingIndex = requests.push({
      target: verificationRegistry,
      iface: REGISTRY_IFACE,
      method: 'usageAccounting',
      args: [],
    }) - 1;
  }
  if (pointsPolicyRegistry) {
    configuredRegisteredIndex = requests.push({
      target: pointsPolicyRegistry,
      iface: POINTS_POLICY_REGISTRY_IFACE,
      method: 'isPolicyRegistered',
      args: [verificationRegistry],
    }) - 1;
  }
  return {
    verificationRegistry,
    ...(usageAccounting ? { usageAccounting } : {}),
    ...(pointsPolicyRegistry ? { pointsPolicyRegistry } : {}),
    requests,
    policyActiveIndex,
    livePolicyIndex,
    usageAccountingIndex,
    configuredRegisteredIndex,
  };
}

function asAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return getAddress(value);
  } catch {
    return null;
  }
}

/**
 * Resolves the live settlement policy state from `results` (starting at `offset`, default 0) for `plan`.
 * Calls `readFollowUp` only if `usageAccounting` was omitted or `usageAccounting.pointsPolicy()` moved
 * to a different contract than `plan.pointsPolicyRegistry` and `plan.verificationRegistry`.
 */
export async function resolveLivePolicyState(
  results: ReadonlyArray<unknown[] | null>,
  plan: LivePolicyPlan,
  readFollowUp: MulticallFollowUp,
  offset = 0,
): Promise<LivePolicyResolution> {
  const rawPolicyActive = results[offset + plan.policyActiveIndex]?.[0];
  const policyActive = typeof rawPolicyActive === 'boolean' ? rawPolicyActive : null;

  let livePolicy: string | null = null;
  if (plan.livePolicyIndex !== null) {
    livePolicy = asAddress(results[offset + plan.livePolicyIndex]?.[0]);
  } else if (plan.usageAccountingIndex !== null) {
    const resolvedAccounting = asAddress(results[offset + plan.usageAccountingIndex]?.[0]);
    if (resolvedAccounting && resolvedAccounting !== ZeroAddress) {
      try {
        const follow = await readFollowUp([
          { target: resolvedAccounting, iface: USAGE_ACCOUNTING_IFACE, method: 'pointsPolicy', args: [] },
        ]);
        livePolicy = asAddress(follow[0]?.[0]);
      } catch {
        livePolicy = null;
      }
    }
  }

  let policyRegistered: boolean | null = null;
  if (livePolicy !== null) {
    if (livePolicy === ZeroAddress || livePolicy === plan.verificationRegistry) {
      // ZeroAddress disables points policies; pointing UsageAccounting directly at
      // AntseedVerificationRegistry is also incompatible because the registry implements
      // 5-arg IAntseedPointsModifier.points(...) rather than 4-arg IAntseedPointsPolicy.points(...),
      // causing UsageAccounting to catch the revert and record zero points.
      policyRegistered = false;
    } else if (plan.pointsPolicyRegistry && livePolicy === plan.pointsPolicyRegistry && plan.configuredRegisteredIndex !== null) {
      const rawRegistered = results[offset + plan.configuredRegisteredIndex]?.[0];
      policyRegistered = typeof rawRegistered === 'boolean' ? rawRegistered : null;
    } else {
      try {
        const follow = await readFollowUp([
          { target: livePolicy, iface: POINTS_POLICY_REGISTRY_IFACE, method: 'isPolicyRegistered', args: [plan.verificationRegistry] },
        ]);
        const rawRegistered = follow[0]?.[0];
        if (typeof rawRegistered === 'boolean') {
          policyRegistered = rawRegistered;
        }
        // Leave policyRegistered null (`unknown`) when the follow-up returns null: callers backed
        // by createCachedMulticallReader turn both reverts and transient RPC errors into null, so
        // an ambiguous follow-up failure must never be treated as confirmed deactivation.
      } catch {
        policyRegistered = null;
      }
    }
  }

  const state: LivePolicyResolution['state'] =
    policyActive === false || policyRegistered === false
      ? 'inactive'
      : policyActive === true && policyRegistered === true
        ? 'active'
        : 'unknown';
  return { state, policyActive, policyRegistered };
}

/** Standalone helper for callers that only need the live policy resolution (e.g., status commands). */
export async function readLiveVerificationPolicyState(
  target: LivePolicyTarget,
  read: MulticallFollowUp,
): Promise<LivePolicyResolution> {
  const plan = buildLivePolicyPlan(target);
  const results = await read(plan.requests);
  return resolveLivePolicyState(results, plan, read);
}
