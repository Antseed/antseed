import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { call, cast, chainId, firstValue, hasCode, numberValue, sameAddress } from './runtime/chain.mjs';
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
 * M007: TEE attestation audits, one module added to the V2 verification core of M006. Deployed from
 * `VERIFICATION_OWNER` at nonce N, put in slot 1 with bonus-only guardrails, and optionally given its first
 * auditors, all in one broadcast.
 *
 * The checkpoint pins N, the owner, the baseline, the requested settings and the auditor registry's revocation nonce at
 * the first run, so a resumed run always passes the ORIGINAL values to the script.
 */
export const RELEASE = '007-tee-attestation';
export const POLICY_NOTE = 'M007 deploys the TEE attestation module and puts it in module slot 1 of the V2 verification '
  + 'registry with bonus-only guardrails: the slot can never cut points or revoke another module\'s bonus. It changes '
  + 'neither KBF, the rewards, the points policy nor the emissions gate.';
/** The module's ledger key, and its checkpoint address field. */
export const CONTRACT_KEY = 'teeAttestationAudits';
export const ADDRESS_FIELD = 'teeAttestationAuditsAddress';
const CONTRACT_NAME = 'AntseedTeeAttestationAudits';
const TEE_SLOT = 1;
const ZERO = '0x0000000000000000000000000000000000000000';
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TARGET = 'script/migrations/M007TeeAttestation/DeployTeeAttestation.s.sol:M007DeployTeeAttestation';
const MAX_BPS = 10_000;
const SETTINGS_ENV = [
  ['TEE_SLOT_ENABLED', 'teeSlotEnabled'],
  ['TEE_SLOT_MIN_SELLER_CAP_BPS', 'teeSlotMinSellerCapBps'],
  ['TEE_SLOT_MIN_BUYER_CAP_BPS', 'teeSlotMinBuyerCapBps'],
  ['TEE_SLOT_MAX_SELLER_BONUS_BPS', 'teeSlotMaxSellerBonusBps'],
  ['TEE_SLOT_MAX_BUYER_BONUS_BPS', 'teeSlotMaxBuyerBonusBps'],
  ['TEE_SLOT_CAN_REVOKE_BONUSES', 'teeSlotCanRevokeBonuses'],
  ['TEE_AUDITORS', 'auditors'],
];
/** Every setting the deploy script reads with a default (`vm.envOr`). */
export const OPTIONAL_ENV = [...SETTINGS_ENV.map(([name]) => name), 'TEE_BOOTSTRAP_REVOCATION_NONCE'];
const BASELINE = ['registry', 'identityRegistry', 'auditorRegistry', 'verificationRegistry', 'emissionsGate'];

function receiptFile(context, simulated = false) {
  // Foundry names the receipts after the script file, so this name is no other migration's.
  return receiptPath(context, 'DeployTeeAttestation.s.sol', simulated);
}

/**
 * The settings requested at the first run; only those present in `env` are returned. The slot's cap floors
 * and its bonus revocation flag have one allowed value each, so no setting lets the TEE slot cut points.
 */
export function parseSettings(env = process.env) {
  const result = {};
  for (const [name, field] of SETTINGS_ENV) {
    const value = env[name]?.trim();
    if (value === undefined || value === '') continue;
    if (field === 'auditors') {
      const auditors = value.split(',').map((entry) => entry.trim());
      if (auditors.some((entry) => !ADDRESS.test(entry) || sameAddress(entry, ZERO))) {
        throw new Error(`${name} must be a comma-separated list of nonzero addresses`);
      }
      result.auditors = auditors;
    } else if (name.endsWith('_BPS')) {
      if (!/^\d+$/.test(value) || Number(value) > MAX_BPS) throw new Error(`${name} must be an integer from 0 to ${MAX_BPS}`);
      if (name.includes('_MIN_') && Number(value) !== MAX_BPS) {
        throw new Error(`${name} must be ${MAX_BPS}: the TEE slot never cuts points`);
      }
      result[field] = Number(value);
    } else {
      if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
      if (field === 'teeSlotCanRevokeBonuses' && value === 'true') {
        throw new Error(`${name} must be false: the TEE slot never revokes bonuses`);
      }
      result[field] = value === 'true';
    }
  }
  return result;
}

/** Whether two settings are the same: addresses in any case, a list of them, a number or a flag; null is unset. */
function sameValue(left, right) {
  return String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();
}

export function validateBaseline(canonical) {
  for (const name of BASELINE) {
    if (!ADDRESS.test(canonical.contracts?.[name]?.address ?? '')) {
      const hint = name === 'auditorRegistry' || name === 'verificationRegistry' ? '; run M006 first' : '';
      throw new Error(`M007 missing ${name}${hint}`);
    }
  }
  if (!ADDRESS.test(canonical.contracts.kbfAuditsV2?.address ?? '')) throw new Error('M007 missing kbfAuditsV2; run M006 first');
}

/** The constructor arguments, in Solidity order, from the checkpoint or record configuration. */
export function expectedConstructorArguments(config) {
  return [config.auditorRegistry, config.identityRegistry, config.owner];
}

export function recordErrors(record) {
  const config = record.verificationConfiguration?.teeAttestation;
  const contract = record.contracts?.[CONTRACT_KEY];
  if (!config || !contract) return ['M007 requires the TEE attestation contract and configuration'];
  const errors = [];
  for (const key of [...BASELINE, 'owner', ADDRESS_FIELD]) {
    if (!ADDRESS.test(config[key] ?? '') || sameAddress(config[key], ZERO)) errors.push(`M007 invalid ${key}`);
  }
  if (!Number.isSafeInteger(config.deploymentNonce) || config.deploymentNonce < 0) errors.push('M007 invalid nonce');
  if (!sameAddress(contract.address, config[ADDRESS_FIELD])) errors.push(`M007 ${CONTRACT_KEY} address mismatch`);
  if (!sameAddress(contract.owner, config.owner)) errors.push(`M007 ${CONTRACT_KEY} owner mismatch`);
  const expected = expectedConstructorArguments(config);
  const actual = contract.constructorArguments ?? [];
  if (actual.length !== expected.length || expected.some((value, index) => !sameAddress(actual[index], value))) {
    errors.push(`M007 ${CONTRACT_KEY} constructor mismatch`);
  }
  if ((config.teeSlotMinSellerCapBps ?? MAX_BPS) !== MAX_BPS || (config.teeSlotMinBuyerCapBps ?? MAX_BPS) !== MAX_BPS
    || (config.teeSlotCanRevokeBonuses ?? false) !== false) {
    errors.push('M007 slot is not bonus-only');
  }
  return errors;
}

/** The module's create and the owner's calls that wire it: its slot and its auditors' roles. */
function collectReceipts(context, checkpoint) {
  return collectDeploymentReceipts({
    context, checkpoint, receiptFile: receiptFile(context), contractNames: { [CONTRACT_NAME]: CONTRACT_KEY },
    deployments: [[CONTRACT_KEY, ADDRESS_FIELD], ...['verificationRegistry', 'auditorRegistry'].map((key) => [key, key])], label: 'M007',
  });
}

/**
 * What the module must read back. Once `recorded`, only what can never change: the owner may since have
 * handed it over or moved it to another auditor registry.
 */
export function wiringReads(checkpoint, { recorded = false } = {}) {
  return {
    'emissionsGate()(address)': checkpoint.emissionsGate,
    'identityRegistry()(address)': checkpoint.identityRegistry,
    ...(recorded ? {} : { 'auditorRegistry()(address)': checkpoint.auditorRegistry }),
  };
}

/** The module's local build, creation and runtime code: a plan names it, and a broadcast must compile the same one. */
async function builtArtifactHash() {
  const found = await findArtifact(await buildArtifactIndex(), CONTRACT_KEY);
  if (!found) throw new Error(`M007 missing ${CONTRACT_KEY} artifact; run forge build`);
  const { bytecode, deployedBytecode } = found.artifact;
  return createHash('sha256').update(`${bytecode?.object ?? ''}:${deployedBytecode?.object ?? ''}`).digest('hex');
}

/** What the dry-run plan records and a first broadcast must still find. */
function deploymentInputs(checkpoint) {
  const settings = SETTINGS_ENV.map(([, field]) => field);
  return Object.fromEntries(['owner', 'deploymentNonce', ADDRESS_FIELD, ...BASELINE, 'bootstrapRevocationNonce', ...settings]
    .map((key) => [key, checkpoint[key] ?? null]));
}

function readRevocationNonce(rpcUrl, auditorRegistry, read = call) {
  return Number(firstValue(read(rpcUrl, auditorRegistry, 'revocationNonce()(uint256)').trim()));
}

/** The slot as `(module, enabled, minSellerCap, minBuyerCap, maxSellerBonus, maxBuyerBonus, canRevokeBonuses)`. */
export function parseModuleSlot(output) {
  const values = String(output).trim().replace(/^\(|\)$/g, '').split(',').map((value) => firstValue(value.trim()));
  if (values.length !== 7 || !ADDRESS.test(values[0])) throw new Error(`M007 cannot read slot ${TEE_SLOT}: ${output}`);
  return {
    module: values[0], minSellerCapBps: Number(values[2]), minBuyerCapBps: Number(values[3]), canRevokeBonuses: values[6] === 'true',
  };
}

function readSlot(rpcUrl, registry, read = call) {
  return parseModuleSlot(read(rpcUrl, registry, 'moduleSlot(uint8)((address,bool,uint16,uint16,uint16,uint16,bool))', [String(TEE_SLOT)]));
}

/**
 * Whether the module holds slot 1 and every requested auditor has the TEE role. An empty slot or a missing
 * role keeps the deployment `'ready'`, so an interrupted broadcast resumes; once the auditor registry revoked anybody
 * since the first run, roles are the owner's. A slot that holds another module, or that could cut points,
 * stops the run: no resume may record it. Only asked until the release is in history (`observe`).
 */
export function wired(rpcUrl, checkpoint, read = call) {
  const slot = readSlot(rpcUrl, checkpoint.verificationRegistry, read);
  if (sameAddress(slot.module, ZERO)) return false;
  if (!sameAddress(slot.module, checkpoint[ADDRESS_FIELD])) throw new Error(`M007 slot ${TEE_SLOT} holds another module (${slot.module})`);
  if (slot.minSellerCapBps !== MAX_BPS || slot.minBuyerCapBps !== MAX_BPS || slot.canRevokeBonuses) {
    throw new Error(`M007 slot ${TEE_SLOT} is not bonus-only`);
  }
  const auditors = checkpoint.auditors ?? [];
  const auditorRegistry = checkpoint.auditorRegistry;
  if (auditors.length === 0 || readRevocationNonce(rpcUrl, auditorRegistry, read) !== checkpoint.bootstrapRevocationNonce) return true;
  const role = numberValue(read(rpcUrl, auditorRegistry, 'ROLE_TEE_ATTESTATION()(uint32)'));
  return auditors.every((auditor) => (numberValue(read(rpcUrl, auditorRegistry, 'roles(address)(uint32)', [auditor])) & role) === role);
}

/**
 * Whether the history already records this deployment; from then on the owner may change any of its wiring.
 * Throws when the record is invalid or names another contract.
 */
async function recordedInHistory(context, checkpoint) {
  if (!(await historyRecordExists(context, RELEASE))) return false;
  const record = await readJson(historyFile(context, RELEASE));
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
  if (!sameAddress(record.contracts[CONTRACT_KEY].address, checkpoint[ADDRESS_FIELD])) throw new Error('M007 history address mismatch');
  return true;
}

function predictAddress(rpcUrl, owner, deploymentNonce) {
  const address = cast(rpcUrl, ['compute-address', owner, '--nonce', String(deploymentNonce)]).match(/0x[0-9a-fA-F]{40}/)?.[0];
  if (!address) throw new Error('M007 could not compute deployment address');
  return address;
}

async function firstCheckpoint(context) {
  const { rpcUrl, expected, canonical } = context;
  if (canonical.contracts[CONTRACT_KEY]) throw new Error('M007 TEE attestation exists without its history record');
  const file = receiptFile(context);
  if (await fileExists(file)) {
    const broadcast = await readJson(file);
    if (broadcast.transactions?.some((transaction) => transaction.contractName === CONTRACT_NAME)) {
      throw new Error('M007 prior broadcast exists; restore its checkpoint or history before continuing');
    }
  }
  const owner = verificationOwner();
  const settings = parseSettings();
  if (!sameAddress(call(rpcUrl, expected.verificationRegistry, 'owner()(address)'), owner)) {
    throw new Error('M007 VERIFICATION_OWNER does not own the verification registry');
  }
  if (settings.auditors && !sameAddress(call(rpcUrl, expected.auditorRegistry, 'owner()(address)'), owner)) {
    throw new Error('M007 VERIFICATION_OWNER does not own the auditor registry');
  }
  const { module } = readSlot(rpcUrl, expected.verificationRegistry);
  if (!sameAddress(module, ZERO)) throw new Error(`M007 slot ${TEE_SLOT} already holds a module (${module})`);
  // N is fixed here, once: every later run resumes from this checkpoint with the same N.
  const deploymentNonce = numberValue(cast(rpcUrl, ['nonce', owner, '--block', 'pending']));
  return {
    ...expected, owner, deploymentNonce, [ADDRESS_FIELD]: predictAddress(rpcUrl, owner, deploymentNonce),
    ...settings, bootstrapRevocationNonce: readRevocationNonce(rpcUrl, expected.auditorRegistry),
    sourceCommit: sourceCommit(), contracts: {}, transactions: [],
  };
}

async function observe(context) {
  const { rpcUrl, expected, canonical } = context;
  if (chainId(rpcUrl) !== canonical.chainId) throw new Error('M007 wrong RPC chain');
  if (!hasCode(rpcUrl, expected.registry) || !hasCode(rpcUrl, expected.identityRegistry)
    || !sameAddress(call(rpcUrl, expected.registry, 'identityRegistry()(address)'), expected.identityRegistry)) {
    throw new Error('M007 registry or identity registry mismatch');
  }
  for (const name of ['auditorRegistry', 'verificationRegistry']) {
    if (!hasCode(rpcUrl, expected[name]) || !sameAddress(call(rpcUrl, expected[name], 'emissionsGate()(address)'), expected.emissionsGate)) {
      throw new Error(`M007 ${name} mismatch`);
    }
  }
  let checkpoint = await readCheckpoint(context, RELEASE, (record) => ({
    ...record.verificationConfiguration.teeAttestation,
    sourceCommit: record.sourceCommit, contracts: record.contracts, transactions: record.transactions,
  }));
  if (checkpoint && !checkpoint[ADDRESS_FIELD]) {
    throw new Error(`M007 checkpoint ${context.checkpointFile} is not a ${RELEASE} checkpoint; move it aside`);
  }
  if (!checkpoint) {
    checkpoint = await firstCheckpoint(context);
  } else {
    if (BASELINE.some((key) => !sameAddress(checkpoint[key], expected[key]))) throw new Error('M007 checkpoint baseline mismatch');
    if (Object.entries(parseSettings()).some(([field, value]) => !sameValue(value, checkpoint[field]))) {
      throw new Error('M007 settings differ from the original deployment; change them on the contracts instead');
    }
  }
  // Once recorded, bootstrap is over: a disabled slot, a removed auditor or a new owner is the owner's choice, not
  // a resume, and a later broadcast file is another deployment's.
  const recorded = await recordedInHistory(context, checkpoint);
  // Until then the module must share the auditors KBF V2 uses now: its owner may have moved it to another registry since the
  // ledger was written, and the module and its auditors' roles would go to the old one.
  if (!recorded && !sameAddress(call(rpcUrl, canonical.contracts.kbfAuditsV2.address, 'auditorRegistry()(address)'), checkpoint.auditorRegistry)) {
    throw new Error('M007 kbfAuditsV2 uses another auditor registry than the planned one; stopped before sending anything');
  }
  if (!recorded) checkpoint = await collectReceipts(context, checkpoint);
  if (!recorded && process.env.VERIFICATION_OWNER !== undefined && !sameAddress(verificationOwner(), checkpoint.owner)) {
    throw new Error('M007 VERIFICATION_OWNER differs from the original deployment');
  }
  const deployed = hasCode(rpcUrl, checkpoint[ADDRESS_FIELD]);
  if (!deployed && (checkpoint.contracts[CONTRACT_KEY]
    || numberValue(cast(rpcUrl, ['nonce', checkpoint.owner, '--block', 'pending'])) !== checkpoint.deploymentNonce)) {
    throw new Error('M007 deployment is missing or its nonce is in use; reconcile the original broadcast');
  }
  if (deployed) {
    await checkDeployed({
      id: 'M007', rpcUrl, artifacts: await buildArtifactIndex(), key: CONTRACT_KEY, address: checkpoint[ADDRESS_FIELD],
      owner: recorded ? null : checkpoint.owner, wiring: wiringReads(checkpoint, { recorded }),
    });
    if (!checkpoint.contracts[CONTRACT_KEY]) throw new Error(`M007 restore confirmed ${CONTRACT_KEY} deployment receipts before continuing`);
  }
  const active = deployed && (recorded || wired(rpcUrl, checkpoint));
  return { state: active ? 'active' : 'ready', deployment: { checkpoint } };
}

export function activationRecords(context, checkpoint) {
  const { sourceCommit: commit, contracts, transactions, artifactHash: _artifactHash, ...configuration } = checkpoint;
  const verificationConfiguration = { ...context.canonical.verificationConfiguration, teeAttestation: configuration };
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
  if (await recordedInHistory(context, checkpoint)
    && sameAddress(context.canonical.contracts[CONTRACT_KEY]?.address, checkpoint[ADDRESS_FIELD])) {
    await clearPlan(context, RELEASE);
    return false;
  }
  if (!checkpoint.contracts[CONTRACT_KEY]?.transactionHash) throw new Error('M007 confirmed creation receipt required');
  const { record, current } = activationRecords(context, checkpoint);
  const errors = recordErrors(record);
  if (errors.length) throw new Error(errors.join('\n'));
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
        throw new Error(`M007 started at commit ${checkpoint.sourceCommit}, not ${commit}; check that commit out to finish the interrupted deployment`);
      }
      return;
    }
    const reviewed = await readPlan(context, RELEASE);
    if (!reviewed?.inputs) throw new Error('M007 requires a reviewed --dry-run plan before broadcasting; run with --dry-run first');
    const inputs = deploymentInputs(checkpoint);
    const drift = reviewed.sourceCommit !== commit ? 'sourceCommit' : Object.keys(inputs).find((key) => !sameValue(reviewed.inputs[key], inputs[key]));
    if (drift) {
      throw new Error(`M007 differs from the reviewed dry-run plan (${drift}); re-run --dry-run and review the updated plan before broadcasting`);
    }
  },
  plan: (context, observation) => {
    const checkpoint = observation.deployment.checkpoint;
    return {
      release: RELEASE, phaseId: 'deploy', simulationFile: receiptFile(context, true),
      inputs: { ...deploymentInputs(checkpoint), artifactHash: checkpoint.artifactHash },
      pointerChanges: {
        [`current.contracts.${CONTRACT_KEY}`]: {
          before: context.canonical.contracts[CONTRACT_KEY]?.address ?? 'not deployed', after: checkpoint[ADDRESS_FIELD],
        },
        'verificationRegistry.slots': { before: `slot ${TEE_SLOT} empty`, after: `TEE attestation in slot ${TEE_SLOT}, bonus-only (an empty slot only)` },
        'auditorRegistry.roles': {
          before: 'unchanged',
          after: checkpoint.auditors?.length ? `ROLE_TEE_ATTESTATION added for ${checkpoint.auditors.join(', ')}` : 'unchanged',
        },
      },
    };
  },
  async run(context, mode, environment, observation, wallet) {
    const { checkpoint } = observation.deployment;
    // `out` is the directory the hash is read from, whatever FOUNDRY_OUT says.
    const env = { ...environment, FOUNDRY_OUT: 'out' };
    await assertDotEnvMatches(OPTIONAL_ENV, env);
    if (mode === 'broadcast') {
      // Files already in `out` say nothing about what `forge script` would compile, so build first, then compare.
      buildForgeContracts({ env, replaceEnv: true });
      const artifactHash = await builtArtifactHash();
      const resumed = await fileExists(context.checkpointFile);
      const expected = resumed ? checkpoint.artifactHash
        : context.forkTest ? artifactHash : (await readPlan(context, RELEASE))?.inputs?.artifactHash;
      if (artifactHash !== expected) {
        throw new Error(`M007 bytecode differs from ${resumed
          ? 'the build this deployment started with; restore the Foundry version and settings of the first broadcast, then rebuild out/ from the repo root: (cd packages/contracts && FOUNDRY_OUT=out forge build --via-ir)'
          : 'the reviewed dry-run build; re-run --dry-run and review before broadcasting'}`);
      }
      if (!resumed) {
        checkpoint.artifactHash = artifactHash;
        await writeCheckpoint(context, checkpoint);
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
      if (mode === 'broadcast') await collectReceipts(context, checkpoint);
    }
    if (mode === 'dry-run') {
      if (!(await fileExists(simulation))) throw new Error(`M007 dry run wrote no simulation at ${simulation}; there is no plan to review`);
      // The plan names the build this simulation just compiled.
      checkpoint.artifactHash = await builtArtifactHash();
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
  checkpointName: 'm007-tee-attestation',
  networks: ['base-mainnet'],
  releases: [RELEASE],
  phases: [deployPhase],
  validateOptions(options) {
    if (!this.networks.includes(options.network)) throw new Error('M007 supports base-mainnet only, as M006 does');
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
    const env = {
      ...process.env, ...extra, EXPECTED_CHAIN_ID: String(context.canonical.chainId),
      ANTSEED_REGISTRY: checkpoint.registry, EXPECTED_IDENTITY_REGISTRY: checkpoint.identityRegistry,
      AUDITOR_REGISTRY: checkpoint.auditorRegistry, VERIFICATION_REGISTRY: checkpoint.verificationRegistry,
      VERIFICATION_OWNER: signers.verificationOwner,
      TEE_DEPLOYMENT_NONCE: String(checkpoint.deploymentNonce),
      TEE_BOOTSTRAP_REVOCATION_NONCE: String(checkpoint.bootstrapRevocationNonce),
      // Where `receiptFile` reads, whatever FOUNDRY_BROADCAST says: receipts written elsewhere would look like none.
      FOUNDRY_BROADCAST: path.join(context.forkTest ? context.receiptDirectory : CONTRACTS_ROOT, 'broadcast'),
    };
    for (const [name, field] of SETTINGS_ENV) {
      const value = checkpoint[field];
      if (value === undefined || value === null) delete env[name];
      else env[name] = String(value);
    }
    return env;
  },
  verifyRoles(context, observation, environment) {
    if (!sameAddress(environment.VERIFICATION_OWNER, observation.deployment.checkpoint.owner)) throw new Error('M007 wrong verificationOwner signer');
    if (!context.forkTest) requireEnvironment(['BASESCAN_API_KEY'], environment);
  },
  finalize,
  idleMessage: () => 'M007 already active; no transactions required.',
  recordErrors,
  allowedDirtyReleases: () => [],
  rehearsal: {
    prerequisites: ['M006'],
    async run({ runMigration: drive }) {
      // Anvil account 1: the owner M006's rehearsal deploys the core from.
      const owner = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
      const rehearsalEnv = { VERIFICATION_OWNER: owner, TEE_AUDITORS: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' };
      const overrides = { signers: { verificationOwner: `unlocked:${owner}` } };
      const previous = Object.fromEntries(Object.keys(rehearsalEnv).map((name) => [name, process.env[name]]));
      Object.assign(process.env, rehearsalEnv);
      let first;
      let second;
      try {
        first = await drive(overrides);
        second = await drive(overrides);
      } finally {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
      if (first.state !== 'active' || second.state !== 'active'
        || !sameAddress(first.deployment.checkpoint[ADDRESS_FIELD], second.deployment.checkpoint[ADDRESS_FIELD])
        || first.deployment.checkpoint.transactions.length !== second.deployment.checkpoint.transactions.length) {
        throw new Error('M007 rehearsal must deploy once and repeat as an active no-op');
      }
    },
  },
  run: (options, overrides) => runMigration(migration, options, overrides),
};
