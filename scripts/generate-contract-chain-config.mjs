import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from './deployments/runtime/artifacts.mjs';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const canonicalDeploymentsRoot = path.join(repositoryRoot, 'packages/contracts/deployments');
const deploymentsRoot = process.env.CONTRACT_DEPLOYMENTS_ROOT
  ? path.resolve(process.env.CONTRACT_DEPLOYMENTS_ROOT)
  : canonicalDeploymentsRoot;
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
const colonyPoolCodeHashesFile = path.join(canonicalDeploymentsRoot, 'colony-pool-code-hashes.json');
/** Hand-written chain settings (RPCs); the Mac app's default RPC is read from here. */
const chainConfigFile = path.join(repositoryRoot, 'packages/node/src/payments/chain-config.ts');

function realPath(file) {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

/** Whether `root` is the checked-in deployments directory, however it was named, rather than a rehearsal copy. */
export function isCanonicalDeploymentsRoot(root = deploymentsRoot) {
  return realPath(root) === realPath(canonicalDeploymentsRoot);
}

/** Index just past the string literal that opens at `start`. */
function skipString(source, start) {
  const quote = source[start];
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === '\\') index++;
    else if (source[index] === quote) return index + 1;
  }
  throw new Error('Unterminated string literal');
}

/** `source` without comments; string literals are kept as they are. */
function stripComments(source) {
  let output = '';
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (char === "'" || char === '"' || char === '`') {
      const end = skipString(source, index);
      output += source.slice(index, end);
      index = end;
    } else if (source.startsWith('//', index)) {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end;
    } else if (source.startsWith('/*', index)) {
      const end = source.indexOf('*/', index + 2);
      if (end === -1) throw new Error('Unterminated comment');
      index = end + 2;
    } else {
      output += char;
      index++;
    }
  }
  return output;
}

/** The items of the bracketed literal that opens at `start`, split on its own commas only. */
function literalItems(source, start) {
  const items = [];
  let depth = 0;
  let itemStart = start + 1;
  for (let index = start; index < source.length;) {
    const char = source[index];
    if (char === "'" || char === '"' || char === '`') {
      index = skipString(source, index);
      continue;
    }
    if ('{[('.includes(char)) depth++;
    else if ('}])'.includes(char)) {
      depth--;
      if (depth === 0) {
        items.push(source.slice(itemStart, index));
        return items.map((item) => item.trim()).filter(Boolean);
      }
    } else if (char === ',' && depth === 1) {
      items.push(source.slice(itemStart, index));
      itemStart = index + 1;
    }
    index++;
  }
  throw new Error('Unterminated literal');
}

/** The properties of an object literal as key → value source; spreads are skipped, anything else is refused. */
function objectProperties(literal) {
  if (!literal.startsWith('{')) throw new Error(`Not an object literal: ${literal.slice(0, 40)}`);
  const properties = new Map();
  for (const item of literalItems(literal, 0)) {
    if (item.startsWith('...')) continue;
    const match = item.match(/^(?:'([^'\\]*)'|"([^"\\]*)"|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]+)$/);
    if (!match) throw new Error(`Unsupported property: ${item.slice(0, 40)}`);
    properties.set(match[1] ?? match[2] ?? match[3], match[4]);
  }
  return properties;
}

function stringLiteral(value, name) {
  const match = value.match(/^(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\$]|\\.)*)`)$/);
  if (!match) throw new Error(`${name} must be a string literal, not ${value.slice(0, 40)}`);
  const escapes = { n: '\n', r: '\r', t: '\t' };
  return (match[1] ?? match[2] ?? match[3]).replace(/\\(.)/g, (_, char) => escapes[char] ?? char);
}

/**
 * The hand-written settings of `network` in chain-config.ts's `CHAIN_CONFIGS`, read from that network's own
 * object literal: a value in another entry, a nested object or a comment is never picked up, and a value the
 * parser cannot read as a literal fails rather than falling through to a neighbour.
 */
export function chainSettings(source, network) {
  const code = stripComments(source);
  const declaration = code.match(/\bconst CHAIN_CONFIGS\b[^=]*=\s*\{/);
  if (!declaration) throw new Error('No CHAIN_CONFIGS object literal');
  const configs = objectProperties(code.slice(declaration.index + declaration[0].length - 1));
  const entry = configs.get(network);
  if (entry === undefined) throw new Error(`No ${network} entry in CHAIN_CONFIGS`);
  const properties = objectProperties(entry);
  if (!properties.has('rpcUrl')) throw new Error(`No rpcUrl for ${network}`);
  const fallbacks = properties.get('fallbackRpcUrls');
  if (fallbacks !== undefined && !fallbacks.startsWith('[')) {
    throw new Error(`${network} fallbackRpcUrls must be an array literal`);
  }
  const registry = properties.get('registryContractAddress');
  return {
    rpcUrl: stringLiteral(properties.get('rpcUrl'), `${network} rpcUrl`),
    fallbackRpcUrls: fallbacks === undefined
      ? []
      : literalItems(fallbacks, 0).map((url) => stringLiteral(url, `${network} fallbackRpcUrls`)),
    registryContractAddress: registry === undefined ? null : stringLiteral(registry, `${network} registryContractAddress`),
  };
}

async function readChainSettings(network) {
  try {
    return chainSettings(await readFile(chainConfigFile, 'utf8'), network);
  } catch (error) {
    throw new Error(`${chainConfigFile}: ${error.message}`);
  }
}

/**
 * The pool's only immutable is the registry, so each hash belongs to one
 * registry: refuse a record whose registry is not the network's. A rehearsal
 * root carries its own registries, so only the canonical records are checked.
 */
export async function readColonyPoolCodeHashes({ root = deploymentsRoot, file = colonyPoolCodeHashesFile } = {}) {
  const { networks: entries } = JSON.parse(await readFile(file, 'utf8'));
  if (isCanonicalDeploymentsRoot(root)) {
    for (const entry of entries) {
      const registry = networks.includes(entry.network)
        ? (await readDeployment(entry.network, root)).contracts.registry?.address
        : (await readChainSettings(entry.network)).registryContractAddress;
      if (!registry || registry.toLowerCase() !== entry.registry.toLowerCase()) {
        throw new Error(`${file}: ${entry.network} registry ${entry.registry} is not ${registry}; rebuild its runtimeCodeHash`);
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
  // V2 verification (M005); absent until a network's deployment record names them.
  auditorRegistry: 'auditorRegistryAddress',
  verificationRegistry: 'verificationRegistryAddress',
  verificationRewards: 'verificationRewardsAddress',
  epochBoundaries: 'epochBoundariesAddress',
  kbfAuditsV2: 'kbfAuditsV2Address',
  billingAudits: 'billingAuditsAddress',
  captiveBaseAudits: 'captiveBaseAuditsAddress',
  teeAttestationAudits: 'teeAttestationAuditsAddress',
  verificationPointsPolicyV2: 'verificationPointsPolicyV2Address',
};

async function readDeployment(network, root = deploymentsRoot) {
  return JSON.parse(await readFile(path.join(root, network, 'current.json'), 'utf8'));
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
  // The roster deploys first (nonce N), so its block is the floor of every V2 event.
  const verificationV2First = record.contracts.auditorRoster ?? record.contracts.auditorRegistry;
  if (verificationV2First?.deploymentBlock != null) {
    values.verificationV2DeployBlock = verificationV2First.deploymentBlock;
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
  const mainnet = await readChainSettings('base-mainnet');
  const entries = (await renderNetworks())
    .filter(([, values]) => values.channelsContractAddress)
    .map(([network, values]) => `        ${values.evmChainId}: "${values.channelsContractAddress}", // ${network}`);
  return `// Generated by scripts/generate-contract-chain-config.mjs. Do not edit manually.\n\n`
    + `/// AntseedChannels deployments by EVM chain id, and the RPC the app reads them on by default.\n`
    + `enum GeneratedContractAddresses {\n    static let channels: [UInt64: String] = [\n${entries.join('\n')}\n    ]\n`
    + `    /// base-mainnet's \`rpcUrl\` in packages/node/src/payments/chain-config.ts.\n`
    + `    static let defaultRPC = "${mainnet.rpcUrl}"\n`
    + `    /// Its \`fallbackRpcUrls\`, tried in order when \`defaultRPC\` fails.\n`
    + `    static let fallbackRPCs: [String] = [\n${mainnet.fallbackRpcUrls.map((url) => `        "${url}",`).join('\n')}\n    ]\n`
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
