import { Interface, ZeroAddress, getAddress, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { isPolicyRegisteredRequest } from './points-policy-registry-client.js';
import { USAGE_ACCOUNTING_ABI } from './usage-accounting-client.js';
import type { VerificationSignalsClient } from './verification-signals-client.js';
import type { ServiceVerdicts, VerificationServiceQuery, VerificationV2SignalsClient } from './verification-v2-signals-client.js';

const USAGE_ACCOUNTING_IFACE = new Interface(USAGE_ACCOUNTING_ABI);

/**
 * For a chain that has both the V1 and the V2 verification contracts: reads V1 while its points policy
 * is registered in the points policy registry, and V2 once the owner has swapped it out. The swap is the
 * cutover (M006 README), so buyers keep live V1 DIFFs through V2's shadow period and follow the switch
 * without an update. Without `pointsPolicyRegistry` the registry is the one `usageAccounting` applies now. The V2 client checks the registration again in its own multicall (`replacedPolicy`).
 */
export class VerificationCutoverSignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;

  constructor(
    provider: AbstractProvider,
    private readonly _v1: Pick<VerificationSignalsClient, 'readServiceVerdicts'>,
    private readonly _v2: Pick<VerificationV2SignalsClient, 'readServiceVerdicts'>,
    private readonly _addresses: { v1PointsPolicy: string } & ({ pointsPolicyRegistry: string } | { usageAccounting: string }),
  ) {
    this._read = createCachedMulticallReader(provider);
  }

  /** Throws when the registration cannot be read, so the caller keeps its last good answer. */
  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    return (await this._v1Registered() ? this._v1 : this._v2).readServiceVerdicts(queries);
  }

  private async _v1Registered(): Promise<boolean> {
    const addresses = this._addresses;
    let registry: unknown;
    if ('pointsPolicyRegistry' in addresses) {
      registry = addresses.pointsPolicyRegistry;
    } else {
      registry = (await this._read([
        { target: getAddress(addresses.usageAccounting), iface: USAGE_ACCOUNTING_IFACE, method: 'pointsPolicy', args: [] },
      ]))[0]?.[0];
      if (typeof registry !== 'string') throw new Error('usage accounting pointsPolicy read failed');
      if (registry === ZeroAddress) return false; // Settlements apply no points policy, V1's included.
    }
    const registered = (await this._read([isPolicyRegisteredRequest(registry as string, addresses.v1PointsPolicy)]))[0]?.[0];
    if (typeof registered !== 'boolean') throw new Error('points policy registry isPolicyRegistered read failed');
    return registered;
  }
}
