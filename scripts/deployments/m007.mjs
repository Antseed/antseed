import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { call, cast, chainId, firstValue, hasCode, numberValue, sameAddress } from './runtime/chain.mjs';
import { sourceCommit } from './runtime/exec.mjs';
import { assertDotEnvMatches, requireEnvironment } from './runtime/env.mjs';
import { fileExists, readJson } from './runtime/fsx.mjs';
import { CONTRACTS_ROOT } from './runtime/paths.mjs';
import { buildForgeContracts, collectDeploymentReceipts, receiptPath, runForgeScript } from './runtime/foundry.mjs';
import { buildArtifactIndex, checkDeployed, findArtifact } from './runtime/bytecode.mjs';
import {
  applyContractAliases, buildReleaseRecord, historyFile, historyRecordExists, readCheckpoint,
  writeActivationRecords, writeCheckpoint,
} from './runtime/ledger.mjs';
import { runMigration } from './runtime/runner.mjs';
import { clearPlan, readPlan } from './runtime/plan.mjs';
import { verificationOwner } from './m003.mjs';

/**
 * M007: the whole V2 verification system (auditor registry, verification registry, V2 rewards, and the KBF, TEE
 * and billing modules with the epoch boundaries), deployed from `VERIFICATION_OWNER` at nonces N..N+6 and wired by
 * their owner in the same broadcast.
 *
 * The checkpoint pins N, the owner, the baseline, the block hash store and any requested optional
 * wiring (KBF's slot guardrails included) at the first run, so a resumed run always passes the ORIGINAL N and
 * wiring settings to the script.
 */
export const RELEASE = '007-verification-modules';
export const POLICY_NOTE = 'M007 deploys the V2 verification contracts and wires what their owner can wire alone: KBF, TEE and '
  + 'billing in module slots 0, 1 and 2, KBF and billing as rewards audits, and the rewards start epoch. It does not give the V2 '
  + 'rewards a gate minter or cut the points policy over; the emissions gate and points policy registry owners do that separately '
  + '(README), so V2 verdicts change no points and mint nothing until then.';
export const V2_MINTER_ID = '0x373d23c5b7a37410ff35ec25d36776856cd9727a36f09154aec6d06617d23546';
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TARGET = 'script/migrations/M007VerificationModules/DeployVerificationModules.s.sol:M007DeployVerificationModules';
const REWARDS_OFF = (1n << 64n) - 1n;
const MAX_UINT32 = 0xffff_ffff;
const MIN_CLAIM_DELAY_EPOCHS = 0;
const MAX_CLAIM_DELAY_EPOCHS = 8;
const MAX_BPS = 10_000;
const BASE_MAINNET = 8453;
const parseUintEnv = (name, max) => (env) => {
  const value = env[name]?.trim();
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new Error(`${name} must be an integer from 0 to ${max}`);
  }
  return parsed;
};
const parseBoolEnv = (name) => (env) => {
  const value = env[name]?.trim();
  if (value === undefined || value === '') return undefined;
  if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
  return value === 'true';
};
const parseStartEpochEnv = (env) => {
  const raw = env.V2_REWARDS_START_EPOCH?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw) || BigInt(raw) >= REWARDS_OFF || !Number.isSafeInteger(Number(raw))) {
    throw new Error('V2_REWARDS_START_EPOCH must be a non-negative integer below 2^64 - 1');
  }
  return Number(raw);
};
const parseClaimDelayEnv = (env) => {
  const raw = env.VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS must be an integer from ${MIN_CLAIM_DELAY_EPOCHS} to ${MAX_CLAIM_DELAY_EPOCHS}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_CLAIM_DELAY_EPOCHS || parsed > MAX_CLAIM_DELAY_EPOCHS) {
    throw new Error(`VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS must be an integer from ${MIN_CLAIM_DELAY_EPOCHS} to ${MAX_CLAIM_DELAY_EPOCHS}`);
  }
  return parsed;
};
const parseAuditorsEnv = (env) => {
  const raw = env.V2_AUDITORS?.trim();
  if (raw === undefined || raw === '') return undefined;
  const auditors = raw.split(',').map((entry) => entry.trim());
  if (auditors.some((entry) => !ADDRESS.test(entry) || sameAddress(entry, ZERO))) {
    throw new Error('V2_AUDITORS must be a comma-separated list of nonzero addresses');
  }
  return auditors;
};

function sameAddressList(left, right) {
  return left.length === right.length && left.every((address, index) => sameAddress(address, right[index]));
}

/** Single descriptor table for optional M007 owner wiring: parsing, defaults, resume checks, and env binding. */
const OPTIONAL_WIRING = [
  { env: 'KBF_SLOT_ENABLED', field: 'kbfSlotEnabled', parse: parseBoolEnv('KBF_SLOT_ENABLED') },
  { env: 'KBF_SLOT_MIN_SELLER_CAP_BPS', field: 'kbfSlotMinSellerCapBps', parse: parseUintEnv('KBF_SLOT_MIN_SELLER_CAP_BPS', MAX_BPS) },
  { env: 'KBF_SLOT_MIN_BUYER_CAP_BPS', field: 'kbfSlotMinBuyerCapBps', parse: parseUintEnv('KBF_SLOT_MIN_BUYER_CAP_BPS', MAX_BPS) },
  { env: 'KBF_SLOT_MAX_SELLER_BONUS_BPS', field: 'kbfSlotMaxSellerBonusBps', parse: parseUintEnv('KBF_SLOT_MAX_SELLER_BONUS_BPS', MAX_BPS) },
  { env: 'KBF_SLOT_MAX_BUYER_BONUS_BPS', field: 'kbfSlotMaxBuyerBonusBps', parse: parseUintEnv('KBF_SLOT_MAX_BUYER_BONUS_BPS', MAX_BPS) },
  { env: 'KBF_SLOT_CAN_REVOKE_BONUSES', field: 'kbfSlotCanRevokeBonuses', parse: parseBoolEnv('KBF_SLOT_CAN_REVOKE_BONUSES') },
  { env: 'V2_REWARDS_START_EPOCH', field: 'rewardsStartEpoch', parse: parseStartEpochEnv },
  { env: 'VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS', field: 'rewardsClaimDelayEpochs', parse: parseClaimDelayEnv },
  {
    env: 'V2_AUDITORS', field: 'auditors', parse: parseAuditorsEnv, fallback: () => [],
    format: (auditors) => (auditors.length ? auditors.join(',') : null), equal: sameAddressList,
  },
  { env: 'V2_AUDITOR_ROLE_MASK', field: 'auditorRoleMask', parse: parseUintEnv('V2_AUDITOR_ROLE_MASK', MAX_UINT32) },
];

/** Every setting the deploy script reads with a default (`vm.envOr`). */
export const OPTIONAL_ENV = [
  ...OPTIONAL_WIRING.map(({ env }) => env), 'V2_EXPECTED_REWARDS_START_EPOCH',
  'EPOCH_BOUNDARIES_BLOCKHASH_STORE', 'EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE',
];

/** Solidity contract name → ledger key, in deployment (nonce) order. */
const CONTRACT_NAMES = {
  AntseedAuditorRegistry: 'auditorRegistry',
  AntseedVerificationRegistry: 'verificationRegistry',
  AntseedVerificationRewards: 'verificationRewards',
  AntseedKbfAuditsV2: 'kbfAuditsV2',
  AntseedTeeAttestationAudits: 'teeAttestationAudits',
  AntseedEpochBoundaries: 'epochBoundaries',
  AntseedBillingAudits: 'billingAudits',
};
/** Ledger key → checkpoint address field, in deployment (nonce) order. */
export const DEPLOYMENTS = Object.values(CONTRACT_NAMES).map((key) => [key, `${key}Address`]);
/** Each module's checkpoint address field and its slot in the verification registry. */
const MODULE_SLOTS = [['kbfAuditsV2Address', 0], ['teeAttestationAuditsAddress', 1], ['billingAuditsAddress', 2]];
/** The epoch boundaries have no owner. */
const OWNERLESS = ['epochBoundaries'];
const IMMUTABLE_BASELINE = ['registry', 'identityRegistry', 'usageAccounting', 'emissionsGate'];
const MUTABLE_BASELINE = ['sellerPools', 'pointsPolicyRegistry'];
const BASELINE = [...IMMUTABLE_BASELINE, ...MUTABLE_BASELINE];

function receiptFile(context, simulated = false) {
  return receiptPath(context, 'DeployVerificationModules.s.sol', simulated);
}

/**
 * Optional owner wiring requested at the first run. Only the settings explicitly provided in `env`
 * are included in the returned object so checkpoints without optional wiring stay compact.
 */
export function parseOptionalWiring(env = process.env) {
  const result = {};
  for (const descriptor of OPTIONAL_WIRING) {
    const value = descriptor.parse(env);
    if (value !== undefined) result[descriptor.field] = value;
  }
  return result;
}

function optionalWiringOf(checkpoint) {
  return Object.fromEntries(OPTIONAL_WIRING.map((descriptor) => [
    descriptor.field,
    checkpoint[descriptor.field] ?? (descriptor.fallback ? descriptor.fallback() : null),
  ]));
}

function allowsNoBlockhashStore(env) {
  return parseBoolEnv('EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE')(env) === true;
}

/**
 * The epoch boundaries' block hash store, fixed at the first run: `EPOCH_BOUNDARIES_BLOCKHASH_STORE`;
 * else the zero address when `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true`; else the store M001's
 * wash-trading registry reads (the Chainlink store on Base). Base mainnet refuses zero, asked for or not,
 * unless `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true`.
 */
export function resolveBlockhashStore(context, env = process.env, read = call) {
  const allowNone = allowsNoBlockhashStore(env);
  const explicit = env.EPOCH_BOUNDARIES_BLOCKHASH_STORE?.trim();
  if (explicit && !ADDRESS.test(explicit)) throw new Error('EPOCH_BOUNDARIES_BLOCKHASH_STORE must be an address');
  let store = explicit;
  if (!store && !allowNone) {
    const washTrading = context.canonical.contracts?.washTradingRegistry?.address;
    store = washTrading ? read(context.rpcUrl, washTrading, 'blockhashStore()(address)') : ZERO;
  }
  if (ADDRESS.test(store ?? '') && !sameAddress(store, ZERO)) return store;
  if (context.canonical.chainId === BASE_MAINNET && !allowNone) {
    throw new Error('M007 needs EPOCH_BOUNDARIES_BLOCKHASH_STORE on Base mainnet (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)');
  }
  return ZERO;
}

/** Refuses block hash store settings that differ from what the first run pinned; unset ones are never compared. */
function assertSameBlockhashStore(checkpoint, env = process.env) {
  const store = env.EPOCH_BOUNDARIES_BLOCKHASH_STORE?.trim();
  if (store && !sameAddress(store, checkpoint.blockhashStore)) throw new Error('M007 block hash store differs from the original deployment');
  if (env.EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE?.trim()
    && allowsNoBlockhashStore(env) !== (checkpoint.allowNoBlockhashStore === true)) {
    throw new Error('M007 EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE differs from the original deployment');
  }
}

export function validateBaseline(canonical) {
  for (const name of BASELINE) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) throw new Error(`M007 missing ${name}`);
  }
}

/** Every constructor argument, in Solidity order, from the checkpoint or record configuration. */
export function expectedConstructorArguments(config) {
  return {
    auditorRegistry: [config.emissionsGate, config.owner],
    verificationRegistry: [config.emissionsGate, config.usageAccounting, config.owner],
    verificationRewards: [config.emissionsGate, V2_MINTER_ID, config.owner],
    kbfAuditsV2: [
      config.auditorRegistryAddress, config.verificationRewardsAddress,
      config.sellerPools, config.identityRegistry, config.owner,
    ],
    teeAttestationAudits: [config.auditorRegistryAddress, config.identityRegistry, config.owner],
    epochBoundaries: [config.emissionsGate, config.blockhashStore],
    billingAudits: [
      config.auditorRegistryAddress, config.verificationRewardsAddress,
      config.sellerPools, config.identityRegistry, config.owner,
    ],
  };
}

function constructorMatches(contract, expected) {
  const actual = contract.constructorArguments ?? [];
  return actual.length === expected.length && expected.every((value, index) => sameValue(actual[index], value));
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.verificationV2;
  const contracts = record.contracts ?? {};
  if (!config || DEPLOYMENTS.some(([key]) => !contracts[key])) return ['M007 requires the V2 verification contracts and configuration'];
  const errors = [];
  for (const key of [...BASELINE, 'owner', ...DEPLOYMENTS.map(([, field]) => field)]) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M007 invalid ${key}`);
  }
  if (!ADDRESS.test(config.blockhashStore ?? '')) errors.push('M007 invalid blockhashStore');
  if (record.chainId === BASE_MAINNET && sameAddress(config.blockhashStore, ZERO) && config.allowNoBlockhashStore !== true) {
    errors.push('M007 Base mainnet needs a block hash store');
  }
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M007 invalid nonce');
  const expectedArguments = expectedConstructorArguments(config);
  for (const [key, field] of DEPLOYMENTS) {
    if (!sameAddress(contracts[key].address, config[field])) errors.push(`M007 ${key} address mismatch`);
    if (OWNERLESS.includes(key) ? contracts[key].owner !== null : !sameAddress(contracts[key].owner, config.owner)) {
      errors.push(`M007 ${key} owner mismatch`);
    }
    if (!constructorMatches(contracts[key], expectedArguments[key])) errors.push(`M007 ${key} constructor mismatch`);
  }
  return errors;
}

function collectReceipts(context, checkpoint) {
  return collectDeploymentReceipts({
    context, checkpoint, receiptFile: receiptFile(context), contractNames: CONTRACT_NAMES, deployments: DEPLOYMENTS,
    ownerless: OWNERLESS, label: 'M007',
  });
}

/** The CREATE addresses from `owner`, from nonce N on. */
function predictAddresses(rpcUrl, owner, deploymentNonce) {
  return Object.fromEntries(DEPLOYMENTS.map(([, field], offset) => {
    const address = cast(rpcUrl, ['compute-address', owner, '--nonce', String(deploymentNonce + offset)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (!address) throw new Error('M007 could not compute deployment address');
    return [field, address];
  }));
}

/**
 * What each deployed contract must read back: its constructor wiring, owner and no pending owner. Once
 * `recorded`, only what can never change: the owner may since have handed the contracts over or moved a
 * module to another auditor registry.
 */
export function wiringReads(checkpoint, { recorded = false } = {}) {
  const owned = recorded ? {} : { 'owner()(address)': checkpoint.owner, 'pendingOwner()(address)': ZERO };
  const gate = { 'emissionsGate()(address)': checkpoint.emissionsGate };
  const pools = { 'sellerPools()(address)': checkpoint.sellerPools };
  const auditors = recorded ? {} : { 'auditorRegistry()(address)': checkpoint.auditorRegistryAddress };
  const identity = { 'identityRegistry()(address)': checkpoint.identityRegistry };
  const rewarded = {
    ...gate, ...auditors, ...(recorded ? {} : pools),
    'rewards()(address)': checkpoint.verificationRewardsAddress, ...identity, ...owned,
  };
  return {
    auditorRegistry: { ...gate, ...owned },
    verificationRegistry: {
      ...gate, 'usageAccounting()(address)': checkpoint.usageAccounting,
      ...(recorded ? {} : pools), ...owned,
    },
    verificationRewards: { ...gate, 'minterId()(bytes32)': V2_MINTER_ID, ...owned },
    kbfAuditsV2: rewarded,
    teeAttestationAudits: { ...gate, ...auditors, ...identity, ...owned },
    epochBoundaries: { ...gate, 'blockhashStore()(address)': checkpoint.blockhashStore },
    billingAudits: rewarded,
  };
}

function sameValue(actual, expected) {
  return ADDRESS.test(String(expected)) ? sameAddress(actual, expected) : String(actual).toLowerCase() === String(expected).toLowerCase();
}

/**
 * KBF, TEE and billing hold slots 0, 1 and 2, the rewards have a start epoch, and any optional wiring requested at the first run
 * (timing, bootstrap auditors) has been applied. Rewards must have started whether or not an epoch was
 * asked for: a V2 minter share without started rewards would leave epochs whose budget nobody can earn.
 * The script allows KBF and billing on the rewards before it sets the start epoch, so a start epoch means
 * both were allowed. Every check preserves deliberate non-default owner changes: any start epoch, a stopped audit,
 * a non-default claim delay, or any auditor role (or `revocationNonce() > 0`) counts as wired, while a
 * setting still at its contract default keeps the deployment `'ready'` so an interrupted broadcast
 * resumes instead of activating early. Only asked until the release is recorded in history (`observe`).
 */
export function wired(rpcUrl, checkpoint, read = call) {
  const registry = checkpoint.verificationRegistryAddress;
  const rewards = checkpoint.verificationRewardsAddress;
  if (MODULE_SLOTS.some(([field, slot]) => (
    numberValue(read(rpcUrl, registry, 'moduleSlotPlusOne(address)(uint8)', [checkpoint[field]])) !== slot + 1
  ))) return false;
  if (BigInt(firstValue(read(rpcUrl, rewards, 'rewardsStartEpoch()(uint64)').trim())) === REWARDS_OFF) return false;

  const optional = optionalWiringOf(checkpoint);
  if (optional.rewardsClaimDelayEpochs !== null && optional.rewardsClaimDelayEpochs !== MIN_CLAIM_DELAY_EPOCHS
    && numberValue(read(rpcUrl, rewards, 'claimDelayEpochs()(uint8)')) === MIN_CLAIM_DELAY_EPOCHS) {
    return false;
  }
  if (optional.auditors.length > 0) {
    const auditorRegistry = checkpoint.auditorRegistryAddress;
    const revocationNonce = BigInt(firstValue(read(rpcUrl, auditorRegistry, 'revocationNonce()(uint256)').trim()));
    if (revocationNonce === 0n && optional.auditors.some((auditor) => (
      numberValue(read(rpcUrl, auditorRegistry, 'roles(address)(uint32)', [auditor])) === 0
    ))) {
      return false;
    }
  }
  return true;
}

/**
 * Reads and validates the durable history record for this deployment, returning it when present, or null
 * when not yet recorded. A record is written only once the bootstrap wiring is complete, so from then on
 * the owner may change any of it. Throws when the record is invalid or names other contracts.
 */
async function readRecordedHistory(context, checkpoint) {
  if (!(await historyRecordExists(context, RELEASE))) return null;
  const record = await readJson(historyFile(context, RELEASE));
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  if (DEPLOYMENTS.some(([key, field]) => !sameAddress(record.contracts[key].address, checkpoint[field]))) {
    throw new Error('M007 history address mismatch');
  }
  return record;
}

function checkpointFromHistory(record) {
  return {
    ...record.verificationConfiguration.verificationV2,
    sourceCommit: record.sourceCommit,
    contracts: record.contracts,
    transactions: record.transactions,
  };
}

/** Effective rewards start epoch that Deploy.s.sol will write (or keep) for `checkpoint` at current chain state. */
export function computeEffectiveRewardsStartEpoch(rpcUrl, checkpoint, rewardsDeployed, read = call) {
  if (rewardsDeployed) {
    const current = BigInt(firstValue(read(rpcUrl, checkpoint.verificationRewardsAddress, 'rewardsStartEpoch()(uint64)').trim()));
    if (current !== REWARDS_OFF) return Number(current);
  }
  const epoch = BigInt(firstValue(read(rpcUrl, checkpoint.emissionsGate, 'currentEpoch()(uint256)').trim()));
  const firstEpoch = rewardsDeployed
    ? BigInt(firstValue(read(rpcUrl, checkpoint.verificationRewardsAddress, 'firstEpoch()(uint64)').trim()))
    : epoch + 1n;
  let startEpoch = epoch < firstEpoch ? firstEpoch : epoch;
  if (checkpoint.rewardsStartEpoch !== undefined && BigInt(checkpoint.rewardsStartEpoch) > startEpoch) {
    startEpoch = BigInt(checkpoint.rewardsStartEpoch);
  }
  return Number(startEpoch);
}

/** Normalized deployment inputs captured in the dry-run plan and verified before broadcast. */
export function deploymentInputsOf(checkpoint, effectiveRewardsStartEpoch = undefined) {
  return {
    owner: checkpoint.owner,
    deploymentNonce: checkpoint.deploymentNonce,
    ...Object.fromEntries(BASELINE.map((key) => [key, checkpoint[key]])),
    ...Object.fromEntries(DEPLOYMENTS.map(([, field]) => [field, checkpoint[field]])),
    blockhashStore: checkpoint.blockhashStore,
    optionalWiring: optionalWiringOf(checkpoint),
    ...(effectiveRewardsStartEpoch !== undefined ? { effectiveRewardsStartEpoch } : {}),
  };
}

function sameOptionalWiring(left, right) {
  return OPTIONAL_WIRING.every(({ field, equal }) => (
    equal ? equal(left?.[field], right?.[field]) : (left?.[field] ?? undefined) === (right?.[field] ?? undefined)
  ));
}

function firstInputDrift(planned, current) {
  if (!sameAddress(planned.owner, current.owner)) return 'owner';
  if (planned.deploymentNonce !== current.deploymentNonce) return 'deploymentNonce';
  for (const key of [...BASELINE, ...DEPLOYMENTS.map(([, field]) => field), 'blockhashStore']) {
    if (!sameAddress(planned[key], current[key])) return key;
  }
  if (!sameOptionalWiring(planned.optionalWiring, current.optionalWiring)) return 'optionalWiring';
  if (planned.effectiveRewardsStartEpoch !== current.effectiveRewardsStartEpoch) return 'effectiveRewardsStartEpoch';
  return null;
}

async function computeArtifactHashes(existingIndex = null) {
  const index = existingIndex ?? await buildArtifactIndex();
  const hashes = {};
  for (const [key] of DEPLOYMENTS) {
    const found = await findArtifact(index, key);
    if (!found) throw new Error(`M007 missing ${key} artifact; run forge build`);
    const object = found.artifact?.deployedBytecode?.object ?? '';
    const creation = found.artifact?.bytecode?.object ?? '';
    hashes[key] = createHash('sha256').update(`${creation}:${object}`).digest('hex');
  }
  return hashes;
}

/** A refused resume leaves its own build in `out`, and every later run stops on that until `out` is rebuilt. */
const REBUILD_HINT = 'restore the Foundry version and settings of the first broadcast, then rebuild out/ from the repo root before you retry: '
  + '(cd packages/contracts && FOUNDRY_OUT=out forge build --via-ir)';

async function assertPinnedArtifacts(checkpoint, existingIndex = null) {
  if (!checkpoint.artifactHashes) return;
  const current = await computeArtifactHashes(existingIndex);
  for (const [key] of DEPLOYMENTS) {
    if (checkpoint.artifactHashes[key] && checkpoint.artifactHashes[key] !== current[key]) {
      throw new Error(
        `M007 local artifact for ${key} changed since checkpoint was created at ${checkpoint.sourceCommit}; `
        + `check out ${checkpoint.sourceCommit}, ${REBUILD_HINT}`,
      );
    }
  }
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M007 wrong RPC chain');
  if (!hasCode(rpcUrl, expected.registry) || !hasCode(rpcUrl, expected.identityRegistry)
    || !sameAddress(call(rpcUrl, expected.registry, 'identityRegistry()(address)'), expected.identityRegistry)) {
    throw new Error('M007 registry or identity registry mismatch');
  }
  if (!hasCode(rpcUrl, expected.usageAccounting)
    || !sameAddress(call(rpcUrl, expected.registry, 'emissions()(address)'), expected.usageAccounting)) {
    throw new Error('M007 usage accounting or points policy registry mismatch');
  }
  if (!hasCode(rpcUrl, expected.emissionsGate)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'emissionsGate()(address)'), expected.emissionsGate)) {
    throw new Error('M007 emissions gate mismatch');
  }
  let checkpoint = await readCheckpoint(context, RELEASE, checkpointFromHistory);
  if (checkpoint && DEPLOYMENTS.some(([, field]) => !checkpoint[field])) {
    throw new Error(`M007 checkpoint ${context.checkpointFile} is not a ${RELEASE} checkpoint; move it aside`);
  }
  // Once recorded, bootstrap is over: an audit stopped, rewards turned off, ownership handed over, a registry
  // swapped, or usage accounting moved to a replacement sellerPools / pointsPolicy is the owner's choice, not a resume.
  const historyRecord = checkpoint ? await readRecordedHistory(context, checkpoint) : null;
  const recorded = historyRecord !== null;
  if (historyRecord) {
    // Recover recorded deployments from the immutable history record rather than re-reading live
    // contract owners from old broadcast receipts (which would break after an ownership transfer).
    checkpoint = checkpointFromHistory(historyRecord);
  }
  if (!recorded) {
    if (!hasCode(rpcUrl, expected.sellerPools)) throw new Error('M007 registry or identity registry mismatch');
    if (!hasCode(rpcUrl, expected.pointsPolicyRegistry)
      || !sameAddress(call(rpcUrl, expected.usageAccounting, 'sellerPools()(address)'), expected.sellerPools)
      || !sameAddress(call(rpcUrl, expected.usageAccounting, 'pointsPolicy()(address)'), expected.pointsPolicyRegistry)) {
      throw new Error('M007 usage accounting or points policy registry mismatch');
    }
  }
  if (!checkpoint) {
    if (DEPLOYMENTS.some(([key]) => canonical.contracts[key])) throw new Error('M007 verification V2 exists without its history record');
    const file = receiptFile(context);
    if (await fileExists(file)) {
      const broadcast = await readJson(file);
      if (broadcast.transactions?.some((transaction) => Object.hasOwn(CONTRACT_NAMES, transaction.contractName))) {
        throw new Error('M007 prior broadcast exists; restore its checkpoint or history before continuing');
      }
    }
    const owner = verificationOwner();
    // N is fixed here, once: every later run resumes from this checkpoint with the same N.
    const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', owner, '--block', 'pending']));
    // No artifact hashes yet: a fresh checkout has no build. The dry run and the broadcast add those of their own.
    checkpoint = {
      ...expected, owner, deploymentNonce, ...predictAddresses(rpcUrl, owner, deploymentNonce),
      blockhashStore: resolveBlockhashStore(context),
      ...(allowsNoBlockhashStore(process.env) ? { allowNoBlockhashStore: true } : {}),
      ...parseOptionalWiring(),
      sourceCommit: sourceCommit(), contracts: {}, transactions: [],
    };
  } else {
    const checkedBaseline = recorded ? IMMUTABLE_BASELINE : BASELINE;
    if (checkedBaseline.some((key) => !sameAddress(checkpoint[key], expected[key]))) throw new Error('M007 checkpoint baseline mismatch');
    const providedOptional = OPTIONAL_WIRING.filter(({ env }) => process.env[env]?.trim());
    if (providedOptional.length) {
      const asked = optionalWiringOf(parseOptionalWiring());
      const recordedOptional = optionalWiringOf(checkpoint);
      const differs = providedOptional.some(({ field, equal }) => (
        equal ? !equal(asked[field], recordedOptional[field]) : asked[field] !== recordedOptional[field]
      ));
      if (differs) {
        throw new Error('M007 optional wiring differs from the original deployment; change it on the contracts instead');
      }
    }
    assertSameBlockhashStore(checkpoint);
    if (!recorded) checkpoint = await collectReceipts(context, checkpoint);
  }
  if (!recorded && process.env.VERIFICATION_OWNER !== undefined && !sameAddress(verificationOwner(), checkpoint.owner)) {
    throw new Error('M007 VERIFICATION_OWNER differs from the original deployment');
  }
  // Contracts deploy in nonce order, so the deployed ones are a prefix; the rest must still be sendable at their nonces.
  const deployed = DEPLOYMENTS.map(([, field]) => hasCode(rpcUrl, checkpoint[field]));
  const count = deployed.filter(Boolean).length;
  if (deployed.some((present, index) => present !== index < count)
    || DEPLOYMENTS.slice(count).some(([key]) => checkpoint.contracts[key])
    || (count < DEPLOYMENTS.length
      && numberValue(cast(rpcUrl, ['nonce', checkpoint.owner, '--block', 'pending'])) !== checkpoint.deploymentNonce + count)) {
    throw new Error('M007 deployment is missing or its nonce is in use; reconcile the original broadcast');
  }
  const reads = wiringReads(checkpoint, { recorded });
  // One artifact index per observation, built when verifying deployed contracts or pinned artifact hashes.
  const artifacts = (count > 0 || (!recorded && checkpoint.artifactHashes)) ? await buildArtifactIndex() : null;
  for (const [key, field] of DEPLOYMENTS.slice(0, count)) {
    await checkDeployed({ id: 'M007', rpcUrl, artifacts, key, address: checkpoint[field], owner: null, wiring: reads[key] });
  }
  if (!recorded && count > 0 && count < DEPLOYMENTS.length) {
    const currentCommit = sourceCommit();
    if (checkpoint.sourceCommit && currentCommit !== checkpoint.sourceCommit) {
      throw new Error(
        `M007 resume sourceCommit mismatch: checkpoint was created at ${checkpoint.sourceCommit}, `
        + `current commit is ${currentCommit}; check out ${checkpoint.sourceCommit} to finish the interrupted deployment`,
      );
    }
  }
  if (!recorded && count < DEPLOYMENTS.length) {
    await assertPinnedArtifacts(checkpoint, artifacts);
  }
  for (const [key] of DEPLOYMENTS.slice(0, count)) {
    if (!checkpoint.contracts[key]) throw new Error(`M007 restore confirmed ${key} deployment receipts before continuing`);
  }
  const active = count === DEPLOYMENTS.length && (recorded || wired(rpcUrl, checkpoint));
  const state = active ? 'active' : 'ready';
  const effectiveRewardsStartEpoch = !recorded && !active
    ? computeEffectiveRewardsStartEpoch(rpcUrl, checkpoint, count > 2)
    : undefined;
  // The gate minter and the points policy cutover are manual steps outside M007 (README).
  return {
    state,
    deployment: {
      checkpoint,
      ...(effectiveRewardsStartEpoch !== undefined ? { effectiveRewardsStartEpoch } : {}),
    },
  };
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, artifactHashes: _artifactHashes, ...configuration } = checkpoint;
  const verificationConfiguration = { ...context.canonical.verificationConfiguration, verificationV2: configuration };
  const record = buildReleaseRecord(context, {
    release: RELEASE, status: 'active', sourceCommit: commit, contracts, transactions, verificationConfiguration, notes: POLICY_NOTE,
  });
  const current = applyContractAliases(structuredClone(context.canonical), contracts, {});
  Object.assign(current, { release: RELEASE, status: 'active', sourceCommit: commit, transactions, verificationConfiguration, notes: POLICY_NOTE });
  return { record, current };
}

async function finalize(context, observation, mode) {
  if (mode !== 'broadcast' || observation.state !== 'active') return false;
  const checkpoint = observation.deployment.checkpoint;
  const historyRecord = await readRecordedHistory(context, checkpoint);
  if (historyRecord
    && sameAddress(context.canonical.contracts.auditorRegistry?.address, checkpoint.auditorRegistryAddress)) {
    await clearPlan(context, RELEASE);
    return false;
  }
  const sourceCheckpoint = historyRecord ? checkpointFromHistory(historyRecord) : checkpoint;
  if (DEPLOYMENTS.some(([key]) => !sourceCheckpoint.contracts[key]?.transactionHash)) {
    throw new Error('M007 confirmed creation receipts required');
  }
  const { record, current } = activationRecords(context, sourceCheckpoint);
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  await writeActivationRecords(context, historyRecord ?? record, current);
  await clearPlan(context, RELEASE);
  return true;
}

const deployPhase = {
  id: 'deploy',
  guard: (observation) => observation.state === 'ready',
  signers: () => ['verificationOwner'],
  async preflight(context, observation, mode) {
    if (mode !== 'broadcast' || context.forkTest) return;
    const checkpoint = observation.deployment.checkpoint;
    const hasCheckpoint = await fileExists(context.checkpointFile);
    const currentCommit = sourceCommit();
    if (hasCheckpoint) {
      if (checkpoint.sourceCommit && currentCommit !== checkpoint.sourceCommit) {
        throw new Error(
          `M007 resume sourceCommit mismatch: checkpoint was created at ${checkpoint.sourceCommit}, `
          + `current commit is ${currentCommit}; check out ${checkpoint.sourceCommit} to finish the interrupted deployment`,
        );
      }
      await assertPinnedArtifacts(checkpoint);
    }
    const reviewedPlan = await readPlan(context, RELEASE);
    if (!hasCheckpoint && !reviewedPlan?.inputs) {
      throw new Error('M007 requires a reviewed --dry-run plan before broadcasting; run with --dry-run first');
    }
    if (reviewedPlan?.inputs) {
      const drift = firstInputDrift(
        reviewedPlan.inputs,
        deploymentInputsOf(checkpoint, observation.deployment.effectiveRewardsStartEpoch),
      );
      if (drift) {
        throw new Error(
          `M007 broadcast settings differ from the reviewed dry-run plan (${drift}); `
          + 're-run --dry-run and review the updated plan before broadcasting',
        );
      }
      if (reviewedPlan.sourceCommit && reviewedPlan.sourceCommit !== currentCommit) {
        throw new Error(
          `M007 broadcast sourceCommit (${currentCommit}) differs from the reviewed dry-run plan (${reviewedPlan.sourceCommit}); `
          + 're-run --dry-run and review before broadcasting',
        );
      }
    }
  },
  plan: (context, observation) => ({
    release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
    inputs: {
      ...deploymentInputsOf(observation.deployment.checkpoint, observation.deployment.effectiveRewardsStartEpoch),
      artifactHashes: observation.deployment.checkpoint.artifactHashes,
    },
    pointerChanges: {
      ...Object.fromEntries(DEPLOYMENTS.map(([key, field]) => [`current.contracts.${key}`, {
        before: context.canonical.contracts[key]?.address ?? 'not deployed',
        after: observation.deployment.checkpoint[field],
      }])),
      'verificationRegistry.slots': { before: 'empty', after: 'KBF in slot 0, TEE in slot 1 (bonus-only), billing in slot 2 (empty slots only)' },
      'verificationRewards.audits': { before: 'none', after: 'KBF and billing allowed and the rewards start epoch set (unset values only)' },
      'auditorRegistry.roles': {
        before: 'none',
        after: optionalWiringOf(observation.deployment.checkpoint).auditors.length
          ? `${observation.deployment.checkpoint.auditorRoleMask ? `role mask ${observation.deployment.checkpoint.auditorRoleMask}` : 'KBF, TEE and billing'} for ${observation.deployment.checkpoint.auditors.join(', ')}`
          : 'none',
      },
      'emissionsGate.minters': { before: 'unchanged', after: 'unchanged (the gate owner adds the V2 minter; README)' },
      'pointsPolicyRegistry.policies': { before: 'unchanged', after: 'unchanged (the registry owner cuts over; README)' },
    },
  }),
  async run(context, mode, environment, observation, wallet) {
    // `out` is the directory the hashes are read from, whatever FOUNDRY_OUT says.
    const env = { ...environment, FOUNDRY_OUT: 'out' };
    await assertDotEnvMatches(OPTIONAL_ENV, env);
    if (mode === 'broadcast') {
      const hasCheckpoint = await fileExists(context.checkpointFile);
      // Every broadcast, a resume too, builds with its own compiler settings and compares that build before it saves or
      // sends anything: files already in `out` say nothing about what `forge script` would compile and send.
      buildForgeContracts({ env, replaceEnv: true });
      const artifactHashes = await computeArtifactHashes();
      const expected = hasCheckpoint ? observation.deployment.checkpoint.artifactHashes
        : context.forkTest ? artifactHashes : (await readPlan(context, RELEASE))?.inputs?.artifactHashes;
      const changed = DEPLOYMENTS.find(([key]) => expected?.[key] !== artifactHashes[key])?.[0];
      if (changed) {
        throw new Error(`M007 ${changed} bytecode differs from ${hasCheckpoint
          ? `the build this deployment started with, and out/ now holds the wrong build; ${REBUILD_HINT}`
          : 'the reviewed dry-run build; re-run --dry-run and review before broadcasting'}`);
      }
      if (!hasCheckpoint) {
        observation.deployment.checkpoint.artifactHashes = artifactHashes;
        await writeCheckpoint(context, observation.deployment.checkpoint);
      }
    }
    const simulation = receiptFile(context, true);
    // Forge reuses the name, so an earlier dry run's file would otherwise pass for this one's.
    if (mode === 'dry-run') await rm(simulation, { force: true });
    try {
      runForgeScript({
        target: TARGET, rpcUrl: context.rpcUrl, broadcast: mode === 'broadcast', verify: !context.forkTest,
        etherscanApiKey: environment.BASESCAN_API_KEY, env, replaceEnv: true, walletArgs: wallet.forgeArgs,
      });
    } finally {
      if (mode === 'broadcast') await collectReceipts(context, observation.deployment.checkpoint);
    }
    if (mode === 'dry-run') {
      if (!(await fileExists(simulation))) throw new Error(`M007 dry run wrote no simulation at ${simulation}; there is no plan to review`);
      // The plan names the build this simulation just compiled, for the broadcast to compare with its own.
      observation.deployment.checkpoint.artifactHashes = await computeArtifactHashes();
    }
    if (mode === 'broadcast') {
      const after = await observe(context);
      if (after.state !== 'active') throw new Error('M007 deployment did not complete');
      await finalize(context, after, mode);
    }
  },
};

export const migration = {
  id: 'M007',
  checkpointName: 'm007-verification-modules',
  networks: ['base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network)) {
      throw new Error('M007 supports base-mainnet only (Base Sepolia does not have the required recognized-usage baseline)');
    }
  },
  validateBaseline,
  expectedState: (canonical) => Object.fromEntries(BASELINE.map((name) => [name, canonical.contracts[name].address])),
  observe,
  printStatus: (observation) => {
    const checkpoint = observation.deployment.checkpoint;
    console.log(`M007 state: ${observation.state}; owner ${checkpoint.owner}, deployment nonce N ${checkpoint.deploymentNonce}`);
  },
  expectedSigner: (_role, _context, observation) => observation.deployment.checkpoint.owner,
  environment(context, observation, signers, extra = {}) {
    const checkpoint = observation.deployment.checkpoint;
    const optional = optionalWiringOf(checkpoint);
    const env = {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      ANTSEED_REGISTRY: checkpoint.registry, EXPECTED_IDENTITY_REGISTRY: checkpoint.identityRegistry,
      SELLER_POOLS: checkpoint.sellerPools, USAGE_ACCOUNTING: checkpoint.usageAccounting,
      POINTS_POLICY_REGISTRY: checkpoint.pointsPolicyRegistry,
      VERIFICATION_OWNER: signers.verificationOwner,
      VERIFICATION_V2_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      EPOCH_BOUNDARIES_BLOCKHASH_STORE: checkpoint.blockhashStore,
      EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: String(checkpoint.allowNoBlockhashStore === true),
      // Where `receiptFile` reads, whatever FOUNDRY_BROADCAST says: receipts written elsewhere would look like none.
      FOUNDRY_BROADCAST: path.join(context.forkTest ? context.receiptDirectory : CONTRACTS_ROOT, 'broadcast'),
    };
    delete env.V2_EXPECTED_REWARDS_START_EPOCH;
    if (observation.deployment?.effectiveRewardsStartEpoch !== undefined) {
      env.V2_EXPECTED_REWARDS_START_EPOCH = String(observation.deployment.effectiveRewardsStartEpoch);
    }
    for (const { env: envName, field, format } of OPTIONAL_WIRING) {
      const formatted = format ? format(optional[field]) : optional[field];
      if (formatted === null || formatted === undefined) delete env[envName];
      else env[envName] = String(formatted);
    }
    return env;
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.VERIFICATION_OWNER, observation.deployment.checkpoint.owner)) throw new Error('M007 wrong verificationOwner signer');
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M007 already active; no transactions required. The gate minter and points policy cutover are manual (README).',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    // Recognized usage (M001) and the V1 modules are live at this block, as the copied ledger records them,
    // so nothing is replayed: M001's own fork predates its deployment and no longer matches that ledger.
    prerequisites: [],
    fork: { rpcEnv: 'BASE_MAINNET_RPC_URL', forkBlockNumber: 62_464_100, chainId: 8453 },
    async run({ runMigration: drive }) {
      // Anvil account 1: a deployer that owns neither the emissions gate nor the points policy registry.
      const owner = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const overrides = { signers: { verificationOwner: `unlocked:${owner}` } };
      const previous = process.env.VERIFICATION_OWNER;
      process.env.VERIFICATION_OWNER = owner;
      let first;
      let second;
      try {
        first = await drive(overrides);
        second = await drive(overrides);
      } finally {
        if (previous === undefined) delete process.env.VERIFICATION_OWNER;
        else process.env.VERIFICATION_OWNER = previous;
      }
      if (first.state !== 'active' || second.state !== 'active'
        || DEPLOYMENTS.some(([, field]) => !sameAddress(first.deployment.checkpoint[field], second.deployment.checkpoint[field]))
        || first.deployment.checkpoint.transactions.length !== second.deployment.checkpoint.transactions.length) {
        throw new Error('M007 rehearsal must deploy once and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
