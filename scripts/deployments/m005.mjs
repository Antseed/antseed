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
 * M005 — AIP-7 stake-backed usage policy. Deploys `AntseedStakeBackedUsagePolicy` and sets its
 * rate, buyer share and commitment window. It does not register the policy: the points policy registry owner appends
 * it as the last modifier separately, and until then no points change.
 */
export const RELEASE = '005-stake-backed-usage';
export const POLICY_NOTE = 'M005 deploys the AIP-7 stake-backed usage policy and sets pointsPerAnts, '
  + 'buyerBpsAboveCap and commitmentEpochs. It does not register the policy in the points policy registry; the registry owner '
  + 'appends it as the last modifier separately, so no points change until then.';
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const KEY = 'stakeBackedUsagePolicy';
const CONTRACT_NAMES = { AntseedStakeBackedUsagePolicy: KEY };
const BPS = 10_000;
/** Its own file name, so its Foundry receipts never replace M001's or M003's `Deploy.s.sol` ones. */
const SCRIPT = 'DeployStakeBackedUsage.s.sol';
const TARGET = `script/migrations/M005StakeBackedUsage/${SCRIPT}:M005DeployStakeBackedUsage`;

function receiptFile(context, simulated = false) {
  return receiptPath(context, SCRIPT, simulated);
}

/** The wallet that deploys and owns the policy; it need not own the points policy registry. */
export function stakeBackedOwner(value = process.env.STAKE_BACKED_OWNER) {
  const owner = value?.trim() ?? '';
  if (!ADDRESS.test(owner) || sameAddress(owner, ZERO)) {
    throw new Error('STAKE_BACKED_OWNER must be the nonzero address of the deploying wallet');
  }
  return owner;
}

/** Seller points per staked ANTS per epoch (1 point = 1 micro-USDC of usage). Required, above 0. */
export function parsePointsPerAnts(value) {
  const text = String(value ?? '').trim();
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed === 0) {
    throw new Error('STAKE_BACKED_POINTS_PER_ANTS must be a positive integer');
  }
  return parsed;
}

/** The share of buyer points kept above the cap, in basis points. Required, 0 to 10,000. */
export function parseBuyerBpsAboveCap(value) {
  const text = String(value ?? '').trim();
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed) || parsed > BPS) {
    throw new Error(`STAKE_BACKED_BUYER_BPS_ABOVE_CAP must be an integer from 0 to ${BPS}`);
  }
  return parsed;
}

/** Epochs of lock stake must have beyond to count. Required; the script checks it is below the max lock. */
export function parseCommitmentEpochs(value) {
  const text = String(value ?? '').trim();
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(parsed)) {
    throw new Error('STAKE_BACKED_COMMITMENT_EPOCHS must be a non-negative integer');
  }
  return parsed;
}

export function validateBaseline(canonical) {
  for (const name of ['usageAccounting', 'pointsPolicyRegistry']) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) throw new Error(`M005 missing ${name}`);
  }
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.stakeBackedUsage;
  const contract = record.contracts?.[KEY];
  if (!config || !contract) return ['M005 requires the stake-backed usage policy and its configuration'];
  const errors = [];
  for (const key of ['usageAccounting', 'pointsPolicyRegistry', 'owner', 'policyAddress']) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M005 invalid ${key}`);
  }
  if (!sameAddress(contract.address, config.policyAddress)) errors.push(`M005 ${KEY} address mismatch`);
  if (!sameAddress(contract.owner, config.owner)) errors.push(`M005 ${KEY} owner mismatch`);
  const args = contract.constructorArguments ?? [];
  if (args.length !== 2 || !sameAddress(args[0], config.usageAccounting) || !sameAddress(args[1], config.owner)) {
    errors.push(`M005 ${KEY} constructor mismatch`);
  }
  try { parsePointsPerAnts(config.pointsPerAnts); } catch (error) { errors.push(error.message); }
  try { parseBuyerBpsAboveCap(config.buyerBpsAboveCap); } catch (error) { errors.push(error.message); }
  try { parseCommitmentEpochs(config.commitmentEpochs); } catch (error) { errors.push(error.message); }
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M005 invalid nonce');
  return errors;
}

async function collectReceipts(context, checkpoint) {
  const file = receiptFile(context);
  if (!(await fileExists(file))) return checkpoint;
  const parsed = await parseBroadcast(file, context.rpcUrl, CONTRACT_NAMES);
  if (parsed.contracts[KEY] && !sameAddress(parsed.contracts[KEY].address, checkpoint.policyAddress)) return checkpoint;
  const creation = parsed.contracts[KEY]?.transactionHash;
  const transactions = parsed.transactions.filter((transaction) =>
    sameAddress(transaction.to, checkpoint.policyAddress) || transaction.hash === creation);
  if (!transactions.length) return checkpoint;
  if (transactions.some((transaction) => !transactionSucceeded(context.rpcUrl, transaction.hash))) {
    throw new Error('M005 receipts are not confirmed on this chain');
  }
  const contracts = parsed.contracts[KEY] ? { [KEY]: parsed.contracts[KEY] } : {};
  const combined = { ...checkpoint, ...mergeBroadcast(checkpoint, { transactions, contracts }) };
  await writeCheckpoint(context, combined);
  return combined;
}

function settingsApplied(rpcUrl, checkpoint) {
  return numberValue(call(rpcUrl, checkpoint.policyAddress, 'pointsPerAnts()(uint256)')) === checkpoint.pointsPerAnts
    && numberValue(call(rpcUrl, checkpoint.policyAddress, 'buyerBpsAboveCap()(uint256)')) === checkpoint.buyerBpsAboveCap
    && numberValue(call(rpcUrl, checkpoint.policyAddress, 'commitmentEpochs()(uint256)')) === checkpoint.commitmentEpochs;
}

/**
 * `ready` while the policy is undeployed, or deployed with its settings still unsent; `active` once
 * they are on chain or the release is recorded. After the record, settings that differ are the
 * owner's later change (`setPointsPerAnts(0)` turns the cap off), never something to restore.
 */
export function classifyM005({ deployed, recorded, settingsApplied: applied }) {
  if (!deployed) return 'ready';
  return recorded || applied ? 'active' : 'ready';
}

/** The release's checkpoint: from its history record or checkpoint file, or a fresh one. */
async function resolveCheckpoint(context) {
  const { rpcUrl, expected, canonical } = context;
  let checkpoint = await readCheckpoint(context, RELEASE, (record) => ({
    ...record.verificationConfiguration.stakeBackedUsage,
    sourceCommit: record.sourceCommit, contracts: record.contracts, transactions: record.transactions,
  }));
  if (!checkpoint) {
    if (canonical.contracts[KEY]) throw new Error('M005 policy exists without its history record');
    const file = receiptFile(context);
    if (await fileExists(file)) {
      const broadcast = await readJson(file);
      if (broadcast.transactions?.some((transaction) => Object.hasOwn(CONTRACT_NAMES, transaction.contractName))) {
        throw new Error('M005 prior broadcast exists; restore its checkpoint or history before continuing');
      }
    }
    const owner = stakeBackedOwner();
    const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', owner]));
    const policyAddress = cast(rpcUrl, ['compute-address', owner, '--nonce', String(deploymentNonce)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (!policyAddress) throw new Error('M005 could not compute deployment address');
    checkpoint = {
      ...expected, owner, deploymentNonce, policyAddress,
      pointsPerAnts: parsePointsPerAnts(process.env.STAKE_BACKED_POINTS_PER_ANTS),
      buyerBpsAboveCap: parseBuyerBpsAboveCap(process.env.STAKE_BACKED_BUYER_BPS_ABOVE_CAP),
      commitmentEpochs: parseCommitmentEpochs(process.env.STAKE_BACKED_COMMITMENT_EPOCHS),
      sourceCommit: sourceCommit(), contracts: {}, transactions: [],
    };
  } else {
    if (!sameAddress(checkpoint.usageAccounting, expected.usageAccounting)
      || !sameAddress(checkpoint.pointsPolicyRegistry, expected.pointsPolicyRegistry)) {
      throw new Error('M005 checkpoint baseline mismatch');
    }
    if (process.env.STAKE_BACKED_POINTS_PER_ANTS !== undefined
      && parsePointsPerAnts(process.env.STAKE_BACKED_POINTS_PER_ANTS) !== checkpoint.pointsPerAnts) {
      throw new Error('M005 pointsPerAnts differs from the original deployment; change it on the policy instead');
    }
    if (process.env.STAKE_BACKED_BUYER_BPS_ABOVE_CAP !== undefined
      && parseBuyerBpsAboveCap(process.env.STAKE_BACKED_BUYER_BPS_ABOVE_CAP) !== checkpoint.buyerBpsAboveCap) {
      throw new Error('M005 buyerBpsAboveCap differs from the original deployment; change it on the policy instead');
    }
    if (process.env.STAKE_BACKED_COMMITMENT_EPOCHS !== undefined
      && parseCommitmentEpochs(process.env.STAKE_BACKED_COMMITMENT_EPOCHS) !== checkpoint.commitmentEpochs) {
      throw new Error('M005 commitmentEpochs differs from the original deployment; change it on the policy instead');
    }
    checkpoint = await collectReceipts(context, checkpoint);
  }
  if (process.env.STAKE_BACKED_OWNER !== undefined && !sameAddress(stakeBackedOwner(), checkpoint.owner)) {
    throw new Error('M005 STAKE_BACKED_OWNER differs from the original deployment');
  }
  return checkpoint;
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M005 wrong RPC chain');
  if (!hasCode(rpcUrl, expected.usageAccounting) || !hasCode(rpcUrl, expected.pointsPolicyRegistry)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'pointsPolicy()(address)'), expected.pointsPolicyRegistry)) {
    throw new Error('M005 usage accounting or points policy registry mismatch');
  }
  const checkpoint = await resolveCheckpoint(context);
  const recorded = await historyRecordExists(context, RELEASE);
  const deployed = hasCode(rpcUrl, checkpoint.policyAddress);
  if (!deployed) {
    if (checkpoint.contracts[KEY]
      || numberValue(cast(rpcUrl, ['nonce', checkpoint.owner, '--block', 'pending'])) !== checkpoint.deploymentNonce) {
      throw new Error('M005 deployment is missing or its nonce is in use; reconcile the original broadcast');
    }
    return { state: classifyM005({ deployed }), deployment: { checkpoint } };
  }
  // Once recorded, the owner may have handed the policy to the Safe, so ownership is checked only
  // before then; the code and usage accounting are always checked.
  await checkDeployed({
    id: 'M005', rpcUrl, artifacts: await buildArtifactIndex(), key: KEY, address: checkpoint.policyAddress,
    owner: recorded ? null : checkpoint.owner, wiring: { 'usageAccounting()(address)': checkpoint.usageAccounting },
  });
  if (recorded) return { state: classifyM005({ deployed, recorded }), deployment: { checkpoint } };
  if (!checkpoint.contracts[KEY]) throw new Error(`M005 restore confirmed ${KEY} deployment receipts before continuing`);
  // Registering the policy in the points policy registry is a manual step outside M005.
  return {
    state: classifyM005({ deployed, recorded, settingsApplied: settingsApplied(rpcUrl, checkpoint) }),
    deployment: { checkpoint },
  };
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, ...configuration } = checkpoint;
  const verificationConfiguration = { ...context.canonical.verificationConfiguration, stakeBackedUsage: configuration };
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
  if (!checkpoint.contracts[KEY]?.transactionHash) throw new Error('M005 confirmed creation receipt required');
  const { record, current } = activationRecords(context, checkpoint);
  if (recordErrors(record).length) throw new Error(recordErrors(record).join('\n'));
  if (await historyRecordExists(context, RELEASE)) {
    const recorded = await readJson(historyFile(context, RELEASE));
    if (!sameAddress(recorded.contracts[KEY]?.address, checkpoint.policyAddress)) throw new Error('M005 history address mismatch');
  }
  await writeActivationRecords(context, record, current);
  await clearPlan(context, RELEASE);
  return true;
}

const deployPhase = {
  id: 'deploy',
  guard: (observation) => observation.state === 'ready',
  signers: () => ['stakeBackedOwner'],
  plan: (context, observation) => {
    const checkpoint = observation.deployment.checkpoint;
    return {
      release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
      pointerChanges: {
        [`current.contracts.${KEY}`]: {
          before: context.canonical.contracts[KEY]?.address ?? 'not deployed', after: checkpoint.policyAddress,
        },
        [`${KEY}.pointsPerAnts`]: { before: '0', after: String(checkpoint.pointsPerAnts) },
        [`${KEY}.buyerBpsAboveCap`]: { before: '0', after: String(checkpoint.buyerBpsAboveCap) },
        [`${KEY}.commitmentEpochs`]: { before: '10', after: String(checkpoint.commitmentEpochs) },
        'pointsPolicyRegistry.policies': { before: 'unchanged', after: 'unchanged (append the policy last, manually)' },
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
      if (after.state !== 'active') throw new Error('M005 deployment did not complete');
      await finalize(context, after, mode);
    }
  },
};

export const migration = {
  id: 'M005',
  checkpointName: 'm005-stake-backed-usage',
  networks: ['base-sepolia', 'base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network) || (options.mode === 'fork-test' && options.network !== 'base-mainnet')) {
      throw new Error('M005 supports Base Sepolia/mainnet dry-run/broadcast and Base mainnet fork-test');
    }
  },
  validateBaseline,
  expectedState: (canonical) => ({
    usageAccounting: canonical.contracts.usageAccounting.address,
    pointsPolicyRegistry: canonical.contracts.pointsPolicyRegistry.address,
  }),
  observe,
  printStatus: (observation) => console.log(`M005 state: ${observation.state}`),
  expectedSigner: (_role, _context, observation) => observation.deployment.checkpoint.owner,
  environment(context, observation, signers, extra = {}) {
    const checkpoint = observation.deployment.checkpoint;
    return {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      STAKE_BACKED_USAGE_ACCOUNTING: checkpoint.usageAccounting,
      STAKE_BACKED_POINTS_POLICY_REGISTRY: checkpoint.pointsPolicyRegistry,
      STAKE_BACKED_OWNER: signers.stakeBackedOwner,
      STAKE_BACKED_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      STAKE_BACKED_POINTS_PER_ANTS: String(checkpoint.pointsPerAnts),
      STAKE_BACKED_BUYER_BPS_ABOVE_CAP: String(checkpoint.buyerBpsAboveCap),
      STAKE_BACKED_COMMITMENT_EPOCHS: String(checkpoint.commitmentEpochs),
      ...(context.forkTest ? { FOUNDRY_BROADCAST: path.join(context.receiptDirectory, 'broadcast') } : {}),
    };
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.STAKE_BACKED_OWNER, observation.deployment.checkpoint.owner)) {
      throw new Error('M005 wrong stakeBackedOwner signer');
    }
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M005 already active; no transactions required.',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    prerequisites: ['M001'],
    async run({ runMigration: drive }) {
      // Anvil account 1: a deployer that owns neither the protocol registry nor the points registry.
      const owner = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const overrides = { signers: { stakeBackedOwner: `unlocked:${owner}` } };
      const rehearsalEnv = {
        STAKE_BACKED_OWNER: owner, STAKE_BACKED_POINTS_PER_ANTS: '45000', STAKE_BACKED_BUYER_BPS_ABOVE_CAP: '1000',
        STAKE_BACKED_COMMITMENT_EPOCHS: '10',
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
        throw new Error('M005 rehearsal must deploy once and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
