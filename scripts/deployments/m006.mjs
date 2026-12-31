import path from 'node:path';
import { call, cast, chainId, hasCode, numberValue, sameAddress, transactionSucceeded } from './runtime/chain.mjs';
import { sourceCommit } from './runtime/exec.mjs';
import { requireEnvironment } from './runtime/env.mjs';
import { fileExists, readJson } from './runtime/fsx.mjs';
import { mergeBroadcast, parseBroadcast, receiptPath, runForgeScript } from './runtime/foundry.mjs';
import { buildArtifactIndex, checkDeployed } from './runtime/bytecode.mjs';
import {
  applyContractAliases, buildReleaseRecord, historyFile, historyRecordExists, readCheckpoint,
  writeActivationRecords, writeCheckpoint,
} from './runtime/ledger.mjs';
import { runMigration } from './runtime/runner.mjs';
import { clearPlan } from './runtime/plan.mjs';

/**
 * M006 — AIP-8 pool power cap policy. Deploys `AntseedPoolPowerCapPolicy` with its share and owner
 * set in the constructor, and nothing else. It does not set the policy on usage accounting: the
 * accounting owner sets it separately, and with a share of 10,000 it counts raw power until the policy
 * owner sets the announced share.
 */
export const RELEASE = '006-pool-power-cap';
export const POLICY_NOTE = 'M006 deploys the AIP-8 pool power cap policy with its share and owner set in the constructor. '
  + 'It does not set the policy on usage accounting; the accounting owner sets it separately, so no reward weight '
  + 'changes until then, and a share of 10000 counts raw power until the policy owner sets the announced share.';
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KEY = 'poolPowerCapPolicy';
const CONTRACT_NAMES = { AntseedPoolPowerCapPolicy: KEY };
const BPS = 10_000;
/** Its own file name, so its Foundry receipts never replace M001's or M003's `Deploy.s.sol` ones. */
const SCRIPT = 'DeployPoolPowerCap.s.sol';
const TARGET = `script/migrations/M006PoolPowerCap/${SCRIPT}:M006DeployPoolPowerCap`;

function receiptFile(context, simulated = false) {
  return receiptPath(context, SCRIPT, simulated);
}

function nonzeroAddress(value, name, description) {
  const address = value?.trim() ?? '';
  if (!ADDRESS.test(address) || sameAddress(address, ZERO)) {
    throw new Error(`${name} must be the nonzero address of ${description}`);
  }
  return address;
}

/** The wallet that sends the deploy. It need not own the policy or usage accounting. */
export function poolPowerCapDeployer(value = process.env.POOL_POWER_CAP_DEPLOYER) {
  return nonzeroAddress(value, 'POOL_POWER_CAP_DEPLOYER', 'the deploying wallet');
}

/** The policy's owner, set in the constructor; usually the Safe. It may equal the deployer. */
export function poolPowerCapOwner(value = process.env.POOL_POWER_CAP_OWNER) {
  return nonzeroAddress(value, 'POOL_POWER_CAP_OWNER', 'the policy owner');
}

/** The largest share of total pool power that counts, in basis points. Required, 1 to 10,000 (10,000 = off). */
export function parseMaxPoolShareBps(value) {
  const text = String(value ?? '').trim();
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed === 0 || parsed > BPS) {
    throw new Error(`POOL_POWER_CAP_SHARE_BPS must be an integer from 1 to ${BPS}`);
  }
  return parsed;
}

export function validateBaseline(canonical) {
  for (const name of ['usageAccounting', 'sellerPools']) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) throw new Error(`M006 missing ${name}`);
  }
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.poolPowerCap;
  const contract = record.contracts?.[KEY];
  if (!config || !contract) return ['M006 requires the pool power cap policy and its configuration'];
  const errors = [];
  for (const key of ['usageAccounting', 'sellerPools', 'deployer', 'owner', 'policyAddress']) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M006 invalid ${key}`);
  }
  if (!sameAddress(contract.address, config.policyAddress)) errors.push(`M006 ${KEY} address mismatch`);
  if (!sameAddress(contract.owner, config.owner)) errors.push(`M006 ${KEY} owner mismatch`);
  const args = contract.constructorArguments ?? [];
  if (args.length !== 3 || !sameAddress(args[0], config.sellerPools)
    || String(args[1]) !== String(config.maxPoolShareBps) || !sameAddress(args[2], config.owner)) {
    errors.push(`M006 ${KEY} constructor mismatch`);
  }
  try { parseMaxPoolShareBps(config.maxPoolShareBps); } catch (error) { errors.push(error.message); }
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M006 invalid nonce');
  return errors;
}

async function collectReceipts(context, checkpoint) {
  const file = receiptFile(context);
  if (!(await fileExists(file))) return checkpoint;
  const parsed = await parseBroadcast(file, context.rpcUrl, CONTRACT_NAMES);
  if (parsed.contracts[KEY] && !sameAddress(parsed.contracts[KEY].address, checkpoint.policyAddress)) return checkpoint;
  const creation = parsed.contracts[KEY]?.transactionHash;
  const transactions = parsed.transactions.filter((transaction) => transaction.hash === creation);
  if (!transactions.length) return checkpoint;
  if (transactions.some((transaction) => !transactionSucceeded(context.rpcUrl, transaction.hash))) {
    throw new Error('M006 receipts are not confirmed on this chain');
  }
  const contracts = parsed.contracts[KEY] ? { [KEY]: parsed.contracts[KEY] } : {};
  const combined = { ...checkpoint, ...mergeBroadcast(checkpoint, { transactions, contracts }) };
  await writeCheckpoint(context, combined);
  return combined;
}

/** The share the deployed policy applies in the seller pools' current epoch. */
function currentShare(rpcUrl, checkpoint) {
  const epoch = numberValue(call(rpcUrl, checkpoint.sellerPools, 'currentEpoch()(uint256)'));
  return numberValue(call(rpcUrl, checkpoint.policyAddress, 'maxPoolShareBps(uint256)(uint256)', [String(epoch)]));
}

/**
 * `ready` while the policy is undeployed, `active` once it is: the constructor sets everything, so
 * there are no settings to finish.
 */
export function classifyM006({ deployed }) {
  return deployed ? 'active' : 'ready';
}

/** The release's checkpoint: from its history record or checkpoint file, or a fresh one. */
async function resolveCheckpoint(context) {
  const { rpcUrl, expected, canonical } = context;
  let checkpoint = await readCheckpoint(context, RELEASE, (record) => ({
    ...record.verificationConfiguration.poolPowerCap,
    sourceCommit: record.sourceCommit, contracts: record.contracts, transactions: record.transactions,
  }));
  if (!checkpoint) {
    if (canonical.contracts[KEY]) throw new Error('M006 policy exists without its history record');
    const file = receiptFile(context);
    if (await fileExists(file)) {
      const broadcast = await readJson(file);
      if (broadcast.transactions?.some((transaction) => Object.hasOwn(CONTRACT_NAMES, transaction.contractName))) {
        throw new Error('M006 prior broadcast exists; restore its checkpoint or history before continuing');
      }
    }
    const deployer = poolPowerCapDeployer();
    const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', deployer]));
    const policyAddress = cast(rpcUrl, ['compute-address', deployer, '--nonce', String(deploymentNonce)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (!policyAddress) throw new Error('M006 could not compute deployment address');
    checkpoint = {
      ...expected, deployer, owner: poolPowerCapOwner(), deploymentNonce, policyAddress,
      maxPoolShareBps: parseMaxPoolShareBps(process.env.POOL_POWER_CAP_SHARE_BPS),
      sourceCommit: sourceCommit(), contracts: {}, transactions: [],
    };
  } else {
    if (!sameAddress(checkpoint.usageAccounting, expected.usageAccounting)
      || !sameAddress(checkpoint.sellerPools, expected.sellerPools)) {
      throw new Error('M006 checkpoint baseline mismatch');
    }
    if (process.env.POOL_POWER_CAP_SHARE_BPS !== undefined
      && parseMaxPoolShareBps(process.env.POOL_POWER_CAP_SHARE_BPS) !== checkpoint.maxPoolShareBps) {
      throw new Error('M006 maxPoolShareBps differs from the original deployment; change it on the policy instead');
    }
    checkpoint = await collectReceipts(context, checkpoint);
  }
  if (process.env.POOL_POWER_CAP_DEPLOYER !== undefined && !sameAddress(poolPowerCapDeployer(), checkpoint.deployer)) {
    throw new Error('M006 POOL_POWER_CAP_DEPLOYER differs from the original deployment');
  }
  if (process.env.POOL_POWER_CAP_OWNER !== undefined && !sameAddress(poolPowerCapOwner(), checkpoint.owner)) {
    throw new Error('M006 POOL_POWER_CAP_OWNER differs from the original deployment');
  }
  return checkpoint;
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M006 wrong RPC chain');
  if (!hasCode(rpcUrl, expected.usageAccounting) || !hasCode(rpcUrl, expected.sellerPools)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'sellerPools()(address)'), expected.sellerPools)) {
    throw new Error('M006 usage accounting or seller pools mismatch');
  }
  const checkpoint = await resolveCheckpoint(context);
  const recorded = await historyRecordExists(context, RELEASE);
  const deployed = hasCode(rpcUrl, checkpoint.policyAddress);
  if (!deployed) {
    if (checkpoint.contracts[KEY]
      || numberValue(cast(rpcUrl, ['nonce', checkpoint.deployer, '--block', 'pending'])) !== checkpoint.deploymentNonce) {
      throw new Error('M006 deployment is missing or its nonce is in use; reconcile the original broadcast');
    }
    return { state: classifyM006({ deployed }), deployment: { checkpoint } };
  }
  // Once recorded, the owner may have switched the cap on or handed the policy on, so ownership and
  // the share are checked only before then; the code and seller pools are always checked.
  await checkDeployed({
    id: 'M006', rpcUrl, artifacts: await buildArtifactIndex(), key: KEY, address: checkpoint.policyAddress,
    owner: recorded ? null : checkpoint.owner, wiring: { 'sellerPools()(address)': checkpoint.sellerPools },
  });
  if (recorded) return { state: classifyM006({ deployed }), deployment: { checkpoint } };
  if (!checkpoint.contracts[KEY]) throw new Error(`M006 restore confirmed ${KEY} deployment receipts before continuing`);
  if (currentShare(rpcUrl, checkpoint) !== checkpoint.maxPoolShareBps) {
    throw new Error('M006 deployed policy share differs from the checkpoint');
  }
  // Setting the policy on usage accounting is a manual step outside M006.
  return { state: classifyM006({ deployed }), deployment: { checkpoint } };
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, ...configuration } = checkpoint;
  const verificationConfiguration = { ...context.canonical.verificationConfiguration, poolPowerCap: configuration };
  const record = buildReleaseRecord(context, {
    release: RELEASE, status: 'active', sourceCommit: commit, contracts, transactions, verificationConfiguration,
    notes: POLICY_NOTE,
  });
  const current = applyContractAliases(structuredClone(context.canonical), contracts, {});
  Object.assign(current, {
    release: RELEASE, status: 'active', sourceCommit: commit, transactions, verificationConfiguration, notes: POLICY_NOTE,
  });
  return { record, current };
}

async function finalize(context, observation, mode) {
  if (mode !== 'broadcast' || observation.state !== 'active') return false;
  const checkpoint = observation.deployment.checkpoint;
  if (await historyRecordExists(context, RELEASE)
    && sameAddress(context.canonical.contracts[KEY]?.address, checkpoint.policyAddress)) {
    await clearPlan(context, RELEASE);
    return false;
  }
  if (!checkpoint.contracts[KEY]?.transactionHash) throw new Error('M006 confirmed creation receipt required');
  const { record, current } = activationRecords(context, checkpoint);
  if (recordErrors(record).length) throw new Error(recordErrors(record).join('\n'));
  if (await historyRecordExists(context, RELEASE)) {
    const recorded = await readJson(historyFile(context, RELEASE));
    if (!sameAddress(recorded.contracts[KEY]?.address, checkpoint.policyAddress)) throw new Error('M006 history address mismatch');
  }
  await writeActivationRecords(context, record, current);
  await clearPlan(context, RELEASE);
  return true;
}

const deployPhase = {
  id: 'deploy',
  guard: (observation) => observation.state === 'ready',
  signers: () => ['poolPowerCapDeployer'],
  plan: (context, observation) => {
    const checkpoint = observation.deployment.checkpoint;
    return {
      release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
      pointerChanges: {
        [`current.contracts.${KEY}`]: {
          before: context.canonical.contracts[KEY]?.address ?? 'not deployed', after: checkpoint.policyAddress,
        },
        [`${KEY}.maxPoolShareBps`]: { before: 'not deployed', after: String(checkpoint.maxPoolShareBps) },
        [`${KEY}.owner`]: { before: 'not deployed', after: checkpoint.owner },
        'usageAccounting.poolWeightPolicy': { before: 'unchanged', after: 'unchanged (set it manually)' },
      },
    };
  },
  async run(context, mode, environment, observation, wallet) {
    if (mode === 'broadcast') await writeCheckpoint(context, observation.deployment.checkpoint);
    try {
      runForgeScript({
        target: TARGET, rpcUrl: context.rpcUrl, broadcast: mode === 'broadcast', verify: !context.forkTest,
        etherscanApiKey: environment.BASESCAN_API_KEY, env: environment, walletArgs: wallet.forgeArgs,
      });
    } finally {
      if (mode === 'broadcast') await collectReceipts(context, observation.deployment.checkpoint);
    }
    if (mode === 'broadcast') {
      const after = await observe(context);
      if (after.state !== 'active') throw new Error('M006 deployment did not complete');
      await finalize(context, after, mode);
    }
  },
};

export const migration = {
  id: 'M006',
  checkpointName: 'm006-pool-power-cap',
  networks: ['base-sepolia', 'base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network) || (options.mode === 'fork-test' && options.network !== 'base-mainnet')) {
      throw new Error('M006 supports Base Sepolia/mainnet dry-run/broadcast and Base mainnet fork-test');
    }
  },
  validateBaseline,
  expectedState: (canonical) => ({
    usageAccounting: canonical.contracts.usageAccounting.address,
    sellerPools: canonical.contracts.sellerPools.address,
  }),
  observe,
  printStatus: (observation) => console.log(`M006 state: ${observation.state}`),
  expectedSigner: (_role, _context, observation) => observation.deployment.checkpoint.deployer,
  environment(context, observation, signers, extra = {}) {
    const checkpoint = observation.deployment.checkpoint;
    return {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      POOL_POWER_CAP_USAGE_ACCOUNTING: checkpoint.usageAccounting,
      POOL_POWER_CAP_SELLER_POOLS: checkpoint.sellerPools,
      POOL_POWER_CAP_DEPLOYER: signers.poolPowerCapDeployer,
      POOL_POWER_CAP_OWNER: checkpoint.owner,
      POOL_POWER_CAP_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      POOL_POWER_CAP_SHARE_BPS: String(checkpoint.maxPoolShareBps),
      ...(context.forkTest ? { FOUNDRY_BROADCAST: path.join(context.receiptDirectory, 'broadcast') } : {}),
    };
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.POOL_POWER_CAP_DEPLOYER, observation.deployment.checkpoint.deployer)) {
      throw new Error('M006 wrong poolPowerCapDeployer signer');
    }
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M006 already active; no transactions required.',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    prerequisites: ['M001'],
    async run({ runMigration: drive }) {
      // Anvil account 1 deploys; Anvil account 2 stands in for the Safe, so the owner set in the
      // constructor differs from the deployer. 10,000 deploys the cap switched off.
      const deployer = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const owner = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
      const overrides = { signers: { poolPowerCapDeployer: `unlocked:${deployer}` } };
      const rehearsalEnv = {
        POOL_POWER_CAP_DEPLOYER: deployer, POOL_POWER_CAP_OWNER: owner, POOL_POWER_CAP_SHARE_BPS: '10000',
      };
      const names = Object.keys(rehearsalEnv);
      const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
      Object.assign(process.env, rehearsalEnv);
      let first;
      let second;
      try {
        first = await drive(overrides);
        second = await drive(overrides);
      } finally {
        for (const name of names) {
          if (previous[name] === undefined) delete process.env[name];
          else process.env[name] = previous[name];
        }
      }
      if (first.state !== 'active' || second.state !== 'active'
        || !sameAddress(first.deployment.checkpoint.policyAddress, second.deployment.checkpoint.policyAddress)
        || first.deployment.checkpoint.transactions.length !== second.deployment.checkpoint.transactions.length) {
        throw new Error('M006 rehearsal must deploy once and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
