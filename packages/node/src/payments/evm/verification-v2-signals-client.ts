import { Interface, getAddress, type AbstractProvider } from 'ethers';
import { verificationServiceKey } from '../../reputation/model-reputation.js';
import type { OnChainVerificationStatus } from '../../types/peer.js';
import type { VerificationV2Addresses } from '../chain-config.js';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { isPolicyRegisteredRequest } from './points-policy-registry-client.js';
import { VERIFIER_VERDICT, serviceHash } from './verification/common.js';
import { KBF_AUDITS_V2_ABI } from './verification/kbf-audits-v2-client.js';
import { buildLivePolicyPlan, resolveLivePolicyState } from './verification/live-policy.js';
import { agentMultipliersRequest } from './verification/verification-registry-client.js';

export interface VerificationServiceQuery {
  agentId: number;
  /** Advertised service names; hashed the way the contract identifies them. */
  services: readonly string[];
}

/**
 * Live verdicts of one agent: its queried services, as verification keys, and optionally the whole
 * agent's status and points multiplier. `agent` is omitted when the points multiplier could not be
 * read (e.g., an unrelated module reverted in `agentMultipliers`), so live KBF service verdicts
 * (`diff`/`same`) are still applied instead of dropped.
 */
export interface ServiceVerdicts {
  diff: string[];
  same: string[];
  /** False when one or more service verdict reads failed; `diff`/`same` must not overwrite cached service verdicts. */
  servicesReadable?: boolean;
  agent?: OnChainVerificationStatus;
  /** True when `policyActive` or live settlement registration was confirmed false on-chain. */
  policyInactive?: boolean;
}

const KBF_IFACE = new Interface(KBF_AUDITS_V2_ABI);

/** Distinct verification keys per positive agent id. */
function groupQueries(queries: readonly VerificationServiceQuery[]): Map<number, string[]> {
  const agents = new Map<number, string[]>();
  for (const query of queries) {
    if (!Number.isSafeInteger(query.agentId) || query.agentId <= 0) continue;
    const keys = agents.get(query.agentId) ?? [];
    for (const service of query.services) {
      const key = verificationServiceKey(service);
      if (key.length > 0 && !keys.includes(key)) keys.push(key);
    }
    agents.set(query.agentId, keys);
  }
  return agents;
}

export interface VerificationV2SignalsOptions {
  /**
   * `AntseedUsageAccounting` address whose `pointsPolicy()` selects the live settlement policy.
   * When omitted, resolved from `verificationRegistry.usageAccounting()`.
   */
  usageAccounting?: string;
  /**
   * Configured `AntseedPointsPolicyRegistry` address, used as a fast-path hint so common reads
   * finish in one multicall round trip while `usageAccounting.pointsPolicy()` still points there.
   */
  pointsPolicyRegistry?: string;
  /**
   * The V1 points policy V2 replaces. A read whose own block still has it registered throws, so an RPC
   * node behind the cutover cannot show V2 before the switch.
   */
  replacedPolicy?: string;
}

/**
 * Reads live verdicts and multipliers for a batch of sellers, in one Multicall3 round trip on the
 * common path:
 *
 *   per service: kbfV2.liveModelVerdict (applies expiry on chain)
 *   per agent:   kbfV2.modelStatus, registry.agentMultipliers
 *   once:        registry.policyActive + live `usageAccounting.pointsPolicy()` registration check
 *
 * KBF service verdicts (`diff`/`same`) are returned whenever `liveModelVerdict` succeeds for the
 * agent's services, even if `agentMultipliers` or the policy read fails (for instance, a revert in an
 * unrelated verification module). In that case `agent` is omitted so buyers keep the KBF DIFF cut
 * without applying an unreadable multiplier.
 */
export class VerificationV2SignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _registry: string;
  private readonly _kbf: string;
  private readonly _usageAccounting: string | undefined;
  private readonly _pointsPolicyRegistry: string | undefined;
  private readonly _replacedPolicy: string | undefined;

  constructor(
    provider: AbstractProvider,
    addresses: Pick<VerificationV2Addresses, 'verificationRegistry' | 'kbfAuditsV2'>,
    options?: VerificationV2SignalsOptions,
  ) {
    this._read = createCachedMulticallReader(provider);
    this._registry = getAddress(addresses.verificationRegistry);
    this._kbf = getAddress(addresses.kbfAuditsV2);
    if (options?.usageAccounting) this._usageAccounting = getAddress(options.usageAccounting);
    if (options?.pointsPolicyRegistry) this._pointsPolicyRegistry = getAddress(options.pointsPolicyRegistry);
    if (options?.replacedPolicy) this._replacedPolicy = getAddress(options.replacedPolicy);
  }

  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const out = new Map<number, ServiceVerdicts>();
    const agents = groupQueries(queries);
    if (agents.size === 0) return out;

    const policyPlan = buildLivePolicyPlan({
      verificationRegistry: this._registry,
      ...(this._usageAccounting ? { usageAccounting: this._usageAccounting } : {}),
      ...(this._pointsPolicyRegistry ? { pointsPolicyRegistry: this._pointsPolicyRegistry } : {}),
    });
    const requests: MulticallRequest[] = [...policyPlan.requests];
    const push = (request: MulticallRequest): number => requests.push(request) - 1;
    const replaced = this._pointsPolicyRegistry && this._replacedPolicy
      ? push(isPolicyRegisteredRequest(this._pointsPolicyRegistry, this._replacedPolicy))
      : null;
    const calls = [...agents].map(([agentId, keys]) => {
      const id = BigInt(agentId);
      return {
        agentId,
        status: push({ target: this._kbf, iface: KBF_IFACE, method: 'modelStatus', args: [id] }),
        multipliers: push(agentMultipliersRequest(this._registry, id)),
        services: keys.map((key) => ({
          key,
          verdict: push({ target: this._kbf, iface: KBF_IFACE, method: 'liveModelVerdict', args: [id, serviceHash(key)] }),
        })),
      };
    });
    const results = await this._read(requests);
    if (replaced !== null && results[replaced]?.[0] !== false) throw new Error('the V1 points policy is still registered in this V2 read');
    const policy = await resolveLivePolicyState(results, policyPlan, this._read);
    const policyReadable = policy.state !== 'unknown';
    const policyConfirmedInactive = policy.state === 'inactive';
    const policyActive = policy.state === 'active';

    for (const call of calls) {
      const servicesReadable = call.services.every((service) => Boolean(results[service.verdict]));
      if (!servicesReadable) {
        if (policyConfirmedInactive) {
          out.set(call.agentId, { diff: [], same: [], servicesReadable: false, policyInactive: true });
        }
        continue;
      }
      const withVerdict = (verdict: number): string[] => call.services
        .filter((service) => Number(results[service.verdict]![0]) === verdict)
        .map((service) => service.key)
        .sort();
      const status = results[call.status];
      const multipliers = results[call.multipliers];
      const agent: OnChainVerificationStatus | undefined = policyReadable && status && multipliers
        ? {
            sameCount: Number(status[0]),
            diffCount: Number(status[1]),
            sellerMultiplierBps: Number(multipliers[0]),
            buyerMultiplierBps: Number(multipliers[1]),
            anyFault: Boolean(multipliers[2]),
            policyActive,
          }
        : undefined;
      out.set(call.agentId, {
        diff: withVerdict(VERIFIER_VERDICT.DIFF),
        same: withVerdict(VERIFIER_VERDICT.SAME),
        ...(agent ? { agent } : {}),
        ...(policyConfirmedInactive ? { policyInactive: true } : {}),
      });
    }
    return out;
  }
}
