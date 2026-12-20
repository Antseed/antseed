import { Interface, getAddress, type AbstractProvider } from 'ethers';
import { verificationServiceKey } from '../../reputation/model-reputation.js';
import type { OnChainVerificationStatus } from '../../types/peer.js';
import type { VerificationV2Addresses } from '../chain-config.js';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { VERIFIER_VERDICT, serviceHash } from './verification/common.js';
import { KBF_AUDITS_V2_ABI } from './verification/kbf-audits-v2-client.js';
import { VERIFICATION_REGISTRY_ABI } from './verification/verification-registry-client.js';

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
  /** True when `policyActive` or `isPolicyRegistered` was confirmed false on-chain. */
  policyInactive?: boolean;
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
const KBF_IFACE = new Interface(KBF_AUDITS_V2_ABI);
const POINTS_POLICY_REGISTRY_IFACE = new Interface([
  'function isPolicyRegistered(address policy) external view returns (bool)',
]);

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
   * `AntseedPointsPolicyRegistry` address. When set, `policyActive` is true only while the V2
   * verification registry is both registered there (`isPolicyRegistered`) and locally active, so
   * detaching the policy stops buyers from applying its multiplier immediately.
   */
  pointsPolicyRegistry?: string;
}

/**
 * Reads live verdicts and multipliers for a batch of sellers, in one Multicall3 round trip per read:
 *
 *   per service: kbfV2.liveModelVerdict (applies expiry on chain)
 *   per agent:   kbfV2.modelStatus, registry.agentMultipliers
 *   once:        registry.policyActive (+ pointsPolicyRegistry.isPolicyRegistered when configured)
 *
 * KBF service verdicts (`diff`/`same`) are returned whenever `liveModelVerdict` succeeds for the
 * agent's services, even if `agentMultipliers` or `policyActive` fails (for instance, a revert in an
 * unrelated verification module). In that case `agent` is omitted so buyers keep the KBF DIFF cut
 * without applying an unreadable multiplier.
 */
export class VerificationV2SignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _registry: string;
  private readonly _kbf: string;
  private readonly _pointsPolicyRegistry: string | undefined;

  constructor(
    provider: AbstractProvider,
    addresses: Pick<VerificationV2Addresses, 'verificationRegistry' | 'kbfAuditsV2'>,
    options?: VerificationV2SignalsOptions,
  ) {
    this._read = createCachedMulticallReader(provider);
    this._registry = getAddress(addresses.verificationRegistry);
    this._kbf = getAddress(addresses.kbfAuditsV2);
    if (options?.pointsPolicyRegistry) this._pointsPolicyRegistry = getAddress(options.pointsPolicyRegistry);
  }

  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const out = new Map<number, ServiceVerdicts>();
    const agents = groupQueries(queries);
    if (agents.size === 0) return out;

    const requests: MulticallRequest[] = [{ target: this._registry, iface: REGISTRY_IFACE, method: 'policyActive' }];
    const push = (request: MulticallRequest): number => requests.push(request) - 1;
    const registeredIndex = this._pointsPolicyRegistry
      ? push({ target: this._pointsPolicyRegistry, iface: POINTS_POLICY_REGISTRY_IFACE, method: 'isPolicyRegistered', args: [this._registry] })
      : null;
    const calls = [...agents].map(([agentId, keys]) => {
      const id = BigInt(agentId);
      return {
        agentId,
        status: push({ target: this._kbf, iface: KBF_IFACE, method: 'modelStatus', args: [id] }),
        multipliers: push({ target: this._registry, iface: REGISTRY_IFACE, method: 'agentMultipliers', args: [id] }),
        services: keys.map((key) => ({
          key,
          verdict: push({ target: this._kbf, iface: KBF_IFACE, method: 'liveModelVerdict', args: [id, serviceHash(key)] }),
        })),
      };
    });
    const results = await this._read(requests);

    const rawPolicyActive = results[0]?.[0];
    const rawRegistered = registeredIndex === null ? true : results[registeredIndex]?.[0];
    const policyReadable = typeof rawPolicyActive === 'boolean' && typeof rawRegistered === 'boolean';
    const policyConfirmedInactive = rawPolicyActive === false || rawRegistered === false;
    const policyActive = policyReadable ? rawPolicyActive && rawRegistered : false;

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
