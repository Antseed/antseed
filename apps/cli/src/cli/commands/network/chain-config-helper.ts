import { getAddress } from 'ethers';
import {
  resolveChainConfig,
  VERIFICATION_V2_ADDRESS_KEYS,
  VERIFICATION_V2_MODULE_KEYS,
  verificationV2Addresses,
  type VerificationV2Addresses,
  type VerificationV2ConfigFields,
  type ChainConfig,
  type NodePaymentsConfig,
} from '@antseed/node';

/** The V2 verification fields of `payments.crypto`: the four core addresses, the optional modules and their deployment block. */
export type VerificationV2Overrides = VerificationV2ConfigFields;

/**
 * The subset of the CLI's `payments.crypto` user overrides that chain-aware
 * network commands actually consume. Matches the shape of
 * `AntseedConfig.payments.crypto` from the CLI's config/types.ts.
 */
export interface ChainCryptoOverrides extends VerificationV2Overrides {
  chainId?: 'base-local' | 'base-sepolia' | 'base-mainnet';
  rpcUrl?: string;
  fallbackRpcUrls?: string[];
  depositsContractAddress?: string;
  channelsContractAddress?: string;
  registryContractAddress?: string;
  freeUsageContractAddress?: string;
  usdcContractAddress?: string;
  stakingContractAddress?: string;
  identityRegistryAddress?: string;
  verificationContractAddress?: string;
  verificationResultsAddress?: string;
  verificationPointsPolicyAddress?: string;
  emissionsContractAddress?: string;
  legacyEmissionsContractAddress?: string;
  legacyStakingContractAddress?: string;
  legacyEmissionsV1ContractAddress?: string;
  antsTokenAddress?: string;
  emissionsGateAddress?: string;
  sellerPoolsAddress?: string;
  sellerRegistryAddress?: string;
  positionInitAddress?: string;
  usageAccountingAddress?: string;
  usageRewardsAddress?: string;
  sellerPoolsRewardsAddress?: string;
  legacyEmissionsEscrowAddress?: string;
  washTradingRegistryAddress?: string;
  pointsPolicyRegistryAddress?: string;
  /** Explorer REST base for seller profiles in `antseed ants`; empty string disables the lookup. */
  explorerApiUrl?: string;
}

/**
 * The V2 verification fields set in the config. The four core addresses are one deployment: any of them replaces the built-in
 * set, optional modules included. A module address alone is added to the built-in deployment.
 */
export function verificationV2Overrides(crypto: VerificationV2Overrides | undefined): VerificationV2Overrides {
  const addresses: VerificationV2Overrides = Object.fromEntries([...VERIFICATION_V2_ADDRESS_KEYS, ...VERIFICATION_V2_MODULE_KEYS].flatMap((key) => {
    const value = crypto?.[`${key}Address`];
    return value ? [[`${key}Address`, value]] : [];
  }));
  return crypto?.verificationV2DeployBlock === undefined
    ? addresses
    : { ...addresses, verificationV2DeployBlock: crypto.verificationV2DeployBlock };
}

/**
 * The chain's V2 verification deployment, with every address that is set validated and checksummed; null,
 * after a `warn`, when only some addresses are set or any address is malformed.
 */
export function usableVerificationV2(
  chain: Parameters<typeof verificationV2Addresses>[0],
  warn: (message: string) => void,
): ReturnType<typeof verificationV2Addresses> {
  let raw: VerificationV2Addresses | null;
  try {
    raw = verificationV2Addresses(chain);
  } catch (err) {
    warn(`V2 verification signals are off: ${(err as Error).message}`);
    return null;
  }
  if (!raw) return null;
  const validated: Partial<VerificationV2Addresses> = {};
  for (const key of [...VERIFICATION_V2_ADDRESS_KEYS, ...VERIFICATION_V2_MODULE_KEYS]) {
    const address = raw[key];
    if (address === undefined) continue; // An optional module; the four core ones are set here.
    try {
      validated[key] = getAddress(address);
    } catch {
      warn(`V2 verification signals are off: invalid ${key}Address`);
      return null;
    }
  }
  return validated as VerificationV2Addresses;
}

/** A buyer node's verification contracts: the chain's V1 ones, and V2 when usable (`usableVerificationV2`). */
export function verificationAddresses(
  chain: ChainConfig,
  warn: (message: string) => void,
): Pick<NodePaymentsConfig, 'verificationContractAddress' | 'verificationResultsAddress' | 'verificationPointsPolicyAddress' | 'verificationV2'> {
  const verificationV2 = usableVerificationV2(chain, warn);
  return {
    ...(chain.verificationContractAddress ? { verificationContractAddress: chain.verificationContractAddress } : {}),
    ...(chain.verificationResultsAddress ? { verificationResultsAddress: chain.verificationResultsAddress } : {}),
    ...(chain.verificationPointsPolicyAddress ? { verificationPointsPolicyAddress: chain.verificationPointsPolicyAddress } : {}),
    ...(verificationV2 ? { verificationV2 } : {}),
  };
}

/** Resolve the buyer's chain config from `payments.crypto` overrides plus an optional RPC override. */
export function resolveBuyerChainConfig(
  cryptoOverrides: ChainCryptoOverrides | undefined,
  rpcUrlOverride?: string,
) {
  return resolveChainConfig({
    chainId: cryptoOverrides?.chainId,
    rpcUrl: rpcUrlOverride ?? cryptoOverrides?.rpcUrl,
    depositsContractAddress: cryptoOverrides?.depositsContractAddress,
    channelsContractAddress: cryptoOverrides?.channelsContractAddress,
    freeUsageContractAddress: cryptoOverrides?.freeUsageContractAddress,
    usdcContractAddress: cryptoOverrides?.usdcContractAddress,
    ...(cryptoOverrides?.stakingContractAddress ? { stakingContractAddress: cryptoOverrides.stakingContractAddress } : {}),
    ...(cryptoOverrides?.identityRegistryAddress ? { identityRegistryAddress: cryptoOverrides.identityRegistryAddress } : {}),
    ...(cryptoOverrides?.sellerPoolsAddress ? { sellerPoolsAddress: cryptoOverrides.sellerPoolsAddress } : {}),
    ...(cryptoOverrides?.usageAccountingAddress ? { usageAccountingAddress: cryptoOverrides.usageAccountingAddress } : {}),
    ...(cryptoOverrides?.washTradingRegistryAddress ? { washTradingRegistryAddress: cryptoOverrides.washTradingRegistryAddress } : {}),
    ...(cryptoOverrides?.pointsPolicyRegistryAddress ? { pointsPolicyRegistryAddress: cryptoOverrides.pointsPolicyRegistryAddress } : {}),
    verificationContractAddress: cryptoOverrides?.verificationContractAddress,
    verificationResultsAddress: cryptoOverrides?.verificationResultsAddress,
    verificationPointsPolicyAddress: cryptoOverrides?.verificationPointsPolicyAddress,
    ...verificationV2Overrides(cryptoOverrides),
  });
}

/**
 * Build the `NodePaymentsConfig` an ad-hoc `AntseedNode` needs to enrich peers
 * with on-chain stats (channel count, ghost count, total volume, last-settled).
 * Used by short-lived buyer nodes spun up by `antseed network browse` and
 * `antseed network peer` when a buyer daemon isn't already running.
 *
 * Returns `undefined` when the chain can't be resolved (missing `chainId`,
 * RPC, or contract addresses) so callers can gracefully skip on-chain
 * enrichment instead of erroring out. The caller is responsible for deciding
 * what to do with `undefined` — typically: skip the enrichment loop and show
 * on-chain columns as "—".
 *
 * The `stakingAddress` + `identityRegistryAddress` wiring is critical: without
 * them `AntseedNode._initializePayments` never creates a `StakingClient` /
 * `IdentityClient`, which gates the on-chain verification loop in
 * `discoverPeers()`. The seller-pools, usage-accounting and wash-trading
 * registry addresses feed the `TrustSignalsClient` behind the buyer trust
 * score; without them the usage, stake and wash parts of `peer.trust` stay null.
 */
export function buildPaymentsConfig(
  cryptoOverrides: ChainCryptoOverrides | undefined,
): NodePaymentsConfig | undefined {
  try {
    const resolved = resolveBuyerChainConfig(cryptoOverrides);
    const paymentsConfig: NodePaymentsConfig = {
      enabled: true,
      rpcUrl: resolved.rpcUrl,
      ...(resolved.fallbackRpcUrls ? { fallbackRpcUrls: resolved.fallbackRpcUrls } : {}),
      depositsAddress: resolved.depositsContractAddress,
      channelsAddress: resolved.channelsContractAddress,
      ...(resolved.freeUsageContractAddress ? { freeUsageAddress: resolved.freeUsageContractAddress } : {}),
      usdcAddress: resolved.usdcContractAddress,
      chainId: resolved.evmChainId,
      ...(resolved.stakingContractAddress ? { stakingAddress: resolved.stakingContractAddress } : {}),
      ...(resolved.identityRegistryAddress ? { identityRegistryAddress: resolved.identityRegistryAddress } : {}),
      ...(resolved.sellerPoolsAddress ? { sellerPoolsAddress: resolved.sellerPoolsAddress } : {}),
      ...(resolved.usageAccountingAddress ? { usageAccountingAddress: resolved.usageAccountingAddress } : {}),
      ...(resolved.washTradingRegistryAddress ? { washTradingRegistryAddress: resolved.washTradingRegistryAddress } : {}),
      ...(resolved.pointsPolicyRegistryAddress ? { pointsPolicyRegistryAddress: resolved.pointsPolicyRegistryAddress } : {}),
      ...verificationAddresses(resolved, (message) => console.warn(message)),
    };
    return paymentsConfig;
  } catch {
    return undefined;
  }
}
