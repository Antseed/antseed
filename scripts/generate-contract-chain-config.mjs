import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './deployments/runtime/artifacts.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const deploymentsRoot = process.env.CONTRACT_DEPLOYMENTS_ROOT
  ? path.resolve(process.env.CONTRACT_DEPLOYMENTS_ROOT)
  : path.join(repositoryRoot, 'packages/contracts/deployments');
export const generatedChainConfigFile = path.join(
  repositoryRoot,
  'packages/node/src/payments/generated-contract-addresses.ts',
);
/** The Mac app's trusted Channels deployments, from the same records. */
export const generatedSwiftChannelsFile = path.join(
  repositoryRoot,
  'apps/mac-worker/Sources/AntseedMacWorker/GeneratedContractAddresses.swift',
);
const networks = ['base-mainnet', 'base-sepolia'];
/** Runtime code hash of a genuine AntseedColonyPool per network, checked against the build by forge test. */
const colonyPoolCodeHashesFile = path.join(repositoryRoot, 'packages/contracts/deployments/colony-pool-code-hashes.json');
/** Hand-written chain settings (RPCs); the Mac app's default RPC is read from here. */
const chainConfigFile = path.join(repositoryRoot, 'packages/node/src/payments/chain-config.ts');

/** The primary `rpcUrl` of `network` in chain-config.ts. */
async function chainRpcUrl(network) {
  const source = await readFile(chainConfigFile, 'utf8');
  const match = source.match(new RegExp(`'${network}': \\{[\\s\\S]*?\\n    rpcUrl: '([^']+)'`));
  if (!match) throw new Error(`No rpcUrl for ${network} in ${chainConfigFile}`);
  return match[1];
}

async function chainFallbackRpcUrls(network) {
  const source = await readFile(chainConfigFile, 'utf8');
  const match = source.match(new RegExp(`'${network}': \\{[\\s\\S]*?\\n    rpcUrl: '[^']+',\\n    fallbackRpcUrls: \\[([^\\]]*)\\]`));
  return match ? [...match[1].matchAll(/'([^']+)'/g)].map((url) => url[1]) : [];
}

/** The `registryContractAddress` of `network` in chain-config.ts (base-local is hand-written there). */
async function chainRegistryAddress(network) {
  const source = await readFile(chainConfigFile, 'utf8');
  const match = source.match(new RegExp(`'${network}': \\{[\\s\\S]*?\\n    registryContractAddress: '([^']+)'`));
  return match?.[1] ?? null;
}

/**
 * The pool's only immutable is the registry, so each hash belongs to one
 * registry: refuse a record whose registry is not the network's.
 */
async function readColonyPoolCodeHashes() {
  const { networks: entries } = JSON.parse(await readFile(colonyPoolCodeHashesFile, 'utf8'));
  if (!process.env.CONTRACT_DEPLOYMENTS_ROOT) {
    for (const entry of entries) {
      const registry = networks.includes(entry.network)
        ? (await readDeployment(entry.network)).contracts.registry?.address
        : await chainRegistryAddress(entry.network);
      if (!registry || registry.toLowerCase() !== entry.registry.toLowerCase()) {
        throw new Error(`${colonyPoolCodeHashesFile}: ${entry.network} registry ${entry.registry} is not ${registry}; rebuild its runtimeCodeHash`);
      }
    }
  }
  return entries;
}

export const contractFields = {
  registry: 'registryContractAddress',
  usdc: 'usdcContractAddress',
  deposits: 'depositsContractAddress',
  channels: 'channelsContractAddress',
  freeUsage: 'freeUsageContractAddress',
  staking: 'stakingContractAddress',
  emissions: 'emissionsContractAddress',
  legacyEmissions: 'legacyEmissionsContractAddress',
  legacyStaking: 'legacyStakingContractAddress',
  legacyEmissionsV1: 'legacyEmissionsV1ContractAddress',
  antsToken: 'antsTokenAddress',
  identityRegistry: 'identityRegistryAddress',
  stats: 'statsContractAddress',
  depositRelay: 'depositRelayAddress',
  kbfAudits: 'verificationContractAddress',
  verificationResults: 'verificationResultsAddress',
  emissionsGate: 'emissionsGateAddress',
  sellerPools: 'sellerPoolsAddress',
  sellerRegistry: 'sellerRegistryAddress',
  positionInit: 'positionInitAddress',
  usageAccounting: 'usageAccountingAddress',
  usageRewards: 'usageRewardsAddress',
  sellerPoolsRewards: 'sellerPoolsRewardsAddress',
  legacyEmissionsEscrow: 'legacyEmissionsEscrowAddress',
  verificationPointsPolicy: 'verificationPointsPolicyAddress',
};

async function readDeployment(network) {
  return JSON.parse(await readFile(path.join(deploymentsRoot, network, 'current.json'), 'utf8'));
}

async function readRecognizedUsageDeployment(network) {
  try {
    return JSON.parse(await readFile(path.join(
      deploymentsRoot, network, 'history', '001-recognized-usage-deployed.json',
    ), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function renderNetwork(record, recognizedUsageDeployment = null) {
  const values = { evmChainId: record.chainId };
  for (const [contractName, field] of Object.entries(contractFields)) {
    const contract = record.contracts[contractName];
    if (contract) values[field] = contract.address;
  }
  if (record.contracts.channels?.deploymentBlock != null) {
    values.channelsDeployBlock = record.contracts.channels.deploymentBlock;
  }
  if (record.contracts.stats?.deploymentBlock != null) {
    values.statsDeployBlock = record.contracts.stats.deploymentBlock;
  }
  if (record.contracts.kbfAudits?.deploymentBlock != null) {
    values.verificationDeployBlock = record.contracts.kbfAudits.deploymentBlock;
  }
  if (recognizedUsageDeployment) {
    const contracts = Object.fromEntries(Object.entries(recognizedUsageDeployment.contracts)
      .map(([name, contract]) => [name, contract.address]));
    const sameAddress = (left, right) => Boolean(left && right && left.toLowerCase() === right.toLowerCase());
    const active = record.status === 'active'
      && sameAddress(record.contracts.emissions?.address, contracts.usageAccounting)
      && sameAddress(record.contracts.staking?.address, contracts.sellerRegistry);
    const deploymentBlocks = Object.values(recognizedUsageDeployment.contracts)
      .map((contract) => contract.deploymentBlock).filter((block) => Number.isInteger(block));
    values.recognizedUsage = {
      status: active ? 'active' : 'deployed',
      effectiveEpoch: recognizedUsageDeployment.effectiveEpoch,
      ...(deploymentBlocks.length ? { deploymentBlock: Math.min(...deploymentBlocks) } : {}),
      contracts,
    };
  }
  return values;
}

async function renderNetworks() {
  const rendered = [];
  for (const network of networks) {
    rendered.push([network, renderNetwork(await readDeployment(network), await readRecognizedUsageDeployment(network))]);
  }
  return rendered;
}

export async function renderContractChainConfig() {
  const entries = [];
  for (const [network, values] of await renderNetworks()) {
    const properties = Object.entries(values)
      .map(([key, value]) => {
        const rendered = typeof value === 'string' ? `'${value}'` : JSON.stringify(value, null, 2).replaceAll('\n', '\n    ');
        return `    ${key}: ${rendered},`;
      })
      .join('\n');
    entries.push(`  '${network}': {\n${properties}\n  },`);
  }

  const codeHashes = (await readColonyPoolCodeHashes())
    .map((entry) => `  '${entry.network}': '${entry.runtimeCodeHash}',`);

  return `// Generated by scripts/generate-contract-chain-config.mjs. Do not edit manually.\n\nexport const DEPLOYED_CONTRACT_ADDRESSES = {\n${entries.join('\n')}\n} as const;\n`
    + `\n/** Runtime code hash of a genuine AntseedColonyPool per network; any other contract is an unverified pool. */\n`
    + `export const COLONY_POOL_RUNTIME_CODE_HASHES = {\n${codeHashes.join('\n')}\n} as const;\n`;
}

export async function renderSwiftChannels() {
  const entries = (await renderNetworks())
    .filter(([, values]) => values.channelsContractAddress)
    .map(([network, values]) => `        ${values.evmChainId}: "${values.channelsContractAddress}", // ${network}`);
  return `// Generated by scripts/generate-contract-chain-config.mjs. Do not edit manually.\n\n`
    + `/// AntseedChannels deployments by EVM chain id, and the RPC the app reads them on by default.\n`
    + `enum GeneratedContractAddresses {\n    static let channels: [UInt64: String] = [\n${entries.join('\n')}\n    ]\n`
    + `    /// base-mainnet's \`rpcUrl\` in packages/node/src/payments/chain-config.ts.\n`
    + `    static let defaultRPC = "${await chainRpcUrl('base-mainnet')}"\n`
    + `    /// Its \`fallbackRpcUrls\`, tried in order when \`defaultRPC\` fails.\n`
    + `    static let fallbackRPCs: [String] = [\n${(await chainFallbackRpcUrls('base-mainnet')).map((url) => `        "${url}",`).join('\n')}\n    ]\n`
    + `    /// Runtime code hash of a genuine AntseedColonyPool by EVM chain id; any other contract is an unverified pool.\n`
    + `    static let colonyPoolCodeHashes: [UInt64: String] = [\n${(await readColonyPoolCodeHashes()).map((entry) => `        ${entry.chainId}: "${entry.runtimeCodeHash}", // ${entry.network}`).join('\n')}\n    ]\n}\n`;
}

export async function writeContractChainConfig() {
  await writeFileAtomic(generatedChainConfigFile, await renderContractChainConfig());
  await writeFileAtomic(generatedSwiftChannelsFile, await renderSwiftChannels());
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await writeContractChainConfig();
  console.log(`Generated ${path.relative(repositoryRoot, generatedChainConfigFile)} and ${path.relative(repositoryRoot, generatedSwiftChannelsFile)}`);
}
