import { Interface, getAddress, type AbstractProvider } from 'ethers';
import { createCachedMulticallReader, type MulticallRequest } from './multicall.js';
import { POINTS_POLICY_REGISTRY_ABI } from './points-policy-registry-client.js';
import type { VerificationSignalsClient } from './verification-signals-client.js';
import type { ServiceVerdicts, VerificationServiceQuery, VerificationV2SignalsClient } from './verification-v2-signals-client.js';

const POINTS_POLICY_REGISTRY_IFACE = new Interface(POINTS_POLICY_REGISTRY_ABI);

/**
 * For a chain that has both the V1 and the V2 verification contracts: reads V1 while its points policy
 * is registered in the points policy registry, and V2 once the owner has swapped it out. The swap is the
 * cutover (M006 README), so buyers keep live V1 DIFFs through V2's shadow period and follow the switch
 * without an update.
 */
export class VerificationCutoverSignalsClient {
  private readonly _read: (requests: MulticallRequest[]) => Promise<Array<unknown[] | null>>;
  private readonly _registration: MulticallRequest;

  constructor(
    provider: AbstractProvider,
    private readonly _v1: Pick<VerificationSignalsClient, 'readServiceVerdicts'>,
    private readonly _v2: Pick<VerificationV2SignalsClient, 'readServiceVerdicts'>,
    addresses: { pointsPolicyRegistry: string; v1PointsPolicy: string },
  ) {
    this._read = createCachedMulticallReader(provider);
    this._registration = {
      target: getAddress(addresses.pointsPolicyRegistry), iface: POINTS_POLICY_REGISTRY_IFACE,
      method: 'isPolicyRegistered', args: [getAddress(addresses.v1PointsPolicy)],
    };
  }

  /** Throws when the registration cannot be read, so the caller keeps its last good answer. */
  async readServiceVerdicts(queries: readonly VerificationServiceQuery[]): Promise<Map<number, ServiceVerdicts>> {
    const registered = (await this._read([this._registration]))[0]?.[0];
    if (typeof registered !== 'boolean') throw new Error('points policy registry isPolicyRegistered read failed');
    return (registered ? this._v1 : this._v2).readServiceVerdicts(queries);
  }
}
