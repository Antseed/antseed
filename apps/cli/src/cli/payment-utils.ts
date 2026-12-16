import { join } from 'node:path';
import { isIPv4 } from 'node:net';
import { withEventCache } from '../verifier/event-cache.js';
import chalk from 'chalk';
import {
  DepositsClient,
  ChannelsClient,
  StakingClient,
  DepositRelayClient,
  loadOrCreateIdentity,
  reconcileStoredChannels,
  resolveChainConfig,
  resolveContractStack,
  resolveLegacyContractAddresses,
  verificationV2Addresses,
  type ChainConfig,
  type ContractStackResolution,
  type LivePaymentSessions,
} from '@antseed/node';
import {
  IdentityClient,
  EmissionsClient,
  UsageAccountingClient,
  UsageRewardsClient,
  PositionInitClient,
  EmissionsGateClient,
  ChannelStore,
  CHANNEL_KIND,
  CHANNEL_ROLE,
  VerifierClient,
  ANTSTokenClient,
  SellerPoolsClient,
  SellerPoolsRewardsClient,
  SellerRegistryClient,
  VerificationV2Suite,
} from '@antseed/node/payments';
import { parseCsv } from '@antseed/provider-core';
import type { Identity } from '@antseed/node';
import type { AntseedConfig } from '../config/types.js';
import { isBuyerProcessAlive } from '../status/node-status.js';

export const ANTSEED_BASE_RPC_URL_ENV = 'ANTSEED_BASE_RPC_URL';

export interface RpcUrlOverrideInput {
  /** Runtime-only CLI flag value. Wins over environment variables. */
  flagValue?: string;
  /** Environment to read from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface CryptoConfigOverrides {
  /** Runtime-only RPC URL override. Wins over environment variables and config.json. */
  rpcUrl?: string;
  /** Runtime-only fallback list. An empty list disables configured and built-in fallbacks. */
  fallbackRpcUrls?: string[];
  /** Environment to read ANTSEED_BASE_RPC_URL from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

export function normalizeHttpRpcUrl(value: string | undefined, label = ANTSEED_BASE_RPC_URL_ENV): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  parseHttpRpcUrl(trimmed, label);
  return trimmed;
}

function parseHttpRpcUrl(value: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid http(s) URL`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://`);
  }
  return parsed;
}

function normalizeRpcUrl(value: string | undefined): string | undefined {
  return normalizeHttpRpcUrl(value, ANTSEED_BASE_RPC_URL_ENV);
}

/**
 * Resolve the runtime Base JSON-RPC URL override used by seller infrastructure.
 * Precedence: CLI flag > ANTSEED_BASE_RPC_URL env var > config/defaults.
 */
export function resolveBaseRpcUrlOverride(input: RpcUrlOverrideInput = {}): string | undefined {
  return normalizeRpcUrl(
    input.flagValue ?? (input.env ?? process.env)[ANTSEED_BASE_RPC_URL_ENV],
  );
}

export function resolveBaseFallbackRpcUrls(
  chain: Pick<ChainConfig, 'rpcUrl' | 'fallbackRpcUrls'>,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const name = 'ANTSEED_BASE_FALLBACK_RPC_URLS';
  const runtimeUrls = parseCsv(env[name]);
  if (runtimeUrls.length === 0) return chain.fallbackRpcUrls;

  const parsedUrls = runtimeUrls.map((url) => parseHttpRpcUrl(url, name));
  for (const { protocol, hostname } of parsedUrls) {
    const loopback = hostname === 'localhost' || hostname === '[::1]' || (isIPv4(hostname) && hostname.startsWith('127.'));
    if (protocol !== 'https:' && !loopback) {
      throw new Error(`${name} must use HTTPS except on loopback`);
    }
  }

  const urls = new Set([...runtimeUrls, ...(chain.fallbackRpcUrls ?? [])]);
  urls.delete(chain.rpcUrl);
  return [...urls];
}

/** Format ANTS token amounts (18 decimals) to human-readable string. */
export function formatAnts(baseUnits: bigint): string {
  const whole = baseUnits / 10n ** 18n;
  const frac = baseUnits % 10n ** 18n;
  const fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '').slice(0, 6) || '0';
  return `${whole}.${fracStr}`;
}

export function formatAntsExact(baseUnits: bigint): string {
  const whole = baseUnits / 10n ** 18n;
  const fraction = (baseUnits % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '') || '0';
  return `${whole}.${fraction}`;
}

/** Parse a positive human-readable ANTS amount into 18-decimal base units. */
export function parseAntsToBaseUnits(amount: string): bigint {
  const match = amount.trim().match(/^(\d+)(?:\.(\d{1,18}))?$/);
  if (!match) throw new Error('Amount must be a positive number with at most 18 decimals.');
  const whole = BigInt(match[1] ?? '0');
  const fraction = (match[2] ?? '').padEnd(18, '0');
  const baseUnits = whole * 10n ** 18n + BigInt(fraction || '0');
  if (baseUnits <= 0n) throw new Error('Amount must be a positive number.');
  return baseUnits;
}

/** Format USDC base units (6 decimals) to human-readable string. */
export function formatUsdc(baseUnits: bigint): string {
  const whole = baseUnits / 1_000_000n;
  const frac = baseUnits % 1_000_000n;
  const fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '') || '0';
  return `${whole}.${fracStr}`;
}

export function shortId(value: string, len = 10): string {
  return value.length > len ? `${value.slice(0, len)}...` : value;
}

/** Parse a positive human-readable USDC amount into 6-decimal base units, without floating point. */
export function parseUsdcToBaseUnits(amount: string): bigint {
  const match = amount.trim().match(/^(\d*)(?:\.(\d{0,6}))?$/);
  if (!match || (!match[1] && !match[2])) {
    throw new Error('Amount must be a positive number with at most 6 decimals.');
  }
  const baseUnits = BigInt(match[1] || '0') * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0');
  if (baseUnits <= 0n) throw new Error('Amount must be a positive number.');
  return baseUnits;
}

export interface CryptoContext {
  identity: Identity;
  wallet: Identity['wallet'];
  address: string;
}

type ResolvedCryptoConfig = NonNullable<AntseedConfig['payments']['crypto']> & {
  rpcUrl: string;
  depositsContractAddress: string;
  channelsContractAddress: string;
  usdcContractAddress: string;
  stakingContractAddress?: string;
  identityRegistryAddress?: string;
  emissionsContractAddress?: string;
  verificationContractAddress?: string;
  verificationResultsAddress?: string;
  verificationDeployBlock?: number;
  /** First block of the built-in Channels contract; undefined for a custom address. Floor for its event scans. */
  channelsDeployBlock?: number;
  /** First block of the built-in usage accounting contract; undefined for a custom address. Floor for its event scans. */
  usageAccountingDeployBlock?: number;
  legacyEmissionsContractAddress?: string;
  legacyStakingContractAddress?: string;
  legacyEmissionsV1ContractAddress?: string;
  antsTokenAddress?: string;
  registryContractAddress?: string;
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
  verificationPointsPolicyAddress?: string;
  depositRelayAddress?: string;
  explorerApiUrl?: string;
  evmChainId: number;
};

/**
 * Load identity and derive EVM wallet + address. Shared across all payment commands.
 */
export async function loadCryptoContext(dataDir: string): Promise<CryptoContext> {
  const identity = await loadOrCreateIdentity(dataDir);
  const wallet = identity.wallet;
  const address = identity.wallet.address;
  return { identity, wallet, address };
}

/**
 * Validate that crypto payment config is present and return it.
 * Exits with error if not configured.
 */
export function requireCryptoConfig(
  config: AntseedConfig,
  overrides: CryptoConfigOverrides = {},
): ResolvedCryptoConfig {
  const crypto = config.payments?.crypto;
  if (!crypto) {
    throw new Error('No crypto payment configuration found. Configure payments.crypto in your config file.');
  }

  const rpcUrlOverride = normalizeRpcUrl(overrides.rpcUrl)
    ?? resolveBaseRpcUrlOverride({ env: overrides.env });

  // Merge with chain-config defaults so commands work with just chainId.
  // Runtime RPC overrides intentionally win over config.json and built-ins.
  const resolved = resolveChainConfig({
    ...crypto,
    ...(rpcUrlOverride ? { rpcUrl: rpcUrlOverride } : {}),
  });
  const fallbackRpcUrls = overrides.fallbackRpcUrls
    ?? (resolved.fallbackRpcUrls?.length ? resolved.fallbackRpcUrls : undefined);
  return {
    ...crypto,
    rpcUrl: rpcUrlOverride || crypto.rpcUrl || resolved.rpcUrl,
    ...(fallbackRpcUrls !== undefined ? { fallbackRpcUrls } : {}),
    usdcContractAddress: crypto.usdcContractAddress || resolved.usdcContractAddress,
    depositsContractAddress: crypto.depositsContractAddress || resolved.depositsContractAddress,
    channelsContractAddress: crypto.channelsContractAddress || resolved.channelsContractAddress,
    stakingContractAddress: crypto.stakingContractAddress || resolved.stakingContractAddress,
    emissionsContractAddress: crypto.emissionsContractAddress || resolved.emissionsContractAddress,
    legacyEmissionsContractAddress: crypto.legacyEmissionsContractAddress || resolved.legacyEmissionsContractAddress,
    legacyStakingContractAddress: crypto.legacyStakingContractAddress || resolved.legacyStakingContractAddress,
    legacyEmissionsV1ContractAddress: crypto.legacyEmissionsV1ContractAddress || resolved.legacyEmissionsV1ContractAddress,
    antsTokenAddress: crypto.antsTokenAddress || (crypto.chainId === 'base-local' ? '0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0' : resolved.antsTokenAddress),
    registryContractAddress: crypto.registryContractAddress || (crypto.chainId === 'base-local' ? '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9' : resolved.registryContractAddress),
    emissionsGateAddress: crypto.emissionsGateAddress || resolved.emissionsGateAddress,
    sellerPoolsAddress: crypto.sellerPoolsAddress || resolved.sellerPoolsAddress,
    sellerRegistryAddress: crypto.sellerRegistryAddress || resolved.sellerRegistryAddress,
    positionInitAddress: crypto.positionInitAddress || resolved.positionInitAddress,
    usageAccountingAddress: crypto.usageAccountingAddress || resolved.usageAccountingAddress,
    usageRewardsAddress: crypto.usageRewardsAddress || resolved.usageRewardsAddress,
    sellerPoolsRewardsAddress: crypto.sellerPoolsRewardsAddress || resolved.sellerPoolsRewardsAddress,
    legacyEmissionsEscrowAddress: crypto.legacyEmissionsEscrowAddress || resolved.legacyEmissionsEscrowAddress,
    washTradingRegistryAddress: crypto.washTradingRegistryAddress || resolved.washTradingRegistryAddress,
    pointsPolicyRegistryAddress: crypto.pointsPolicyRegistryAddress || resolved.pointsPolicyRegistryAddress,
    verificationPointsPolicyAddress: crypto.verificationPointsPolicyAddress || resolved.verificationPointsPolicyAddress,
    identityRegistryAddress: crypto.identityRegistryAddress || resolved.identityRegistryAddress,
    verificationContractAddress: crypto.verificationContractAddress || resolved.verificationContractAddress,
    // The results address belongs to the KBF contract it was deployed with: a custom KBF address
    // discovers its own unless it is set too.
    verificationResultsAddress: crypto.verificationResultsAddress
      || (crypto.verificationContractAddress ? undefined : resolved.verificationResultsAddress),
    // The built-in deploy block only describes the built-in address; a custom
    // address must bring its own block (or scans need an explicit fromBlock).
    verificationDeployBlock: crypto.verificationDeployBlock
      ?? (crypto.verificationContractAddress ? undefined : resolved.verificationDeployBlock),
    depositRelayAddress: crypto.depositRelayAddress || resolved.depositRelayAddress,
    // As for the verification deploy block: a built-in block only floors scans of the built-in address.
    channelsDeployBlock: crypto.channelsContractAddress ? undefined : resolved.channelsDeployBlock,
    usageAccountingDeployBlock: crypto.usageAccountingAddress ? undefined : resolved.recognizedUsage?.deploymentBlock,
    evmChainId: resolved.evmChainId,
    explorerApiUrl: crypto.explorerApiUrl ?? resolved.explorerApiUrl,
  };
}

export function requireContractAddress(
  crypto: ReturnType<typeof requireCryptoConfig>,
  field: keyof ReturnType<typeof requireCryptoConfig>,
  name: string,
): string {
  const address = crypto[field];
  if (typeof address !== 'string' || !address) {
    throw new Error(`\`${name}\` address not configured for chain \`${crypto.chainId}\``);
  }
  return address;
}

export function resolveCliContractStack(
  config: AntseedConfig,
  overrides?: CryptoConfigOverrides,
): Promise<ContractStackResolution> {
  return resolveContractStack(requireCryptoConfig(config, overrides));
}

function fallbackClientOpts(crypto: ReturnType<typeof requireCryptoConfig>) {
  return crypto.fallbackRpcUrls && crypto.fallbackRpcUrls.length > 0
    ? { fallbackRpcUrls: crypto.fallbackRpcUrls }
    : {};
}

/**
 * Create a DepositsClient from the CLI config.
 */
export function createDepositsClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): DepositsClient {
  const crypto = requireCryptoConfig(config, overrides);
  return new DepositsClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.depositsContractAddress,
    usdcAddress: crypto.usdcContractAddress,
    evmChainId: crypto.evmChainId,
  });
}

/**
 * Create a ChannelsClient from the CLI config.
 */
export function createChannelsClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): ChannelsClient {
  const crypto = requireCryptoConfig(config, overrides);
  return new ChannelsClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.channelsContractAddress,
    evmChainId: crypto.evmChainId,
  });
}

/**
 * Create an IdentityClient from the CLI config.
 */
export function createIdentityClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): IdentityClient {
  const crypto = requireCryptoConfig(config, overrides);
  if (!crypto.identityRegistryAddress) {
    throw new Error('No identity registry address configured. Set payments.crypto.identityRegistryAddress in your config file.');
  }
  return new IdentityClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.identityRegistryAddress,
    evmChainId: crypto.evmChainId,
  });
}

/**
 * Create a StakingClient from the CLI config.
 */
export function createStakingClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): StakingClient {
  const crypto = requireCryptoConfig(config, overrides);
  if (!crypto.stakingContractAddress) {
    throw new Error('No staking contract address configured. Set payments.crypto.stakingContractAddress in your config file.');
  }
  return new StakingClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.stakingContractAddress,
    usdcAddress: crypto.usdcContractAddress,
    evmChainId: crypto.evmChainId,
  });
}

/**
 * Create an EmissionsClient from the CLI config.
 */
export function createEmissionsClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): EmissionsClient {
  const crypto = requireCryptoConfig(config, overrides);
  if (!crypto.emissionsContractAddress) {
    throw new Error('No emissions contract address configured. Set payments.crypto.emissionsContractAddress in your config file.');
  }
  return new EmissionsClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.emissionsContractAddress,
    evmChainId: crypto.evmChainId,
  });
}

function contractClientConfig(crypto: ReturnType<typeof requireCryptoConfig>, contractAddress: string) {
  return {
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress,
    evmChainId: crypto.evmChainId,
  };
}

/** `rpcUrlOverride` (`--rpc-url`) makes the reads go where the command's other clients read. */
export function createUsageAccountingClient(config: AntseedConfig, rpcUrlOverride?: string): UsageAccountingClient {
  const crypto = requireCryptoConfig(config, rpcUrlOverride ? { rpcUrl: rpcUrlOverride } : {});
  return new UsageAccountingClient(contractClientConfig(crypto, requireContractAddress(crypto, 'usageAccountingAddress', 'usageAccounting')));
}

export function createUsageRewardsClient(config: AntseedConfig): UsageRewardsClient {
  const crypto = requireCryptoConfig(config);
  return new UsageRewardsClient(contractClientConfig(crypto, requireContractAddress(crypto, 'usageRewardsAddress', 'usageRewards')));
}

export function createSellerPoolsClient(config: AntseedConfig): SellerPoolsClient {
  const crypto = requireCryptoConfig(config);
  return new SellerPoolsClient({
    ...contractClientConfig(crypto, requireContractAddress(crypto, 'sellerPoolsAddress', 'sellerPools')),
    antsTokenAddress: requireContractAddress(crypto, 'antsTokenAddress', 'antsToken'),
  });
}

export function createSellerPoolsRewardsClient(config: AntseedConfig): SellerPoolsRewardsClient {
  const crypto = requireCryptoConfig(config);
  return new SellerPoolsRewardsClient(contractClientConfig(crypto, requireContractAddress(crypto, 'sellerPoolsRewardsAddress', 'sellerPoolsRewards')));
}

export function createSellerRegistryClient(config: AntseedConfig): SellerRegistryClient {
  const crypto = requireCryptoConfig(config);
  return new SellerRegistryClient(contractClientConfig(crypto, requireContractAddress(crypto, 'sellerRegistryAddress', 'sellerRegistry')));
}

export function createPositionInitClient(config: AntseedConfig): PositionInitClient {
  const crypto = requireCryptoConfig(config);
  return new PositionInitClient(contractClientConfig(crypto, requireContractAddress(crypto, 'positionInitAddress', 'positionInit')));
}

export function createEmissionsGateClient(config: AntseedConfig): EmissionsGateClient {
  const crypto = requireCryptoConfig(config);
  return new EmissionsGateClient(contractClientConfig(crypto, requireContractAddress(crypto, 'emissionsGateAddress', 'emissionsGate')));
}

export function createAntsTokenClient(config: AntseedConfig): ANTSTokenClient {
  const crypto = requireCryptoConfig(config);
  return new ANTSTokenClient(contractClientConfig(crypto, requireContractAddress(crypto, 'antsTokenAddress', 'antsToken')));
}

export function createLegacyEmissionsClient(config: AntseedConfig): EmissionsClient {
  const crypto = requireCryptoConfig(config);
  const legacy = { ...crypto, ...resolveLegacyContractAddresses(crypto) };
  return new EmissionsClient(contractClientConfig(legacy, requireContractAddress(legacy, 'legacyEmissionsContractAddress', 'legacyEmissions')));
}

export function createLegacyStakingClient(config: AntseedConfig): StakingClient {
  const crypto = requireCryptoConfig(config);
  const legacy = { ...crypto, ...resolveLegacyContractAddresses(crypto) };
  return new StakingClient({
    ...contractClientConfig(legacy, requireContractAddress(legacy, 'legacyStakingContractAddress', 'legacyStaking')),
    usdcAddress: crypto.usdcContractAddress,
  });
}

/** Blocks per `eth_getLogs` request unless `verifier.logQueryChunkBlocks` says otherwise: every public Base RPC accepts 1,000. */
export const VERIFIER_LOG_QUERY_CHUNK_BLOCKS = 1_000

let verifierEventCacheDataDir: string | null = null

/**
 * Keeps the KBF audits contract's events of every verifier client this process creates in
 * `<dataDir>/verifier/chain-cache/`, so scans only read new blocks (`verifier/event-cache.ts`).
 * Called by the verifier commands before they create a client; without it the cache is per process.
 */
export function useVerifierEventCache(dataDir: string): void {
  verifierEventCacheDataDir = dataDir;
}

/**
 * Create a VerifierClient from the CLI config. Its `ServiceAudited` and `ModelAudited` queries are
 * served from the process's event cache (`withEventCache`).
 */
export function createVerifierClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): VerifierClient {
  const crypto = requireCryptoConfig(config, overrides);
  if (!crypto.verificationContractAddress) {
    throw new Error('No KBF audits contract address configured. Set payments.crypto.verificationContractAddress in your config file.');
  }
  const client = new VerifierClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.verificationContractAddress,
    ...(crypto.verificationResultsAddress ? { resultsAddress: crypto.verificationResultsAddress } : {}),
    evmChainId: crypto.evmChainId,
    logQueryChunkBlocks: config.verifier?.logQueryChunkBlocks ?? VERIFIER_LOG_QUERY_CHUNK_BLOCKS,
    receiptWaitLimitMs: VERIFIER_RECEIPT_WAIT_LIMIT_MS,
    ...(crypto.verificationDeployBlock !== undefined ? { deploymentBlock: crypto.verificationDeployBlock } : {}),
  });
  // stderr: commands such as `verifier check --json` print their result on stdout.
  return withEventCache(client, verifierEventCacheDataDir, (message) => console.error(chalk.dim(message)));
}

/**
 * The V2 verification contracts (M005) as one suite, or null when this chain has none configured (built in or in
 * `payments.crypto`). Throws when only some of the nine addresses are set.
 */
export function createVerificationSuite(config: AntseedConfig, overrides?: CryptoConfigOverrides): VerificationV2Suite | null {
  const crypto = requireCryptoConfig(config, overrides);
  const chain = resolveChainConfig({ ...config.payments!.crypto!, rpcUrl: crypto.rpcUrl });
  const addresses = verificationV2Addresses(chain);
  if (!addresses) return null;
  return new VerificationV2Suite({
    addresses,
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    evmChainId: crypto.evmChainId,
    logQueryChunkBlocks: config.verifier?.logQueryChunkBlocks ?? VERIFIER_LOG_QUERY_CHUNK_BLOCKS,
    receiptWaitLimitMs: VERIFIER_RECEIPT_WAIT_LIMIT_MS,
    ...(chain.verificationV2DeployBlock !== undefined ? { deploymentBlock: chain.verificationV2DeployBlock } : {}),
  });
}

/**
 * Whether `verifier submit` publishes to the V2 contracts instead of M003:
 * `--v2` always picks V2 (requiring V2 addresses); when M003 is absent V2 is the only target;
 * when both are configured, V2 takes over once `policy.policyActive()` is true on-chain.
 */
export async function shouldUseVerificationV2(input: {
  suite: { policy: Pick<VerificationV2Suite['policy'], 'policyActive'> } | null;
  hasM003: boolean;
  explicitV2?: boolean;
}): Promise<boolean> {
  if (input.explicitV2) {
    if (!input.suite) {
      throw new Error('--v2 requires the V2 verification contracts to be configured for this chain');
    }
    return true;
  }
  if (!input.suite) return false;
  if (!input.hasM003) return true;
  return input.suite.policy.policyActive();
}

/**
 * Longest `verifier submit` waits for one audit's transaction to mine. Base mines a block every
 * 200 ms and a stalled transaction is re-sent with higher fees up to four times in its first two minutes, so one
 * still pending after 10 minutes is stuck. Without a limit the submit, and the `verifier watch` tick
 * running it, waited forever. The next submit sends nothing while it is pending.
 */
export const VERIFIER_RECEIPT_WAIT_LIMIT_MS = 10 * 60_000

/**
 * Create a DepositRelayClient from the CLI config.
 */
export function createDepositRelayClient(config: AntseedConfig, overrides?: CryptoConfigOverrides): DepositRelayClient {
  const crypto = requireCryptoConfig(config, overrides);
  if (!crypto.depositRelayAddress) {
    throw new Error('No deposit relay address configured for this chain. Set payments.crypto.depositRelayAddress in your config file.');
  }
  return new DepositRelayClient({
    rpcUrl: crypto.rpcUrl,
    ...fallbackClientOpts(crypto),
    contractAddress: crypto.depositRelayAddress,
    evmChainId: crypto.evmChainId,
  });
}

/**
 * Open a ChannelStore from the given data directory.
 * The runtime stores channels in {dataDir}/payments/sessions.db.
 */
export function openChannelStore(dataDir: string): ChannelStore {
  return new ChannelStore(join(dataDir, 'payments'));
}

/**
 * A running buyer holds each seller's current channel in memory and retires it
 * itself. Beside it, the CLI only retires rows no seller session uses.
 */
const RUNNING_BUYER_SESSIONS: LivePaymentSessions = {
  mayEndSession: () => false,
  sessionEnded: () => {},
  oneOffEnded: () => {},
};

/**
 * Retire this data dir's buyer channel rows that the chain shows can never
 * move money again, for every buyer wallet in the store, so a count read next
 * is right. While a buyer process runs on this data dir, each seller's current
 * channel is left to it. When the chain cannot be read the rows stay as they
 * are and one warning goes to stderr.
 */
export async function reconcileLocalBuyerChannels(store: ChannelStore, config: AntseedConfig, dataDir: string): Promise<void> {
  const buyers = new Set(
    [CHANNEL_KIND.PAID, CHANNEL_KIND.ONE_OFF]
      .flatMap((kind) => store.getActiveChannels(CHANNEL_ROLE.BUYER, kind))
      .map((row) => row.buyerEvmAddr),
  );
  if (buyers.size === 0) return;

  const sessions = await isBuyerProcessAlive(dataDir) ? RUNNING_BUYER_SESSIONS : undefined;
  let problem: string | undefined;
  try {
    const channels = createChannelsClient(config);
    for (const buyerEvmAddr of buyers) {
      const { readError } = await reconcileStoredChannels({ store, channels, buyerEvmAddr, sessions });
      if (readError !== undefined) {
        problem = readError;
        break;
      }
    }
  } catch (err) {
    problem = (err as Error).message;
  }
  if (problem !== undefined) {
    console.warn(chalk.yellow(`Could not check payment channels on-chain (${problem}). Channels that already closed may still count as active.`));
  }
}
