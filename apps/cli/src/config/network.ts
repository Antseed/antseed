import { isPrivateDiscoveryNetwork } from '@antseed/node/discovery';
import type { NetworkCLIConfig } from './types.js';

export interface NetworkNodeOptions {
  dhtPort?: number;
  signalingPort?: number;
  bindHost?: string;
  natTraversal?: boolean;
  noOfficialBootstrap?: boolean;
  allowPrivateIPs?: boolean;
  allowPrivateAddresses: boolean;
  dhtOperationTimeoutMs?: number;
}

/**
 * `AntseedNode` options from the `network` config section and the port flags
 * (a flag wins). Unset discovery/port fields stay out so the node's defaults
 * apply; `allowPrivateAddresses` is always explicit so CLI discovery defaults
 * cannot silently disable outbound private-address blocking. Port 0 is a
 * setting: it asks the OS for a free port.
 */
export function networkNodeOptions(
  network: NetworkCLIConfig | undefined,
  flags: { dhtPort?: number | undefined; signalingPort?: number | undefined } = {},
): NetworkNodeOptions {
  const port = (flag: number | undefined, configured: number | undefined): number | undefined =>
    Number.isInteger(flag) ? flag : configured;
  const dhtPort = port(flags.dhtPort, network?.dhtPort);
  const signalingPort = port(flags.signalingPort, network?.signalingPort);
  return {
    ...(dhtPort !== undefined ? { dhtPort } : {}),
    ...(signalingPort !== undefined ? { signalingPort } : {}),
    ...(network?.bindHost !== undefined ? { bindHost: network.bindHost } : {}),
    ...(network?.natTraversal !== undefined ? { natTraversal: network.natTraversal } : {}),
    ...(network?.noOfficialBootstrap !== undefined ? { noOfficialBootstrap: network.noOfficialBootstrap } : {}),
    ...(network?.allowPrivateIPs !== undefined ? { allowPrivateIPs: network.allowPrivateIPs } : {}),
    allowPrivateAddresses: allowsPrivateAddresses(network),
    ...(network?.dhtOperationTimeoutMs !== undefined ? { dhtOperationTimeoutMs: network.dhtOperationTimeoutMs } : {}),
  };
}

/** True only when the operator explicitly isolated the network and opted into private IPs in config. */
export function allowsPrivateAddresses(network?: NetworkCLIConfig): boolean {
  return isPrivateDiscoveryNetwork(network);
}
