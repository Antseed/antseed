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

/** Live verdicts of one agent: its queried services, as verification keys, and the whole agent's status. */
export interface ServiceVerdicts {
  diff: string[];
  same: string[];
  agent: OnChainVerificationStatus;
}

const REGISTRY_IFACE = new Interface(VERIFICATION_REGISTRY_ABI);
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

/**
 * Reads live verdicts and multipliers for a batch of sellers, in one Multicall3 round trip per read:
 *
 *   per service: kbfV2.liveModelVerdict (applies expiry on chain)
 *   per agent:   kbfV2.modelStatus, registry.agentMultipliers
 *   once:        registry.policyActive
 *
 * An agent with any failed read is left out, so a caller can keep its previous answer instead of clearing a
 * penalty on an RPC hiccup. Throws when `policyActive` cannot be read: no agent's status is complete then.
 */
export class VerificationV2SignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _registry: string;
  private readonly _kbf: string;

  constructor(provider: AbstractProvider, addresses: Pick<VerificationV2Addresses, 'verificationRegistry' | 'kbfAuditsV2'>) {
    this._read = createCachedMulticallReader(provider);
    this._registry = getAddress(addresses.verificationRegistry);
    this._kbf = getAddress(addresses.kbfAuditsV2);
  }

  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const out = new Map<number, ServiceVerdicts>();
    const agents = groupQueries(queries);
    if (agents.size === 0) return out;

    const requests: MulticallRequest[] = [{ target: this._registry, iface: REGISTRY_IFACE, method: 'policyActive' }];
    const push = (request: MulticallRequest): number => requests.push(request) - 1;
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

    const policyActive = results[0]?.[0];
    if (typeof policyActive !== 'boolean') throw new Error('verification registry policyActive read failed');
    for (const call of calls) {
      const status = results[call.status];
      const multipliers = results[call.multipliers];
      if (!status || !multipliers || call.services.some((service) => !results[service.verdict])) continue;
      const withVerdict = (verdict: number): string[] => call.services
        .filter((service) => Number(results[service.verdict]![0]) === verdict)
        .map((service) => service.key)
        .sort();
      out.set(call.agentId, {
        diff: withVerdict(VERIFIER_VERDICT.DIFF),
        same: withVerdict(VERIFIER_VERDICT.SAME),
        agent: {
          sameCount: Number(status[0]),
          diffCount: Number(status[1]),
          sellerMultiplierBps: Number(multipliers[0]),
          buyerMultiplierBps: Number(multipliers[1]),
          anyFault: Boolean(multipliers[2]),
          policyActive,
        },
      });
    }
    return out;
  }
}
