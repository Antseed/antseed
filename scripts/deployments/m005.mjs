import path from 'node:path';
import { call, cast, chainId, hasCode, numberValue, sameAddress, transactionSucceeded } from './runtime/chain.mjs';
import { sourceCommit } from './runtime/exec.mjs';
import { requireEnvironment } from './runtime/env.mjs';
import { fileExists, readJson } from './runtime/fsx.mjs';
import { broadcastPath, mergeBroadcast, parseBroadcast, runForgeScript, simulationPath } from './runtime/foundry.mjs';
import { buildArtifactIndex, compareRuntimeCode, findArtifact } from './runtime/bytecode.mjs';
import {
  applyContractAliases, buildReleaseRecord, historyFile, historyRecordExists, readCheckpoint,
  writeActivationRecords, writeCheckpoint,
} from './runtime/ledger.mjs';
import { runMigration } from './runtime/runner.mjs';
import { clearPlan } from './runtime/plan.mjs';
import { CONTRACTS_ROOT } from './runtime/paths.mjs';
import { verificationOwner } from './m003.mjs';

/**
 * M005: the V2 verification contracts (auditor registry, verification registry, V2 rewards, epoch
 * boundaries, PolicyV2 and the KBF, billing, captive-base and TEE modules), deployed from
 * `VERIFICATION_OWNER` at nonces N..N+8 and wired by their owner in the same broadcast.
 *
 * The checkpoint pins N, the owner, the baseline, the block hash store and the excessive-price
 * severity at the first run, so a resumed run always passes the ORIGINAL N to the script.
 */
export const RELEASE = '005-verification-modules';
export const POLICY_NOTE = 'M005 deploys the V2 verification contracts and wires what their owner can wire alone: module '
  + 'slots 0 to 3, KBF and billing as pro-rata audits with their shares, and the billing excessive-price severity. It '
  + 'does not give the V2 rewards a gate minter or cut the points policy over; the emissions gate and points policy '
  + 'registry owners do that separately (README), so V2 verdicts change no points and mint nothing until then.';
export const V2_MINTER_ID = '0x373d23c5b7a37410ff35ec25d36776856cd9727a36f09154aec6d06617d23546';
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BASE_MAINNET = 8453;
const SEVERITIES = { OBSERVE: 1, CRITICAL: 4 };
const CHECK_EXCESSIVE_PRICE = 4;
const TARGET = 'script/migrations/M005VerificationModules/Deploy.s.sol:M005DeployVerificationModules';

/** Solidity contract name → ledger key, in deployment (nonce) order. */
const CONTRACT_NAMES = {
  AntseedAuditorRegistry: 'auditorRegistry',
  AntseedVerificationRegistry: 'verificationRegistry',
  AntseedVerificationRewards: 'verificationRewards',
  AntseedEpochBoundaries: 'epochBoundaries',
  AntseedVerificationPointsPolicyV2: 'verificationPointsPolicyV2',
  AntseedKbfAuditsV2: 'kbfAuditsV2',
  AntseedBillingAudits: 'billingAudits',
  AntseedCaptiveBaseAudits: 'captiveBaseAudits',
  AntseedTeeAttestationAudits: 'teeAttestationAudits',
};
/** Ledger key → checkpoint address field, in deployment (nonce) order. */
export const DEPLOYMENTS = Object.values(CONTRACT_NAMES).map((key) => [key, `${key}Address`]);
/** Module slots 0..3 of the verification registry. */
const SLOTS = ['kbfAuditsV2', 'captiveBaseAudits', 'teeAttestationAudits', 'billingAudits'];
const BASELINE = ['registry', 'identityRegistry', 'sellerPools', 'usageAccounting', 'pointsPolicyRegistry', 'emissionsGate'];

function receiptFile(context, simulated = false) {
  const file = (simulated ? simulationPath : broadcastPath)('Deploy.s.sol', context.canonical.chainId);
  return context.forkTest ? path.join(context.receiptDirectory, path.relative(CONTRACTS_ROOT, file)) : file;
}

/** `OBSERVE` (the default) or `CRITICAL`, as the script accepts it. */
export function parseSeverity(value) {
  if (value === undefined || value === '') return 'OBSERVE';
  if (!Object.hasOwn(SEVERITIES, value)) throw new Error('BILLING_EXCESSIVE_PRICE_SEVERITY must be OBSERVE or CRITICAL');
  return value;
}

/** The script's defaults for the KBF and billing rewards shares. */
export const DEFAULT_SHARE_BPS = 5_000;

/**
 * The KBF and billing rewards shares, fixed at the first run: `KBF_V2_SHARE_BPS` and `BILLING_SHARE_BPS`, 5000 each by
 * default, whole bps from 0 to 10000 that add up to at most 10000.
 */
export function parseShares(env = process.env) {
  const share = (name) => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') return DEFAULT_SHARE_BPS;
    if (!/^\d+$/.test(value) || Number(value) > 10_000) throw new Error(`${name} must be whole bps from 0 to 10000`);
    return Number(value);
  };
  const shares = { kbfShareBps: share('KBF_V2_SHARE_BPS'), billingShareBps: share('BILLING_SHARE_BPS') };
  if (shares.kbfShareBps + shares.billingShareBps > 10_000) throw new Error('KBF_V2_SHARE_BPS and BILLING_SHARE_BPS add up to more than 10000');
  return shares;
}

/** A checkpoint's shares; one written before they were recorded has the defaults. */
function sharesOf(checkpoint) {
  return {
    kbfShareBps: checkpoint.kbfShareBps ?? DEFAULT_SHARE_BPS,
    billingShareBps: checkpoint.billingShareBps ?? DEFAULT_SHARE_BPS,
  };
}

/**
 * The epoch boundaries' block hash store, fixed at the first run: `EPOCH_BOUNDARIES_BLOCKHASH_STORE`;
 * else the zero address when `EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true`; else the store M001's
 * wash-trading registry reads (the Chainlink store on Base). Base mainnet never gets none by default.
 */
export function resolveBlockhashStore(context, env = process.env, read = call) {
  const explicit = env.EPOCH_BOUNDARIES_BLOCKHASH_STORE?.trim();
  if (explicit) {
    if (!ADDRESS.test(explicit)) throw new Error('EPOCH_BOUNDARIES_BLOCKHASH_STORE must be an address');
    return explicit;
  }
  if (env.EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE === 'true') return ZERO;
  const washTrading = context.canonical.contracts?.washTradingRegistry?.address;
  if (washTrading) {
    const store = read(context.rpcUrl, washTrading, 'blockhashStore()(address)');
    if (ADDRESS.test(store) && !sameAddress(store, ZERO)) return store;
  }
  if (context.canonical.chainId === BASE_MAINNET) {
    throw new Error('M005 needs EPOCH_BOUNDARIES_BLOCKHASH_STORE on Base mainnet (or EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE=true)');
  }
  return ZERO;
}

export function validateBaseline(canonical) {
  for (const name of BASELINE) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) throw new Error(`M005 missing ${name}`);
  }
}

/** Every constructor argument, in Solidity order, from the checkpoint or record configuration. */
export function expectedConstructorArguments(config) {
  const modules = [config.auditorRegistryAddress, config.verificationRegistryAddress];
  return {
    auditorRegistry: [config.emissionsGate, config.owner],
    verificationRegistry: [config.emissionsGate, config.owner],
    verificationRewards: [config.emissionsGate, V2_MINTER_ID, config.owner],
    epochBoundaries: [config.emissionsGate, config.blockhashStore],
    verificationPointsPolicyV2: [config.verificationRegistryAddress, config.sellerPools, config.owner],
    kbfAuditsV2: [...modules, config.verificationRewardsAddress, config.sellerPools, config.identityRegistry, config.owner],
    billingAudits: [...modules, config.verificationRewardsAddress, config.sellerPools, config.identityRegistry, config.owner],
    captiveBaseAudits: [...modules, config.usageAccounting, config.sellerPools, config.owner],
    teeAttestationAudits: [...modules, config.identityRegistry, config.owner],
  };
}

function constructorMatches(contract, expected) {
  const actual = contract.constructorArguments ?? [];
  return actual.length === expected.length && expected.every((value, index) => (
    ADDRESS.test(String(value)) ? sameAddress(actual[index], value) : String(actual[index]).toLowerCase() === String(value).toLowerCase()
  ));
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.verificationV2;
  const contracts = record.contracts ?? {};
  if (!config || DEPLOYMENTS.some(([key]) => !contracts[key])) return ['M005 requires the V2 verification contracts and configuration'];
  const errors = [];
  for (const key of [...BASELINE, 'owner', ...DEPLOYMENTS.map(([, field]) => field)]) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M005 invalid ${key}`);
  }
  if (!ADDRESS.test(config.blockhashStore ?? '')) errors.push('M005 invalid blockhashStore');
  if (record.chainId === BASE_MAINNET && sameAddress(config.blockhashStore, ZERO) && config.allowNoBlockhashStore !== true) {
    errors.push('M005 Base mainnet needs a block hash store');
  }
  if (!Object.hasOwn(SEVERITIES, config.excessivePriceSeverity)) errors.push('M005 invalid excessivePriceSeverity');
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M005 invalid nonce');
  const expectedArguments = expectedConstructorArguments(config);
  for (const [key, field] of DEPLOYMENTS) {
    if (!sameAddress(contracts[key].address, config[field])) errors.push(`M005 ${key} address mismatch`);
    const owner = key === 'epochBoundaries' ? null : config.owner;
    if (owner === null ? contracts[key].owner !== null : !sameAddress(contracts[key].owner, owner)) {
      errors.push(`M005 ${key} owner mismatch`);
    }
    if (!constructorMatches(contracts[key], expectedArguments[key])) errors.push(`M005 ${key} constructor mismatch`);
  }
  return errors;
}

async function collectReceipts(context, checkpoint) {
  const file = receiptFile(context);
  if (!(await fileExists(file))) return checkpoint;
  const parsed = await parseBroadcast(file, context.rpcUrl, CONTRACT_NAMES);
  for (const [key, field] of DEPLOYMENTS) {
    if (parsed.contracts[key] && !sameAddress(parsed.contracts[key].address, checkpoint[field])) return checkpoint;
  }
  const creations = DEPLOYMENTS.map(([key]) => parsed.contracts[key]?.transactionHash).filter(Boolean);
  const transactions = parsed.transactions.filter((transaction) =>
    DEPLOYMENTS.some(([, field]) => sameAddress(transaction.to, checkpoint[field])) || creations.includes(transaction.hash));
  if (!transactions.length) return checkpoint;
  if (transactions.some((transaction) => !transactionSucceeded(context.rpcUrl, transaction.hash))) {
    throw new Error('M005 receipts are not confirmed on this chain');
  }
  const contracts = Object.fromEntries(DEPLOYMENTS.flatMap(([key]) => (parsed.contracts[key] ? [[key, parsed.contracts[key]]] : [])));
  const combined = { ...checkpoint, ...mergeBroadcast(checkpoint, { transactions, contracts }) };
  await writeCheckpoint(context, combined);
  return combined;
}

/** The nine CREATE addresses from `owner` at nonces N..N+8. */
function predictAddresses(rpcUrl, owner, deploymentNonce) {
  return Object.fromEntries(DEPLOYMENTS.map(([, field], offset) => {
    const address = cast(rpcUrl, ['compute-address', owner, '--nonce', String(deploymentNonce + offset)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
    if (!address) throw new Error('M005 could not compute deployment address');
    return [field, address];
  }));
}

/** What each deployed contract must read back: its constructor wiring, owner and no pending owner. */
export function wiringReads(checkpoint) {
  const modules = {
    'auditorRegistry()(address)': checkpoint.auditorRegistryAddress,
    'verificationRegistry()(address)': checkpoint.verificationRegistryAddress,
  };
  const owned = { 'owner()(address)': checkpoint.owner, 'pendingOwner()(address)': ZERO };
  return {
    auditorRegistry: { 'emissionsGate()(address)': checkpoint.emissionsGate, ...owned },
    verificationRegistry: { 'emissionsGate()(address)': checkpoint.emissionsGate, ...owned },
    verificationRewards: { 'emissionsGate()(address)': checkpoint.emissionsGate, 'minterId()(bytes32)': V2_MINTER_ID, ...owned },
    epochBoundaries: { 'emissionsGate()(address)': checkpoint.emissionsGate, 'blockhashStore()(address)': checkpoint.blockhashStore },
    verificationPointsPolicyV2: {
      'verificationRegistry()(address)': checkpoint.verificationRegistryAddress, 'sellerPools()(address)': checkpoint.sellerPools, ...owned,
    },
    kbfAuditsV2: {
      ...modules, 'rewards()(address)': checkpoint.verificationRewardsAddress, 'sellerPools()(address)': checkpoint.sellerPools,
      'identityRegistry()(address)': checkpoint.identityRegistry, ...owned,
    },
    billingAudits: {
      ...modules, 'rewards()(address)': checkpoint.verificationRewardsAddress, 'sellerPools()(address)': checkpoint.sellerPools,
      'identityRegistry()(address)': checkpoint.identityRegistry, ...owned,
    },
    captiveBaseAudits: {
      ...modules, 'usageAccounting()(address)': checkpoint.usageAccounting, 'sellerPools()(address)': checkpoint.sellerPools, ...owned,
    },
    teeAttestationAudits: { ...modules, 'identityRegistry()(address)': checkpoint.identityRegistry, ...owned },
  };
}

function sameValue(actual, expected) {
  return ADDRESS.test(String(expected)) ? sameAddress(actual, expected) : String(actual).toLowerCase() === String(expected).toLowerCase();
}

async function checkDeployed(context, key, address, reads, artifacts) {
  const found = await findArtifact(artifacts, key);
  if (!found) throw new Error(`M005 missing ${key} artifact; run forge build`);
  const mismatch = compareRuntimeCode(context.rpcUrl, address, found.artifact);
  if (mismatch) throw new Error(`M005 ${key} ${mismatch}`);
  for (const [signature, expected] of Object.entries(reads)) {
    if (!sameValue(call(context.rpcUrl, address, signature), expected)) throw new Error(`M005 ${key} wiring or ownership mismatch (${signature})`);
  }
}

/**
 * Slots 0..3 hold the modules, KBF and billing are listed on the rewards with their shares, and bit 4 is as recorded or
 * the owner's. A share is in place when it is the recorded one, or any non-zero share (the script only ever sets a
 * zero share, so a different non-zero one is the owner's); a recorded share still at zero means the broadcast stopped
 * before `setAuditShareBps`, and the deployment is resumed rather than recorded.
 */
export function wired(rpcUrl, checkpoint, read = call) {
  const registry = checkpoint.verificationRegistryAddress;
  const slotsSet = SLOTS.every((key, slot) => (
    numberValue(read(rpcUrl, registry, 'moduleSlotPlusOne(address)(uint8)', [checkpoint[`${key}Address`]])) === slot + 1
  ));
  const rewards = checkpoint.verificationRewardsAddress;
  const listed = ['kbfAuditsV2Address', 'billingAuditsAddress'].every((field) => (
    /^\(true\b/.test(read(rpcUrl, rewards, 'auditConfig(address)((bool,bool,uint8,uint32,uint64))', [checkpoint[field]]))
  ));
  const { kbfShareBps, billingShareBps } = sharesOf(checkpoint);
  const shared = [['kbfAuditsV2Address', kbfShareBps], ['billingAuditsAddress', billingShareBps]].every(([field, expected]) => {
    const share = numberValue(read(rpcUrl, rewards, 'auditShareBps(address)(uint16)', [checkpoint[field]]));
    return share === expected || share !== 0;
  });
  const billing = checkpoint.billingAuditsAddress;
  const severity = numberValue(read(rpcUrl, billing, 'checkSeverity(uint8)(uint8)', [String(CHECK_EXCESSIVE_PRICE)]));
  const changedByOwner = numberValue(read(rpcUrl, billing, 'configRound()(uint64)')) !== 0;
  return slotsSet && listed && shared && (severity === SEVERITIES[checkpoint.excessivePriceSeverity] || changedByOwner);
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M005 wrong RPC chain');
  if (!hasCode(rpcUrl, expected.registry) || !hasCode(rpcUrl, expected.identityRegistry) || !hasCode(rpcUrl, expected.sellerPools)
    || !sameAddress(call(rpcUrl, expected.registry, 'identityRegistry()(address)'), expected.identityRegistry)) {
    throw new Error('M005 registry or identity registry mismatch');
  }
  if (!hasCode(rpcUrl, expected.usageAccounting) || !hasCode(rpcUrl, expected.pointsPolicyRegistry)
    || !sameAddress(call(rpcUrl, expected.registry, 'emissions()(address)'), expected.usageAccounting)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'sellerPools()(address)'), expected.sellerPools)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'pointsPolicy()(address)'), expected.pointsPolicyRegistry)) {
    throw new Error('M005 usage accounting or points policy registry mismatch');
  }
  if (!hasCode(rpcUrl, expected.emissionsGate)
    || !sameAddress(call(rpcUrl, expected.usageAccounting, 'emissionsGate()(address)'), expected.emissionsGate)) {
    throw new Error('M005 emissions gate mismatch');
  }
  let checkpoint = await readCheckpoint(context, RELEASE, (record) => ({
    ...record.verificationConfiguration.verificationV2,
    sourceCommit: record.sourceCommit, contracts: record.contracts, transactions: record.transactions,
  }));
  if (checkpoint && DEPLOYMENTS.some(([, field]) => !checkpoint[field])) {
    throw new Error(`M005 checkpoint ${context.checkpointFile} is not a ${RELEASE} checkpoint; move it aside`);
  }
  if (!checkpoint) {
    if (DEPLOYMENTS.some(([key]) => canonical.contracts[key])) throw new Error('M005 verification V2 exists without its history record');
    const file = receiptFile(context);
    if (await fileExists(file)) {
      const broadcast = await readJson(file);
      if (broadcast.transactions?.some((transaction) => Object.hasOwn(CONTRACT_NAMES, transaction.contractName))) {
        throw new Error('M005 prior broadcast exists; restore its checkpoint or history before continuing');
      }
    }
    const owner = verificationOwner();
    // N is fixed here, once: every later run resumes from this checkpoint with the same N.
    const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', owner, '--block', 'pending']));
    const blockhashStore = resolveBlockhashStore(context);
    checkpoint = {
      ...expected, owner, deploymentNonce, ...predictAddresses(rpcUrl, owner, deploymentNonce),
      blockhashStore, allowNoBlockhashStore: sameAddress(blockhashStore, ZERO),
      excessivePriceSeverity: parseSeverity(process.env.BILLING_EXCESSIVE_PRICE_SEVERITY),
      ...parseShares(),
      sourceCommit: sourceCommit(), contracts: {}, transactions: [],
    };
  } else {
    if (BASELINE.some((key) => !sameAddress(checkpoint[key], expected[key]))) throw new Error('M005 checkpoint baseline mismatch');
    if (process.env.BILLING_EXCESSIVE_PRICE_SEVERITY !== undefined
      && parseSeverity(process.env.BILLING_EXCESSIVE_PRICE_SEVERITY) !== checkpoint.excessivePriceSeverity) {
      throw new Error('M005 excessive-price severity differs from the original deployment; change it on the billing contract instead');
    }
    if (['KBF_V2_SHARE_BPS', 'BILLING_SHARE_BPS'].some((name) => process.env[name] !== undefined)) {
      const asked = parseShares();
      const recorded = sharesOf(checkpoint);
      if (asked.kbfShareBps !== recorded.kbfShareBps || asked.billingShareBps !== recorded.billingShareBps) {
        throw new Error('M005 rewards shares differ from the original deployment; change them on the rewards contract instead');
      }
    }
    if (process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE?.trim()
      && !sameAddress(process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE.trim(), checkpoint.blockhashStore)) {
      throw new Error('M005 block hash store differs from the original deployment');
    }
    checkpoint = await collectReceipts(context, checkpoint);
  }
  if (process.env.VERIFICATION_OWNER !== undefined && !sameAddress(verificationOwner(), checkpoint.owner)) {
    throw new Error('M005 VERIFICATION_OWNER differs from the original deployment');
  }
  // Contracts deploy in nonce order, so the deployed ones are a prefix; the rest must still be sendable at their nonces.
  const deployed = DEPLOYMENTS.map(([, field]) => hasCode(rpcUrl, checkpoint[field]));
  const count = deployed.filter(Boolean).length;
  if (deployed.some((present, index) => present !== index < count)
    || DEPLOYMENTS.slice(count).some(([key]) => checkpoint.contracts[key])
    || (count < DEPLOYMENTS.length
      && numberValue(cast(rpcUrl, ['nonce', checkpoint.owner, '--block', 'pending'])) !== checkpoint.deploymentNonce + count)) {
    throw new Error('M005 deployment is missing or its nonce is in use; reconcile the original broadcast');
  }
  const reads = wiringReads(checkpoint);
  // One artifact index per observation, built only when something is deployed.
  const artifacts = count > 0 ? await buildArtifactIndex() : null;
  for (const [key, field] of DEPLOYMENTS.slice(0, count)) {
    await checkDeployed(context, key, checkpoint[field], reads[key], artifacts);
  }
  for (const [key] of DEPLOYMENTS.slice(0, count)) {
    if (!checkpoint.contracts[key]) throw new Error(`M005 restore confirmed ${key} deployment receipts before continuing`);
  }
  const state = count === DEPLOYMENTS.length && wired(rpcUrl, checkpoint) ? 'active' : 'ready';
  // The gate minter and the points policy cutover are manual steps outside M005 (README).
  return { state, deployment: { checkpoint } };
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, ...configuration } = checkpoint;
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
  if (await historyRecordExists(context, RELEASE)
    && sameAddress(context.canonical.contracts.auditorRegistry?.address, checkpoint.auditorRegistryAddress)) {
    await clearPlan(context, RELEASE);
    return false;
  }
  if (DEPLOYMENTS.some(([key]) => !checkpoint.contracts[key]?.transactionHash)) {
    throw new Error('M005 confirmed creation receipts required');
  }
  const { record, current } = activationRecords(context, checkpoint);
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  if (await historyRecordExists(context, RELEASE)) {
    const recorded = await readJson(historyFile(context, RELEASE));
    if (!sameAddress(recorded.contracts.auditorRegistry?.address, checkpoint.auditorRegistryAddress)) {
      throw new Error('M005 history address mismatch');
    }
  }
  await writeActivationRecords(context, record, current);
  await clearPlan(context, RELEASE);
  return true;
}

const deployPhase = {
  id: 'deploy',
  guard: (observation) => observation.state === 'ready',
  signers: () => ['verificationOwner'],
  plan: (context, observation) => ({
    release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
    pointerChanges: {
      ...Object.fromEntries(DEPLOYMENTS.map(([key, field]) => [`current.contracts.${key}`, {
        before: context.canonical.contracts[key]?.address ?? 'not deployed',
        after: observation.deployment.checkpoint[field],
      }])),
      'verificationRegistry.slots': { before: 'empty', after: 'KBF 0, captive 1, TEE 2, billing 3 (empty slots only)' },
      'verificationRewards.audits': { before: 'none', after: 'KBF and billing, pro rata (unlisted audits and zero shares only)' },
      'billingAudits.checkSeverity(4)': { before: 'CRITICAL', after: observation.deployment.checkpoint.excessivePriceSeverity },
      'emissionsGate.minters': { before: 'unchanged', after: 'unchanged (the gate owner adds the V2 minter; README)' },
      'pointsPolicyRegistry.policies': { before: 'unchanged', after: 'unchanged (the registry owner cuts over; README)' },
    },
  }),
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
  checkpointName: 'm005-verification-modules',
  networks: ['base-sepolia', 'base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network) || (options.mode === 'fork-test' && options.network !== 'base-mainnet')) {
      throw new Error('M005 supports Base Sepolia/mainnet dry-run/broadcast and Base mainnet fork-test');
    }
  },
  validateBaseline,
  expectedState: (canonical) => Object.fromEntries(BASELINE.map((name) => [name, canonical.contracts[name].address])),
  observe,
  printStatus: (observation) => {
    const checkpoint = observation.deployment.checkpoint;
    console.log(`M005 state: ${observation.state}; owner ${checkpoint.owner}, deployment nonce N ${checkpoint.deploymentNonce}`);
    console.log(`M005 block hash store: ${checkpoint.blockhashStore}; excessive-price severity: ${checkpoint.excessivePriceSeverity}`);
  },
  expectedSigner: (_role, _context, observation) => observation.deployment.checkpoint.owner,
  environment(context, observation, signers, extra = {}) {
    const checkpoint = observation.deployment.checkpoint;
    return {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      ANTSEED_REGISTRY: checkpoint.registry, EXPECTED_IDENTITY_REGISTRY: checkpoint.identityRegistry,
      SELLER_POOLS: checkpoint.sellerPools, USAGE_ACCOUNTING: checkpoint.usageAccounting,
      POINTS_POLICY_REGISTRY: checkpoint.pointsPolicyRegistry,
      VERIFICATION_OWNER: signers.verificationOwner,
      VERIFICATION_V2_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      EPOCH_BOUNDARIES_BLOCKHASH_STORE: checkpoint.blockhashStore,
      EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: String(checkpoint.allowNoBlockhashStore === true),
      BILLING_EXCESSIVE_PRICE_SEVERITY: checkpoint.excessivePriceSeverity,
      KBF_V2_SHARE_BPS: String(sharesOf(checkpoint).kbfShareBps),
      BILLING_SHARE_BPS: String(sharesOf(checkpoint).billingShareBps),
      ...(context.forkTest ? { FOUNDRY_BROADCAST: path.join(context.receiptDirectory, 'broadcast') } : {}),
    };
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.VERIFICATION_OWNER, observation.deployment.checkpoint.owner)) throw new Error('M005 wrong verificationOwner signer');
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M005 already active; no transactions required. The gate minter and points policy cutover are manual (README).',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    prerequisites: ['M001'],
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
        || first.deployment.checkpoint.transactions.length !== second.deployment.checkpoint.transactions.length
        || sameAddress(first.deployment.checkpoint.blockhashStore, ZERO)) {
        throw new Error('M005 rehearsal must deploy once with a block hash store and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
