import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { call, cast, chainId, hasCode, numberValue, sameAddress } from './runtime/chain.mjs';
import { sourceCommit } from './runtime/exec.mjs';
import { assertDotEnvMatches, requireEnvironment } from './runtime/env.mjs';
import { fileExists, readJson } from './runtime/fsx.mjs';
import { buildForgeContracts, collectDeploymentReceipts, receiptPath, runForgeScript } from './runtime/foundry.mjs';
import { buildArtifactIndex, checkDeployed, findArtifact } from './runtime/bytecode.mjs';
import {
  applyContractAliases, buildReleaseRecord, historyFile, historyRecordExists, readCheckpoint,
  writeActivationRecords, writeCheckpoint,
} from './runtime/ledger.mjs';
import { runMigration } from './runtime/runner.mjs';
import { clearPlan, readPlan } from './runtime/plan.mjs';
import { CONTRACTS_ROOT } from './runtime/paths.mjs';
import { verificationOwner } from './m003.mjs';

/**
 * M008: billing audits on top of the V2 verification core (M006). Epoch boundaries and the billing module,
 * deployed from `VERIFICATION_OWNER` at nonces N and N+1 and wired by that owner in the same broadcast.
 *
 * The checkpoint pins N, the owner, the baseline, the block hash store, any requested auditors and the auditor
 * registry's revocation nonce at the first run, so a resumed run always passes the ORIGINAL N and settings to the
 * script.
 */
export const RELEASE = '008-billing-audits';
export const POLICY_NOTE = 'M008 deploys the epoch boundaries and the billing audits module and wires what the verification '
  + 'owner can wire alone: billing as an audit of the shared rewards pool, then in module slot 2, where it may cut both sides '
  + 'and cancel bonuses but never gives one. Billing verdicts change points as soon as the verification registry\'s policy is '
  + 'active.';
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TARGET = 'script/migrations/M008BillingAudits/DeployBillingAudits.s.sol:M008DeployBillingAudits';
const BASE_MAINNET = 8453;
/** Billing's module slot in the verification registry. */
const BILLING_SLOT = 2;
/** `AntseedAuditorRegistry.ROLE_BILLING`. */
const ROLE_BILLING = 1 << 2;

/** Every setting the deploy script reads with a default (`vm.envOr`). */
export const OPTIONAL_ENV = [
  'EPOCH_BOUNDARIES_BLOCKHASH_STORE', 'EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE', 'BILLING_AUDITORS', 'BILLING_BOOTSTRAP_REVOCATION_NONCE',
];

/** Solidity contract name → ledger key, in deployment (nonce) order. */
const CONTRACT_NAMES = {
  AntseedEpochBoundaries: 'epochBoundaries',
  AntseedBillingAudits: 'billingAudits',
};
/** Ledger key → checkpoint address field, in deployment (nonce) order. */
export const DEPLOYMENTS = Object.values(CONTRACT_NAMES).map((key) => [key, `${key}Address`]);
const BASELINE = ['identityRegistry', 'sellerPools', 'emissionsGate', 'auditorRegistry', 'verificationRegistry', 'verificationRewards'];

function receiptFile(context, simulated = false) {
  return receiptPath(context, 'DeployBillingAudits.s.sol', simulated);
}

/** The optional wiring, fixed at the first run: `BILLING_AUDITORS`, only when it is set. */
export function parseWiring(env = process.env) {
  const wiring = {};
  const auditors = env.BILLING_AUDITORS?.trim();
  if (auditors) {
    wiring.auditors = auditors.split(',').map((entry) => entry.trim());
    if (wiring.auditors.some((entry) => !ADDRESS.test(entry) || sameAddress(entry, ZERO))) {
      throw new Error('BILLING_AUDITORS must be a comma-separated list of nonzero addresses');
    }
  }
  return wiring;
}

function sameAddressList(left = [], right = []) {
  return left.length === right.length && left.every((address, index) => sameAddress(address, right[index]));
}

function allowsNoBlockhashStore(env) {
  const value = env.EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE?.trim();
  if (value && value !== 'true' && value !== 'false') {
    throw new Error('EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE must be true or false');
  }
  return value === 'true';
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
    throw new Error('M008 needs EPOCH_BOUNDARIES_BLOCKHASH_STORE on Base mainnet (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)');
  }
  return ZERO;
}

export function validateBaseline(canonical) {
  for (const name of BASELINE) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) throw new Error(`M008 missing ${name}; it deploys on top of M006`);
  }
  if (!ADDRESS.test(canonical.contracts.kbfAuditsV2?.address ?? '')) throw new Error('M008 missing kbfAuditsV2; it deploys on top of M006');
}

/** Every constructor argument, in Solidity order, from the checkpoint or record configuration. */
export function expectedConstructorArguments(config) {
  return {
    epochBoundaries: [config.emissionsGate, config.blockhashStore],
    billingAudits: [
      config.auditorRegistry, config.verificationRewards,
      config.sellerPools, config.identityRegistry, config.owner,
    ],
  };
}

/** The boundaries have no owner; the billing module belongs to the verification owner. */
function expectedOwner(key, config) {
  return key === 'epochBoundaries' ? null : config.owner;
}

function constructorMatches(contract, expected) {
  const actual = contract.constructorArguments ?? [];
  return actual.length === expected.length && expected.every((value, index) => sameAddress(actual[index], value));
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.verificationBilling;
  const contracts = record.contracts ?? {};
  if (!config || DEPLOYMENTS.some(([key]) => !contracts[key])) return ['M008 requires the billing contracts and configuration'];
  const errors = [];
  for (const key of [...BASELINE, 'owner', ...DEPLOYMENTS.map(([, field]) => field)]) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M008 invalid ${key}`);
  }
  if (!ADDRESS.test(config.blockhashStore ?? '')) errors.push('M008 invalid blockhashStore');
  if (record.chainId === BASE_MAINNET && sameAddress(config.blockhashStore, ZERO) && config.allowNoBlockhashStore !== true) {
    errors.push('M008 Base mainnet needs a block hash store');
  }
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M008 invalid nonce');
  if (!Number.isSafeInteger(config.bootstrapRevocationNonce) || config.bootstrapRevocationNonce < 0) {
    errors.push('M008 invalid bootstrap revocation nonce');
  }
  const expectedArguments = expectedConstructorArguments(config);
  for (const [key, field] of DEPLOYMENTS) {
    if (!sameAddress(contracts[key].address, config[field])) errors.push(`M008 ${key} address mismatch`);
    const owner = expectedOwner(key, config);
    if (owner === null ? contracts[key].owner !== null : !sameAddress(contracts[key].owner, owner)) errors.push(`M008 ${key} owner mismatch`);
    if (!constructorMatches(contracts[key], expectedArguments[key])) errors.push(`M008 ${key} constructor mismatch`);
  }
  return errors;
}

/** M008's wiring calls go to these M006 contracts, so their receipts are kept beside those of the two creates. */
const WIRED = ['auditorRegistry', 'verificationRegistry', 'verificationRewards'];

export function collectReceipts(context, checkpoint) {
  return collectDeploymentReceipts({
    context, checkpoint, receiptFile: receiptFile(context), contractNames: CONTRACT_NAMES,
    deployments: [...DEPLOYMENTS, ...WIRED.map((key) => [key, key])], ownerless: ['epochBoundaries'], label: 'M008',
  });
}

/** The two CREATE addresses from `owner` at nonces N and N+1. */
function predictAddresses(rpcUrl, owner, deploymentNonce) {
  return Object.fromEntries(DEPLOYMENTS.map(([, field], offset) => {
    const address = cast(rpcUrl, ['compute-address', owner, '--nonce', String(deploymentNonce + offset)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (!address) throw new Error('M008 could not compute deployment address');
    return [field, address];
  }));
}

/**
 * What each deployed contract must read back: its constructor wiring, owner and no pending owner. Once
 * `recorded`, only what can never change: the owner may since have handed the billing module over or moved it
 * to another auditor registry or other seller pools.
 */
export function wiringReads(checkpoint, { recorded = false } = {}) {
  const gate = { 'emissionsGate()(address)': checkpoint.emissionsGate };
  return {
    epochBoundaries: { ...gate, 'blockhashStore()(address)': checkpoint.blockhashStore },
    billingAudits: {
      ...gate,
      'rewards()(address)': checkpoint.verificationRewards,
      'identityRegistry()(address)': checkpoint.identityRegistry,
      ...(recorded ? {} : {
        'sellerPools()(address)': checkpoint.sellerPools,
        'auditorRegistry()(address)': checkpoint.auditorRegistry,
        'owner()(address)': checkpoint.owner,
        'pendingOwner()(address)': ZERO,
      }),
    },
  };
}

/** Each contract's local build, creation and runtime code: a plan names them, and a broadcast must compile the same ones. */
async function builtArtifactHashes() {
  const index = await buildArtifactIndex();
  const hashes = {};
  for (const [key] of DEPLOYMENTS) {
    const found = await findArtifact(index, key);
    if (!found) throw new Error(`M008 missing ${key} artifact; run forge build`);
    const { bytecode, deployedBytecode } = found.artifact;
    hashes[key] = createHash('sha256').update(`${bytecode?.object ?? ''}:${deployedBytecode?.object ?? ''}`).digest('hex');
  }
  return hashes;
}

/** What the dry-run plan records and a first broadcast must still find. */
function deploymentInputs(checkpoint) {
  return Object.fromEntries([
    'owner', 'deploymentNonce', ...DEPLOYMENTS.map(([, field]) => field), ...BASELINE,
    'blockhashStore', 'allowNoBlockhashStore', 'auditors', 'bootstrapRevocationNonce',
  ].map((key) => [key, checkpoint[key] ?? null]));
}

function sameValue(left, right) {
  return String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();
}

/** The module in a registry slot, from `moduleSlot(uint8)`'s tuple; null when it can't be read. */
function slotModule(output) {
  return String(output).trim().match(/^\(\s*(0x[0-9a-fA-F]{40})\s*,/)?.[1] ?? null;
}

function readRevocationNonce(rpcUrl, auditorRegistry, read = call) {
  return numberValue(read(rpcUrl, auditorRegistry, 'revocationNonce()(uint256)'));
}

/** Whether a role was revoked on the auditor registry since the first run: the script then grants none. */
function revokedSinceFirstRun(rpcUrl, checkpoint, read = call) {
  return readRevocationNonce(rpcUrl, checkpoint.auditorRegistry, read) !== checkpoint.bootstrapRevocationNonce;
}

/**
 * Billing holds slot 2, the commit point of the script (it is made a rewards audit before), and the auditors
 * requested at the first run hold the billing role. A revocation on the auditor registry since the first run counts
 * as wired: the script then grants none. Until then the deployment stays `'ready'`, so an interrupted broadcast
 * resumes instead of activating early. Only asked until the release is recorded in history (`observe`).
 */
export function wired(rpcUrl, checkpoint, read = call) {
  const { verificationRegistry: registry, billingAuditsAddress: billing } = checkpoint;
  const module = slotModule(read(rpcUrl, registry, 'moduleSlot(uint8)((address,bool,uint16,uint16,uint16,uint16,bool))', [String(BILLING_SLOT)]));
  if (!module || !sameAddress(module, billing)) return false;
  const auditors = checkpoint.auditors ?? [];
  if (auditors.length === 0 || revokedSinceFirstRun(rpcUrl, checkpoint, read)) return true;
  return auditors.every((auditor) => (
    numberValue(read(rpcUrl, checkpoint.auditorRegistry, 'roles(address)(uint32)', [auditor])) & ROLE_BILLING
  ) !== 0);
}

/**
 * Whether the history already records this deployment. A record is written only once the bootstrap
 * wiring is complete, so from then on the owner may change any of it. Throws when the record is
 * invalid or names other contracts.
 */
async function recordedInHistory(context, checkpoint) {
  if (!(await historyRecordExists(context, RELEASE))) return false;
  const record = await readJson(historyFile(context, RELEASE));
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  if (DEPLOYMENTS.some(([key, field]) => !sameAddress(record.contracts[key].address, checkpoint[field]))) {
    throw new Error('M008 history address mismatch');
  }
  return true;
}

/** Refuses settings in `env` that differ from the ones the first run pinned; unset ones are never compared. */
function assertSameSettings(checkpoint, env = process.env) {
  const asked = parseWiring(env);
  if (asked.auditors && !sameAddressList(asked.auditors, checkpoint.auditors)) {
    throw new Error('M008 billing auditors differ from the original deployment; change them on the contracts instead');
  }
  const store = env.EPOCH_BOUNDARIES_BLOCKHASH_STORE?.trim();
  if (store && !sameAddress(store, checkpoint.blockhashStore)) throw new Error('M008 block hash store differs from the original deployment');
  if (env.EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE?.trim()
    && allowsNoBlockhashStore(env) !== (checkpoint.allowNoBlockhashStore === true)) {
    throw new Error('M008 EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE differs from the original deployment');
  }
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M008 wrong RPC chain');
  for (const name of BASELINE) if (!hasCode(rpcUrl, expected[name])) throw new Error(`M008 ${name} has no code`);
  if (!sameAddress(call(rpcUrl, expected.verificationRegistry, 'emissionsGate()(address)'), expected.emissionsGate)
    || !sameAddress(call(rpcUrl, expected.verificationRewards, 'emissionsGate()(address)'), expected.emissionsGate)
    || !sameAddress(call(rpcUrl, expected.auditorRegistry, 'emissionsGate()(address)'), expected.emissionsGate)) {
    throw new Error('M008 V2 verification core mismatch');
  }
  let checkpoint = await readCheckpoint(context, RELEASE, (record) => ({
    ...record.verificationConfiguration.verificationBilling,
    sourceCommit: record.sourceCommit,
    contracts: Object.fromEntries(DEPLOYMENTS.map(([key]) => [key, record.contracts[key]])),
    transactions: record.transactions,
  }));
  if (checkpoint && DEPLOYMENTS.some(([, field]) => !checkpoint[field])) {
    throw new Error(`M008 checkpoint ${context.checkpointFile} is not a ${RELEASE} checkpoint; move it aside`);
  }
  if (!checkpoint) {
    if (DEPLOYMENTS.some(([key]) => canonical.contracts[key])) throw new Error('M008 billing audits exist without their history record');
    const file = receiptFile(context);
    if (await fileExists(file)) {
      const broadcast = await readJson(file);
      if (broadcast.transactions?.some((transaction) => Object.hasOwn(CONTRACT_NAMES, transaction.contractName))) {
        throw new Error('M008 prior broadcast exists; restore its checkpoint or history before continuing');
      }
    }
    const owner = verificationOwner();
    // N is fixed here, once: every later run resumes from this checkpoint with the same N.
    const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', owner, '--block', 'pending']));
    checkpoint = {
      ...expected, owner, deploymentNonce, ...predictAddresses(rpcUrl, owner, deploymentNonce),
      blockhashStore: resolveBlockhashStore(context), allowNoBlockhashStore: allowsNoBlockhashStore(process.env),
      ...parseWiring(), bootstrapRevocationNonce: readRevocationNonce(rpcUrl, expected.auditorRegistry),
      sourceCommit: sourceCommit(), contracts: {}, transactions: [],
    };
  } else {
    assertSameSettings(checkpoint);
  }
  // Once recorded, bootstrap is over: billing stopped or moved, ownership handed over or a registry
  // swapped since is the owner's choice, not a resume, and a later broadcast file holds none of its receipts.
  const recorded = await recordedInHistory(context, checkpoint);
  // The seller pools are no exception: usage accounting may have moved to others by then.
  if (BASELINE.some((key) => !(recorded && key === 'sellerPools') && !sameAddress(checkpoint[key], expected[key]))) {
    throw new Error('M008 checkpoint baseline mismatch');
  }
  if (!recorded && !sameAddress(call(rpcUrl, expected.verificationRegistry, 'sellerPools()(address)'), expected.sellerPools)) {
    throw new Error('M008 V2 verification core mismatch');
  }
  // Until then billing must share the auditors KBF V2 uses now: its owner may have moved it to another registry since the
  // ledger was written, and grants and the billing audits would go to the old one.
  if (!recorded && !sameAddress(call(rpcUrl, canonical.contracts.kbfAuditsV2.address, 'auditorRegistry()(address)'), checkpoint.auditorRegistry)) {
    throw new Error('M008 kbfAuditsV2 uses another auditor registry than the planned one; stopped before sending anything');
  }
  if (!recorded) checkpoint = await collectReceipts(context, checkpoint);
  if (!recorded && process.env.VERIFICATION_OWNER !== undefined && !sameAddress(verificationOwner(), checkpoint.owner)) {
    throw new Error('M008 VERIFICATION_OWNER differs from the original deployment');
  }
  // Contracts deploy in nonce order, so the deployed ones are a prefix; the rest must still be sendable at their nonces.
  const deployed = DEPLOYMENTS.map(([, field]) => hasCode(rpcUrl, checkpoint[field]));
  const count = deployed.filter(Boolean).length;
  if (deployed.some((present, index) => present !== index < count)
    || DEPLOYMENTS.slice(count).some(([key]) => checkpoint.contracts[key])
    || (count < DEPLOYMENTS.length
      && numberValue(cast(rpcUrl, ['nonce', checkpoint.owner, '--block', 'pending'])) !== checkpoint.deploymentNonce + count)) {
    throw new Error('M008 deployment is missing or its nonce is in use; reconcile the original broadcast');
  }
  const reads = wiringReads(checkpoint, { recorded });
  // One artifact index per observation, built only when something is deployed.
  const artifacts = count > 0 ? await buildArtifactIndex() : null;
  for (const [key, field] of DEPLOYMENTS.slice(0, count)) {
    await checkDeployed({ id: 'M008', rpcUrl, artifacts, key, address: checkpoint[field], owner: null, wiring: reads[key] });
  }
  for (const [key] of DEPLOYMENTS.slice(0, count)) {
    if (!checkpoint.contracts[key]) throw new Error(`M008 restore confirmed ${key} deployment receipts before continuing`);
  }
  const active = count === DEPLOYMENTS.length && (recorded || wired(rpcUrl, checkpoint));
  const grantsSkipped = !active && Boolean(checkpoint.auditors?.length) && revokedSinceFirstRun(rpcUrl, checkpoint);
  return { state: active ? 'active' : 'ready', deployment: { checkpoint, grantsSkipped } };
}

/** What the plan says of the auditors' roles: the script grants none after a revocation since the first run. */
function plannedRoles({ checkpoint, grantsSkipped }) {
  if (!checkpoint.auditors?.length) return 'unchanged';
  if (grantsSkipped) return 'unchanged: a role was revoked since the first run, so the script grants none';
  return `ROLE_BILLING added to each of ${checkpoint.auditors.join(', ')} that lacks it`;
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, artifactHashes: _artifactHashes, ...configuration } = checkpoint;
  const verificationConfiguration = { ...context.canonical.verificationConfiguration, verificationBilling: configuration };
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
  if (await historyRecordExists(context, RELEASE)
    && sameAddress(context.canonical.contracts.billingAudits?.address, checkpoint.billingAuditsAddress)) {
    await clearPlan(context, RELEASE);
    return false;
  }
  if (DEPLOYMENTS.some(([key]) => !checkpoint.contracts[key]?.transactionHash)) {
    throw new Error('M008 confirmed creation receipts required');
  }
  const { record, current } = activationRecords(context, checkpoint);
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  await recordedInHistory(context, checkpoint);
  await writeActivationRecords(context, record, current);
  await clearPlan(context, RELEASE);
  return true;
}

const deployPhase = {
  id: 'deploy',
  guard: (observation) => observation.state === 'ready',
  signers: () => ['verificationOwner'],
  /** A first broadcast sends only what the reviewed dry-run plan holds; a resumed one, what the first run saved. */
  async preflight(context, observation, mode) {
    if (mode !== 'broadcast' || context.forkTest) return;
    const { checkpoint } = observation.deployment;
    const commit = sourceCommit();
    if (await fileExists(context.checkpointFile)) {
      if (checkpoint.sourceCommit !== commit) {
        throw new Error(`M008 started at commit ${checkpoint.sourceCommit}, not ${commit}; check that commit out to finish the interrupted deployment`);
      }
      return;
    }
    const reviewed = await readPlan(context, RELEASE);
    if (!reviewed?.inputs) throw new Error('M008 requires a reviewed --dry-run plan before broadcasting; run with --dry-run first');
    const inputs = deploymentInputs(checkpoint);
    const drift = reviewed.sourceCommit !== commit ? 'sourceCommit' : Object.keys(inputs).find((key) => !sameValue(reviewed.inputs[key], inputs[key]));
    if (drift) {
      throw new Error(`M008 differs from the reviewed dry-run plan (${drift}); re-run --dry-run and review the updated plan before broadcasting`);
    }
  },
  plan: (context, observation) => {
    const { checkpoint } = observation.deployment;
    return {
      release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
      inputs: { ...deploymentInputs(checkpoint), artifactHashes: checkpoint.artifactHashes },
      pointerChanges: {
        ...Object.fromEntries(DEPLOYMENTS.map(([key, field]) => [`current.contracts.${key}`, {
          before: context.canonical.contracts[key]?.address ?? 'not deployed',
          after: checkpoint[field],
        }])),
        'verificationRegistry.slots': { before: 'slot 2 empty', after: 'billing in slot 2 (an empty slot only)' },
        'verificationRewards.audits': { before: 'without billing', after: 'billing credits the shared pool (before slot 2 is set only)' },
        'auditorRegistry.roles': {
          before: 'unchanged',
          after: plannedRoles(observation.deployment),
        },
      },
    };
  },
  async run(context, mode, environment, observation, wallet) {
    const { checkpoint } = observation.deployment;
    await assertDotEnvMatches(OPTIONAL_ENV, environment);
    if (mode === 'broadcast') {
      // Files already in `out` say nothing about what `forge script` would compile, so build first, then compare.
      buildForgeContracts({ env: environment, replaceEnv: true });
      const artifactHashes = await builtArtifactHashes();
      const resumed = await fileExists(context.checkpointFile);
      const expected = resumed ? checkpoint.artifactHashes
        : context.forkTest ? artifactHashes : (await readPlan(context, RELEASE))?.inputs?.artifactHashes;
      const changed = DEPLOYMENTS.find(([key]) => expected?.[key] !== artifactHashes[key])?.[0];
      if (changed) {
        throw new Error(`M008 ${changed} bytecode differs from ${resumed
          ? 'the build this deployment started with; restore the Foundry version and settings of the first broadcast, then rebuild out/ from the repo root: (cd packages/contracts && FOUNDRY_OUT=out forge build --via-ir)'
          : 'the reviewed dry-run build; re-run --dry-run and review before broadcasting'}`);
      }
      if (!resumed) {
        checkpoint.artifactHashes = artifactHashes;
        await writeCheckpoint(context, checkpoint);
      }
    }
    const simulation = receiptFile(context, true);
    // Forge reuses the name, so an earlier dry run's file would otherwise pass for this one's.
    if (mode === 'dry-run') await rm(simulation, { force: true });
    try {
      runForgeScript({
        target: TARGET, rpcUrl: context.rpcUrl, broadcast: mode === 'broadcast', verify: !context.forkTest,
        etherscanApiKey: environment.BASESCAN_API_KEY, env: environment, replaceEnv: true, walletArgs: wallet.forgeArgs,
      });
    } finally {
      if (mode === 'broadcast') await collectReceipts(context, checkpoint);
    }
    if (mode === 'dry-run') {
      if (!(await fileExists(simulation))) throw new Error(`M008 dry run wrote no simulation at ${simulation}; there is no plan to review`);
      // The plan names the build this simulation just compiled.
      checkpoint.artifactHashes = await builtArtifactHashes();
    }
    if (mode === 'broadcast') {
      const after = await observe(context);
      if (after.state !== 'active') throw new Error('M008 deployment did not complete');
      await finalize(context, after, mode);
    }
  },
};

export const migration = {
  id: 'M008',
  checkpointName: 'm008-billing-audits',
  networks: ['base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network)) {
      throw new Error('M008 supports base-mainnet only, like the M006 core it deploys on top of');
    }
  },
  validateBaseline,
  expectedState: (canonical) => Object.fromEntries(BASELINE.map((name) => [name, canonical.contracts[name].address])),
  observe,
  printStatus: (observation) => {
    const checkpoint = observation.deployment.checkpoint;
    console.log(`M008 state: ${observation.state}; owner ${checkpoint.owner}, deployment nonce N ${checkpoint.deploymentNonce}`);
  },
  expectedSigner: (_role, _context, observation) => observation.deployment.checkpoint.owner,
  environment(context, observation, signers, extra = {}) {
    const checkpoint = observation.deployment.checkpoint;
    const env = {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      AUDITOR_REGISTRY: checkpoint.auditorRegistry,
      VERIFICATION_REGISTRY: checkpoint.verificationRegistry,
      VERIFICATION_REWARDS: checkpoint.verificationRewards,
      SELLER_POOLS: checkpoint.sellerPools,
      EXPECTED_IDENTITY_REGISTRY: checkpoint.identityRegistry,
      VERIFICATION_OWNER: signers.verificationOwner,
      BILLING_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      EPOCH_BOUNDARIES_BLOCKHASH_STORE: checkpoint.blockhashStore,
      EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: String(checkpoint.allowNoBlockhashStore === true),
      BILLING_BOOTSTRAP_REVOCATION_NONCE: String(checkpoint.bootstrapRevocationNonce),
      // Where `receiptFile` and the artifact check read, whatever the shell says.
      FOUNDRY_BROADCAST: path.join(context.forkTest ? context.receiptDirectory : CONTRACTS_ROOT, 'broadcast'),
      FOUNDRY_OUT: 'out',
    };
    // An unset option must not reach the script from the shell.
    delete env.BILLING_AUDITORS;
    if (checkpoint.auditors?.length) env.BILLING_AUDITORS = checkpoint.auditors.join(',');
    return env;
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.VERIFICATION_OWNER, observation.deployment.checkpoint.owner)) throw new Error('M008 wrong verificationOwner signer');
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M008 already active; no transactions required.',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    prerequisites: ['M006'],
    async run({ runMigration: drive }) {
      // Anvil account 1, which deployed and owns the V2 core in M006's rehearsal.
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
        throw new Error('M008 rehearsal must deploy once and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
