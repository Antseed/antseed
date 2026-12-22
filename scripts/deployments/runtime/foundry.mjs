import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { CONTRACTS_ROOT } from './paths.mjs';
import { run } from './exec.mjs';
import { cast, ownerOf, sameAddress, transactionSucceeded } from './chain.mjs';
import { fileExists, readJson } from './fsx.mjs';
import { writeCheckpoint } from './ledger.mjs';

export function broadcastPath(scriptName, chainId) {
  return path.join(CONTRACTS_ROOT, 'broadcast', scriptName, String(chainId), 'run-latest.json');
}

/**
 * Foundry writes simulations (no --broadcast) under a `dry-run` directory
 * rather than alongside confirmed broadcasts.
 */
export function simulationPath(scriptName, chainId) {
  return path.join(CONTRACTS_ROOT, 'broadcast', scriptName, String(chainId), 'dry-run', 'run-latest.json');
}

/**
 * Where a migration's Foundry receipt for `scriptName` lands: the broadcast (or, with `simulated`,
 * the dry-run) `run-latest.json`, moved under the rehearsal's own directory on a fork test.
 */
export function receiptPath(context, scriptName, simulated = false) {
  const file = (simulated ? simulationPath : broadcastPath)(scriptName, context.canonical.chainId);
  return context.forkTest ? path.join(context.receiptDirectory, path.relative(CONTRACTS_ROOT, file)) : file;
}

export function parseHexNumber(value) {
  if (typeof value === 'number') return value;
  return Number(BigInt(value));
}

/** Whether the installed `forge script` still accepts `--etherscan-api-version`. */
export function forgeSupportsEtherscanApiVersion(help = null) {
  const text = help ?? (spawnSync('forge', ['script', '--help'], { encoding: 'utf8' }).stdout ?? '');
  return text.includes('--etherscan-api-version');
}

/** Compiles contracts using the exact compiler flags and environment that a broadcast will run with. */
export function buildForgeContracts({ env, replaceEnv = false } = {}) {
  run('forge', ['build', '--via-ir'], { cwd: CONTRACTS_ROOT, env, replaceEnv });
}

/**
 * Runs a Foundry script. `contractNames` maps Solidity contract names to
 * ledger keys so a migration never has to parse broadcast files itself.
 */
export function runForgeScript({
  target, rpcUrl, broadcast, verify, etherscanApiKey, env, replaceEnv = false, walletArgs = [], slow = false,
}) {
  const args = ['script', target, '--rpc-url', rpcUrl, '--via-ir', ...walletArgs];
  if (broadcast) {
    args.push('--broadcast', '--slow');
    // Basescan only accepts Etherscan V2 API keys; pin the version so a stale
    // Foundry default cannot fail verification after transactions were sent.
    // Foundry 1.x dropped the flag (V2 is its only API), so pass it only where it exists.
    if (verify) {
      args.push('--verify', '--etherscan-api-key', etherscanApiKey);
      if (forgeSupportsEtherscanApiVersion()) args.push('--etherscan-api-version', 'v2');
    }
  }
  run('forge', args, { cwd: CONTRACTS_ROOT, env, replaceEnv });
}

/** Converts a Foundry broadcast file into ledger transactions and contract entries. */
export async function parseBroadcast(file, rpcUrl, contractNames) {
  const broadcast = await readJson(file);
  const receipts = new Map((broadcast.receipts ?? []).map((receipt) => [receipt.transactionHash.toLowerCase(), receipt]));
  const transactions = [];
  const contracts = {};
  for (const transaction of broadcast.transactions ?? []) {
    if (!transaction.hash) continue;
    const receipt = receipts.get(transaction.hash.toLowerCase());
    if (!receipt || receipt.status !== '0x1') continue;
    const isCreation = transaction.transactionType === 'CREATE' || transaction.transactionType === 'CREATE2';
    transactions.push({
      action: isCreation
        ? `deploy ${transaction.contractName}`
        : transaction.function ?? 'contract call',
      hash: transaction.hash,
      blockNumber: parseHexNumber(receipt.blockNumber),
      from: receipt.from,
      to: receipt.to ?? null,
    });
    const key = contractNames[transaction.contractName];
    const address = transaction.contractAddress ?? receipt.contractAddress;
    if (isCreation && key && address) {
      contracts[key] = {
        address,
        deploymentBlock: parseHexNumber(receipt.blockNumber),
        transactionHash: transaction.hash,
        runtimeCodeHash: cast(rpcUrl, ['codehash', address]),
        version: '1',
        external: false,
        deployedInRelease: true,
        constructorArguments: transaction.arguments ?? [],
        owner: ownerOf(rpcUrl, address),
      };
    }
  }
  return { transactions, contracts };
}

export function mergeBroadcast(previous, parsed) {
  const transactions = new Map(
    [...(previous.transactions ?? []), ...parsed.transactions].map((transaction) => [transaction.hash.toLowerCase(), transaction]),
  );
  return { transactions: [...transactions.values()], contracts: { ...previous.contracts, ...parsed.contracts } };
}

/**
 * Reconciles confirmed Foundry broadcast receipts for a multi-contract deployment into `checkpoint`,
 * checking every deployed address against the checkpoint, confirming every matching transaction succeeded
 * on chain, and persisting the merged checkpoint. `ownerless` names the contracts that have no `owner()`.
 */
export async function collectDeploymentReceipts({ context, checkpoint, receiptFile, contractNames, deployments, ownerless = [], label }) {
  if (!(await fileExists(receiptFile))) return checkpoint;
  const parsed = await parseBroadcast(receiptFile, context.rpcUrl, contractNames);
  for (const [key, field] of deployments) {
    if (parsed.contracts[key] && !sameAddress(parsed.contracts[key].address, checkpoint[field])) return checkpoint;
  }
  const creations = deployments.map(([key]) => parsed.contracts[key]?.transactionHash).filter(Boolean);
  const transactions = parsed.transactions.filter((transaction) =>
    deployments.some(([, field]) => sameAddress(transaction.to, checkpoint[field])) || creations.includes(transaction.hash));
  if (!transactions.length) return checkpoint;
  if (transactions.some((transaction) => !transactionSucceeded(context.rpcUrl, transaction.hash))) {
    throw new Error(`${label} receipts are not confirmed on this chain`);
  }
  // A resumed run may replace this receipt file, so an owner missing from the checkpoint would stay missing.
  const unread = deployments.find(([key]) => parsed.contracts[key] && !parsed.contracts[key].owner && !ownerless.includes(key))?.[0];
  if (unread) {
    throw new Error(`${label} could not read the owner of ${unread} at ${parsed.contracts[unread].address}; nothing was saved, run the same command again`);
  }
  const contracts = Object.fromEntries(deployments.flatMap(([key]) => (parsed.contracts[key] ? [[key, parsed.contracts[key]]] : [])));
  const combined = { ...checkpoint, ...mergeBroadcast(checkpoint, { transactions, contracts }) };
  await writeCheckpoint(context, combined);
  return combined;
}

/** True when every hashed transaction in the broadcast file is confirmed on chain. */
export async function broadcastIsLive(file, rpcUrl) {
  if (!(await fileExists(file))) return false;
  const broadcast = await readJson(file);
  const hashed = (broadcast.transactions ?? []).filter((transaction) => transaction.hash);
  if (hashed.length === 0) return false;
  return hashed.every((transaction) => transactionSucceeded(rpcUrl, transaction.hash));
}

export async function readReceiptFile(file, action) {
  if (!(await fileExists(file))) return [];
  const receipt = await readJson(file);
  return [{
    action,
    hash: receipt.transactionHash,
    blockNumber: parseHexNumber(receipt.blockNumber),
    from: receipt.from,
    to: receipt.to,
  }];
}

export async function receiptFileIsLive(file, rpcUrl) {
  if (!(await fileExists(file))) return false;
  try {
    return transactionSucceeded(rpcUrl, (await readJson(file)).transactionHash);
  } catch {
    return false;
  }
}
