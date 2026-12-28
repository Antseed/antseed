import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import fsPromises, { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { broadcastPath, mergeBroadcast, parseBroadcast, receiptPath, runForgeScript } from './deployments/runtime/foundry.mjs';

import {
  buildMigrationRegistry,
  buildReleaseOwners,
  deploymentMigrations,
  getDeploymentMigration,
  parseDeployArgs,
} from './deployments/index.mjs';
import {
  buildActivationRecord,
  classifyM001,
  migration,
  shouldRunM001Cutover,
  validateM001Baseline,
  validateM001Options,
} from './deployments/m001.mjs';
import {
  classifyM002,
  DEFAULT_RELEASE_BPS,
  migration as m002,
  validateM002Baseline,
  validateM002Options,
} from './deployments/m002.mjs';
import {
  classifyM004,
  confirmedLockBroadcasts,
  recordErrors as m004RecordErrors,
  validateM004Options,
} from './deployments/m004.mjs';
import { writeJsonAtomic, writeJsonOnce } from './deployments/runtime/artifacts.mjs';
import { forgeSupportsEtherscanApiVersion } from './deployments/runtime/foundry.mjs';
import { applyContractAliases, buildReleaseRecord, currentRelease, historyRecordExists, loadContext, readCheckpoint, validateArtifacts, writeActivationRecords } from './deployments/runtime/ledger.mjs';
import { executePhases, runMigration } from './deployments/runtime/runner.mjs';
import { withAnvilFork } from './deployments/runtime/anvil.mjs';
import { resolveRehearsal, runRehearsal } from './deployments/runtime/rehearsal.mjs';
import { CANONICAL_DEPLOYMENTS_ROOT, CONTRACTS_ROOT } from './deployments/runtime/paths.mjs';
import {
  PAUSE_LEAD_SECONDS,
  cutoverSchedule,
  pauseDecision,
  runCutover,
  verifyPointers,
} from './deployments/m001-cutover.mjs';
import { recordErrors } from './validate-contract-deployments.mjs';
import { assertSignerOwners, parseSignerSpecs, resolveSigners, signerEnvironment } from './deployments/runtime/signers.mjs';
import { parseSandboxArgs } from './m001-sandbox.mjs';
import { renderNetwork } from './generate-contract-chain-config.mjs';
import {
  activationRecords as m005ActivationRecords, classifyM005, migration as m005, parseBuyerBpsAboveCap, parseCommitmentEpochs,
  parsePointsPerAnts,
  RELEASE as M005_RELEASE, stakeBackedOwner,
} from './deployments/m005.mjs';
import { keccak256, toUtf8Bytes } from 'ethers';
import {
  activationRecords as m006ActivationRecords, DEPLOYMENTS as M006_DEPLOYMENTS, expectedConstructorArguments as m006ConstructorArguments,
  migration as m006, parseOptionalWiring as parseM006OptionalWiring,
  OPTIONAL_ENV as M006_OPTIONAL_ENV, RELEASE as M006_RELEASE, V2_MINTER_ID, wired as m006Wired,
} from './deployments/m006.mjs';
import {
  activationRecords as m007ActivationRecords, expectedConstructorArguments as m007ConstructorArguments, migration as m007,
  OPTIONAL_ENV as M007_OPTIONAL_ENV, parseSettings as parseM007Settings, RELEASE as M007_RELEASE, wired as m007Wired,
} from './deployments/m007.mjs';
import {
  activationRecords as m008ActivationRecords, collectReceipts as m008CollectReceipts, DEPLOYMENTS as M008_DEPLOYMENTS, expectedConstructorArguments as m008ConstructorArguments,
  migration as m008, parseWiring as parseM008Wiring, OPTIONAL_ENV as M008_OPTIONAL_ENV, RELEASE as M008_RELEASE, resolveBlockhashStore,
  wired as m008Wired,
} from './deployments/m008.mjs';
import { assertDotEnvMatches } from './deployments/runtime/env.mjs';
import { activationRecords, DEPLOYMENTS, migration as m003, parseBonusBps, rejectAuditorList, RELEASE as M003_RELEASE, verificationOwner } from './deployments/m003.mjs';

const ADDRESS = {
  registry: '0x0000000000000000000000000000000000000001',
  ants: '0x0000000000000000000000000000000000000002',
  channels: '0x0000000000000000000000000000000000000003',
  legacyEmissions: '0x0000000000000000000000000000000000000004',
  legacyStaking: '0x0000000000000000000000000000000000000005',
  usageAccounting: '0x0000000000000000000000000000000000000006',
  sellerRegistry: '0x0000000000000000000000000000000000000007',
  sellerRewardsPool: '0x00000000000000000000000000000000000000ee',
  pointsPolicyRegistry: '0x00000000000000000000000000000000000000f1',
  verificationPointsPolicy: '0x00000000000000000000000000000000000000f2',
};

const REHEARSAL_FORK = { rpcEnv: 'ANTSEED_TEST_FORK_RPC_URL', forkBlockNumber: 123, chainId: 8453 };
const REHEARSAL_OPTIONS = { migration: 'M004', network: 'base-mainnet', mode: 'fork-test', signers: {} };

function rehearsalMigration(id, prerequisites = [], fork) {
  return { id, rehearsal: { prerequisites, fork, async run() {} } };
}

test('resolves rehearsal prerequisites once, in order, inheriting the pinned fork', () => {
  const first = rehearsalMigration('M001', [], REHEARSAL_FORK);
  const second = rehearsalMigration('M002', ['M001']);
  const third = rehearsalMigration('M003', ['M001']);
  const target = rehearsalMigration('M004', ['M002', 'M003']);
  const registry = new Map([first, second, third, target].map((entry) => [entry.id, entry]));
  const result = resolveRehearsal(target, REHEARSAL_OPTIONS, registry);
  assert.deepEqual(result.migrations.map((entry) => entry.id), ['M001', 'M002', 'M003', 'M004']);
  assert.deepEqual(result.fork, REHEARSAL_FORK);
  assert.deepEqual(resolveRehearsal(first, REHEARSAL_OPTIONS, registry).migrations, [first]);
});

test('rejects invalid rehearsal declarations before loading environment or starting Anvil', async () => {
  const first = rehearsalMigration('M001', [], REHEARSAL_FORK);
  const registry = new Map([[first.id, first]]);
  const cases = [
    [rehearsalMigration('M002', ['M009']), /unknown rehearsal prerequisite M009/],
    [rehearsalMigration('M002', ['M002']), /Cyclic rehearsal prerequisite/],
    [{ id: 'M002' }, /no rehearsal hook/],
    [rehearsalMigration('M002', 'M001'), /prerequisites must be an array/],
    [rehearsalMigration('M002'), /no rehearsal fork configuration/],
    [rehearsalMigration('M002', [], { ...REHEARSAL_FORK, forkBlockNumber: undefined }), /pinned rehearsal fork/],
    [rehearsalMigration('M002', ['M001'], { ...REHEARSAL_FORK, chainId: 1 }), /fork conflicts/],
  ];
  for (const [target, expected] of cases) {
    registry.set(target.id, target);
    await assert.rejects(runRehearsal(target, REHEARSAL_OPTIONS, {
      registry,
      runMigration() { assert.fail('must not drive a migration'); },
    }, {
      loadDotEnv() { assert.fail('must validate before loading environment'); },
      withAnvilFork() { assert.fail('must not start Anvil'); },
    }), expected);
  }
  first.rehearsal.prerequisites = ['M002'];
  const target = rehearsalMigration('M002', ['M001']);
  registry.set(target.id, target);
  assert.throws(() => resolveRehearsal(target, REHEARSAL_OPTIONS, registry), /Cyclic rehearsal prerequisite/);
});

test('validates the network for prerequisite rehearsals and preserves M001 standalone configuration', () => {
  const target = rehearsalMigration('M002', ['M001']);
  const registry = new Map([[migration.id, migration]]);
  assert.throws(() => resolveRehearsal(target, {
    ...REHEARSAL_OPTIONS, network: 'base-sepolia',
  }, registry), /Base Sepolia.*Base mainnet.*fork-test/);
  const result = resolveRehearsal(migration, { ...REHEARSAL_OPTIONS, migration: 'M001' }, registry);
  assert.deepEqual(result.migrations, [migration]);
  assert.equal(result.fork.rpcEnv, 'BASE_MAINNET_RPC_URL');
  assert.equal(result.fork.forkBlockNumber, 50_571_469);
  assert.equal(result.fork.chainId, 8453);
});

test('M001 rehearsal retains its fixtures, epoch advancement, activation, and no-op check', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m001-hook-'));
  const calls = [];
  const driven = [];
  const previousVerifier = process.env.SP1_VERIFIER;
  delete process.env.SP1_VERIFIER;
  t.after(async () => {
    if (previousVerifier === undefined) delete process.env.SP1_VERIFIER;
    else process.env.SP1_VERIFIER = previousVerifier;
    await rm(directory, { recursive: true, force: true });
  });
  await writeJsonAtomic(path.join(directory, 'base-mainnet', 'current.json'), {
    network: 'base-mainnet',
    contracts: Object.fromEntries(['registry', 'antsToken', 'channels', 'emissions', 'staking']
      .map((key) => [key, { address: ADDRESS.registry }])),
  });
  mockCast(t, (args) => {
    assert.ok(args.includes('http://127.0.0.1:9999'));
    calls.push(args);
    if (args.includes('--create')) return JSON.stringify({ contractAddress: ADDRESS.channels });
    return ADDRESS.registry;
  });
  await migration.rehearsal.run({
    rpcUrl: 'http://127.0.0.1:9999',
    outputRoot: directory,
    network: 'base-mainnet',
    async runMigration(overrides) {
      driven.push(overrides);
      return driven.length === 1
        ? { state: 'awaiting-epoch', deployment: { checkpoint: { cutoverTimestamp: 2000 } } }
        : { state: 'active' };
    },
  });
  assert.equal(driven.length, 3);
  assert.ok(driven.every((overrides) => overrides === driven[0]));
  assert.equal(driven[0].environment.SP1_VERIFIER, ADDRESS.channels);
  assert.equal(driven[0].environment.SP1_VERIFIER_HASH, `0x${'0'.repeat(63)}1`);
  assert.equal(driven[0].environment.WASH_TRADING_REGISTRY, undefined);
  assert.deepEqual(Object.keys(driven[0].signers), [
    'deployer', 'registryOwner', 'channelsOwner', 'sellerRewardsPoolOwner', 'diemStaker',
  ]);
  assert.ok(Object.values(driven[0].signers).every((signer) => signer.startsWith('unlocked:')));
  assert.equal(calls.filter((args) => args.includes('transferOwnership(address)')).length, 5);
  assert.ok(calls.some((args) => args[1] === 'anvil_setNextBlockTimestamp' && args[2] === '2001'));
  assert.ok(calls.some((args) => args[1] === 'anvil_impersonateAccount'
    && `unlocked:${args[2]}` === driven[0].signers.diemStaker));
});

for (const failPrerequisite of [false, true]) {
  test(`rehearsals isolate their ledger and clean up Anvil on ${failPrerequisite ? 'failure' : 'success'}`, async (t) => {
    const canonicalRoot = await mkdtemp(path.join(tmpdir(), 'antseed-rehearsal-baseline-'));
    const logs = [];
    const calls = [];
    let outputRoot;
    let stopped = false;
    let environmentLoaded = false;
    const previousRpc = process.env[REHEARSAL_FORK.rpcEnv];
    delete process.env[REHEARSAL_FORK.rpcEnv];
    t.mock.method(console, 'log', (message) => logs.push(message));
    t.after(async () => {
      if (previousRpc === undefined) delete process.env[REHEARSAL_FORK.rpcEnv];
      else process.env[REHEARSAL_FORK.rpcEnv] = previousRpc;
      await rm(canonicalRoot, { recursive: true, force: true });
      if (outputRoot) await rm(outputRoot, { recursive: true, force: true });
    });
    const baseline = { release: '000-baseline', network: 'base-mainnet' };
    const canonicalFile = path.join(canonicalRoot, 'base-mainnet', 'current.json');
    await writeJsonAtomic(canonicalFile, baseline);
    const first = rehearsalMigration('M001', [], REHEARSAL_FORK);
    const second = rehearsalMigration('M002', ['M001']);
    for (const current of [first, second]) {
      current.expectedState = (canonical) => canonical;
      current.rehearsal.run = async (context) => {
        outputRoot ??= context.outputRoot;
        assert.equal(context.outputRoot, outputRoot);
        assert.equal(context.rpcUrl, 'http://127.0.0.1:9999');
        assert.equal(context.network, 'base-mainnet');
        await context.runMigration({
          signers: { deployer: `unlocked:${ADDRESS.registry}` },
          environment: { FIXTURE: current.id },
          rpcUrl: 'https://must-not-be-used',
          outputRoot: canonicalRoot,
          canonicalRoot,
          forkTest: false,
        });
        if (failPrerequisite && current.id === 'M001') throw new Error('prerequisite failed');
      };
    }
    const run = runRehearsal(second, {
      ...REHEARSAL_OPTIONS, migration: 'M002', signers: { deployer: 'account:live-wallet' },
    }, {
      registry: new Map([[first.id, first], [second.id, second]]),
      async runMigration(current, options, overrides) {
        assert.equal(environmentLoaded, true);
        assert.equal(options.mode, 'broadcast');
        assert.equal(options.migration, current.id);
        assert.deepEqual(options.signers, {});
        assert.equal(overrides.rpcUrl, 'http://127.0.0.1:9999');
        assert.equal(overrides.forkTest, true);
        assert.equal(overrides.outputRoot, outputRoot);
        assert.equal(overrides.canonicalRoot, outputRoot);
        assert.notEqual(outputRoot, canonicalRoot);
        assert.equal(overrides.environment.FIXTURE, current.id);
        assert.deepEqual(overrides.signers, { deployer: `unlocked:${ADDRESS.registry}` });
        const context = await loadContext(current, options.network, overrides);
        assert.equal(context.canonical.release, calls.length ? 'M001-active' : '000-baseline');
        if (calls.length) {
          assert.equal(await historyRecordExists(context, 'M001-active'), true);
        }
        calls.push(current.id);
        await writeJsonAtomic(path.join(outputRoot, options.network, 'current.json'), { release: `${current.id}-active` });
        await writeJsonOnce(path.join(outputRoot, options.network, 'history', `${current.id}-active.json`), { release: `${current.id}-active` });
      },
    }, {
      canonicalRoot,
      async loadDotEnv() {
        environmentLoaded = true;
        process.env[REHEARSAL_FORK.rpcEnv] = 'https://test-fork-source';
      },
      withAnvilFork: (request, body) => withAnvilFork(request, body, {
        availablePort: async () => 9999,
        spawn(command, args) {
          assert.equal(environmentLoaded, true);
          assert.equal(command, 'anvil');
          assert.ok(args.includes('https://test-fork-source'));
          assert.ok(args.includes('123'));
          return { kill(signal) { assert.equal(signal, 'SIGTERM'); stopped = true; } };
        },
        waitForAnvil: async () => {},
      }),
    });
    if (failPrerequisite) await assert.rejects(run, /prerequisite failed/);
    else await run;
    assert.equal(stopped, true);
    assert.deepEqual(calls, failPrerequisite ? ['M001'] : ['M001', 'M002']);
    assert.deepEqual(JSON.parse(await readFile(canonicalFile, 'utf8')), baseline);
    assert.equal(JSON.parse(await readFile(path.join(outputRoot, 'base-mainnet', 'current.json'), 'utf8')).release,
      failPrerequisite ? 'M001-active' : 'M002-active');
    assert.ok(logs.some((message) => message.includes(outputRoot)));
    assert.equal(logs.some((message) => message.includes('fork test passed')), !failPrerequisite);
  });
}

test('temporary canonical roots never regenerate repository chain configuration', (t) => {
  const calls = [];
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ command, args, root: options.env.CONTRACT_DEPLOYMENTS_ROOT });
    return { status: 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const temporary = path.join(tmpdir(), 'rehearsal-ledger');
  validateArtifacts({ outputRoot: temporary, canonicalRoot: temporary });
  assert.deepEqual(calls, [{ command: 'node', args: ['scripts/validate-contract-deployments.mjs'], root: temporary }]);
  calls.length = 0;
  validateArtifacts({ outputRoot: CANONICAL_DEPLOYMENTS_ROOT, canonicalRoot: CANONICAL_DEPLOYMENTS_ROOT });
  assert.deepEqual(calls.map((entry) => entry.args[0]), [
    'scripts/generate-contract-chain-config.mjs', 'scripts/validate-contract-deployments.mjs',
  ]);
});

for (const mode of ['dry-run', 'broadcast']) {
  test(`${mode} does not resolve or execute rehearsal prerequisites`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'antseed-non-rehearsal-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await writeJsonAtomic(path.join(directory, 'base-mainnet', 'current.json'), { release: 'active' });
    const current = {
      ...rehearsalMigration('M002', ['MISSING']),
      expectedState: (canonical) => canonical,
      observe: async () => ({ state: 'active' }),
      phases: [],
      printStatus() {},
      idleMessage: () => 'already active',
    };
    current.rehearsal.run = () => assert.fail('must not rehearse during ordinary deployment');
    const result = await runMigration(current, { ...REHEARSAL_OPTIONS, mode }, {
      canonicalRoot: directory, outputRoot: directory, rpcUrl: 'http://unused',
    });
    assert.equal(result.state, 'active');
  });
}

function observation(overrides = {}) {
  return {
    expected: {
      registry: ADDRESS.registry,
      antsToken: ADDRESS.ants,
      channels: ADDRESS.channels,
      legacyEmissions: ADDRESS.legacyEmissions,
      legacyStaking: ADDRESS.legacyStaking,
    },
    registry: {
      antsToken: ADDRESS.ants,
      channels: ADDRESS.channels,
      emissions: ADDRESS.legacyEmissions,
      staking: ADDRESS.legacyStaking,
    },
    antsRegistry: ADDRESS.registry,
    legacyEmissionsRegistry: ADDRESS.registry,
    channelsPaused: false,
    currentEpoch: 10,
    deployment: null,
    ...overrides,
  };
}

function deployed(overrides = {}) {
  return {
    valid: true,
    usageAccounting: ADDRESS.usageAccounting,
    sellerRegistry: ADDRESS.sellerRegistry,
    effectiveEpoch: 11,
    ...overrides,
  };
}

test('parses the explicit deployment modes', () => {
  assert.deepEqual(parseDeployArgs(['M001', '--network', 'base-sepolia', '--dry-run']), {
    migration: 'M001',
    network: 'base-sepolia',
    mode: 'dry-run',
    signers: {},
  });
  assert.deepEqual(
    parseDeployArgs(['M001', '--network', 'base-sepolia', '--broadcast', '--signer', 'deployer=account:deployer']).signers,
    { deployer: 'account:deployer' },
  );
  assert.equal(parseDeployArgs(['m001', '--network', 'base-sepolia', '--broadcast']).mode, 'broadcast');
  assert.equal(parseDeployArgs(['--', 'M001', '--network', 'base-sepolia', '--broadcast']).mode, 'broadcast');
  assert.equal(parseDeployArgs(['M001', '--network', 'base-mainnet', '--fork-test']).mode, 'fork-test');
});

test('parses M001 sandbox options without starting Anvil', () => {
  const parsed = parseSandboxArgs(['up', '--port', '18545', '--out', 'tmp/sandbox']);
  assert.equal(parsed.command, 'up');
  assert.equal(parsed.port, 18545);
  assert.equal(parsed.out.endsWith(path.join('tmp', 'sandbox')), true);
});

test('renders recognized-usage deployment fields into chain config', () => {
  const rendered = renderNetwork({ chainId: 8453, contracts: {
    registry: { address: ADDRESS.registry },
    legacyStaking: { address: ADDRESS.legacyStaking },
    legacyEmissionsV1: { address: ADDRESS.legacyEmissions },
    usageAccounting: { address: ADDRESS.usageAccounting },
    sellerRegistry: { address: ADDRESS.sellerRegistry },
  } });
  assert.equal(rendered.registryContractAddress, ADDRESS.registry);
  assert.equal(rendered.legacyStakingContractAddress, ADDRESS.legacyStaking);
  assert.equal(rendered.legacyEmissionsV1ContractAddress, ADDRESS.legacyEmissions);
  assert.equal(rendered.usageAccountingAddress, ADDRESS.usageAccounting);
  assert.equal(rendered.sellerRegistryAddress, ADDRESS.sellerRegistry);
});

test('renders the verification addresses and the KBF deployment block so verifier log scans have a start', () => {
  const rendered = renderNetwork({ chainId: 8453, contracts: {
    verificationResults: { address: ADDRESS.ants, deploymentBlock: 122 },
    kbfAudits: { address: ADDRESS.registry, deploymentBlock: 123 },
  } });
  assert.equal(rendered.verificationContractAddress, ADDRESS.registry);
  assert.equal(rendered.verificationResultsAddress, ADDRESS.ants);
  assert.equal(rendered.verificationDeployBlock, 123);
  assert.equal(renderNetwork({ chainId: 8453, contracts: { kbfVerification: { address: ADDRESS.registry } } })
    .verificationContractAddress, undefined, 'the replaced single contract is not a default any more');
  assert.equal(renderNetwork({ chainId: 8453, contracts: {} }).verificationDeployBlock, undefined);
});

test('parses signer specs and resolves them to addresses, never keys', async () => {
  assert.deepEqual(parseSignerSpecs(['a=ledger', 'b=keystore:/k/b']), { a: 'ledger', b: 'keystore:/k/b' });
  assert.throws(() => parseSignerSpecs(['a=ledger', 'a=ledger:1']), /given twice/);
  assert.throws(() => parseSignerSpecs(['nonsense']), /<role>=<spec>/);

  await assert.rejects(resolveSigners({}, ['deployer']), /--signer deployer=<spec>/);
  await assert.rejects(resolveSigners({ x: 'vault:abc' }, ['x']), /Unknown signer spec/);
  await assert.rejects(
    resolveSigners({ a: 'ledger:0', b: 'ledger:1' }, ['a', 'b'], { rpcUrl: 'http://x' }),
    /one --ledger per run/,
  );

  const keystoreDirectory = await mkdtemp(path.join(tmpdir(), 'antseed-keystore-'));
  try {
    const file = path.join(keystoreDirectory, 'owner.json');
    await writeJsonAtomic(file, { address: '0000000000000000000000000000000000000001', crypto: {} });
    const { signers, forgeArgs } = await resolveSigners(
      { registryOwner: `keystore:${file}`, channelsOwner: `keystore:${file}`, staker: `unlocked:${ADDRESS.ants}` },
      ['registryOwner', 'channelsOwner', 'staker'],
      { rpcUrl: 'http://x' },
    );
    assert.equal(signers.registryOwner.address, ADDRESS.registry);
    assert.equal(signers.staker.address, ADDRESS.ants);
    assert.deepEqual(forgeArgs, ['--keystore', file, '--unlocked'], 'one wallet flag per distinct wallet');
    assert.deepEqual(signers.channelsOwner.castArgs, ['--keystore', file]);
    assert.equal(JSON.stringify(signers).includes('crypto'), false, 'keystore contents never leave the resolver');
  } finally {
    await rm(keystoreDirectory, { recursive: true, force: true });
  }
});

test('rejects missing and conflicting modes', () => {
  assert.throws(() => parseDeployArgs(['M001', '--network', 'base-mainnet']), /Choose exactly one/);
  assert.throws(
    () => parseDeployArgs(['M001', '--network', 'base-sepolia', '--dry-run', '--broadcast']),
    /Choose exactly one/,
  );
  assert.throws(
    () => parseDeployArgs(['M009', '--network', 'base-mainnet', '--dry-run']),
    /Unknown deployment migration M009; available: M001, M002/,
  );
});

test('allows Base Sepolia submissions and Base mainnet production or fork runs', () => {
  assert.doesNotThrow(() => validateM001Options({ network: 'base-sepolia', mode: 'dry-run' }));
  assert.doesNotThrow(() => validateM001Options({ network: 'base-sepolia', mode: 'broadcast' }));
  assert.doesNotThrow(() => validateM001Options({ network: 'base-mainnet', mode: 'dry-run' }));
  assert.doesNotThrow(() => validateM001Options({ network: 'base-mainnet', mode: 'broadcast' }));
  assert.doesNotThrow(() => validateM001Options({ network: 'base-mainnet', mode: 'fork-test' }));
  assert.throws(
    () => validateM001Options({ network: 'base-sepolia', mode: 'fork-test' }),
    /Base Sepolia.*Base mainnet.*fork-test/,
  );
});

test('uses the existing scheduler for pre-boundary broadcasts', () => {
  assert.equal(shouldRunM001Cutover('awaiting-epoch', 'broadcast'), true);
  assert.equal(shouldRunM001Cutover('cutover-ready', 'broadcast'), true);
  assert.equal(shouldRunM001Cutover('cutover-incomplete', 'broadcast'), true);
});

test('lets the cutover be reviewed before the epoch boundary', () => {
  // The cutover plan is the reviewed artifact for the most dangerous phase, so
  // a simulation must be able to produce it while the boundary is still ahead.
  assert.equal(shouldRunM001Cutover('awaiting-epoch', 'dry-run'), true);
  assert.equal(shouldRunM001Cutover('ready', 'dry-run'), false);
  assert.equal(shouldRunM001Cutover('active', 'dry-run'), false);
});

test('reports incomplete network baselines before deployment', () => {
  assert.doesNotThrow(() => validateM001Baseline({
    network: 'base-sepolia',
    contracts: {
      registry: { address: ADDRESS.registry },
      antsToken: { address: ADDRESS.ants },
      channels: { address: ADDRESS.channels },
      emissions: { address: ADDRESS.legacyEmissions },
      staking: { address: ADDRESS.legacyStaking },
    },
  }));
  assert.throws(
    () => validateM001Baseline({
      network: 'base-sepolia',
      contracts: {
        channels: { address: ADDRESS.channels },
        emissions: { address: ADDRESS.legacyEmissions },
        staking: { address: ADDRESS.legacyStaking },
      },
    }),
    /base-sepolia deployment baseline is missing: registry, antsToken/,
  );
});

test('registers migrations explicitly', () => {
  assert.equal(getDeploymentMigration('M001').id, 'M001');
  assert.deepEqual([...deploymentMigrations.keys()], ['M001', 'M002', 'M003', 'M004', 'M005', 'M006', 'M007', 'M008']);
  assert.equal(getDeploymentMigration('M002').id, 'M002');
});

test('rejects invalid and duplicate migration registrations', () => {
  const declared = (id) => ({ id, run() {}, phases: [{ id: 'deploy', guard() {}, run() {} }], releases: [`${id}-x`] });
  assert.throws(() => buildMigrationRegistry([declared('001')]), /Invalid deployment migration ID/);
  assert.throws(
    () => buildMigrationRegistry([declared('M001'), declared('M001')]),
    /Duplicate deployment migration/,
  );
});

test('writes mutable artifacts atomically and history records once', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-deployment-artifacts-'));
  try {
    const currentFile = path.join(directory, 'current.json');
    const historyFile = path.join(directory, 'history', '001-example.json');
    await writeJsonAtomic(currentFile, { release: '000-baseline' });
    await writeJsonAtomic(currentFile, { release: '001-example' });
    assert.deepEqual(JSON.parse(await readFile(currentFile, 'utf8')), { release: '001-example' });

    await writeJsonOnce(historyFile, { release: '001-example' });
    await writeJsonOnce(historyFile, { release: '001-example' });
    await assert.rejects(
      writeJsonOnce(historyFile, { release: '001-rewritten' }),
      /Refusing to overwrite append-only deployment record/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reconciles history and current.json independently after an interrupted run', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-deployment-reconcile-'));
  try {
    const context = { outputRoot: directory, network: 'base-sepolia' };
    const release = '001-recognized-usage-activated';

    // Nothing written yet: recovery must run.
    assert.equal(await historyRecordExists(context, release), false);
    assert.equal(await currentRelease(context), null);

    // A crash between the two writes leaves history present but current stale.
    await writeJsonOnce(
      path.join(directory, 'base-sepolia', 'history', `${release}.json`),
      { release },
    );
    await writeJsonAtomic(
      path.join(directory, 'base-sepolia', 'current.json'),
      { release: '001-recognized-usage-deployed' },
    );
    assert.equal(await historyRecordExists(context, release), true);
    assert.notEqual(
      await currentRelease(context),
      release,
      'history alone must not imply current.json advanced',
    );

    // Once the pointer catches up, both checks agree and recovery is a no-op.
    await writeJsonAtomic(path.join(directory, 'base-sepolia', 'current.json'), { release });
    assert.equal(await currentRelease(context), release);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('updates canonical contract aliases when a migration activates', () => {
  const current = {
    contracts: {
      emissions: { address: ADDRESS.legacyEmissions, deployedInRelease: null },
      staking: { address: ADDRESS.legacyStaking, deployedInRelease: null },
    },
  };
  const activeContracts = {
    usageAccounting: { address: ADDRESS.usageAccounting, deployedInRelease: true },
    sellerRegistry: { address: ADDRESS.sellerRegistry, deployedInRelease: true },
  };

  applyContractAliases(current, activeContracts, { emissions: 'usageAccounting', staking: 'sellerRegistry' });

  assert.equal(current.contracts.emissions.address, ADDRESS.usageAccounting);
  assert.equal(current.contracts.staking.address, ADDRESS.sellerRegistry);
  assert.notEqual(current.contracts.emissions, current.contracts.usageAccounting);
  assert.equal(current.contracts.emissions.deployedInRelease, true);
  assert.deepEqual(current.registryBefore, {
    emissions: ADDRESS.legacyEmissions,
    staking: ADDRESS.legacyStaking,
  });
  applyContractAliases(current, structuredClone(activeContracts), { emissions: 'usageAccounting', staking: 'sellerRegistry' });
  assert.equal(current.registryBefore.emissions, ADDRESS.legacyEmissions);
  assert.equal(current.registryBefore.staking, ADDRESS.legacyStaking);
});

for (const broadcast of [true, false]) {
  test(`Foundry ${broadcast ? 'broadcasts are sequential' : 'simulations do not enable broadcasting'}`, (t) => {
    const calls = [];
    t.mock.method(childProcess, 'spawnSync', (command, args) => {
      // The version-flag probe: answer as a Foundry that still has the flag.
      if (args.includes('--help')) return { status: 0, stdout: '--etherscan-api-version <VERSION>', stderr: '' };
      calls.push({ command, args });
      return { status: 0, stdout: '', stderr: '' };
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    for (const verify of [true, false]) {
      runForgeScript({
        target: 'script/Example.s.sol:Example',
        rpcUrl: 'http://unused',
        broadcast,
        verify,
        etherscanApiKey: 'test-key',
        walletArgs: ['--account', 'operator'],
        env: {},
      });
      assert.deepEqual(calls.at(-1), {
        command: 'forge',
        args: [
          'script', 'script/Example.s.sol:Example', '--rpc-url', 'http://unused', '--via-ir',
          '--account', 'operator',
          ...(broadcast ? ['--broadcast', '--slow'] : []),
          ...(broadcast && verify
            ? ['--verify', '--etherscan-api-key', 'test-key', '--etherscan-api-version', 'v2']
            : []),
        ],
      });
    }
  });
}

function mockCast(t, reply) {
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    assert.equal(command, 'cast', 'no deployment commands may run');
    return { status: 0, stdout: reply(args), stderr: '' };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const creationType of ['CREATE', 'CREATE2', null]) {
  test(`preserves creation provenance with ${creationType ?? 'CALL-only'} broadcasts`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'antseed-broadcast-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const codeHash = `0x${'ab'.repeat(32)}`;
    mockCast(t, (args) => {
      if (args[0] === 'codehash') return codeHash;
      assert.deepEqual(args.slice(0, 3), ['call', ADDRESS.sellerRegistry, 'owner()(address)']);
      return ADDRESS.registry;
    });
    const creation = {
      hash: `0x${'11'.repeat(32)}`,
      transactionType: creationType,
      contractName: 'AntseedSellerPools',
      contractAddress: ADDRESS.sellerRegistry,
      arguments: [ADDRESS.ants, ADDRESS.registry],
    };
    const configuration = {
      ...creation,
      hash: `0x${'22'.repeat(32)}`,
      transactionType: 'CALL',
      function: 'setRewardStaker(address,bool)',
      arguments: [ADDRESS.channels, true],
    };
    const transactions = creationType ? [creation, configuration] : [configuration];
    const file = path.join(directory, 'run-latest.json');
    await writeJsonAtomic(file, {
      transactions,
      receipts: transactions.map((transaction, index) => ({
        transactionHash: transaction.hash,
        status: '0x1',
        blockNumber: `0x${(100 + index).toString(16)}`,
        from: ADDRESS.registry,
        to: transaction.transactionType === 'CALL' ? ADDRESS.sellerRegistry : null,
      })),
    });
    const parsed = await parseBroadcast(file, 'http://unused', { AntseedSellerPools: 'sellerPools' });
    assert.equal(parsed.transactions.length, transactions.length);
    assert.equal(parsed.transactions.at(-1).action, configuration.function);
    if (!creationType) {
      assert.deepEqual(parsed.contracts, {});
      return;
    }
    assert.equal(parsed.transactions[0].action, 'deploy AntseedSellerPools');
    assert.deepEqual(parsed.contracts.sellerPools, {
      address: ADDRESS.sellerRegistry,
      deploymentBlock: 100,
      transactionHash: creation.hash,
      runtimeCodeHash: codeHash,
      version: '1',
      external: false,
      deployedInRelease: true,
      constructorArguments: creation.arguments,
      owner: ADDRESS.registry,
    });
  });
}

for (const [cached, registryState] of [
  [true, 'valid'], [false, 'valid'], [true, 'missing'], [true, 'mismatched'],
  [true, 'missing-policy'], [true, 'wrong-policy'],
]) {
  test(`checks activation ${cached ? 'with' : 'without'} a local checkpoint and ${registryState} wash registry`, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'antseed-activated-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const emissionsGate = '0x0000000000000000000000000000000000000008';
    const pointsPolicyRegistry = '0x0000000000000000000000000000000000000009';
    const washTradingRegistry = '0x0000000000000000000000000000000000000010';
    const washTradingPointsPolicy = '0x0000000000000000000000000000000000000012';
    const contracts = Object.fromEntries(Object.entries({
      usageAccounting: ADDRESS.usageAccounting,
      sellerRegistry: ADDRESS.sellerRegistry,
      emissionsGate,
      pointsPolicyRegistry,
      washTradingRegistry,
      washTradingPointsPolicy,
      positionInit: '0x0000000000000000000000000000000000000011',
    }).map(([key, address]) => [key, { address }]));
    const checkpoint = {
      chainId: 8453,
      effectiveEpoch: 11,
      cutoverTimestamp: 2100,
      contracts,
      verificationConfiguration: {
        washTradingRegistry,
        washTradingPointsPolicy,
        verificationMinterController: ADDRESS.channels,
        emissionsGateOwner: ADDRESS.registry,
        pointsPolicyRegistryOwner: ADDRESS.registry,
      },
    };
    const current = {
      network: 'base-mainnet',
      chainId: 8453,
      release: migration.releases[1],
      contracts: Object.fromEntries(Object.entries({
        registry: ADDRESS.registry,
        antsToken: ADDRESS.ants,
        channels: ADDRESS.channels,
        emissions: ADDRESS.legacyEmissions,
        staking: ADDRESS.legacyStaking,
      }).map(([key, address]) => [key, { address }])),
    };
    applyContractAliases(current, contracts, { emissions: 'usageAccounting', staking: 'sellerRegistry' });
    const currentPath = path.join(directory, current.network, 'current.json');
    const checkpointFile = path.join(directory, '.deployments', 'checkpoint.json');
    await writeJsonAtomic(currentPath, current);
    await writeJsonAtomic(path.join(directory, current.network, 'history', `${migration.releases[0]}.json`), checkpoint);
    await writeJsonAtomic(path.join(directory, current.network, 'history', `${migration.releases[1]}.json`), { release: current.release });
    if (cached) await writeJsonAtomic(checkpointFile, checkpoint);
    mockCast(t, (args) => {
      if (args[0] === 'chain-id') return '8453';
      if (args[0] === 'code') {
        const missing = registryState === 'missing' && args[1] === washTradingRegistry
          || registryState === 'missing-policy' && args[1] === washTradingPointsPolicy;
        return missing ? '0x' : '0x1234';
      }
      assert.equal(args[0], 'call', 'restart must only read chain state');
      const [, address, signature] = args;
      if (signature === 'registry()(address)') {
        assert.ok([ADDRESS.ants, ADDRESS.legacyEmissions].includes(address), 'never call the legacy ABI on the new usage accounting contract');
        return emissionsGate;
      }
      const replies = {
        'antsToken()(address)': ADDRESS.ants,
        'channels()(address)': ADDRESS.channels,
        'emissions()(address)': ADDRESS.usageAccounting,
        'staking()(address)': ADDRESS.sellerRegistry,
        'paused()(bool)': 'false',
        'currentEpoch()(uint256)': '12',
        'emissionsGate()(address)': emissionsGate,
        'pointsPolicy()(address)': pointsPolicyRegistry,
        'washTradingRegistry()(address)': registryState === 'mismatched' ? ADDRESS.channels : washTradingRegistry,
        'minters(bytes32)(address,uint32,bool)': JSON.stringify([ADDRESS.channels, 10000, true]),
        'policyCount()(uint256)': '1',
        'policyAt(uint256)(address)': registryState === 'wrong-policy' ? ADDRESS.channels : washTradingPointsPolicy,
        'owner()(address)': ADDRESS.registry,
        'genesis()(uint256)': '1000',
        'epochDuration()(uint256)': '100',
      };
      assert.ok(Object.hasOwn(replies, signature), `unexpected call: ${signature}`);
      return replies[signature];
    });
    const canonical = JSON.parse(await readFile(currentPath, 'utf8'));
    const context = {
      canonical,
      expected: migration.expectedState(canonical),
      network: canonical.network,
      outputRoot: directory,
      checkpointFile,
      rpcUrl: 'http://unused',
    };
    if (registryState !== 'valid') {
      const result = await migration.observe(context);
      assert.equal(result.state, 'invalid');
      assert.equal(result.deployment.valid, false);
      return;
    }
    const result = await executePhases(migration, { mode: 'broadcast', signers: {} }, {}, context);
    assert.equal(result.state, 'active');
    assert.equal(context.expected.legacyEmissions, ADDRESS.legacyEmissions);
    assert.equal(context.expected.legacyStaking, ADDRESS.legacyStaking);
    assert.equal(migration.idleMessage(result), 'M001 is already active; no transactions required.');
    assert.deepEqual(JSON.parse(await readFile(currentPath, 'utf8')), current);
  });
}

test('classifies the complete M001 lifecycle', () => {
  assert.equal(classifyM001(observation()), 'ready');
  assert.equal(classifyM001(observation({ deployment: deployed() })), 'awaiting-epoch');
  assert.equal(classifyM001(observation({ deployment: deployed(), currentEpoch: 11 })), 'cutover-ready');
  assert.equal(classifyM001(observation({
    deployment: deployed(),
    currentEpoch: 11,
    registry: {
      antsToken: ADDRESS.ants,
      channels: ADDRESS.channels,
      emissions: ADDRESS.usageAccounting,
      staking: ADDRESS.legacyStaking,
    },
  })), 'cutover-incomplete');
  assert.equal(classifyM001(observation({
    deployment: deployed(),
    currentEpoch: 11,
    registry: {
      antsToken: ADDRESS.ants,
      channels: ADDRESS.channels,
      emissions: ADDRESS.usageAccounting,
      staking: ADDRESS.sellerRegistry,
    },
  })), 'active');
});

test('rejects unknown pointers and missing deployment checkpoints', () => {
  assert.equal(classifyM001(observation({
    registry: {
      antsToken: ADDRESS.ants,
      channels: ADDRESS.channels,
      emissions: ADDRESS.usageAccounting,
      staking: ADDRESS.legacyStaking,
    },
  })), 'invalid');
  assert.equal(classifyM001(observation({ deployment: deployed({ valid: false }) })), 'invalid');
});

test('treats a paused deployed migration as an incomplete cutover', () => {
  assert.equal(classifyM001(observation({
    deployment: deployed(),
    channelsPaused: true,
    currentEpoch: 11,
  })), 'cutover-incomplete');
});

test('requires migrations to declare phases and releases', () => {
  const base = { id: 'M002', run() {}, phases: [{ id: 'deploy', guard() {}, run() {} }], releases: ['002-x'] };
  assert.doesNotThrow(() => buildMigrationRegistry([base]));
  assert.throws(() => buildMigrationRegistry([{ ...base, phases: [] }]), /at least one phase/);
  assert.throws(
    () => buildMigrationRegistry([{ ...base, phases: [{ id: 'deploy' }] }]),
    /require an id, a guard, and a run function/,
  );
  assert.throws(() => buildMigrationRegistry([{ ...base, releases: [] }]), /must declare the releases it writes/);
});

test('signer helpers map declared roles and enforce every owner requirement', (testContext) => {
  const names = { deployer: 'DEPLOYER', admin: 'ADMIN' };
  const environment = signerEnvironment(names, { deployer: ADDRESS.registry, ignored: ADDRESS.channels });
  assert.deepEqual(environment, { DEPLOYER: ADDRESS.registry });
  const calls = [];
  mockCast(testContext, (args) => { calls.push(args); return ADDRESS.registry; });
  const requirements = [['deployer', ADDRESS.ants, 'token'], ['deployer', ADDRESS.channels, 'channels']];
  assert.doesNotThrow(() => assertSignerOwners('http://unused', environment, names, requirements));
  assert.equal(calls.length, 2);
  assert.throws(() => assertSignerOwners('http://unused', {}, names, requirements), /DEPLOYER/);
  assert.throws(() => assertSignerOwners('http://unused', { DEPLOYER: ADDRESS.channels }, names, requirements), /not the token owner/);
});

test('release helpers preserve explicit metadata, transaction order, and creation provenance', () => {
  const context = { network: 'base-sepolia', canonical: { chainId: 84532 } };
  const fields = { release: '002-example', status: 'deployed', sourceCommit: 'reviewed-commit', effectiveEpoch: 11 };
  assert.deepEqual(buildReleaseRecord(context, fields), {
    ...fields, $schema: '../../schema.json', network: 'base-sepolia', chainId: 84532,
  });
  const previous = { transactions: [{ hash: '0xAB', action: 'old' }, { hash: '0xcd' }], contracts: { first: { address: ADDRESS.ants } } };
  const parsed = { transactions: [{ hash: '0xab', action: 'confirmed' }, { hash: '0xef' }], contracts: { second: { address: ADDRESS.channels } } };
  const merged = mergeBroadcast(previous, parsed);
  assert.deepEqual(merged.transactions, [parsed.transactions[0], previous.transactions[1], parsed.transactions[1]]);
  assert.deepEqual(merged.contracts, { ...previous.contracts, ...parsed.contracts });
  assert.deepEqual(mergeBroadcast(merged, parsed), merged);
  assert.equal(previous.transactions[0].action, 'old');
});

test('activation record writes never overwrite existing history while repairing current', async (testContext) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-activation-records-'));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  const context = { outputRoot: directory, network: 'test' };
  const record = { release: '002-example', sourceCommit: 'reviewed-commit' };
  const history = path.join(directory, 'test/history/002-example.json');
  await writeJsonAtomic(history, record);
  const original = await readFile(history, 'utf8');
  await writeActivationRecords(context, { ...record, sourceCommit: 'different-commit' }, record);
  assert.equal(await readFile(history, 'utf8'), original);
  assert.equal(await currentRelease(context), record.release);
});

let fixtureChainId = 990000;

async function m001Fixture(testContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-readable-m001-'));
  const network = 'base-sepolia';
  const chainId = ++fixtureChainId;
  const contracts = {
    AntseedUsageAccounting: ADDRESS.usageAccounting,
    AntseedSellerRegistry: ADDRESS.sellerRegistry,
    AntseedEmissionsGate: '0x0000000000000000000000000000000000000008',
    AntseedPointsPolicyRegistry: '0x0000000000000000000000000000000000000009',
    AntseedLegacyEmissionsEscrow: '0x000000000000000000000000000000000000000a',
    AntseedPositionInit: '0x000000000000000000000000000000000000000b',
    AntseedWashTradingRegistry: '0x000000000000000000000000000000000000000c',
    AntseedWashTradingPointsPolicy: '0x000000000000000000000000000000000000000d',
  };
  const canonical = {
    network, chainId, release: '000-baseline', status: 'active', $schema: '../schema.json',
    contracts: Object.fromEntries(Object.entries({
      registry: ADDRESS.registry, antsToken: ADDRESS.ants, channels: ADDRESS.channels,
      emissions: ADDRESS.legacyEmissions, staking: ADDRESS.legacyStaking,
    }).map(([name, address]) => [name, { address }])),
  };
  const context = {
    migrationId: 'M001', network, canonical, expected: migration.expectedState(canonical),
    outputRoot: directory, checkpointFile: path.join(directory, 'checkpoint.json'),
    receiptDirectory: path.join(directory, 'receipts'), rpcUrl: 'http://unused', forkTest: true,
  };
  const paths = {
    deploy: broadcastPath('Deploy.s.sol', chainId), cutover: broadcastPath('Cutover.s.sol', chainId),
    deployed: path.join(directory, network, 'history/001-recognized-usage-deployed.json'),
    activated: path.join(directory, network, 'history/001-recognized-usage-activated.json'),
    current: path.join(directory, network, 'current.json'),
  };
  const deployment = {
    transactions: Object.entries(contracts).map(([contractName, contractAddress], index) => ({
      hash: `0x${String(index + 1).padStart(64, '0')}`, transactionType: 'CREATE', contractName, contractAddress, arguments: [],
    })),
  };
  const activation = {
    transactions: [{ hash: `0x${'ab'.repeat(32)}`, transactionType: 'CALL', function: 'setEmissions(address)' }],
  };
  for (const [file, broadcast] of [[paths.deploy, deployment], [paths.cutover, activation]]) {
    broadcast.receipts = broadcast.transactions.map(({ hash }) => ({
      transactionHash: hash, status: '0x1', blockNumber: '0x10', from: ADDRESS.registry, to: ADDRESS.registry,
    }));
    await writeJsonAtomic(file, broadcast);
  }
  const state = { deployed: false, active: false, paused: false, failForge: false, badBytecode: false, policyCount: 1, receiptsLive: true };
  const calls = [];
  const owners = {};
  const artifactRoot = path.join(CONTRACTS_ROOT, 'out');
  const originalReadFile = fsPromises.readFile;
  const originalReaddir = fsPromises.readdir;
  const artifactFiles = new Set(Object.keys(contracts).map(name => path.join(artifactRoot, `${name}.sol`, `${name}.json`)));
  testContext.mock.method(fsPromises, 'readdir', (target, options) => {
    if (target === artifactRoot) return Promise.resolve(Object.keys(contracts).map(name => ({ name: `${name}.sol`, isDirectory: () => true })));
    const name = path.basename(target, '.sol');
    if (Object.hasOwn(contracts, name) && path.dirname(target) === artifactRoot) return Promise.resolve([`${name}.json`]);
    return originalReaddir(target, options);
  });
  testContext.mock.method(fsPromises, 'readFile', (target, options) => artifactFiles.has(target)
    ? Promise.resolve(JSON.stringify({ deployedBytecode: { object: '0x6000', immutableReferences: {} } }))
    : originalReadFile(target, options));
  testContext.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ command, args, options });
    const result = stdout => ({ status: 0, stdout, stderr: '' });
    if (command === 'git') {
      assert.deepEqual(args, ['rev-parse', 'HEAD']);
      return result('a'.repeat(40));
    }
    if (command === 'forge') {
      if (state.failForge) return { status: 1, stdout: '', stderr: '' };
      if (args.includes('--broadcast')) {
        if (args[1].includes('/Deploy.s.sol:')) state.deployed = true;
        else state.active = true;
      }
      return result('');
    }
    assert.equal(command, 'cast', 'must never execute a real deployment');
    const [operation, address, signature] = args;
    if (operation === 'codehash') return result(`0x${'ab'.repeat(32)}`);
    if (operation === 'chain-id') return result(String(chainId));
    if (operation === 'code') return result(state.badBytecode ? '0x6001' : '0x6000');
    if (operation === 'receipt') return result(JSON.stringify({ status: state.receiptsLive ? '0x1' : '0x0' }));
    if (operation === 'send') {
      state.paused = signature === 'pause()';
      return result(JSON.stringify({
        transactionHash: state.paused ? '0x00' : '0xff', blockNumber: '0x11', from: ADDRESS.registry, to: ADDRESS.channels,
      }));
    }
    assert.equal(operation, 'call');
    if (signature === 'owner()(address)') return result(owners[address] ?? ADDRESS.registry);
    if (signature === 'registry()(address)') return result(!state.deployed ? ADDRESS.registry
      : address === ADDRESS.ants ? contracts.AntseedEmissionsGate : contracts.AntseedLegacyEmissionsEscrow);
    const replies = {
      'antsToken()(address)': ADDRESS.ants, 'channels()(address)': ADDRESS.channels,
      'emissions()(address)': state.active ? ADDRESS.usageAccounting : ADDRESS.legacyEmissions,
      'staking()(address)': state.active ? ADDRESS.sellerRegistry : ADDRESS.legacyStaking,
      'emissionsGate()(address)': contracts.AntseedEmissionsGate,
      'pointsPolicy()(address)': contracts.AntseedPointsPolicyRegistry,
      'washTradingRegistry()(address)': contracts.AntseedWashTradingRegistry,
      'sellerRewardsPool()(address)': ADDRESS.sellerRewardsPool,
      'paused()(bool)': String(state.paused), 'currentEpoch()(uint256)': '11',
      'effectiveEpoch()(uint256)': '11', 'genesis()(uint256)': '1000', 'epochDuration()(uint256)': '100',
      'policyCount()(uint256)': String(state.policyCount),
      'policyAt(uint256)(address)': contracts.AntseedWashTradingPointsPolicy,
      'minters(bytes32)(address,uint32,bool)': JSON.stringify([ADDRESS.registry, 10000, true]),
      'staked(address)(uint256)': '1',
    };
    assert.ok(Object.hasOwn(replies, signature), `unexpected call: ${signature}`);
    return result(replies[signature]);
  });
  syncBuiltinESMExports();
  testContext.after(async () => {
    testContext.mock.restoreAll();
    syncBuiltinESMExports();
    await Promise.all([directory, path.dirname(paths.deploy), path.dirname(paths.cutover)]
      .map(target => rm(target, { recursive: true, force: true })));
  });
  const environment = { BASESCAN_API_KEY: 'test', CHANNELS_OWNER: ADDRESS.registry };
  const wallet = { forgeArgs: ['--account', 'registry-owner'], signers: { channelsOwner: { castArgs: ['--account', 'registry-owner'] } } };
  return {
    context, paths, deployment, activation, state, calls, owners, contracts, environment, wallet,
    deploy: mode => migration.phases[0].run(context, mode, environment, {}, wallet),
    cutover: async () => {
      const checkpoint = JSON.parse(await readFile(context.checkpointFile, 'utf8'));
      return migration.phases[1].run(context, 'broadcast', environment, { deployment: { checkpoint } }, wallet);
    },
  };
}

for (const mode of ['dry-run', 'broadcast']) {
  for (const failForge of [false, true]) {
    test(`M001 deploy ${mode} ${failForge ? 'failure' : 'success'} records only successful broadcasts`, async (testContext) => {
      const fixture = await m001Fixture(testContext);
      fixture.state.failForge = failForge;
      if (failForge) await assert.rejects(fixture.deploy(mode), /forge exited/);
      else await fixture.deploy(mode);
      const forge = fixture.calls.find(call => call.command === 'forge');
      assert.equal(forge.args.includes('--broadcast'), mode === 'broadcast');
      assert.equal(forge.args.includes('--slow'), mode === 'broadcast');
      assert.equal(forge.args.includes('--verify'), false);
      assert.ok(forge.args.includes('registry-owner'));
      if (mode === 'broadcast' && !failForge) {
        const record = JSON.parse(await readFile(fixture.paths.deployed, 'utf8'));
        const checkpoint = JSON.parse(await readFile(fixture.context.checkpointFile, 'utf8'));
        assert.equal(record.sourceCommit, 'a'.repeat(40));
        assert.equal(record.effectiveEpoch, 11);
        assert.equal(record.cutoverStarted, undefined);
        assert.equal(record.cutoverTimestamp, undefined);
        assert.equal(checkpoint.cutoverTimestamp, 2100);
        await rm(fixture.context.checkpointFile);
        const observed = await migration.observe(fixture.context);
        assert.deepEqual(observed.deployment.checkpoint, checkpoint);
      } else {
        await assert.rejects(readFile(fixture.context.checkpointFile), { code: 'ENOENT' });
        await assert.rejects(readFile(fixture.paths.deployed), { code: 'ENOENT' });
      }
    });
  }
}

test('M001 refuses deployment receipts missing required contracts', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  fixture.deployment.receipts = [];
  await writeJsonAtomic(fixture.paths.deploy, fixture.deployment);
  await assert.rejects(fixture.deploy('broadcast'), /all required M001 contracts/);
  await assert.rejects(readFile(fixture.context.checkpointFile), { code: 'ENOENT' });
});

for (const receiptsLive of [false, true]) {
  test(`M001 recovery ${receiptsLive ? 'rebuilds records from confirmed receipts' : 'refuses unconfirmed receipts'}`, async (testContext) => {
    const fixture = await m001Fixture(testContext);
    fixture.state.deployed = true;
    fixture.state.receiptsLive = receiptsLive;
    const observed = await migration.observe(fixture.context);
    assert.equal(observed.state, 'invalid');
    assert.equal(await migration.recover(fixture.context, observed), receiptsLive);
    if (receiptsLive) assert.equal((await migration.observe(fixture.context)).state, 'cutover-ready');
    else await assert.rejects(readFile(fixture.context.checkpointFile), { code: 'ENOENT' });
    assert.equal(fixture.calls.some(call => call.command === 'forge' || call.args[0] === 'send'), false);
  });
}

test('M001 uses one configuration snapshot for checkpoint validation', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  await fixture.deploy('broadcast');
  fixture.calls.length = 0;
  assert.equal((await migration.observe(fixture.context)).deployment.valid, true);
  for (const signature of [
    'minters(bytes32)(address,uint32,bool)', 'policyCount()(uint256)',
    'washTradingRegistry()(address)', 'policyAt(uint256)(address)',
  ]) {
    assert.equal(fixture.calls.filter(call => call.args.includes(signature)).length, 1);
  }
  fixture.state.policyCount = 0;
  assert.equal((await migration.observe(fixture.context)).state, 'invalid');
  fixture.state.policyCount = 2;
  assert.equal((await migration.observe(fixture.context)).deployment.valid, true, 'later releases may append policies');
  fixture.state.policyCount = 1;
  fixture.owners[fixture.contracts.AntseedEmissionsGate] = ADDRESS.channels;
  assert.equal((await migration.observe(fixture.context)).state, 'invalid');
});

test('M001 signer discovery and validation share ownership targets without dropping either legacy owner', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  const environment = {
    VERIFICATION_WALLET: ADDRESS.registry, SP1_VERIFIER: ADDRESS.channels,
    SP1_VERIFIER_HASH: `0x${'1'.repeat(64)}`, WASH_TRADING_SELLER_PROGRAM_VKEY: `0x${'2'.repeat(64)}`,
    HISTORICAL_PERIOD_START_BLOCK: '1', HISTORICAL_PERIOD_END_BLOCK: '100',
    DEPLOYER: ADDRESS.registry, REGISTRY_OWNER: ADDRESS.registry, CHANNELS_OWNER: ADDRESS.registry,
    DIEM_STAKING_PROXY: ADDRESS.channels, DIEM_STAKER: ADDRESS.registry, SELLER_REWARDS_POOL_OWNER: ADDRESS.registry,
  };
  const ready = { state: 'ready' };
  assert.equal(migration.expectedSigner('deployer', fixture.context, ready), ADDRESS.registry);
  migration.verifyRoles(fixture.context, ready, environment);
  fixture.owners[ADDRESS.legacyEmissions] = ADDRESS.channels;
  assert.throws(() => migration.verifyRoles(fixture.context, ready, environment), /not the legacy emissions owner/);
  delete fixture.owners[ADDRESS.legacyEmissions];
  await fixture.deploy('broadcast');
  const deployed = await migration.observe(fixture.context);
  migration.verifyRoles(fixture.context, deployed, environment);
  for (const [role, contract, label] of [
    ['deployer', fixture.contracts.AntseedEmissionsGate, 'emissions gate'], ['registryOwner', ADDRESS.registry, 'Registry'],
    ['channelsOwner', ADDRESS.channels, 'Channels'], ['sellerRewardsPoolOwner', ADDRESS.sellerRewardsPool, 'seller rewards pool'],
  ]) {
    fixture.owners[contract] = ADDRESS.ants;
    assert.equal(migration.expectedSigner(role, fixture.context, deployed), ADDRESS.ants);
    assert.throws(() => migration.verifyRoles(fixture.context, deployed, environment),
      new RegExp(`${role} .*is not the ${label} owner`));
    delete fixture.owners[contract];
  }
  delete environment.DIEM_STAKING_PROXY;
  fixture.owners[ADDRESS.sellerRewardsPool] = ADDRESS.ants;
  migration.verifyRoles(fixture.context, deployed, environment);
  delete fixture.owners[ADDRESS.sellerRewardsPool];
  for (const [name, value, message] of [
    ['HISTORICAL_PERIOD_START_BLOCK', '0', /must be nonzero/],
    ['HISTORICAL_PERIOD_START_BLOCK', '101', /must not exceed/],
    ['HISTORICAL_PERIOD_END_BLOCK', '0x64', /decimal block number/],
    ['HISTORICAL_PERIOD_END_BLOCK', String(2n ** 64n), /exceeds uint64/],
  ]) {
    assert.throws(() => migration.verifyRoles(fixture.context, ready, { ...environment, [name]: value }), message);
  }
});

test('M001 environment keeps overrides and checkpoint addresses in their original precedence', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  const signerAddresses = { deployer: ADDRESS.registry };
  const extra = { DEPLOYER: ADDRESS.ants, ANTSEED_REGISTRY: ADDRESS.channels, DIEM_STAKING_PROXY: ADDRESS.ants };
  const ready = migration.environment(fixture.context, { state: 'ready' }, signerAddresses, extra);
  assert.equal(ready.DEPLOYER, extra.DEPLOYER);
  assert.equal(ready.ANTSEED_REGISTRY, extra.ANTSEED_REGISTRY);
  assert.equal(ready.DIEM_STAKING_PROXY, extra.DIEM_STAKING_PROXY);
  await fixture.deploy('broadcast');
  const observed = await migration.observe(fixture.context);
  const deployed = migration.environment(fixture.context, observed, signerAddresses, {
    USAGE_ACCOUNTING: ADDRESS.ants, SELLER_REGISTRY: ADDRESS.ants,
  });
  assert.equal(deployed.USAGE_ACCOUNTING, ADDRESS.usageAccounting);
  assert.equal(deployed.SELLER_REGISTRY, ADDRESS.sellerRegistry);
});

for (const fails of [false, true]) {
  test(`M001 ${fails ? 'failed' : 'successful'} cutover captures partial receipts and ${fails ? 'does not activate' : 'preserves transaction order'}`, async (testContext) => {
    const fixture = await m001Fixture(testContext);
    await fixture.deploy('broadcast');
    fixture.state.failForge = fails;
    if (fails) await assert.rejects(fixture.cutover(), /forge exited/);
    else await fixture.cutover();
    const checkpoint = JSON.parse(await readFile(fixture.context.checkpointFile, 'utf8'));
    assert.equal(checkpoint.cutoverTransactions.length, 1);
    if (fails) {
      assert.equal(fixture.state.paused, true);
      await assert.rejects(readFile(fixture.paths.activated), { code: 'ENOENT' });
      fixture.state.failForge = false;
      await fixture.cutover();
    }
    const record = JSON.parse(await readFile(fixture.paths.activated, 'utf8'));
    assert.deepEqual(record.transactions.map(({ hash }) => hash), ['0x00', fixture.activation.transactions[0].hash, '0xff']);
    const current = JSON.parse(await readFile(fixture.paths.current, 'utf8'));
    assert.equal(current.contracts.emissions.address, ADDRESS.usageAccounting);
    assert.equal(current.registryBefore.emissions, ADDRESS.legacyEmissions);
    assert.equal(fixture.state.paused, false);
  });
}

test('M001 receipt capture errors prevent activation records', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  await fixture.deploy('broadcast');
  await fsPromises.writeFile(fixture.paths.cutover, 'invalid JSON');
  await assert.rejects(fixture.cutover(), SyntaxError);
  await assert.rejects(readFile(fixture.paths.activated), { code: 'ENOENT' });
});

test('M001 requires confirmed cutover receipts before activation records', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  await fixture.deploy('broadcast');
  fixture.activation.receipts = [];
  await writeJsonAtomic(fixture.paths.cutover, fixture.activation);
  await assert.rejects(fixture.cutover(), /Confirmed Foundry cutover receipts/);
  await assert.rejects(readFile(fixture.paths.activated), { code: 'ENOENT' });
});

for (const missing of ['history', 'current', 'both']) {
  test(`M001 finalization repairs missing ${missing} independently and is then a no-op`, async (testContext) => {
    const fixture = await m001Fixture(testContext);
    await fixture.deploy('broadcast');
    await fixture.cutover();
    const history = await readFile(fixture.paths.activated, 'utf8');
    const current = await readFile(fixture.paths.current, 'utf8');
    if (missing !== 'current') await rm(fixture.paths.activated);
    if (missing !== 'history') await rm(fixture.paths.current);
    const checkpoint = JSON.parse(await readFile(fixture.context.checkpointFile, 'utf8'));
    const observation = { state: 'active', deployment: { checkpoint } };
    assert.equal(await migration.finalize(fixture.context, observation, 'dry-run'), false);
    assert.equal(await migration.finalize(fixture.context, { ...observation, state: 'cutover-incomplete' }, 'broadcast'), false);
    fixture.calls.length = 0;
    assert.equal(await migration.finalize(fixture.context, observation, 'broadcast'), true);
    assert.ok(fixture.calls.some(call => call.args[0] === 'code'));
    assert.equal(await readFile(fixture.paths.activated, 'utf8'), history);
    assert.equal(await readFile(fixture.paths.current, 'utf8'), current);
    fixture.calls.length = 0;
    assert.equal(await migration.finalize(fixture.context, observation, 'broadcast'), false);
    assert.deepEqual(fixture.calls, []);
  });
}

test('M001 finalization verifies bytecode before writing anything', async (testContext) => {
  const fixture = await m001Fixture(testContext);
  await fixture.deploy('broadcast');
  const checkpoint = JSON.parse(await readFile(fixture.context.checkpointFile, 'utf8'));
  fixture.state.badBytecode = true;
  await assert.rejects(migration.finalize(fixture.context, { state: 'active', deployment: { checkpoint } }, 'broadcast'), /local build does not match/);
  await assert.rejects(readFile(fixture.paths.activated), { code: 'ENOENT' });
  await assert.rejects(readFile(fixture.paths.current), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(fixture.context.checkpointFile, 'utf8')).cutoverTransactions, undefined);
});

test('maps every declared release to exactly one owning migration', () => {
  const owners = buildReleaseOwners(deploymentMigrations);
  assert.equal(owners.get('001-recognized-usage-deployed').id, 'M001');
  assert.equal(owners.get('001-recognized-usage-activated').id, 'M001');

  const registry = buildMigrationRegistry([
    { id: 'M002', run() {}, phases: [{ id: 'a', guard() {}, run() {} }], releases: ['shared'] },
    { id: 'M003', run() {}, phases: [{ id: 'a', guard() {}, run() {} }], releases: ['shared'] },
  ]);
  assert.throws(() => buildReleaseOwners(registry), /claimed by M002 and M003/);
});

test('selects the deploy phase before deployment and the cutover phase after it', () => {
  const [deployPhase, cutoverPhase] = migration.phases;
  assert.equal(deployPhase.id, 'deploy');
  assert.equal(cutoverPhase.id, 'cutover');

  assert.equal(deployPhase.guard({ state: 'ready' }, 'broadcast'), true);
  assert.equal(deployPhase.guard({ state: 'cutover-ready' }, 'broadcast'), false);

  assert.equal(cutoverPhase.guard({ state: 'cutover-ready' }, 'dry-run'), true);
  assert.equal(cutoverPhase.guard({ state: 'awaiting-epoch' }, 'broadcast'), true);
  // A simulation selects the cutover before the boundary so its plan is reviewable.
  assert.equal(cutoverPhase.guard({ state: 'awaiting-epoch' }, 'dry-run'), true);
  assert.equal(cutoverPhase.guard({ state: 'active' }, 'broadcast'), false);
});

test('passes phase run results into async plans and preserves transaction order', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-runner-plan-'));
  const simulationFile = path.join(directory, 'simulation.json');
  await writeJsonAtomic(simulationFile, {
    transactions: [{
      transactionType: 'CALL',
      function: 'performChange()',
      transaction: { to: ADDRESS.registry, from: ADDRESS.ants, value: '0x0', input: '0x1234' },
    }],
  });
  const context = {
    migrationId: 'M999',
    network: 'test-network',
    outputRoot: directory,
    canonical: { chainId: 999 },
    rpcUrl: 'http://127.0.0.1:1',
  };
  let planSawRunResult = false;
  const migrationUnderTest = {
    id: 'M999',
    phases: [{
      id: 'change',
      guard: () => true,
      signers: () => ['actor'],
      async run(_context, _mode, environment, _observation, wallet) {
        assert.equal(environment.ACTOR, ADDRESS.ants, 'the runner passes signer ADDRESSES to the phase');
        assert.deepEqual(wallet.forgeArgs, ['--unlocked']);
        return { simulationFile, marker: 'phase-result' };
      },
      async plan(_context, _observation, runResult) {
        planSawRunResult = runResult.marker === 'phase-result';
        return {
          release: '999-test-release',
          phaseId: 'change',
          simulationFile: runResult.simulationFile,
          beforeTransactions: [{
            action: 'pause example',
            to: ADDRESS.channels,
            function: 'pause()',
            condition: 'when traffic must stop',
          }],
          afterTransactions: [{
            action: 'resume example',
            to: ADDRESS.channels,
            function: 'unpause()',
            condition: 'only after verification',
          }],
        };
      },
    }],
    observe: async () => ({ state: 'ready' }),
    printStatus() {},
    environment: (_context, _observation, signerAddresses) => ({ ACTOR: signerAddresses.actor }),
    verifyRoles() {},
    expectedSigner: () => ADDRESS.ants,
  };

  try {
    await executePhases(migrationUnderTest, { mode: 'dry-run' }, {}, context);
    const plan = JSON.parse(await readFile(
      path.join(directory, 'test-network', 'pending', '999-test-release.plan.json'),
      'utf8',
    ));
    assert.equal(planSawRunResult, true);
    assert.deepEqual(plan.transactions.map((transaction) => transaction.function), [
      'pause()',
      'performChange()',
      'unpause()',
    ]);
    assert.equal(plan.transactions[0].condition, 'when traffic must stop');
    assert.equal(plan.transactions[2].condition, 'only after verification');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('always terminates disposable Anvil forks after success or failure', async () => {
  const children = [];
  const advances = [];
  const dependencies = {
    availablePort: async () => 18545,
    spawn: (_command, args) => {
      const child = { args, killed: false, kill() { this.killed = true; } };
      children.push(child);
      return child;
    },
    waitForAnvil: async () => {},
    advanceTimeTo: (rpcUrl, timestamp) => advances.push({ rpcUrl, timestamp }),
  };

  const result = await withAnvilFork(
    { forkUrl: 'https://rpc.example', chainId: 999, timestamp: 1234 },
    async ({ rpcUrl }) => rpcUrl,
    dependencies,
  );
  assert.equal(result, 'http://127.0.0.1:18545');
  assert.equal(children[0].killed, true);
  assert.equal(children[0].args.includes('--fork-block-number'), false, 'latest block is used when none is pinned');
  assert.equal(children[0].args.includes('--no-rate-limit'), true);
  assert.equal(children[0].args.includes('--retries'), true);
  assert.equal(children[0].args.includes('--timeout'), true);
  assert.equal(children[0].args.includes('--disable-min-priority-fee'), true);
  assert.deepEqual(advances, [{ rpcUrl: result, timestamp: 1234 }]);

  await assert.rejects(
    withAnvilFork(
      { forkUrl: 'https://rpc.example', forkBlockNumber: 42, chainId: 999 },
      async () => { throw new Error('simulation failed'); },
      dependencies,
    ),
    /simulation failed/,
  );
  assert.equal(children[1].killed, true);
  assert.equal(children[1].args.includes('42'), true);

  await withAnvilFork(
    { forkUrl: 'https://rpc.example', chainId: 999, port: 19545, keepAlive: true },
    async ({ rpcUrl, child }) => {
      assert.equal(rpcUrl, 'http://127.0.0.1:19545');
      assert.equal(child, children[2]);
    },
    dependencies,
  );
  assert.equal(children[2].killed, false);
});

test('rebuilds a missing checkpoint from the committed history record', async () => {
  const outputRoot = await mkdtemp(path.join(tmpdir(), 'antseed-checkpoint-'));
  const context = {
    outputRoot,
    network: 'base-sepolia',
    checkpointFile: path.join(outputRoot, '.deployments', 'm001-base-sepolia.json'),
  };
  const release = '001-recognized-usage-deployed';
  try {
    assert.equal(await readCheckpoint(context, release, () => { throw new Error('unreachable'); }), null);

    await writeJsonOnce(path.join(outputRoot, 'base-sepolia', 'history', `${release}.json`), { release, effectiveEpoch: 7 });
    const rebuilt = await readCheckpoint(context, release, (record) => ({ fromRecord: record.effectiveEpoch }));
    assert.deepEqual(rebuilt, { fromRecord: 7 });
    assert.deepEqual(JSON.parse(await readFile(context.checkpointFile, 'utf8')), rebuilt, 'the rebuilt checkpoint is cached');

    // Once cached, the local checkpoint wins and history is not consulted again.
    await writeJsonAtomic(context.checkpointFile, { fromRecord: 7, cutoverStarted: true });
    const cached = await readCheckpoint(context, release, () => { throw new Error('unreachable'); });
    assert.equal(cached.cutoverStarted, true);
  } finally {
    await rm(outputRoot, { recursive: true, force: true });
  }
});

test('permits only the phase-one record to be dirty during a cutover broadcast', () => {
  assert.deepEqual(migration.allowedDirtyReleases({ state: 'ready' }), []);
  assert.deepEqual(migration.allowedDirtyReleases({ state: 'cutover-ready' }), ['001-recognized-usage-deployed']);
});

test('enforces M001 release invariants', () => {
  const contracts = {
    washTradingRegistry: { address: ADDRESS.registry },
    washTradingPointsPolicy: { address: ADDRESS.sellerRegistry },
    positionInit: { address: ADDRESS.channels },
  };
  const validate = (record) => migration.recordErrors({ contracts, ...record }).length === 0;
  const verificationConfiguration = {
    washTradingRegistry: ADDRESS.registry,
    washTradingPointsPolicy: ADDRESS.sellerRegistry,
    verificationMinterController: ADDRESS.registry,
    verificationMinterShareBps: 10_000,
    verificationMinterEditable: true,
    pointsPolicyCount: 1,
    emissionsGateOwner: ADDRESS.ants,
    pointsPolicyRegistryOwner: ADDRESS.channels,
  };

  assert.equal(validate({ verificationConfiguration }), true);
  assert.equal(validate({ verificationConfiguration, contracts: {} }), false, 'M001 must record its registry and faucet');
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, washTradingRegistry: ADDRESS.ants } }),
    false,
    'the points policy must pin the registry deployed by M001',
  );
  assert.equal(validate({}), false, 'verificationConfiguration is required');
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, washTradingPointsPolicy: ADDRESS.ants } }),
    false,
    'the registered policy must match the deployment record',
  );
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, verificationMinterShareBps: 5000 } }),
    false,
    'the verification bucket must stay at 10%',
  );
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, pointsPolicyCount: 0 } }),
    false,
    'M001 must activate the wash-trading points policy',
  );
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, pointsPolicyCount: 2 } }),
    false,
    'the M001 record itself pins exactly one policy',
  );
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, verificationMinterEditable: false } }),
    false,
    'the verification minter must remain editable',
  );
});

for (const hasCutoverDeployment of [false, true]) {
  test(`M001 activation record preserves inherited wiring ${hasCutoverDeployment ? 'with' : 'without'} cutover deployments`, () => {
    const provenance = {
      deployedInRelease: true,
      deploymentBlock: 100,
      transactionHash: `0x${'1'.repeat(64)}`,
      runtimeCodeHash: `0x${'2'.repeat(64)}`,
      constructorArguments: [],
      owner: null,
    };
    const contracts = Object.fromEntries(Object.entries({
      washTradingRegistry: ADDRESS.registry,
      washTradingPointsPolicy: ADDRESS.sellerRegistry,
      positionInit: ADDRESS.channels,
      usageAccounting: ADDRESS.usageAccounting,
      sellerRegistry: ADDRESS.sellerRegistry,
    }).map(([name, address]) => [name, { ...provenance, address }]));
    const checkpoint = {
      sourceCommit: 'a'.repeat(40),
      effectiveEpoch: 11,
      contracts,
      ...(hasCutoverDeployment ? {
        cutoverContracts: {
          legacyRewardsPoolRegistry: { ...provenance, address: ADDRESS.legacyEmissions, deploymentBlock: 200 },
        },
      } : {}),
    };
    const original = structuredClone(checkpoint);
    const verification = {
      washTradingRegistry: ADDRESS.registry,
      washTradingPointsPolicy: ADDRESS.sellerRegistry,
      verificationMinterController: ADDRESS.registry,
      verificationMinterShareBps: 10_000,
      verificationMinterEditable: true,
      pointsPolicyCount: 1,
      emissionsGateOwner: ADDRESS.ants,
      pointsPolicyRegistryOwner: ADDRESS.channels,
    };
    const record = buildActivationRecord({
      network: 'base-mainnet',
      canonical: { chainId: 8453 },
      expected: { legacyEmissions: ADDRESS.legacyEmissions, legacyStaking: ADDRESS.legacyStaking },
    }, checkpoint, [{
      action: 'setEmissions(address)',
      hash: `0x${'3'.repeat(64)}`,
      blockNumber: 200,
      from: ADDRESS.ants,
      to: ADDRESS.registry,
    }], verification);

    assert.equal(record.release, migration.releases[1]);
    assert.deepEqual(recordErrors(record), []);
    assert.deepEqual(migration.recordErrors(record), []);
    for (const name of Object.keys(contracts)) {
      assert.deepEqual(record.contracts[name], { ...contracts[name], deployedInRelease: false });
    }
    if (hasCutoverDeployment) {
      assert.deepEqual(record.contracts.legacyRewardsPoolRegistry, checkpoint.cutoverContracts.legacyRewardsPoolRegistry);
      assert.equal(record.contracts.legacyRewardsPoolRegistry.deployedInRelease, true);
    }
    assert.deepEqual(checkpoint, original, 'activation must not mutate deployment provenance');
  });
}

test('M001 deployment requires proof configuration instead of an existing registry', (t) => {
  const environment = {
    DEPLOYER: ADDRESS.registry,
    VERIFICATION_WALLET: ADDRESS.channels,
    BASESCAN_API_KEY: 'test-key',
    SP1_VERIFIER: ADDRESS.ants,
    SP1_VERIFIER_HASH: `0x${'1'.repeat(64)}`,
    WASH_TRADING_SELLER_PROGRAM_VKEY: `0x${'2'.repeat(64)}`,
    HISTORICAL_PERIOD_START_BLOCK: '100',
    HISTORICAL_PERIOD_END_BLOCK: '199',
  };
  const context = {
    rpcUrl: 'http://unused',
    expected: { antsToken: ADDRESS.ants, legacyEmissions: ADDRESS.legacyEmissions },
  };
  mockCast(t, (args) => {
    assert.equal(args[0], 'call');
    assert.equal(args[2], 'owner()(address)');
    return ADDRESS.registry;
  });
  assert.doesNotThrow(() => migration.verifyRoles(context, { state: 'ready' }, environment));
  for (const key of [
    'SP1_VERIFIER', 'SP1_VERIFIER_HASH', 'WASH_TRADING_SELLER_PROGRAM_VKEY',
    'HISTORICAL_PERIOD_START_BLOCK', 'HISTORICAL_PERIOD_END_BLOCK',
  ]) {
    assert.throws(
      () => migration.verifyRoles(context, { state: 'ready' }, { ...environment, [key]: undefined }),
      new RegExp(key),
    );
  }
});

test('accepts the shared record shape for baselines and executed releases alike', () => {
  const validate = (record) => recordErrors(record).length === 0;
  const baseline = {
    network: 'base-sepolia',
    chainId: 84532,
    release: '000-legacy-baseline',
    status: 'baseline',
    sourceCommit: null,
    transactions: [],
    contracts: { channels: { address: ADDRESS.channels, external: false } },
  };
  assert.equal(validate(baseline), true, 'a reconstructed baseline needs no transactions');
  assert.equal(
    validate({ ...baseline, sourceCommit: 'a'.repeat(40) }),
    false,
    'a record with known provenance must list its transactions',
  );
  assert.equal(
    validate({ ...baseline, status: 'deployed', sourceCommit: 'A'.repeat(40) }),
    false,
    'source commits must be lowercase',
  );
  assert.equal(
    validate({
      ...baseline,
      contracts: { channels: { address: ADDRESS.channels, deployedInRelease: true } },
    }),
    false,
    'a contract deployed in this release needs full provenance',
  );
});

test('never adopts a pause somebody else took', () => {
  assert.equal(pauseDecision({ simulation: true, isPaused: false }), 'skip-simulation');
  assert.equal(pauseDecision({ simulation: false, isPaused: false }), 'pause');
  assert.equal(pauseDecision({ simulation: false, isPaused: true, canAdopt: true }), 'adopt');
  assert.equal(pauseDecision({ simulation: false, isPaused: true, canAdopt: false }), 'foreign');
});

test('rejects a cutover whose registry pointers did not reach the new stack', () => {
  const expected = { expectedEmissions: ADDRESS.usageAccounting, expectedStaking: ADDRESS.sellerRegistry };
  assert.deepEqual(
    verifyPointers({ emissions: ADDRESS.usageAccounting, staking: ADDRESS.sellerRegistry, ...expected }),
    [],
  );
  assert.deepEqual(
    verifyPointers({ emissions: ADDRESS.usageAccounting.toUpperCase().replace('0X', '0x'), staking: ADDRESS.sellerRegistry, ...expected }),
    [],
    'address comparison is case-insensitive',
  );
  assert.equal(
    verifyPointers({ emissions: ADDRESS.legacyEmissions, staking: ADDRESS.sellerRegistry, ...expected }).length,
    1,
  );
  assert.equal(
    verifyPointers({ emissions: ADDRESS.legacyEmissions, staking: ADDRESS.legacyStaking, ...expected }).length,
    2,
  );
});

test('pauses one minute before the epoch boundary', () => {
  const schedule = cutoverSchedule({ genesis: 1_000, epochDuration: 100, effectiveEpoch: 5 });
  assert.equal(schedule.target, 1_500);
  assert.equal(schedule.pauseAt, 1_500 - PAUSE_LEAD_SECONDS);
});

test('leaves channels paused and explains recovery when the flip fails', async () => {
  const reads = {
    'emissionsGate()(address)': ADDRESS.ants,
    'genesis()(uint256)': '0',
    'epochDuration()(uint256)': '100',
    'effectiveEpoch()(uint256)': '1',
    'currentEpoch()(uint256)': '5',
    'channels()(address)': ADDRESS.channels,
    'paused()(bool)': 'false',
    // The flip "runs" but never moves the pointers.
    'emissions()(address)': ADDRESS.legacyEmissions,
    'staking()(address)': ADDRESS.legacyStaking,
  };
  const sent = [];
  const errors = [];
  const originalError = console.error;
  console.error = (message) => errors.push(message);

  try {
    await assert.rejects(
      runCutover(
        {
          rpcUrl: 'http://127.0.0.1:0',
          registry: ADDRESS.registry,
          usageAccounting: ADDRESS.usageAccounting,
          sellerRegistry: ADDRESS.sellerRegistry,
          simulation: false,
          pauseKey: '0xkey',
        },
        {
          log() {},
          now: () => 10_000,
          read: (_address, signature) => reads[signature],
          send: async ({ signature }) => { sent.push(signature); },
          runScript() {},
        },
      ),
      /Cutover verification FAILED/,
    );
  } finally {
    console.error = originalError;
  }

  assert.deepEqual(sent, ['pause()'], 'channels are paused but never unpaused after a failed flip');
  assert.match(errors.join('\n'), /REMAINS PAUSED/);
});

test('unpauses after a verified flip', async () => {
  const reads = {
    'emissionsGate()(address)': ADDRESS.ants,
    'genesis()(uint256)': '0',
    'epochDuration()(uint256)': '100',
    'effectiveEpoch()(uint256)': '1',
    'currentEpoch()(uint256)': '5',
    'channels()(address)': ADDRESS.channels,
    'paused()(bool)': 'false',
    'emissions()(address)': ADDRESS.usageAccounting,
    'staking()(address)': ADDRESS.sellerRegistry,
  };
  const sent = [];
  const result = await runCutover(
    {
      rpcUrl: 'http://127.0.0.1:0',
      registry: ADDRESS.registry,
      usageAccounting: ADDRESS.usageAccounting,
      sellerRegistry: ADDRESS.sellerRegistry,
      simulation: false,
      pauseKey: '0xkey',
    },
    {
      log() {},
      now: () => 10_000,
      read: (_address, signature) => reads[signature],
      send: async ({ signature }) => { sent.push(signature); },
      runScript() {},
    },
  );

  assert.deepEqual(sent, ['pause()', 'unpause()']);
  assert.equal(result.endStateVerified, true);
  assert.equal(result.pauseOwned, false);
});

test('a dry run uses only a disposable fork and neither pauses nor verifies live state', async () => {
  const reads = {
    'emissionsGate()(address)': ADDRESS.ants,
    'genesis()(uint256)': '0',
    'epochDuration()(uint256)': '100',
    'effectiveEpoch()(uint256)': '1',
    'currentEpoch()(uint256)': '5',
    'channels()(address)': ADDRESS.channels,
    'paused()(bool)': 'false',
  };
  const sent = [];
  const forkRequests = [];
  const scriptRpcs = [];
  const result = await runCutover(
    {
      rpcUrl: 'http://127.0.0.1:0',
      registry: ADDRESS.registry,
      usageAccounting: ADDRESS.usageAccounting,
      sellerRegistry: ADDRESS.sellerRegistry,
      chainId: 84532,
      simulation: true,
      pauseOwner: ADDRESS.ants,
    },
    {
      log() {},
      now: () => 10_000,
      read: (_address, signature) => reads[signature],
      send: async ({ signature }) => { sent.push(signature); },
      withFork: async (request, body) => {
        forkRequests.push(request);
        return body({ rpcUrl: 'http://127.0.0.1:9999' });
      },
      runScript({ rpcUrl }) { scriptRpcs.push(rpcUrl); },
    },
  );

  assert.deepEqual(sent, [], 'a simulation never sends a transaction');
  assert.equal(result.endStateVerified, false);
  assert.equal(forkRequests[0].forkUrl, 'http://127.0.0.1:0');
  assert.equal(forkRequests[0].timestamp, undefined);
  assert.deepEqual(scriptRpcs, ['http://127.0.0.1:9999']);
  assert.equal(result.beforeTransactions[0].function, 'pause()');
  assert.equal(result.afterTransactions[0].function, 'unpause()');
});

test('a dry run before the epoch boundary simulates instead of waiting', async () => {
  const reads = {
    'emissionsGate()(address)': ADDRESS.ants,
    'genesis()(uint256)': '0',
    'epochDuration()(uint256)': '100',
    'effectiveEpoch()(uint256)': '10',
    // The boundary is still far ahead: a broadcast would block here.
    'currentEpoch()(uint256)': '1',
    'channels()(address)': ADDRESS.channels,
    'paused()(bool)': 'false',
  };
  const sent = [];
  const waited = [];
  const forkRequests = [];
  const scriptRpcs = [];

  const result = await runCutover(
    {
      rpcUrl: 'http://127.0.0.1:0',
      registry: ADDRESS.registry,
      usageAccounting: ADDRESS.usageAccounting,
      sellerRegistry: ADDRESS.sellerRegistry,
      chainId: 84532,
      simulation: true,
      pauseOwner: ADDRESS.ants,
    },
    {
      log() {},
      now: () => 0,
      read: (_address, signature) => reads[signature],
      send: async ({ signature }) => { sent.push(signature); },
      waitUntil: async (deadline) => { waited.push(deadline); },
      withFork: async (request, body) => {
        forkRequests.push(request);
        return body({ rpcUrl: 'http://127.0.0.1:9998' });
      },
      runScript({ rpcUrl }) { scriptRpcs.push(rpcUrl); },
    },
  );

  assert.deepEqual(waited, [], 'a simulation never waits for the epoch boundary');
  assert.deepEqual(sent, [], 'a simulation never sends a transaction');
  assert.equal(forkRequests[0].timestamp, 1001, 'only the disposable fork advances past the boundary');
  assert.deepEqual(scriptRpcs, ['http://127.0.0.1:9998']);
  assert.equal(result.endStateVerified, false);
});

// ---------------------------------------------------------------------------
// M002 — legacy seller claims
// ---------------------------------------------------------------------------

const M002_ADDRESS = {
  pool: '0x0000000000000000000000000000000000000010',
  policy: '0x0000000000000000000000000000000000000011',
  foreignPolicy: '0x0000000000000000000000000000000000000012',
  zero: '0x0000000000000000000000000000000000000000',
};

function m002Observation(overrides = {}) {
  return {
    expected: {
      registry: ADDRESS.registry,
      antsToken: ADDRESS.ants,
      usageAccounting: ADDRESS.usageAccounting,
      recordedPolicy: null,
    },
    registry: { antsToken: ADDRESS.ants, emissions: ADDRESS.usageAccounting },
    legacyEmissionsV2: ADDRESS.legacyEmissions,
    token: { owner: ADDRESS.ants, transfersEnabled: false, poolWhitelisted: false },
    pool: {
      address: M002_ADDRESS.pool,
      owner: ADDRESS.channels,
      sellerClaimPolicy: M002_ADDRESS.zero,
      policyMatchesRecord: true,
    },
    lastLockedEpochValid: true,
    ...overrides,
  };
}

test('classifies the M002 lifecycle', () => {
  assert.equal(classifyM002(m002Observation()), 'ready');
  // Half-applied installs stay `ready` so the idempotent script finishes them.
  assert.equal(classifyM002(m002Observation({
    token: { transfersEnabled: false, poolWhitelisted: true },
  })), 'ready');
  assert.equal(classifyM002(m002Observation({
    pool: { ...m002Observation().pool, sellerClaimPolicy: M002_ADDRESS.policy },
  })), 'ready');
  assert.equal(classifyM002(m002Observation({
    token: { transfersEnabled: false, poolWhitelisted: true },
    pool: { ...m002Observation().pool, sellerClaimPolicy: M002_ADDRESS.policy },
  })), 'active');
  // Globally enabled transfers make the whitelist unnecessary.
  assert.equal(classifyM002(m002Observation({
    token: { transfersEnabled: true, poolWhitelisted: false },
    pool: { ...m002Observation().pool, sellerClaimPolicy: M002_ADDRESS.policy },
  })), 'active');
});

test('M002 refuses to run before M001 activates or over a foreign policy', () => {
  assert.equal(classifyM002(m002Observation({
    registry: { antsToken: ADDRESS.ants, emissions: ADDRESS.legacyEmissions },
  })), 'invalid', 'registry.emissions() still legacy');
  assert.equal(classifyM002(m002Observation({ pool: null })), 'not-applicable', 'V1-only legacy emissions, no pool');
  assert.equal(classifyM002(m002Observation({ legacyEmissionsV2: null })), 'invalid', 'escrow points at nothing');
  assert.equal(classifyM002(m002Observation({ lastLockedEpochValid: false })), 'invalid', 'effective epoch <= migration');
  assert.equal(classifyM002(m002Observation({
    pool: { ...m002Observation().pool, sellerClaimPolicy: M002_ADDRESS.foreignPolicy, policyMatchesRecord: false },
  })), 'invalid', 'a policy this ledger did not install');
});

test('M002 supports the same networks and modes as M001', () => {
  assert.doesNotThrow(() => validateM002Options({ network: 'base-sepolia', mode: 'dry-run' }));
  assert.doesNotThrow(() => validateM002Options({ network: 'base-mainnet', mode: 'fork-test' }));
  assert.throws(() => validateM002Options({ network: 'base-sepolia', mode: 'fork-test' }), /M002 supports/);
  assert.throws(() => validateM002Options({ network: 'base-local', mode: 'dry-run' }), /M002 supports/);
});

test('M002 defaults to ten percent of cumulative locked rewards', () => {
  assert.equal(DEFAULT_RELEASE_BPS, 1000);
});

test('M002 requires an activated M001 baseline', () => {
  const contract = (address) => ({ address });
  const activated = {
    network: 'base-mainnet',
    contracts: {
      registry: contract(ADDRESS.registry),
      antsToken: contract(ADDRESS.ants),
      emissions: contract(ADDRESS.usageAccounting),
      usageAccounting: contract(ADDRESS.usageAccounting),
      washTradingRegistry: contract(ADDRESS.channels),
      legacyEmissionsEscrow: contract(ADDRESS.sellerRegistry),
    },
  };
  assert.doesNotThrow(() => validateM002Baseline(activated));
  assert.equal(m002.expectedState(activated).washTradingRegistry, ADDRESS.channels);
  assert.throws(
    () => validateM002Baseline({ ...activated, contracts: { ...activated.contracts, emissions: contract(ADDRESS.legacyEmissions) } }),
    /run M001 first/,
  );
  const { washTradingRegistry, ...withoutWashTradingRegistry } = activated.contracts;
  assert.throws(() => validateM002Baseline({ ...activated, contracts: withoutWashTradingRegistry }), /missing: washTradingRegistry/);
});

test('M002 observes the ledger wash registry without a PositionInit getter', async (t) => {
  const responses = {
    'legacyEmissions()(address)': ADDRESS.legacyEmissions,
    'sellerRewardsPool()(address)': M002_ADDRESS.pool,
    'owner()(address)': ADDRESS.ants,
    'sellerClaimPolicy()(address)': M002_ADDRESS.zero,
    'totalLockedRewards()(uint256)': '1000',
    'emissionsGate()(address)': ADDRESS.channels,
    'effectiveEpoch()(uint256)': '22',
    'MIGRATION_EPOCH()(uint256)': '4',
    'antsToken()(address)': ADDRESS.ants,
    'emissions()(address)': ADDRESS.usageAccounting,
    'transfersEnabled()(bool)': 'false',
    'transferWhitelist(address)(bool)': 'false',
  };
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return '8453';
    if (args[0] === 'code') return '0x01';
    assert.equal(args[0], 'call');
    assert.ok(Object.hasOwn(responses, args[2]), `unexpected getter: ${args[2]}`);
    return responses[args[2]];
  });
  const observation = await m002.observe({
    rpcUrl: 'http://127.0.0.1:0',
    network: 'base-mainnet',
    canonical: { chainId: 8453 },
    expected: {
      registry: ADDRESS.registry,
      antsToken: ADDRESS.ants,
      usageAccounting: ADDRESS.usageAccounting,
      legacyEmissionsEscrow: ADDRESS.sellerRegistry,
      washTradingRegistry: ADDRESS.channels,
      recordedPolicy: null,
    },
  });
  assert.equal(observation.state, 'ready');
  assert.equal(observation.washTradingRegistry, ADDRESS.channels);
});

test('enforces M002 release invariants', () => {
  const validate = (record) => m002.recordErrors(record).length === 0;
  const verificationConfiguration = {
    sellerRewardsPool: M002_ADDRESS.pool,
    sellerClaimPolicy: M002_ADDRESS.policy,
    poolCanTransfer: true,
    lastLockedEpoch: 41,
    releaseBps: 1000,
    washTradingRegistry: ADDRESS.channels,
  };
  const contracts = { legacySellerClaimPolicy: { address: M002_ADDRESS.policy } };

  assert.equal(validate({ verificationConfiguration, contracts }), true);
  assert.equal(validate({}), false, 'verificationConfiguration is required');
  assert.equal(validate({ verificationConfiguration }), false, 'the deployed policy must be recorded');
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, poolCanTransfer: false }, contracts }),
    false,
    'the pool must be able to send ANTS',
  );
  assert.equal(
    validate({ verificationConfiguration: { ...verificationConfiguration, releaseBps: 0 }, contracts }),
    false,
    'a zero release is a frozen pool',
  );
  assert.equal(
    validate({
      verificationConfiguration,
      contracts: { legacySellerClaimPolicy: { address: M002_ADDRESS.foreignPolicy } },
    }),
    false,
    'the recorded contract must be the installed policy',
  );
});

test('M002 has a single idempotent install phase owned by two signers', () => {
  assert.deepEqual(m002.releases, ['002-legacy-seller-claims']);
  assert.deepEqual(m002.phases.map((phase) => phase.id), ['install']);
  assert.deepEqual(m002.phases[0].signers(), ['deployer', 'sellerRewardsPoolOwner']);
  assert.equal(m002.phases[0].guard({ state: 'ready' }), true);
  assert.equal(m002.phases[0].guard({ state: 'active' }), false);
  assert.deepEqual(m002.allowedDirtyReleases({ state: 'ready' }), []);
  assert.deepEqual(buildReleaseOwners().get('002-legacy-seller-claims'), m002);
});

test('M002 rehearses through the framework with M001 as its prerequisite', () => {
  assert.deepEqual(m002.rehearsal.prerequisites, ['M001']);
  assert.equal(m002.rehearsal.fork, undefined);
  const result = resolveRehearsal(m002, { ...REHEARSAL_OPTIONS, migration: 'M002' }, deploymentMigrations);
  assert.deepEqual(result.migrations.map((entry) => entry.id), ['M001', 'M002']);
  assert.deepEqual(result.fork, migration.rehearsal.fork);
});

test('M002 rehearsal checks activation and an idempotent second apply', async () => {
  for (const states of [['active', 'active'], ['ready'], ['active', 'ready']]) {
    const driven = [];
    const run = m002.rehearsal.run({
      network: 'base-mainnet',
      async runMigration(overrides) {
        driven.push(overrides);
        return { state: states[driven.length - 1] };
      },
    });
    if (states.every((state) => state === 'active')) await run;
    else await assert.rejects(run, /Expected M002 active|not an active no-op/);
    assert.equal(driven.length, states.length);
    assert.deepEqual(Object.keys(driven[0].signers), ['deployer', 'sellerRewardsPoolOwner']);
    assert.ok(Object.values(driven[0].signers).every((signer) => signer.startsWith('unlocked:')));
  }
});

test('chain config exposes deployed M001 addresses without activating legacy aliases', async () => {
  const current = {
    chainId: 8453,
    status: 'active',
    contracts: {
      emissions: { address: '0x0000000000000000000000000000000000000001' },
      staking: { address: '0x0000000000000000000000000000000000000002' },
    },
  };
  const deployed = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/history/001-recognized-usage-deployed.json', 'utf8'));
  const config = renderNetwork(current, deployed);
  assert.equal(config.stakingContractAddress, current.contracts.staking.address);
  assert.equal(config.emissionsContractAddress, current.contracts.emissions.address);
  assert.equal(config.recognizedUsage.status, 'deployed');
  assert.equal(config.recognizedUsage.effectiveEpoch, deployed.effectiveEpoch);
  assert.equal(Object.keys(config.recognizedUsage.contracts).length, 11);
  for (const [name, contract] of Object.entries(deployed.contracts)) {
    assert.equal(config.recognizedUsage.contracts[name], contract.address);
  }
});

test('chain config activates M001 metadata only after both active aliases match', async () => {
  const current = {
    chainId: 8453,
    status: 'active',
    contracts: {
      emissions: { address: '0x0000000000000000000000000000000000000001' },
      staking: { address: '0x0000000000000000000000000000000000000002' },
    },
  };
  const deployed = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/history/001-recognized-usage-deployed.json', 'utf8'));
  current.contracts.emissions = deployed.contracts.usageAccounting;
  assert.equal(renderNetwork(current, deployed).recognizedUsage.status, 'deployed');
  current.contracts.staking = deployed.contracts.sellerRegistry;
  const config = renderNetwork(current, deployed);
  assert.equal(config.recognizedUsage.status, 'active');
  assert.equal(config.emissionsContractAddress, deployed.contracts.usageAccounting.address);
  assert.equal(config.stakingContractAddress, deployed.contracts.sellerRegistry.address);
});

test('chain config does not invent an M001 deployment on another network', async () => {
  const current = JSON.parse(await readFile('packages/contracts/deployments/base-sepolia/current.json', 'utf8'));
  assert.equal(renderNetwork(current).recognizedUsage, undefined);
});

test('M003 registers one deploy phase with no M002 requirement', () => {
  assert.equal(getDeploymentMigration('M003'), m003);
  assert.deepEqual(m003.phases.map((phase) => phase.id), ['deploy']);
  assert.deepEqual(m003.phases[0].signers(), ['verificationOwner']);
  assert.equal(buildReleaseOwners().get(M003_RELEASE), m003);
  for (const network of ['base-mainnet', 'base-sepolia']) {
    assert.equal(parseDeployArgs(['M003', '--network', network, '--dry-run']).migration, 'M003');
  }
  assert.throws(() => parseDeployArgs(['M003', '--network', 'base-sepolia', '--fork-test']), /M003 supports/);
  const rehearsal = resolveRehearsal(m003, { ...REHEARSAL_OPTIONS, migration: 'M003' }, deploymentMigrations);
  assert.deepEqual(rehearsal.migrations.map((entry) => entry.id), ['M001', 'M003']);
  assert.doesNotThrow(() => m003.validateBaseline({ contracts: {
    registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels },
    sellerPools: { address: ADDRESS.sellerRewardsPool }, usageAccounting: { address: ADDRESS.usageAccounting },
    pointsPolicyRegistry: { address: ADDRESS.pointsPolicyRegistry }, emissionsGate: { address: M003.gate },
  } }));
  assert.throws(() => m003.validateBaseline({ contracts: {} }), /missing registry/);
  assert.throws(() => m003.validateBaseline({ contracts: {
    registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels },
    sellerPools: { address: ADDRESS.sellerRewardsPool },
  } }), /missing usageAccounting/);
});

test('M003 refuses an auditor list: it never approves auditors', () => {
  assert.doesNotThrow(() => rejectAuditorList(undefined));
  assert.doesNotThrow(() => rejectAuditorList(''));
  assert.doesNotThrow(() => rejectAuditorList('  '));
  assert.throws(() => rejectAuditorList(ADDRESS.registry), /does not approve auditors/);
});

test('M003 defaults and validates the bonus', () => {
  assert.equal(parseBonusBps(), 0, 'launches with the boost off');
  assert.equal(parseBonusBps(''), 0);
  assert.equal(parseBonusBps('100'), 100);
  assert.equal(parseBonusBps('0'), 0);
  assert.equal(parseBonusBps('5000'), 5_000);
  for (const value of ['5001', '-1', '1.5', 'abc']) {
    assert.throws(() => parseBonusBps(value), /from 0 to 5000/);
  }
});

const M003 = {
  results: ADDRESS.sellerRegistry,
  kbf: '0x00000000000000000000000000000000000000f4',
  policy: ADDRESS.verificationPointsPolicy,
  gate: '0x00000000000000000000000000000000000000f5',
};
const M003_ARTIFACTS = ['AntseedVerificationResults', 'AntseedKbfAudits', 'AntseedVerificationPointsPolicy'];

function m003Contract(address, constructorArguments, hashDigit) {
  return { address, owner: ADDRESS.ants, constructorArguments, deployedInRelease: true, transactionHash: `0x${hashDigit.repeat(64)}` };
}

function m003Checkpoint() {
  return {
    registry: ADDRESS.registry, identityRegistry: ADDRESS.channels, owner: ADDRESS.ants,
    deploymentNonce: 7, sellerPools: ADDRESS.sellerRewardsPool,
    usageAccounting: ADDRESS.usageAccounting, pointsPolicyRegistry: ADDRESS.pointsPolicyRegistry,
    emissionsGate: M003.gate,
    resultsAddress: M003.results, kbfAddress: M003.kbf, policyAddress: M003.policy,
    bonusBps: 100,
    sourceCommit: 'a'.repeat(40),
    contracts: {
      verificationResults: m003Contract(M003.results, [M003.gate], '1'),
      kbfAudits: m003Contract(M003.kbf, [M003.results, ADDRESS.sellerRewardsPool, ADDRESS.channels], '3'),
      verificationPointsPolicy: m003Contract(M003.policy, [M003.results, ADDRESS.usageAccounting, '100', ADDRESS.ants], '4'),
    },
    transactions: [],
  };
}

test('M003 activation preserves previous contracts/configuration and generates its addresses', async () => {
  // The state before M003 activated: the live record without the contracts it added.
  const baseline = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/current.json', 'utf8'));
  for (const [key] of DEPLOYMENTS) delete baseline.contracts[key];
  const original = structuredClone(baseline);
  const { record, current } = activationRecords({ network: 'base-mainnet', canonical: baseline }, m003Checkpoint());
  assert.deepEqual(m003.recordErrors(record), []);
  assert.deepEqual(baseline, original);
  for (const [key, contract] of Object.entries(original.contracts)) {
    assert.deepEqual(current.contracts[key], { ...contract, deployedInRelease: false });
  }
  for (const [key, value] of Object.entries(original.verificationConfiguration)) {
    // The replaced deployment's configuration stays in its history record.
    if (key !== 'verificationRegistry') assert.deepEqual(current.verificationConfiguration[key], value);
  }
  assert.equal(current.verificationConfiguration.verificationRegistry.kbfAddress, M003.kbf);
  for (const [key] of DEPLOYMENTS) assert.equal(current.contracts[key].deployedInRelease, true);
  assert.equal(renderNetwork(current).verificationContractAddress, M003.kbf);
  assert.equal(renderNetwork(current).verificationResultsAddress, M003.results);
  assert.equal(renderNetwork(original).verificationContractAddress, undefined);
  const deployed = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/history/001-recognized-usage-deployed.json', 'utf8'));
  assert.deepEqual(renderNetwork(current, deployed).recognizedUsage, renderNetwork(original, deployed).recognizedUsage);
  assert.ok(m003.recordErrors({ ...record, contracts: {} }).length);
  const wrongConstructor = structuredClone(record);
  wrongConstructor.contracts.kbfAudits.constructorArguments = [M003.results, ADDRESS.sellerRewardsPool, ADDRESS.ants];
  assert.ok(m003.recordErrors(wrongConstructor).includes('M003 kbfAudits constructor mismatch'));
  const wrongPolicy = structuredClone(record);
  wrongPolicy.contracts.verificationPointsPolicy.constructorArguments[2] = '200';
  assert.ok(m003.recordErrors(wrongPolicy).includes('M003 verificationPointsPolicy constructor mismatch'));
  const wrongAddress = structuredClone(record);
  wrongAddress.contracts.kbfAudits.address = ADDRESS.ants;
  assert.ok(m003.recordErrors(wrongAddress).includes('M003 kbfAudits address mismatch'));
  assert.ok(m003.recordErrors({ ...record, contracts: { kbfAudits: record.contracts.kbfAudits } }).length);
  const withAuditors = structuredClone(record);
  withAuditors.verificationConfiguration.verificationRegistry.auditors = [ADDRESS.ants];
  assert.ok(m003.recordErrors(withAuditors).includes('M003 records no auditors'));
});

test('the replaced AntseedKbfVerification stays in history but is no longer a default address', async () => {
  const current = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/current.json', 'utf8'));
  assert.ok(current.contracts.kbfVerification, 'append-only history keeps the earlier deployment');
  assert.equal(current.contracts.kbfVerification.deployedInRelease, false);
  await readFile('packages/contracts/deployments/base-mainnet/history/003-kbf-verification.json', 'utf8');
  await readFile('packages/contracts/deployments/base-mainnet/history/003-verification-split.json', 'utf8');
  assert.notEqual(M003_RELEASE, '003-kbf-verification', 'the replacement is its own release');
  assert.equal(buildReleaseOwners().get('003-kbf-verification'), undefined);
  assert.equal(buildReleaseOwners().get('003-verification-split'), undefined, 'the split release is replaced too');
  assert.notEqual(M003_RELEASE, '003-verification-split');
  const rendered = renderNetwork(current);
  assert.notEqual(rendered.verificationContractAddress, current.contracts.kbfVerification.address.toLowerCase());
  assert.equal(rendered.verificationContractAddress, current.contracts.kbfAudits.address.toLowerCase());
  assert.equal(rendered.verificationResultsAddress, current.contracts.verificationResults.address.toLowerCase());
  assert.equal(rendered.verificationDeployBlock, current.contracts.kbfAudits.deploymentBlock);
});

async function m003Context(t, checkpoint = m003Checkpoint()) {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m003-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = { chainId: 8453, contracts: {
    registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels },
    sellerPools: { address: ADDRESS.sellerRewardsPool }, usageAccounting: { address: ADDRESS.usageAccounting },
    pointsPolicyRegistry: { address: ADDRESS.pointsPolicyRegistry }, emissionsGate: { address: M003.gate },
  } };
  const context = {
    network: 'base-mainnet', rpcUrl: 'http://127.0.0.1:0', canonical,
    expected: m003.expectedState(canonical), outputRoot: directory,
    checkpointFile: path.join(directory, 'checkpoint.json'), receiptDirectory: path.join(directory, 'receipts'), forkTest: true,
  };
  await writeJsonAtomic(context.checkpointFile, checkpoint);
  for (const name of ['VERIFICATION_AUDITORS', 'VERIFICATION_BONUS_BPS', 'VERIFICATION_OWNER']) {
    const original = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  return context;
}

test('M003 rejects an auditor list, a changed bonus or baseline before sending transactions', async (t) => {
  const context = await m003Context(t);
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return '8453';
    if (args[0] === 'code') return '0x01';
    if (args[0] === 'call') {
      if (args[2] === 'sellerPools()(address)') return ADDRESS.sellerRewardsPool;
      if (args[2] === 'pointsPolicy()(address)') return ADDRESS.pointsPolicyRegistry;
      if (args[2] === 'emissionsGate()(address)') return M003.gate;
      return ADDRESS.channels;
    }
    assert.fail(`unexpected call ${args}`);
  });
  process.env.VERIFICATION_AUDITORS = ADDRESS.registry;
  await assert.rejects(m003.observe(context), /does not approve auditors/);
  delete process.env.VERIFICATION_AUDITORS;
  process.env.VERIFICATION_BONUS_BPS = '200';
  await assert.rejects(m003.observe(context), /bonus differs/);
  delete process.env.VERIFICATION_BONUS_BPS;
  context.expected.registry = ADDRESS.ants;
  await assert.rejects(m003.observe(context), /checkpoint baseline mismatch/);
});

test('M003 deploys next to the recorded earlier AntseedKbfVerification', async (t) => {
  const context = await m003Context(t);
  context.canonical.contracts.kbfVerification = { address: ADDRESS.ants };
  mockM003Chain(t, {}, context);
  assert.equal((await m003.observe(context)).state, 'active');
  context.canonical.contracts.kbfAudits = { address: M003.kbf };
  await rm(context.checkpointFile);
  // The earlier split release used the same keys: its entries alone don't need this release's history.
  context.canonical.release = '003-verification-split';
  await assert.rejects(m003.observe(context), /VERIFICATION_OWNER must be/);
  context.canonical.release = M003_RELEASE;
  await assert.rejects(m003.observe(context), /exists without its history record/);
});

test('M003 repairs history-only activation without a deployment or rewriting history', async (t) => {
  const checkpoint = m003Checkpoint();
  const context = await m003Context(t, checkpoint);
  const { record } = activationRecords(context, checkpoint);
  const history = path.join(context.outputRoot, context.network, 'history', `${M003_RELEASE}.json`);
  await writeJsonAtomic(history, record);
  await writeJsonAtomic(path.join(context.outputRoot, context.network, 'current.json'), context.canonical);
  const originalHistory = await readFile(history, 'utf8');
  const observation = { state: 'active', deployment: { checkpoint } };
  assert.equal(await m003.finalize(context, observation, 'dry-run'), false);
  assert.equal(await m003.finalize(context, observation, 'broadcast'), true);
  assert.equal(await readFile(history, 'utf8'), originalHistory);
  context.canonical = JSON.parse(await readFile(path.join(context.outputRoot, context.network, 'current.json'), 'utf8'));
  assert.equal(await m003.finalize(context, observation, 'broadcast'), false);
  context.canonical.release = '004-future-release';
  assert.equal(await m003.finalize(context, observation, 'broadcast'), false);
});

test('M003 binds the deploy signer and environment to the original checkpoint', () => {
  const checkpoint = m003Checkpoint();
  const context = { forkTest: true, receiptDirectory: '/tmp/m003-test-receipts', canonical: { chainId: 8453 } };
  const observation = { state: 'ready', deployment: { checkpoint } };
  const environment = m003.environment(context, observation, { verificationOwner: checkpoint.owner }, {
    ANTSEED_REGISTRY: ADDRESS.ants,
  });
  assert.equal(environment.ANTSEED_REGISTRY, checkpoint.registry);
  assert.equal(environment.VERIFICATION_DEPLOYMENT_NONCE, '7');
  assert.equal(environment.USAGE_ACCOUNTING, checkpoint.usageAccounting);
  assert.equal(environment.POINTS_POLICY_REGISTRY, checkpoint.pointsPolicyRegistry);
  assert.equal(environment.VERIFICATION_BONUS_BPS, '100');
  assert.doesNotThrow(() => m003.verifyRoles(context, observation, environment));
  assert.throws(() => m003.verifyRoles(context, observation, { ...environment, VERIFICATION_OWNER: ADDRESS.channels }), /wrong verificationOwner/);
  assert.equal(m003.phases[0].guard(observation), true);
  assert.equal(m003.phases[0].guard({ state: 'active' }), false);
  const plan = m003.phases[0].plan({ ...context, canonical: { chainId: 8453, contracts: {} } }, observation);
  assert.deepEqual(Object.keys(plan.pointerChanges).filter((key) => key.startsWith('current.')),
    DEPLOYMENTS.map(([key]) => `current.contracts.${key}`));
});

/**
 * A chain with the three M003 contracts. `options.deployed` (default 3) is how many of them have code,
 * in nonce order; `options.wired` (default true) is whether KBF is a source at 10000 bps.
 */
function mockM003Chain(t, options, context) {
  const checkpoint = m003Checkpoint();
  const artifacts = path.join(CONTRACTS_ROOT, 'out');
  const artifactFiles = new Map(M003_ARTIFACTS.map((name) => [
    path.join(artifacts, `${name}.sol`), path.join(artifacts, `${name}.sol`, `${name}.json`),
  ]));
  const broadcastFile = path.join(context.receiptDirectory, 'broadcast/Deploy.s.sol/8453/run-latest.json');
  const realReadFile = fsPromises.readFile;
  const realReaddir = fsPromises.readdir;
  const realStat = fsPromises.stat;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if ([...artifactFiles.values()].includes(file)) {
      return JSON.stringify({ deployedBytecode: { object: options.artifactCode ?? '0x01', immutableReferences: {} } });
    }
    if (file === broadcastFile && options.broadcast) return JSON.stringify(options.broadcast);
    return realReadFile(file, ...args);
  });
  t.mock.method(fsPromises, 'readdir', async (directory, ...args) => {
    if (directory === artifacts) return M003_ARTIFACTS.map((name) => ({ name: `${name}.sol`, isDirectory: () => true }));
    if (artifactFiles.has(directory)) return [path.basename(artifactFiles.get(directory))];
    return realReaddir(directory, ...args);
  });
  t.mock.method(fsPromises, 'stat', async (file, ...args) => {
    if (file === broadcastFile) {
      if (options.broadcast) return {};
      throw Object.assign(new Error('no broadcast'), { code: 'ENOENT' });
    }
    return realStat(file, ...args);
  });
  const order = [M003.results, M003.kbf, M003.policy];
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return options.chainId ?? '8453';
    if (args[0] === 'nonce') return options.nonce ?? '10';
    if (args[0] === 'codehash') return `0x${'a'.repeat(64)}`;
    if (args[0] === 'receipt') return JSON.stringify({ status: options.receiptStatus ?? '0x1' });
    if (args[0] === 'code') {
      const index = order.indexOf(args[1]);
      if (index === -1) return '0x01';
      return index < (options.deployed ?? 3) ? (options.code ?? '0x01') : '0x';
    }
    if (args[0] === 'call') {
      const owner = (args[1] === M003.policy ? options.policyOwner : options.owner) ?? checkpoint.owner;
      const values = {
        'identityRegistry()(address)': checkpoint.identityRegistry,
        'emissionsGate()(address)': options.gate ?? checkpoint.emissionsGate,
        'owner()(address)': owner,
        'pendingOwner()(address)': options.pendingOwner ?? '0x0000000000000000000000000000000000000000',
        'sellerPools()(address)': options.sellerPools ?? checkpoint.sellerPools,
        'pointsPolicy()(address)': checkpoint.pointsPolicyRegistry,
        'results()(address)': args[1] === M003.policy ? (options.policyResults ?? M003.results) : (options.kbfResults ?? M003.results),
        'usageAccounting()(address)': checkpoint.usageAccounting,
        'isAudit(address)(bool)': String(options.wired ?? true),
        'auditShareBps(address)(uint16)': (options.wired ?? true) ? '10000' : '0',
      };
      assert.ok(Object.hasOwn(values, args[2]), `unexpected getter ${args[2]}`);
      return values[args[2]];
    }
    assert.fail(`unexpected cast ${args}`);
  });
}

test('M003 keeps its checkpoint apart from the earlier M003 release and rejects a legacy one', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m003-checkpoint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await fsPromises.mkdir(path.join(directory, 'base-mainnet'), { recursive: true });
  await writeJsonAtomic(path.join(directory, 'base-mainnet', 'current.json'), { chainId: 8453, contracts: {} });
  const context = await loadContext(
    { id: m003.id, checkpointName: m003.checkpointName, expectedState: () => ({}) },
    'base-mainnet',
    { canonicalRoot: directory, outputRoot: directory, rpcUrl: 'http://127.0.0.1:0' },
  );
  assert.equal(path.basename(context.checkpointFile), 'm003-verification-audits-base-mainnet.json');
  assert.notEqual(path.basename(context.checkpointFile), 'm003-base-mainnet.json');
  assert.notEqual(path.basename(context.checkpointFile), 'm003-verification-split-base-mainnet.json');

  // A legacy-shaped checkpoint at this release's path still stops before any transaction.
  const legacy = m003Checkpoint();
  delete legacy.resultsAddress;
  delete legacy.kbfAddress;
  legacy.address = M003.results;
  const legacyContext = await m003Context(t, legacy);
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return '8453';
    if (args[0] === 'code') return '0x01';
    if (args[0] === 'call') {
      if (args[2] === 'sellerPools()(address)') return ADDRESS.sellerRewardsPool;
      if (args[2] === 'pointsPolicy()(address)') return ADDRESS.pointsPolicyRegistry;
      if (args[2] === 'emissionsGate()(address)') return M003.gate;
      return ADDRESS.channels;
    }
    assert.fail(`unexpected cast ${args}`);
  });
  await assert.rejects(m003.observe(legacyContext), /is not a 003-verification-audits checkpoint/);
});

test('M003 recovers partial receipts and retains CREATE provenance through a resumed deployment', async (t) => {
  const checkpoint = m003Checkpoint();
  checkpoint.contracts = {};
  const context = await m003Context(t, checkpoint);
  const hashes = ['1', '2', '3', '4', '5'].map((digit) => `0x${digit.repeat(64)}`);
  const creation = (index, name, address, args, block) => ({
    transaction: { hash: hashes[index], transactionType: 'CREATE', contractName: name, contractAddress: address, arguments: args },
    receipt: { transactionHash: hashes[index], status: '0x1', blockNumber: `0x${block.toString(16)}`, from: checkpoint.owner, to: null },
  });
  const first = [creation(0, 'AntseedVerificationResults', M003.results, [checkpoint.emissionsGate], 10)];
  const options = { deployed: 1, nonce: '8', broadcast: {
    transactions: first.map((entry) => entry.transaction), receipts: first.map((entry) => entry.receipt),
  } };
  mockM003Chain(t, options, context);
  options.receiptStatus = '0x0';
  await assert.rejects(m003.observe(context), /receipts are not confirmed/);
  options.receiptStatus = '0x1';
  const partial = await m003.observe(context);
  assert.equal(partial.state, 'ready');
  assert.equal(partial.deployment.checkpoint.contracts.verificationResults.transactionHash, hashes[0]);

  const rest = [
    creation(1, 'AntseedKbfAudits', M003.kbf, [M003.results, checkpoint.sellerPools, checkpoint.identityRegistry], 11),
    creation(2, 'AntseedVerificationPointsPolicy', M003.policy, [M003.results, checkpoint.usageAccounting, '100', checkpoint.owner], 11),
  ];
  const wiring = [3, 4].map((index) => ({
    transaction: { hash: hashes[index], transactionType: 'CALL', function: index === 3 ? 'setAudit(address,bool)' : 'setAuditShareBps(address,uint16)' },
    receipt: { transactionHash: hashes[index], status: '0x1', blockNumber: '0xc', from: checkpoint.owner, to: M003.results },
  }));
  options.deployed = 3;
  options.wired = false;
  options.broadcast = {
    transactions: [...rest, ...wiring].map((entry) => entry.transaction),
    receipts: [...rest, ...wiring].map((entry) => entry.receipt),
  };
  assert.equal((await m003.observe(context)).state, 'ready', 'deployed but not wired yet');
  options.wired = true;
  const active = await m003.observe(context);
  assert.equal(active.state, 'active');
  assert.equal(active.deployment.checkpoint.contracts.kbfAudits.transactionHash, hashes[1]);
  assert.equal(active.deployment.checkpoint.contracts.verificationPointsPolicy.transactionHash, hashes[2]);
  assert.equal(active.deployment.checkpoint.contracts.verificationResults.deploymentBlock, 10);
  assert.deepEqual(active.deployment.checkpoint.transactions.map((transaction) => transaction.hash), hashes);
  assert.equal(await m003.finalize(context, active, 'broadcast'), true);
  const repeat = await m003.observe(context);
  assert.equal(repeat.state, 'active');
  assert.equal(repeat.deployment.checkpoint.transactions.length, 5);
});

test('M003 rejects consumed nonces, wrong bytecode, wiring or ownership drift and wrong chains', async (t) => {
  const checkpoint = m003Checkpoint();
  checkpoint.contracts = {};
  const context = await m003Context(t, checkpoint);
  const options = { deployed: 0, nonce: '8' };
  mockM003Chain(t, options, context);
  await assert.rejects(m003.observe(context), /nonce is in use/);
  options.nonce = '7';
  assert.equal((await m003.observe(context)).state, 'ready');
  options.deployed = 3;
  options.code = '0x02';
  await assert.rejects(m003.observe(context), /runtime code differs/);
  options.code = '0x01';
  options.owner = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /wiring or ownership mismatch/);
  options.owner = undefined;
  options.pendingOwner = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /wiring or ownership mismatch/);
  options.pendingOwner = undefined;
  options.kbfResults = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /kbfAudits wiring or ownership mismatch/);
  options.kbfResults = undefined;
  await assert.rejects(m003.observe(context), /restore confirmed verificationResults deployment receipts/);
  options.chainId = '84532';
  await assert.rejects(m003.observe(context), /wrong RPC chain/);
});

test('M003 rejects a gap in the deployment order', async (t) => {
  const checkpoint = m003Checkpoint();
  checkpoint.contracts = {};
  const context = await m003Context(t, checkpoint);
  // Results missing while later contracts exist.
  const order = [M003.results];
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return '8453';
    if (args[0] === 'code') return order.includes(args[1]) ? '0x' : '0x01';
    if (args[0] === 'call') {
      if (args[2] === 'sellerPools()(address)') return ADDRESS.sellerRewardsPool;
      if (args[2] === 'pointsPolicy()(address)') return ADDRESS.pointsPolicyRegistry;
      if (args[2] === 'emissionsGate()(address)') return M003.gate;
      return ADDRESS.channels;
    }
    return '7';
  });
  await assert.rejects(m003.observe(context), /nonce is in use; reconcile/);
});

test('M003 deploys without owning the points registry and checks the deployed policy', async (t) => {
  const checkpoint = m003Checkpoint();
  const context = await m003Context(t, checkpoint);
  const options = {};
  mockM003Chain(t, options, context);
  assert.equal((await m003.observe(context)).state, 'active', 'deployment and wiring complete M003');
  process.env.VERIFICATION_OWNER = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /VERIFICATION_OWNER differs/);
  delete process.env.VERIFICATION_OWNER;
  options.policyResults = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /verificationPointsPolicy wiring or ownership mismatch/);
  options.policyResults = undefined;
  options.policyOwner = ADDRESS.channels;
  await assert.rejects(m003.observe(context), /verificationPointsPolicy wiring or ownership mismatch/);
  options.policyOwner = undefined;
  assert.equal((await m003.observe(context)).state, 'active');
});

test('M003 takes the deploying wallet from VERIFICATION_OWNER', () => {
  assert.equal(verificationOwner(ADDRESS.ants), ADDRESS.ants);
  for (const value of [undefined, '', 'nope', '0x0000000000000000000000000000000000000000']) {
    assert.throws(() => verificationOwner(value), /VERIFICATION_OWNER must be/);
  }
});

test('M003 refuses to start again when the checkpoint is lost but broadcast receipts remain', async (t) => {
  const context = await m003Context(t);
  await rm(context.checkpointFile);
  mockM003Chain(t, { broadcast: { transactions: [{ contractName: 'AntseedKbfAudits' }] } }, context);
  await assert.rejects(m003.observe(context), /restore its checkpoint or history/);
});

test('published M001 address inventories match the immutable deployment record', async () => {
  const deployed = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/history/001-recognized-usage-deployed.json', 'utf8'));
  for (const file of ['packages/contracts/README.md', 'apps/website/docs/reference/contracts.md']) {
    const document = (await readFile(file, 'utf8')).toLowerCase();
    for (const [name, contract] of Object.entries(deployed.contracts)) {
      assert.ok(document.includes(contract.address.toLowerCase()), `${file} is missing ${name}`);
    }
  }
});

const M004_ZERO = '0x0000000000000000000000000000000000000000';
const M004_ADDRESS = {
  owner: '0x1000000000000000000000000000000000000001',
  v2: '0x1000000000000000000000000000000000000002',
  escrow: '0x1000000000000000000000000000000000000003',
  deposits: '0x1000000000000000000000000000000000000004',
  channels: '0x1000000000000000000000000000000000000005',
  lockRegistry: '0x1000000000000000000000000000000000000006',
  pool: '0x1000000000000000000000000000000000000007',
  unlockPolicy: '0x1000000000000000000000000000000000000008',
  claimPolicy: '0x1000000000000000000000000000000000000009',
  v1: '0x100000000000000000000000000000000000000a',
};

function m004Observation({ pinned = false, owner = M004_ADDRESS.owner, paused = false, claimPolicy = M004_ADDRESS.claimPolicy } = {}) {
  return {
    expected: {
      legacyEmissions: M004_ADDRESS.v2,
      legacyEmissionsEscrow: M004_ADDRESS.escrow,
      deposits: M004_ADDRESS.deposits,
      claimPolicy: M004_ADDRESS.claimPolicy,
    },
    escrowLegacyEmissions: M004_ADDRESS.v2,
    escrowOwner: owner,
    v1: { address: M004_ADDRESS.v1, owner },
    v2: { address: M004_ADDRESS.v2, owner, paused, registry: pinned ? M004_ADDRESS.lockRegistry : M004_ADDRESS.escrow },
    registry: pinned
      ? { address: M004_ADDRESS.lockRegistry, isLockRegistry: true, channels: M004_ZERO, antsToken: M004_ADDRESS.escrow, deposits: M004_ADDRESS.deposits }
      : { address: M004_ADDRESS.escrow, channels: M004_ADDRESS.channels, antsToken: M004_ADDRESS.escrow, deposits: M004_ADDRESS.deposits },
    pool: { address: M004_ADDRESS.pool, owner, sellerClaimPolicy: claimPolicy },
    unlockPolicy: { address: M004_ADDRESS.unlockPolicy, owner },
  };
}

test('M004 classifies the escrow-pinned, locked and unsafe legacy states', () => {
  assert.equal(classifyM004(m004Observation()), 'ready');
  assert.equal(classifyM004(m004Observation({ pinned: true })), 'ready');
  assert.equal(classifyM004(m004Observation({ pinned: true, owner: M004_ZERO })), 'active');
  assert.equal(classifyM004(m004Observation({ paused: true })), 'invalid');
  assert.equal(classifyM004(m004Observation({ claimPolicy: M004_ZERO })), 'invalid');
  assert.equal(classifyM004(m004Observation({ claimPolicy: M004_ADDRESS.owner })), 'invalid');

  const sweepable = m004Observation({ pinned: true, owner: M004_ZERO });
  sweepable.escrowOwner = M004_ADDRESS.owner;
  assert.equal(classifyM004(sweepable), 'ready');

  const foreign = m004Observation({ pinned: true });
  foreign.registry.channels = M004_ADDRESS.channels;
  assert.equal(classifyM004(foreign), 'invalid');

  // Same answers from a registry that is not the ownerless lock registry.
  const mutable = m004Observation({ pinned: true, owner: M004_ZERO });
  mutable.registry.isLockRegistry = false;
  assert.equal(classifyM004(mutable), 'invalid');

  const otherEscrow = m004Observation();
  otherEscrow.escrowLegacyEmissions = M004_ADDRESS.owner;
  assert.equal(classifyM004(otherEscrow), 'invalid');
});

test('M004 runs on Base mainnet only', () => {
  assert.doesNotThrow(() => validateM004Options({ network: 'base-mainnet', mode: 'dry-run' }));
  assert.throws(() => validateM004Options({ network: 'base-sepolia', mode: 'dry-run' }), /Base mainnet/);
});

test('M004 records require a channel-less registry and three renounced owners', () => {
  const record = {
    contracts: { legacyEmissionsRegistry: { address: M004_ADDRESS.lockRegistry } },
    verificationConfiguration: {
      legacyEmissionsV2: M004_ADDRESS.v2,
      legacyEmissionsRegistry: M004_ADDRESS.lockRegistry,
      registryChannels: M004_ZERO,
      escrow: M004_ADDRESS.escrow,
      deposits: M004_ADDRESS.deposits,
      sellerRewardsPool: M004_ADDRESS.pool,
      sellerUnlockPolicy: M004_ADDRESS.unlockPolicy,
      legacyEmissionsV2Owner: M004_ZERO,
      sellerRewardsPoolOwner: M004_ZERO,
      sellerUnlockPolicyOwner: M004_ZERO,
      legacyEmissionsV1: M004_ADDRESS.v1,
      legacyEmissionsV1Owner: M004_ZERO,
      escrowOwner: M004_ZERO,
    },
  };
  assert.deepEqual(m004RecordErrors(record), []);
  const owned = structuredClone(record);
  owned.verificationConfiguration.sellerRewardsPoolOwner = M004_ADDRESS.owner;
  owned.verificationConfiguration.registryChannels = M004_ADDRESS.channels;
  assert.deepEqual(m004RecordErrors(owned), [
    'verificationConfiguration.registryChannels must be the zero address',
    'verificationConfiguration.sellerRewardsPoolOwner must be the zero address',
  ]);
});

test('M004 records keep the registry CREATE receipt from an interrupted earlier broadcast', async () => {
  const hash = (n) => `0x${String(n).padStart(64, '0')}`;
  const tx = (n, action) => ({ action, hash: hash(n), blockNumber: n, from: M004_ADDRESS.owner, to: M004_ADDRESS.v2 });
  const registry = {
    address: M004_ADDRESS.lockRegistry, deploymentBlock: 1, transactionHash: hash(1), deployedInRelease: true,
  };
  const files = {
    // First attempt: deployed and pinned, then stopped. A later fork run never landed here.
    'run-100.json': { transactions: [tx(1, 'deploy AntseedLegacyEmissionsRegistry'), tx(2, 'setRegistry(address)')], contracts: { legacyEmissionsRegistry: registry } },
    'run-150.json': { transactions: [tx(99, 'renounceOwnership()')], contracts: {} },
    // Resume: only the remaining renounces.
    'run-200.json': { transactions: [tx(4, 'renounceOwnership()'), tx(3, 'renounceOwnership()')], contracts: {} },
    'run-latest.json': { transactions: [tx(3, 'renounceOwnership()'), tx(4, 'renounceOwnership()')], contracts: {} },
  };
  const merged = await confirmedLockBroadcasts({ canonical: { chainId: 8453 }, rpcUrl: 'http://rpc' }, {
    readdir: async () => Object.keys(files),
    parseBroadcast: async (file) => structuredClone(files[path.basename(file)]),
    transactionSucceeded: (_, txHash) => txHash !== hash(99),
  });
  assert.deepEqual(merged.transactions.map((transaction) => transaction.blockNumber), [1, 2, 3, 4]);
  assert.deepEqual(merged.contracts.legacyEmissionsRegistry, registry);
});

test('forge verification passes --etherscan-api-version only to Foundry versions that have it', () => {
  assert.equal(forgeSupportsEtherscanApiVersion('      --etherscan-api-key <KEY>\n      --etherscan-api-version <VERSION>'), true);
  assert.equal(forgeSupportsEtherscanApiVersion('      --etherscan-api-key <KEY>\n'), false);
});

test('M005 registers one deploy phase and validates its settings', () => {
  assert.equal(getDeploymentMigration('M005'), m005);
  assert.deepEqual(m005.phases.map((phase) => phase.id), ['deploy']);
  assert.deepEqual(m005.phases[0].signers(), ['stakeBackedOwner']);
  assert.equal(buildReleaseOwners().get(M005_RELEASE), m005);
  for (const network of ['base-mainnet', 'base-sepolia']) {
    assert.equal(parseDeployArgs(['M005', '--network', network, '--dry-run']).migration, 'M005');
  }
  assert.throws(() => parseDeployArgs(['M005', '--network', 'base-sepolia', '--fork-test']), /M005 supports/);
  const rehearsal = resolveRehearsal(m005, { ...REHEARSAL_OPTIONS, migration: 'M005' }, deploymentMigrations);
  assert.deepEqual(rehearsal.migrations.map((entry) => entry.id), ['M001', 'M005']);
  assert.doesNotThrow(() => m005.validateBaseline({ contracts: {
    usageAccounting: { address: ADDRESS.usageAccounting }, pointsPolicyRegistry: { address: ADDRESS.pointsPolicyRegistry },
  } }));
  assert.throws(() => m005.validateBaseline({ contracts: {} }), /missing usageAccounting/);

  assert.equal(parsePointsPerAnts('45000'), 45_000);
  for (const value of [undefined, '', '0', '-1', '1.5', 'abc']) {
    assert.throws(() => parsePointsPerAnts(value), /positive integer/, 'the rate has no default and is never 0');
  }
  assert.equal(parseBuyerBpsAboveCap('1000'), 1_000);
  assert.equal(parseBuyerBpsAboveCap('0'), 0);
  assert.equal(parseBuyerBpsAboveCap('10000'), 10_000);
  for (const value of [undefined, '', '10001', '-1', '1.5']) {
    assert.throws(() => parseBuyerBpsAboveCap(value), /from 0 to 10000/);
  }
  assert.equal(parseCommitmentEpochs('10'), 10);
  assert.equal(parseCommitmentEpochs('0'), 0);
  for (const value of [undefined, '', '-1', '1.5', 'ten']) {
    assert.throws(() => parseCommitmentEpochs(value), /non-negative integer/, 'the window has no default');
  }
  assert.equal(stakeBackedOwner(ADDRESS.ants), ADDRESS.ants);
  assert.throws(() => stakeBackedOwner('0x0000000000000000000000000000000000000000'), /nonzero address/);
  assert.throws(() => stakeBackedOwner(undefined), /nonzero address/);
});

test('M005 activation adds the policy and keeps every earlier contract and setting', async () => {
  const baseline = JSON.parse(await readFile('packages/contracts/deployments/base-mainnet/current.json', 'utf8'));
  // Mainnet's record already holds M005, so take it back to before that activation.
  delete baseline.contracts.stakeBackedUsagePolicy;
  delete baseline.verificationConfiguration.stakeBackedUsage;
  const original = structuredClone(baseline);
  const policy = '0x00000000000000000000000000000000000000f6';
  const checkpoint = {
    usageAccounting: ADDRESS.usageAccounting, pointsPolicyRegistry: ADDRESS.pointsPolicyRegistry, owner: ADDRESS.ants,
    deploymentNonce: 9, policyAddress: policy, pointsPerAnts: 45_000, buyerBpsAboveCap: 1_000, commitmentEpochs: 10,
    sourceCommit: 'a'.repeat(40),
    contracts: {
      stakeBackedUsagePolicy: {
        address: policy, owner: ADDRESS.ants, constructorArguments: [ADDRESS.usageAccounting, ADDRESS.ants],
        deployedInRelease: true, transactionHash: `0x${'5'.repeat(64)}`,
      },
    },
    transactions: [],
  };
  const { record, current } = m005ActivationRecords({ network: 'base-mainnet', canonical: baseline }, checkpoint);
  assert.deepEqual(m005.recordErrors(record), []);
  assert.deepEqual(baseline, original);
  for (const [key, contract] of Object.entries(original.contracts)) {
    assert.deepEqual(current.contracts[key], { ...contract, deployedInRelease: false });
  }
  for (const [key, value] of Object.entries(original.verificationConfiguration)) {
    assert.deepEqual(current.verificationConfiguration[key], value);
  }
  assert.equal(current.verificationConfiguration.stakeBackedUsage.pointsPerAnts, 45_000);
  assert.equal(current.contracts.stakeBackedUsagePolicy.address, policy);
  assert.equal(current.release, M005_RELEASE);

  const wrongConstructor = structuredClone(record);
  wrongConstructor.contracts.stakeBackedUsagePolicy.constructorArguments = [ADDRESS.usageAccounting, ADDRESS.registry];
  assert.ok(m005.recordErrors(wrongConstructor).includes('M005 stakeBackedUsagePolicy constructor mismatch'));
  const wrongAddress = structuredClone(record);
  wrongAddress.contracts.stakeBackedUsagePolicy.address = ADDRESS.registry;
  assert.ok(m005.recordErrors(wrongAddress).includes('M005 stakeBackedUsagePolicy address mismatch'));
  const zeroRate = structuredClone(record);
  zeroRate.verificationConfiguration.stakeBackedUsage.pointsPerAnts = 0;
  assert.ok(m005.recordErrors(zeroRate).length);
  const noWindow = structuredClone(record);
  delete noWindow.verificationConfiguration.stakeBackedUsage.commitmentEpochs;
  assert.ok(m005.recordErrors(noWindow).some((error) => /COMMITMENT_EPOCHS/.test(error)));
  assert.ok(m005.recordErrors({ ...record, contracts: {} }).length);
});

test('M005 never replays its settings once the release is recorded', () => {
  const deploy = m005.phases[0];
  assert.equal(classifyM005({ deployed: false }), 'ready');
  assert.equal(classifyM005({ deployed: true, recorded: false, settingsApplied: false }), 'ready', 'a deploy-only run finishes its settings');
  assert.equal(classifyM005({ deployed: true, recorded: false, settingsApplied: true }), 'active');
  // The owner later set pointsPerAnts to 0 to turn the cap off: a rerun must leave it.
  const state = classifyM005({ deployed: true, recorded: true, settingsApplied: false });
  assert.equal(state, 'active');
  assert.equal(deploy.guard({ state }), false, 'no phase runs, so no transaction is sent');
  assert.equal(deploy.guard({ state: 'ready' }), true);
});

test('M005 keeps its Foundry receipts apart from the Deploy.s.sol migrations', () => {
  const context = { canonical: { chainId: 8453, contracts: {} }, forkTest: false };
  const ownFile = m005.phases[0].plan(context, { deployment: { checkpoint: { policyAddress: ADDRESS.ants, pointsPerAnts: 1, buyerBpsAboveCap: 0, commitmentEpochs: 10 } } }).simulationFile;
  assert.match(ownFile, /broadcast\/DeployStakeBackedUsage\.s\.sol\/8453\/dry-run\/run-latest\.json$/);
  assert.equal(receiptPath(context, 'Deploy.s.sol'), broadcastPath('Deploy.s.sol', 8453));
  assert.notEqual(receiptPath(context, 'DeployStakeBackedUsage.s.sol'), broadcastPath('Deploy.s.sol', 8453));
  const fork = { canonical: { chainId: 8453 }, forkTest: true, receiptDirectory: '/tmp/rehearsal' };
  assert.match(receiptPath(fork, 'DeployStakeBackedUsage.s.sol', true),
    /^\/tmp\/rehearsal\/broadcast\/DeployStakeBackedUsage\.s\.sol\/8453\/dry-run\/run-latest\.json$/);
});

// ---------------------------------------------------------------------------
// M006
// ---------------------------------------------------------------------------

const M006_ADDRESSES = Object.fromEntries(M006_DEPLOYMENTS.map(([, field], index) => [
  field, `0x00000000000000000000000000000000000005${index.toString(16).padStart(2, '0')}`,
]));
const M006_REWARDS_OFF = '18446744073709551615';

function m006Checkpoint(overrides = {}) {
  const config = {
    registry: ADDRESS.registry, identityRegistry: ADDRESS.channels, sellerPools: ADDRESS.sellerRewardsPool,
    usageAccounting: ADDRESS.usageAccounting, pointsPolicyRegistry: ADDRESS.pointsPolicyRegistry, emissionsGate: M003.gate,
    owner: ADDRESS.ants, deploymentNonce: 40, ...M006_ADDRESSES, ...overrides,
  };
  const constructorArguments = m006ConstructorArguments(config);
  const contracts = Object.fromEntries(M006_DEPLOYMENTS.map(([key, field], index) => [key, {
    address: config[field], owner: config.owner, deployedInRelease: true,
    deploymentBlock: 100 + index, runtimeCodeHash: `0x${'cd'.repeat(32)}`,
    constructorArguments: constructorArguments[key], transactionHash: `0x${(index + 1).toString(16).repeat(64).slice(0, 64)}`,
  }]));
  const transactions = Object.values(contracts).map((contract, index) => ({
    action: `deploy ${M006_DEPLOYMENTS[index][0]}`, hash: contract.transactionHash, blockNumber: contract.deploymentBlock,
    from: config.owner, to: null,
  }));
  return { ...config, sourceCommit: 'b'.repeat(40), contracts, transactions };
}

test('M006 registers one deploy phase, rehearses where its recorded baseline is live and uses its own minter id', async () => {
  assert.equal(getDeploymentMigration('M006'), m006);
  assert.deepEqual(m006.phases.map((phase) => phase.id), ['deploy']);
  assert.deepEqual(m006.phases[0].signers(), ['verificationOwner']);
  assert.equal(buildReleaseOwners().get(M006_RELEASE), m006);
  assert.equal(parseDeployArgs(['M006', '--network', 'base-mainnet', '--dry-run']).migration, 'M006');
  assert.throws(() => parseDeployArgs(['M006', '--network', 'base-sepolia', '--dry-run']), /M006 supports base-mainnet only/);
  assert.throws(() => parseDeployArgs(['M006', '--network', 'base-sepolia', '--broadcast']), /M006 supports base-mainnet only/);
  assert.throws(() => parseDeployArgs(['M006', '--network', 'base-sepolia', '--fork-test']), /M006 supports base-mainnet only/);
  const rehearsal = resolveRehearsal(m006, { ...REHEARSAL_OPTIONS, migration: 'M006' }, deploymentMigrations);
  // The rehearsal copies the ledger, so its fork must hold the contracts the ledger records.
  assert.deepEqual(rehearsal.migrations.map((entry) => entry.id), ['M006']);
  const { contracts } = JSON.parse(await readFile(path.join(CANONICAL_DEPLOYMENTS_ROOT, 'base-mainnet', 'current.json'), 'utf8'));
  for (const name of ['registry', 'identityRegistry', 'usageAccounting', 'emissionsGate', 'sellerPools', 'pointsPolicyRegistry']) {
    assert.ok((contracts[name].deploymentBlock ?? 0) < rehearsal.fork.forkBlockNumber, name);
  }
  assert.equal(V2_MINTER_ID, keccak256(toUtf8Bytes('antseed.emissions.verification.v2')));
  assert.throws(() => m006.validateBaseline({ contracts: {} }), /M006 missing registry/);
});

test('M006 activation records the four contracts and renders them into chain config', () => {
  const baseline = { chainId: 8453, network: 'base-mainnet', release: '004-legacy-emissions-lock', contracts: {
    registry: { address: ADDRESS.registry }, kbfAudits: { address: M003.kbf },
  }, verificationConfiguration: { verificationRegistry: { kbfAddress: M003.kbf } } };
  const checkpoint = m006Checkpoint();
  const { record, current } = m006ActivationRecords({ network: 'base-mainnet', canonical: baseline }, checkpoint);
  assert.deepEqual(m006.recordErrors(record), []);
  assert.deepEqual(recordErrors(record), []);
  assert.equal(current.release, M006_RELEASE);
  assert.equal(current.verificationConfiguration.verificationRegistry.kbfAddress, M003.kbf, 'M003 configuration kept');
  assert.equal(current.contracts.kbfAudits.address, M003.kbf, 'M003 contracts kept');
  const rendered = renderNetwork(current);
  for (const [, field] of M006_DEPLOYMENTS) assert.equal(rendered[field], M006_ADDRESSES[field]);
  assert.equal(rendered.verificationV2DeployBlock, 100);
  assert.equal(rendered.verificationContractAddress, M003.kbf);

  const wrongRewards = structuredClone(record);
  wrongRewards.contracts.verificationRewards.constructorArguments[1] = keccak256(toUtf8Bytes('antseed.emissions.verification.v1'));
  assert.ok(m006.recordErrors(wrongRewards).includes('M006 verificationRewards constructor mismatch'));
  const otherAuditorRegistry = structuredClone(record);
  otherAuditorRegistry.contracts.kbfAuditsV2.constructorArguments[0] = ADDRESS.ants;
  assert.ok(m006.recordErrors(otherAuditorRegistry).includes('M006 kbfAuditsV2 constructor mismatch'));
  const otherOwner = structuredClone(record);
  otherOwner.contracts.auditorRegistry.owner = ADDRESS.channels;
  assert.ok(m006.recordErrors(otherOwner).includes('M006 auditorRegistry owner mismatch'));
  assert.ok(m006.recordErrors({ ...record, contracts: {} }).length);
});

test('M006 binds the deploy environment to the original nonce', () => {
  const checkpoint = m006Checkpoint();
  const context = { forkTest: true, receiptDirectory: '/tmp/m006-test-receipts', canonical: { chainId: 8453 } };
  const observation = { state: 'ready', deployment: { checkpoint } };
  const environment = m006.environment(context, observation, { verificationOwner: checkpoint.owner }, {
    VERIFICATION_V2_DEPLOYMENT_NONCE: '49', ANTSEED_REGISTRY: ADDRESS.ants,
  });
  assert.equal(environment.VERIFICATION_V2_DEPLOYMENT_NONCE, '40', 'always the first run\'s N');
  assert.equal(environment.ANTSEED_REGISTRY, checkpoint.registry);
  assert.doesNotThrow(() => m006.verifyRoles(context, observation, environment));
  assert.throws(() => m006.verifyRoles(context, observation, { ...environment, VERIFICATION_OWNER: ADDRESS.channels }), /wrong verificationOwner/);
  assert.equal(m006.phases[0].guard(observation), true);
  assert.equal(m006.phases[0].guard({ state: 'active' }), false);
  const plan = m006.phases[0].plan({ ...context, canonical: { chainId: 8453, contracts: {} } }, observation);
  assert.deepEqual(Object.keys(plan.pointerChanges).filter((key) => key.startsWith('current.')),
    M006_DEPLOYMENTS.map(([key]) => `current.contracts.${key}`));
});

test('M006 refuses a changed owner or baseline before sending transactions', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m006-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const canonical = { chainId: 8453, contracts: {
    registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels },
    sellerPools: { address: ADDRESS.sellerRewardsPool }, usageAccounting: { address: ADDRESS.usageAccounting },
    pointsPolicyRegistry: { address: ADDRESS.pointsPolicyRegistry }, emissionsGate: { address: M003.gate },
  } };
  const context = {
    network: 'base-mainnet', rpcUrl: 'http://127.0.0.1:0', canonical, expected: m006.expectedState(canonical), outputRoot: directory,
    checkpointFile: path.join(directory, 'checkpoint.json'), receiptDirectory: path.join(directory, 'receipts'), forkTest: true,
  };
  await writeJsonAtomic(context.checkpointFile, m006Checkpoint());
  for (const name of ['VERIFICATION_OWNER']) {
    const original = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  mockCast(t, (args) => {
    if (args[0] === 'chain-id') return '8453';
    if (args[0] === 'code') return '0x01';
    if (args[0] === 'call') {
      if (args[2] === 'emissions()(address)') return ADDRESS.usageAccounting;
      if (args[2] === 'sellerPools()(address)') return ADDRESS.sellerRewardsPool;
      if (args[2] === 'pointsPolicy()(address)') return ADDRESS.pointsPolicyRegistry;
      if (args[2] === 'emissionsGate()(address)') return M003.gate;
      return ADDRESS.channels;
    }
    assert.fail(`unexpected call ${args}`);
  });
  process.env.VERIFICATION_OWNER = ADDRESS.channels;
  await assert.rejects(m006.observe(context), /VERIFICATION_OWNER differs/);
  delete process.env.VERIFICATION_OWNER;
  context.expected.registry = ADDRESS.ants;
  await assert.rejects(m006.observe(context), /checkpoint baseline mismatch/);
});

test('M006 is active only once KBF has its slot and the rewards have started', () => {
  const checkpoint = m006Checkpoint();
  const state = ({ slot = 1, start = '5' }) => (_rpcUrl, address, signature, args = []) => {
    if (signature === 'moduleSlotPlusOne(address)(uint8)') {
      assert.deepEqual(args, [checkpoint.kbfAuditsV2Address]);
      return String(slot);
    }
    if (signature === 'rewardsStartEpoch()(uint64)') {
      assert.equal(address, checkpoint.verificationRewardsAddress);
      assert.deepEqual(args, []);
      return start;
    }
    assert.fail(`unexpected read ${address} ${signature}`);
  };
  const isWired = (values) => m006Wired('http://127.0.0.1:0', checkpoint, state(values));
  assert.equal(isWired({}), true);
  assert.equal(isWired({ slot: 0 }), false, 'stopped before the slot');
  assert.equal(isWired({ slot: 2 }), false, 'another slot');
  // No start epoch was asked for; rewards that never started still keep the deployment ready.
  assert.equal(isWired({ start: M006_REWARDS_OFF }), false, 'rewards off');
  assert.equal(isWired({ start: `${M006_REWARDS_OFF} [1.844e19]` }), false, 'rewards off, as cast prints it');
  // What the owner changed afterwards is the owner's: still active.
  assert.equal(isWired({ start: '9' }), true);
});

test('M006 parses optional wiring and checks pending rewards, timing and auditors before active', () => {
  const auditorA = '0x0000000000000000000000000000000000000a01';
  const auditorB = '0x0000000000000000000000000000000000000a02';
  assert.deepEqual(parseM006OptionalWiring({}), {});
  assert.deepEqual(parseM006OptionalWiring({
    V2_REWARDS_START_EPOCH: '5',
    VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '2',
    V2_AUDITORS: ` ${auditorA} , ${auditorB} `,
    V2_AUDITOR_ROLE_MASK: '17',
  }), {
    rewardsStartEpoch: 5,
    rewardsClaimDelayEpochs: 2,
    auditors: [auditorA, auditorB],
    auditorRoleMask: 17,
  });
  assert.throws(() => parseM006OptionalWiring({ V2_REWARDS_START_EPOCH: '18446744073709551615' }), /V2_REWARDS_START_EPOCH/);
  assert.deepEqual(parseM006OptionalWiring({ VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '0' }), { rewardsClaimDelayEpochs: 0 });
  assert.throws(() => parseM006OptionalWiring({ VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '9' }), /from 0 to 8/);
  assert.throws(() => parseM006OptionalWiring({ VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS: '-1' }), /from 0 to 8/);
  assert.throws(() => parseM006OptionalWiring({ V2_AUDITORS: M004_ZERO }), /nonzero addresses/);

  const base = m006Checkpoint({
    rewardsStartEpoch: 5,
    rewardsClaimDelayEpochs: 2,
    auditors: [auditorA, auditorB],
    auditorRoleMask: 17,
  });
  const makeReader = (state) => (_rpcUrl, address, signature, args = []) => {
    if (signature.startsWith('moduleSlotPlusOne')) return '1';
    if (signature === 'rewardsStartEpoch()(uint64)') return String(state.kbfStart);
    if (signature === 'claimDelayEpochs()(uint8)') return String(state.claimDelay);
    if (signature === 'revocationNonce()(uint256)') return String(state.revocationNonce);
    if (signature === 'roles(address)(uint32)') return String(state.roles[args[0]] ?? 0);
    assert.fail(`unexpected read ${address} ${signature}`);
  };

  const complete = {
    kbfStart: '5', claimDelay: 2,
    revocationNonce: 0, roles: { [auditorA]: 17, [auditorB]: 17 },
  };
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader(complete)), true);
  // Interrupted after the audit, before each optional step:
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader({ ...complete, kbfStart: M006_REWARDS_OFF })), false, 'pending rewards start epoch');
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader({ ...complete, claimDelay: 0 })), false, 'pending claim delay');
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader({ ...complete, roles: { [auditorA]: 17, [auditorB]: 0 } })), false, 'pending second auditor');
  // Deliberate non-default owner changes stay active:
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader({
    kbfStart: '9', claimDelay: 4,
    revocationNonce: 0, roles: { [auditorA]: 25, [auditorB]: 1 },
  })), true, 'non-default owner changes count as wired');
  // Revoked auditor after revocationNonce > 0 is satisfied without re-approving:
  assert.equal(m006Wired('http://127.0.0.1:0', base, makeReader({
    ...complete, revocationNonce: 1, roles: { [auditorA]: 0, [auditorB]: 17 },
  })), true, 'revocationNonce > 0 treats bootstrap auditors as satisfied');
  // Requested contract defaults need no transaction:
  assert.equal(m006Wired('http://127.0.0.1:0', m006Checkpoint({
    rewardsClaimDelayEpochs: 0,
  }), makeReader({ ...complete, claimDelay: 0 })), true);
});

/** A mocked chain for `m006.observe`: the test sets what it reads back through `state`. Any command but git and cast fails. */
async function m006ObserveFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m006-observe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envKeys = [
    'VERIFICATION_OWNER', 'V2_REWARDS_START_EPOCH',
    'VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS', 'V2_AUDITORS', 'V2_AUDITOR_ROLE_MASK',
    'KBF_SLOT_ENABLED', 'KBF_SLOT_MIN_SELLER_CAP_BPS', 'KBF_SLOT_MIN_BUYER_CAP_BPS',
    'KBF_SLOT_MAX_SELLER_BONUS_BPS', 'KBF_SLOT_MAX_BUYER_BONUS_BPS', 'KBF_SLOT_CAN_REVOKE_BONUSES',
  ];
  for (const key of envKeys) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }

  const M006_ARTIFACTS = [
    'AntseedAuditorRegistry', 'AntseedVerificationRegistry', 'AntseedVerificationRewards', 'AntseedKbfAuditsV2',
  ];
  const artifactsRoot = path.join(CONTRACTS_ROOT, 'out');
  const artifactFiles = new Map(M006_ARTIFACTS.map((name) => [
    path.join(artifactsRoot, `${name}.sol`), path.join(artifactsRoot, `${name}.sol`, `${name}.json`),
  ]));
  const realReadFile = fsPromises.readFile;
  const realReaddir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if ([...artifactFiles.values()].includes(file)) {
      return JSON.stringify({ deployedBytecode: { object: '0x01', immutableReferences: {} } });
    }
    // packages/contracts/.env is this folder's, so a developer's own file never reaches these tests.
    if (file === path.join(CONTRACTS_ROOT, '.env')) return realReadFile(path.join(directory, '.env'), ...args);
    return realReadFile(file, ...args);
  });
  t.mock.method(fsPromises, 'readdir', async (dir, ...args) => {
    if (dir === artifactsRoot) return M006_ARTIFACTS.map((name) => ({ name: `${name}.sol`, isDirectory: () => true }));
    if (artifactFiles.has(dir)) return [path.basename(artifactFiles.get(dir))];
    return realReaddir(dir, ...args);
  });

  const baseCanonical = (chainId) => ({
    chainId,
    contracts: {
      registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels },
      sellerPools: { address: ADDRESS.sellerRewardsPool }, usageAccounting: { address: ADDRESS.usageAccounting },
      pointsPolicyRegistry: { address: ADDRESS.pointsPolicyRegistry }, emissionsGate: { address: M003.gate },
    },
  });
  const makeContext = (chainId, name) => {
    const canonical = baseCanonical(chainId);
    return {
      network: chainId === 8453 ? 'base-mainnet' : 'base-sepolia',
      rpcUrl: 'http://127.0.0.1:0', canonical, expected: m006.expectedState(canonical),
      outputRoot: directory, checkpointFile: path.join(directory, `${name}.json`),
      receiptDirectory: path.join(directory, `receipts-${name}`), forkTest: true,
    };
  };

  const state = {
    chainId: 8453,
    currentEpoch: 10,
    firstEpoch: 11,
    deployed: false,
    kbfStart: M006_REWARDS_OFF,
    claimDelay: 0,
    revocationNonce: 0,
    auditorRole: 0,
    /** Replies that replace the defaults, by `<address> <signature>`. */
    replies: {},
  };
  const addrOrder = M006_DEPLOYMENTS.map(([, field]) => M006_ADDRESSES[field]);
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    if (command === 'git') return { status: 0, stdout: 'b'.repeat(40), stderr: '' };
    assert.equal(command, 'cast');
    if (args[0] === 'chain-id') return { status: 0, stdout: String(state.chainId), stderr: '' };
    if (args[0] === 'nonce') return { status: 0, stdout: state.deployed ? '44' : '40', stderr: '' };
    if (args[0] === 'compute-address') {
      const nonce = Number(args[args.indexOf('--nonce') + 1]);
      return { status: 0, stdout: addrOrder[nonce - 40], stderr: '' };
    }
    if (args[0] === 'code') {
      const isNew = addrOrder.includes(args[1]);
      return { status: 0, stdout: !isNew || state.deployed ? '0x01' : '0x', stderr: '' };
    }
    if (args[0] === 'call') {
      const [, address, signature, ...callArgs] = args;
      const replies = {
        'identityRegistry()(address)': ADDRESS.channels,
        'emissions()(address)': ADDRESS.usageAccounting,
        'usageAccounting()(address)': ADDRESS.usageAccounting,
        'sellerPools()(address)': ADDRESS.sellerRewardsPool,
        'pointsPolicy()(address)': ADDRESS.pointsPolicyRegistry,
        'emissionsGate()(address)': M003.gate,
        'owner()(address)': ADDRESS.ants,
        'pendingOwner()(address)': M004_ZERO,
        'minterId()(bytes32)': V2_MINTER_ID,
        'auditorRegistry()(address)': M006_ADDRESSES.auditorRegistryAddress,
        'rewards()(address)': M006_ADDRESSES.verificationRewardsAddress,
      };
      const changed = state.replies[`${address} ${signature}`];
      if (changed !== undefined) return { status: 0, stdout: changed, stderr: '' };
      if (Object.hasOwn(replies, signature)) return { status: 0, stdout: replies[signature], stderr: '' };
      if (signature === 'moduleSlotPlusOne(address)(uint8)') {
        return { status: 0, stdout: callArgs[0] === M006_ADDRESSES.kbfAuditsV2Address ? '1' : '0', stderr: '' };
      }
      if (signature === 'rewardsStartEpoch()(uint64)') return { status: 0, stdout: String(state.kbfStart), stderr: '' };
      if (signature === 'currentEpoch()(uint256)') return { status: 0, stdout: String(state.currentEpoch), stderr: '' };
      if (signature === 'firstEpoch()(uint64)') return { status: 0, stdout: String(state.firstEpoch), stderr: '' };
      if (signature === 'claimDelayEpochs()(uint8)') return { status: 0, stdout: String(state.claimDelay), stderr: '' };
      if (signature === 'revocationNonce()(uint256)') return { status: 0, stdout: String(state.revocationNonce), stderr: '' };
      if (signature === 'roles(address)(uint32)') return { status: 0, stdout: String(state.auditorRole), stderr: '' };
      assert.fail(`unexpected call ${address} ${signature}`);
    }
    assert.fail(`unexpected command ${command} ${args}`);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { directory, envKeys, makeContext, state };
}

test('M006 observe checkpoints optional wiring and stays ready until it is applied', async (t) => {
  const { envKeys, makeContext, state } = await m006ObserveFixture(t);
  const auditorA = '0x0000000000000000000000000000000000000a01';

  // 1. A first run without optional wiring records no optional field on base-mainnet.
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const plain = await m006.observe(makeContext(8453, 'plain'));
  assert.equal(plain.state, 'ready');
  assert.equal(Object.hasOwn(plain.deployment.checkpoint, 'kbfShareBps'), false, 'no per-audit share');
  assert.equal(plain.deployment.checkpoint.deploymentNonce, 40);
  assert.equal(Object.hasOwn(plain.deployment.checkpoint, 'rewardsStartEpoch'), false, 'left to the script');
  assert.equal(plain.deployment.effectiveRewardsStartEpoch, 11, 'fresh deployment plans E+1');

  // 2. A first run with optional wiring persists every field and binds it into environment().
  process.env.V2_REWARDS_START_EPOCH = '5';
  process.env.VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS = '2';
  process.env.V2_AUDITORS = auditorA;
  process.env.V2_AUDITOR_ROLE_MASK = '17';

  const optCtx = makeContext(8453, 'optional-wiring');
  const first = await m006.observe(optCtx);
  assert.equal(first.state, 'ready');
  assert.equal(first.deployment.checkpoint.rewardsStartEpoch, 5);
  assert.equal(first.deployment.checkpoint.rewardsClaimDelayEpochs, 2);
  assert.deepEqual(first.deployment.checkpoint.auditors, [auditorA]);
  assert.equal(first.deployment.checkpoint.auditorRoleMask, 17);

  // Environment binds checkpointed optional wiring even if env/extra differ.
  const bound = m006.environment(optCtx, first, { verificationOwner: ADDRESS.ants }, {
    V2_REWARDS_START_EPOCH: '99', V2_AUDITORS: ADDRESS.registry,
  });
  assert.equal(bound.V2_REWARDS_START_EPOCH, '5');
  assert.equal(bound.VERIFICATION_REWARDS_CLAIM_DELAY_EPOCHS, '2');
  assert.equal(bound.V2_AUDITORS, auditorA);
  assert.equal(bound.V2_AUDITOR_ROLE_MASK, '17');

  // 3. An interrupted broadcast: all 4 contracts deployed, slot and audit set, optional wiring still pending.
  const partialCheckpoint = {
    ...m006Checkpoint({
      rewardsStartEpoch: 5,
      rewardsClaimDelayEpochs: 2, auditors: [auditorA], auditorRoleMask: 17,
    }),
  };
  await writeJsonAtomic(optCtx.checkpointFile, partialCheckpoint);
  state.deployed = true;
  // Clear ambient optional env vars to prove resume reads them from the checkpoint.
  for (const key of envKeys) delete process.env[key];
  assert.equal((await m006.observe(optCtx)).state, 'ready', 'stays ready while optional rewards/timing/auditors are pending');

  // Applying rewards start + timing still leaves auditors pending -> still ready.
  state.kbfStart = '5';
  state.claimDelay = 2;
  assert.equal((await m006.observe(optCtx)).state, 'ready', 'stays ready while auditor bootstrap is pending');

  // Applying auditor role completes wiring -> active.
  state.auditorRole = 17;
  assert.equal((await m006.observe(optCtx)).state, 'active', 'active once all requested optional wiring is applied');

  // Conflicting optional wiring on resume is rejected.
  process.env.V2_REWARDS_START_EPOCH = '9';
  await assert.rejects(m006.observe(optCtx), /optional wiring differs/);
});

const M006_KBF_SLOT_ENV = {
  KBF_SLOT_ENABLED: 'false', KBF_SLOT_MIN_SELLER_CAP_BPS: '0', KBF_SLOT_MIN_BUYER_CAP_BPS: '500',
  KBF_SLOT_MAX_SELLER_BONUS_BPS: '1500', KBF_SLOT_MAX_BUYER_BONUS_BPS: '10000', KBF_SLOT_CAN_REVOKE_BONUSES: 'true',
};
const M006_KBF_SLOT_SETTINGS = {
  kbfSlotEnabled: false, kbfSlotMinSellerCapBps: 0, kbfSlotMinBuyerCapBps: 500,
  kbfSlotMaxSellerBonusBps: 1500, kbfSlotMaxBuyerBonusBps: 10000, kbfSlotCanRevokeBonuses: true,
};

test('M006 takes KBF slot guardrails as true or false and 0 to 10000 bps', () => {
  assert.deepEqual(parseM006OptionalWiring(M006_KBF_SLOT_ENV), M006_KBF_SLOT_SETTINGS);
  assert.deepEqual(parseM006OptionalWiring({ KBF_SLOT_ENABLED: ' ', KBF_SLOT_MAX_SELLER_BONUS_BPS: '' }), {}, 'empty is unset');
  for (const name of Object.keys(M006_KBF_SLOT_ENV)) {
    const isBps = name.endsWith('_BPS');
    for (const value of isBps ? ['10001', '-1', '1.5', 'true'] : ['1', '0', 'yes', 'TRUE']) {
      assert.throws(() => parseM006OptionalWiring({ [name]: value }), new RegExp(`${name} must be`), `${name}=${value}`);
    }
  }
});

test('M006 keeps the first run\'s KBF slot guardrails on resume and refuses others', async (t) => {
  const { envKeys, makeContext, state } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.KBF_SLOT_MAX_SELLER_BONUS_BPS = '10001';
  await assert.rejects(m006.observe(makeContext(8453, 'bad-slot')), /KBF_SLOT_MAX_SELLER_BONUS_BPS must be an integer from 0 to 10000/);

  Object.assign(process.env, M006_KBF_SLOT_ENV);
  const context = makeContext(8453, 'slot');
  const first = await m006.observe(context);
  const saved = first.deployment.checkpoint;
  for (const [field, value] of Object.entries(M006_KBF_SLOT_SETTINGS)) assert.equal(saved[field], value, field);

  // The broadcast stopped after the four creates, before the slot was set.
  await writeJsonAtomic(context.checkpointFile, m006Checkpoint(M006_KBF_SLOT_SETTINGS));
  state.deployed = true;
  for (const key of envKeys) delete process.env[key];
  const resumed = await m006.observe(context);
  assert.equal(resumed.state, 'ready');
  const signers = { verificationOwner: ADDRESS.ants };
  const bound = m006.environment(context, resumed, signers, { KBF_SLOT_ENABLED: 'true' });
  for (const [name, value] of Object.entries(M006_KBF_SLOT_ENV)) assert.equal(bound[name], value, `${name} from the checkpoint`);

  // The same values again are fine; each changed one is refused.
  Object.assign(process.env, M006_KBF_SLOT_ENV);
  assert.equal((await m006.observe(context)).state, 'ready');
  for (const name of Object.keys(M006_KBF_SLOT_ENV)) {
    process.env[name] = name.endsWith('_BPS') ? '7' : String(M006_KBF_SLOT_ENV[name] !== 'true');
    await assert.rejects(m006.observe(context), /optional wiring differs/, name);
    process.env[name] = M006_KBF_SLOT_ENV[name];
  }

  // A first run without them records none: a resume cannot add one, and the script keeps its own defaults.
  for (const key of envKeys) delete process.env[key];
  const plain = makeContext(8453, 'plain-slot');
  await writeJsonAtomic(plain.checkpointFile, m006Checkpoint());
  const observed = await m006.observe(plain);
  const unbound = m006.environment(plain, observed, signers, { KBF_SLOT_ENABLED: 'false' });
  for (const name of Object.keys(M006_KBF_SLOT_ENV)) assert.equal(Object.hasOwn(unbound, name), false, name);
  process.env.KBF_SLOT_ENABLED = 'false';
  await assert.rejects(m006.observe(plain), /optional wiring differs/);
});

test('M006 stays active once recorded, whatever its owner hands over or swaps, and still checks what cannot change', async (t) => {
  const { directory, makeContext, state } = await m006ObserveFixture(t);
  const kbf = M006_ADDRESSES.kbfAuditsV2Address;
  const changes = {
    owner: Object.values(M006_ADDRESSES).map((address) => [`${address} owner()(address)`, ADDRESS.registry]),
    pendingOwner: Object.values(M006_ADDRESSES).map((address) => [`${address} pendingOwner()(address)`, ADDRESS.registry]),
    auditorRegistry: [[`${kbf} auditorRegistry()(address)`, ADDRESS.channels]],
  };
  const context = makeContext(8453, 'handed-over');
  await writeJsonAtomic(context.checkpointFile, m006Checkpoint());
  Object.assign(state, { deployed: true, kbfStart: '5' });

  // While the deployment is not recorded, each of them stops it.
  for (const [name, replies] of Object.entries(changes)) {
    state.replies = Object.fromEntries(replies);
    await assert.rejects(m006.observe(context), /wiring or ownership mismatch/, name);
  }
  state.replies = {};
  assert.equal(await m006.finalize(context, await m006.observe(context), 'broadcast'), true);

  for (const [name, replies] of Object.entries(changes)) {
    state.replies = Object.fromEntries(replies);
    assert.equal((await m006.observe(context)).state, 'active', name);
  }
  // All at once, with the new owner in the environment, from a checkout without the checkpoint. Nothing is
  // sent: the fixture fails on any forge command.
  state.replies = Object.fromEntries(Object.values(changes).flat());
  process.env.VERIFICATION_OWNER = ADDRESS.registry;
  const rerun = makeContext(8453, 'handed-over-rerun');
  rerun.canonical = JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'current.json'), 'utf8'));
  assert.equal((await executePhases(m006, { mode: 'broadcast', signers: {} }, {}, rerun)).state, 'active');

  // Recorded reruns also stay active after usageAccounting moves to a replacement sellerPools (whether or not
  // canonical current.json has already been updated to the replacement pool).
  const replacementPools = ADDRESS.ants;
  state.replies = {
    [`${ADDRESS.usageAccounting} sellerPools()(address)`]: replacementPools,
    [`${kbf} sellerPools()(address)`]: replacementPools,
  };
  assert.equal((await m006.observe(context)).state, 'active', 'live sellerPools replaced while canonical still lists historical pool');
  const poolRerun = makeContext(8453, 'pool-replaced-rerun');
  poolRerun.canonical = JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'current.json'), 'utf8'));
  poolRerun.canonical.contracts.sellerPools.address = replacementPools;
  assert.equal((await executePhases(m006, { mode: 'broadcast', signers: {} }, {}, poolRerun)).state, 'active', 'canonical updated to replacement sellerPools');

  const { auditorRegistryAddress: auditorRegistry, verificationRegistryAddress: registry, verificationRewardsAddress: rewards } = M006_ADDRESSES;
  for (const read of [
    `${auditorRegistry} emissionsGate()(address)`, `${registry} emissionsGate()(address)`, `${registry} usageAccounting()(address)`,
    `${rewards} emissionsGate()(address)`, `${rewards} minterId()(bytes32)`,
    `${kbf} emissionsGate()(address)`, `${kbf} rewards()(address)`,
    `${kbf} identityRegistry()(address)`,
  ]) {
    state.replies = { [read]: ADDRESS.ants };
    await assert.rejects(m006.observe(context), /wiring or ownership mismatch/, read);
  }
  state.replies = {};
  state.deployed = false;
  await assert.rejects(m006.observe(context), /M006 deployment is missing/);
});

test('M006 never redoes its wiring once recorded: rewards turned off stay as the owner set them', async (t) => {
  const { directory, makeContext, state } = await m006ObserveFixture(t);
  const rewardsOff = state.kbfStart;
  const checkpoint = m006Checkpoint({ rewardsStartEpoch: 5 });
  const context = makeContext(8453, 'recorded');
  await writeJsonAtomic(context.checkpointFile, checkpoint);
  state.deployed = true;

  // Before the history record, the same value means an interrupted broadcast.
  Object.assign(state, { kbfStart: rewardsOff });
  assert.equal((await m006.observe(context)).state, 'ready', 'rewards off, not recorded');

  Object.assign(state, { kbfStart: '5' });
  const completed = await m006.observe(context);
  assert.equal(completed.state, 'active');
  assert.equal(await m006.finalize(context, completed, 'broadcast'), true);
  assert.equal(await historyRecordExists(context, M006_RELEASE), true);

  Object.assign(state, { kbfStart: rewardsOff });
  assert.equal((await m006.observe(context)).state, 'active', 'recorded');

  // A rerun from another checkout (no checkpoint) sends nothing: the fixture fails on any forge command.
  const rerun = makeContext(8453, 'rerun');
  rerun.canonical = JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'current.json'), 'utf8'));
  const result = await executePhases(m006, { mode: 'broadcast', signers: {} }, {}, rerun);
  assert.equal(result.state, 'active');
  assert.deepEqual(result.deployment.checkpoint.transactions, checkpoint.transactions);

  // A record of other contracts is never taken for this deployment.
  const historyPath = path.join(directory, 'base-mainnet', 'history', `${M006_RELEASE}.json`);
  const other = m006Checkpoint({ kbfAuditsV2Address: ADDRESS.channels });
  await writeJsonAtomic(historyPath, m006ActivationRecords(context, other).record);
  await assert.rejects(m006.observe(context), /M006 history address mismatch/);
});

test('M006 repairs missing current.json from recorded history even after ownership transfer with old receipts on disk', async (t) => {
  const { directory, makeContext, state } = await m006ObserveFixture(t);
  const checkpoint = m006Checkpoint({ rewardsStartEpoch: 5 });
  const context = makeContext(8453, 'history-repair');
  const { record } = m006ActivationRecords(context, checkpoint);
  const historyPath = path.join(directory, 'base-mainnet', 'history', `${M006_RELEASE}.json`);
  const currentPath = path.join(directory, 'base-mainnet', 'current.json');
  await writeJsonAtomic(historyPath, record);
  // Leave current.json at the pre-M006 baseline (simulating a crash right after writing history).
  await writeJsonAtomic(currentPath, context.canonical);

  // Place a stale broadcast receipt file on disk alongside a post-deployment ownership transfer.
  const broadcastFile = path.join(context.receiptDirectory, 'broadcast', 'DeployVerificationModules.s.sol', '8453', 'run-latest.json');
  const broadcastEntries = [
    ['AntseedAuditorRegistry', 'auditorRegistry', M006_ADDRESSES.auditorRegistryAddress],
    ['AntseedVerificationRegistry', 'verificationRegistry', M006_ADDRESSES.verificationRegistryAddress],
    ['AntseedVerificationRewards', 'verificationRewards', M006_ADDRESSES.verificationRewardsAddress],
    ['AntseedKbfAuditsV2', 'kbfAuditsV2', M006_ADDRESSES.kbfAuditsV2Address],
  ];
  await writeJsonAtomic(broadcastFile, {
    transactions: broadcastEntries.map(([contractName, key, contractAddress]) => ({
      hash: checkpoint.contracts[key].transactionHash,
      transactionType: 'CREATE',
      contractName,
      contractAddress,
      arguments: checkpoint.contracts[key].constructorArguments,
    })),
    receipts: broadcastEntries.map(([, key, contractAddress]) => ({
      transactionHash: checkpoint.contracts[key].transactionHash,
      status: '0x1',
      blockNumber: '0x1',
      from: ADDRESS.ants,
      to: null,
      contractAddress,
    })),
  });

  state.deployed = true;
  state.kbfStart = '5';
  // Live on-chain owners have already been transferred away from the original deployer.
  state.replies = Object.fromEntries(
    Object.values(M006_ADDRESSES).map((address) => [`${address} owner()(address)`, ADDRESS.registry]),
  );

  const observation = await m006.observe(context);
  assert.equal(observation.state, 'active');
  assert.equal(await m006.finalize(context, observation, 'broadcast'), true);
  const repaired = JSON.parse(await readFile(currentPath, 'utf8'));
  assert.equal(repaired.release, M006_RELEASE);
  assert.equal(repaired.contracts.auditorRegistry.address, M006_ADDRESSES.auditorRegistryAddress);
  assert.equal(repaired.contracts.auditorRegistry.owner, ADDRESS.ants, 'recovered owner comes from immutable history, not refreshed receipts');
});

test('M006 binds broadcast to the reviewed dry-run plan settings and rejects drift', async (t) => {
  const { envKeys, makeContext, state } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.KBF_SLOT_ENABLED = 'false';

  const context = makeContext(8453, 'plan-binding');
  context.forkTest = false;
  const dryRunObservation = await m006.observe(context);
  const deployPhase = m006.phases[0];

  // Broadcast without any reviewed dry-run plan is rejected on non-fork runs.
  await assert.rejects(
    deployPhase.preflight(context, dryRunObservation, 'broadcast'),
    /requires a reviewed --dry-run plan/,
  );

  // Write the reviewed dry-run plan with KBF_SLOT_ENABLED=false at epoch 10 (effective start epoch 11).
  const planDescriptor = deployPhase.plan(context, dryRunObservation);
  assert.equal(planDescriptor.inputs.effectiveRewardsStartEpoch, 11);
  const planPath = path.join(context.outputRoot, context.network, 'pending', `${M006_RELEASE}.plan.json`);
  await writeJsonAtomic(planPath, {
    migration: 'M006',
    release: M006_RELEASE,
    phase: 'deploy',
    sourceCommit: 'b'.repeat(40),
    inputs: planDescriptor.inputs,
  });

  // Matching settings pass preflight cleanly and bind V2_EXPECTED_REWARDS_START_EPOCH into Forge's env.
  await deployPhase.preflight(context, dryRunObservation, 'broadcast');
  const env = m006.environment(context, dryRunObservation, { verificationOwner: ADDRESS.ants });
  assert.equal(env.V2_EXPECTED_REWARDS_START_EPOCH, '11');

  // Epoch rollover with identical commit, nonce, and env inputs drifts effectiveRewardsStartEpoch (11 -> 12).
  state.currentEpoch = 11;
  const rolledOver = await m006.observe(context);
  assert.equal(rolledOver.deployment.effectiveRewardsStartEpoch, 12);
  await assert.rejects(
    deployPhase.preflight(context, rolledOver, 'broadcast'),
    /broadcast settings differ from the reviewed dry-run plan \(effectiveRewardsStartEpoch\)/,
  );
  state.currentEpoch = 10;

  // Changing optional wiring (e.g. unsetting KBF_SLOT_ENABLED before broadcast) is rejected.
  for (const key of envKeys) delete process.env[key];
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const driftedWiring = await m006.observe(context);
  await assert.rejects(
    deployPhase.preflight(context, driftedWiring, 'broadcast'),
    /broadcast settings differ from the reviewed dry-run plan \(optionalWiring\)/,
  );

  // Nonce drift between dry-run and broadcast is also rejected.
  process.env.KBF_SLOT_ENABLED = 'false';
  const driftedNonce = structuredClone(dryRunObservation);
  driftedNonce.deployment.checkpoint.deploymentNonce = 41;
  await assert.rejects(
    deployPhase.preflight(context, driftedNonce, 'broadcast'),
    /broadcast settings differ from the reviewed dry-run plan \(deploymentNonce\)/,
  );
});

test('M006 sends nothing and saves nothing when the broadcast build differs from the reviewed dry-run build', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const context = makeContext(8453, 'reviewed-build');
  context.forkTest = false;
  let rewardsBytecode = '0xdead';
  let builtBytecode = '0x02';
  const realReadFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => (
    String(file).endsWith('AntseedVerificationRewards.json')
      ? JSON.stringify({ deployedBytecode: { object: rewardsBytecode, immutableReferences: {} } })
      : realReadFile(file, ...args)
  ));
  // The dry run below is a live one: its simulation belongs in the repo's own broadcast directory, which stays untouched.
  const simulation = receiptPath(context, 'DeployVerificationModules.s.sol', true);
  const realStat = fsPromises.stat;
  t.mock.method(fsPromises, 'stat', async (file, ...args) => (file === simulation ? {} : realStat(file, ...args)));
  const realRm = fsPromises.rm;
  t.mock.method(fsPromises, 'rm', async (file, ...args) => (file === simulation ? undefined : realRm(file, ...args)));
  const forgeCalls = [];
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, ...rest) => {
    if (command !== 'forge') return baseSpawn(command, args, ...rest);
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    // The dry run's simulation replaces the stale build that was on disk; a build writes what its compiler settings give.
    if (args[0] === 'script' && !broadcasting) rewardsBytecode = '0x01';
    if (args[0] === 'build') rewardsBytecode = builtBytecode;
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();

  const deployPhase = m006.phases[0];
  let observation = await m006.observe(context);
  const environment = { ...m006.environment(context, observation, { verificationOwner: ADDRESS.ants }), BASESCAN_API_KEY: 'key' };
  await deployPhase.run(context, 'dry-run', environment, observation, { forgeArgs: [] });
  const { inputs } = deployPhase.plan(context, observation);
  await writeJsonAtomic(path.join(context.outputRoot, context.network, 'pending', `${M006_RELEASE}.plan.json`), {
    migration: 'M006', release: M006_RELEASE, phase: 'deploy', sourceCommit: 'b'.repeat(40), inputs,
  });
  const broadcast = async () => {
    forgeCalls.length = 0;
    observation = await m006.observe(context);
    await deployPhase.preflight(context, observation, 'broadcast');
    await deployPhase.run(context, 'broadcast', environment, observation, { forgeArgs: [] });
  };

  // Another compiler or dependency on the broadcasting machine: same commit, other bytecode.
  await assert.rejects(broadcast(), /verificationRewards bytecode differs from the reviewed dry-run build/);
  assert.equal(forgeCalls.includes('broadcast'), false, 'no transaction was sent');
  await assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // The reviewed build goes on to the broadcast (which this test stops there).
  builtBytecode = '0x01';
  await assert.rejects(broadcast(), /forge exited with status 1/);
  assert.equal(forgeCalls.includes('broadcast'), true);

  // A resume builds again too: the matching files still in out/ say nothing about what this broadcast would compile.
  const saved = await readFile(context.checkpointFile, 'utf8');
  builtBytecode = '0x02';
  const rebuild = /\(cd packages\/contracts && FOUNDRY_OUT=out forge build --via-ir\)/;
  await assert.rejects(broadcast(), (error) => (
    /verificationRewards bytecode differs from the build this deployment started with/.test(error.message) && rebuild.test(error.message)
  ));
  assert.equal(forgeCalls.includes('broadcast'), false, 'the resume sent nothing');
  assert.equal(await readFile(context.checkpointFile, 'utf8'), saved);
  // The refused build is still in out/, so the original settings alone don't resume: the error names the rebuild.
  builtBytecode = '0x01';
  await assert.rejects(broadcast(), (error) => (
    /local artifact for verificationRewards changed since checkpoint was created/.test(error.message) && rebuild.test(error.message)
  ));
  assert.deepEqual(forgeCalls, []);
  rewardsBytecode = builtBytecode; // What that rebuild leaves in out/.
  await assert.rejects(broadcast(), /forge exited with status 1/);
  assert.equal(forgeCalls.includes('broadcast'), true, 'the original build resumes');
});

test('M006 runs its first dry run and rehearsal on a checkout without an artifact directory', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const artifactsRoot = path.join(CONTRACTS_ROOT, 'out');
  let built = false;
  const fixtureReaddir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', async (dir, ...args) => {
    if (String(dir).startsWith(artifactsRoot) && !built) throw Object.assign(new Error(`ENOENT: ${dir}`), { code: 'ENOENT' });
    return fixtureReaddir(dir, ...args);
  });
  let context;
  let simulates = true;
  const forgeCalls = [];
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'cast' && args[0] === 'to-check-sum-address') return { status: 0, stdout: args[1], stderr: '' };
    if (command !== 'forge') return baseSpawn(command, args, options);
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    built = true;
    if (args[0] === 'script' && !broadcasting && simulates) {
      const file = path.join(options.env.FOUNDRY_BROADCAST, 'DeployVerificationModules.s.sol', '8453', 'dry-run', 'run-latest.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ transactions: [{ transactionType: 'CREATE', contractName: 'AntseedAuditorRegistry' }] }));
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const planOf = async () => JSON.parse(await readFile(path.join(context.outputRoot, context.network, 'pending', `${M006_RELEASE}.plan.json`), 'utf8'));

  context = makeContext(8453, 'fresh-dry-run');
  await executePhases(m006, { mode: 'dry-run', signers: {} }, {}, context);
  const plan = await planOf();
  assert.equal(plan.transactions.length, 1);
  assert.deepEqual(Object.keys(plan.inputs.artifactHashes), M006_DEPLOYMENTS.map(([key]) => key), 'the plan names the build of its simulation');
  assert.deepEqual(forgeCalls, ['script']);

  // The rehearsal broadcasts at once: it builds before it reads an artifact.
  built = false;
  forgeCalls.length = 0;
  context = makeContext(8453, 'fresh-rehearsal');
  await assert.rejects(executePhases(m006, { mode: 'broadcast', signers: { verificationOwner: `unlocked:${ADDRESS.ants}` } }, {}, context), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);
  assert.ok(JSON.parse(await readFile(context.checkpointFile, 'utf8')).artifactHashes.verificationRewards, 'the saved checkpoint pins the build');

  // A dry run in the same directory that writes no simulation never shows the earlier one's transactions, and the
  // reviewed plan stays as it was.
  simulates = false;
  context = makeContext(8453, 'fresh-dry-run');
  await assert.rejects(executePhases(m006, { mode: 'dry-run', signers: {} }, {}, context), /wrote no simulation/);
  assert.deepEqual(await planOf(), plan);
});

test('a .env value Forge would use instead of the prepared one is refused by name', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-dotenv-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const names = ['CAP', 'LIST', 'FLAG'];
  const check = (text, env) => {
    writeFileSync(path.join(directory, '.env'), text);
    return assertDotEnvMatches(names, env, directory);
  };
  await assertDotEnvMatches(names, {}, directory); // No file.
  await check('CAP=5\nLIST="0xAB, 0xcd"\r\nFLAG=\nOTHER=1\n', { CAP: '5', LIST: '0xab,0xCD' });
  await assert.rejects(check('CAP=5\n', { CAP: '6' }), /for CAP,/);
  await assert.rejects(check('export CAP=5\nFLAG=true # on\n', {}), /for CAP, FLAG,/);
  // Forge takes the first of two lines, Node the last.
  await assert.rejects(check('CAP=5\nCAP=6\n', { CAP: '6' }), /for CAP,/);
  // Forge reads a name after a byte order mark and after `export` with a tab; Node misses both.
  await assert.rejects(check('\uFEFFCAP=5\n', {}), /for CAP,/);
  await assert.rejects(check('OTHER=1\nexport\tCAP=5\nexport \t FLAG=true\n', {}), /for CAP, FLAG,/);
  await check('\uFEFFexport\tCAP=5\n', { CAP: '5' });
});

test('M006 checks every setting its deploy script reads with a default', async () => {
  const script = await readFile(path.join(CONTRACTS_ROOT, 'script/migrations/M006VerificationModules/DeployVerificationModules.s.sol'), 'utf8');
  const read = [...script.matchAll(/(?:envOr|_envBps)\(\s*(?:string\.concat\(p, )?"([A-Z0-9_]+)"/g)]
    .map(([call, name]) => (call.includes('concat') ? `KBF_SLOT_${name}` : name));
  assert.deepEqual(read.sort(), [...M006_OPTIONAL_ENV].sort());
});

test('M006 starts no Forge while packages/contracts/.env gives an optional setting another value than the plan', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  // Exported empty: the plan takes the default, and Forge would fill the setting from the file.
  process.env.KBF_SLOT_MAX_SELLER_BONUS_BPS = '';
  const context = makeContext(8453, 'dotenv');
  const dotEnv = path.join(context.outputRoot, '.env');
  const forgeCalls = [];
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command !== 'forge') return baseSpawn(command, args, options);
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    if (args[0] === 'script' && !broadcasting) {
      const file = path.join(options.env.FOUNDRY_BROADCAST, 'DeployVerificationModules.s.sol', '8453', 'dry-run', 'run-latest.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ transactions: [] }));
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const run = async (mode) => {
    forgeCalls.length = 0;
    const observation = await m006.observe(context);
    const environment = m006.environment(context, observation, { verificationOwner: ADDRESS.ants });
    await m006.phases[0].run(context, mode, environment, observation, { forgeArgs: [] });
  };
  const refusal = (name) => new RegExp(`packages/contracts/\\.env .*${name}`);

  // Forge also reads the name after a byte order mark, and after `export` with a tab.
  const files = ['', '\uFEFF', 'export\t'].map((prefix) => `${prefix}KBF_SLOT_MAX_SELLER_BONUS_BPS=9000\n`);
  const refusedInEveryFile = async (mode, message) => {
    for (const file of files) {
      writeFileSync(dotEnv, file);
      await assert.rejects(run(mode), refusal('KBF_SLOT_MAX_SELLER_BONUS_BPS'), JSON.stringify(file));
      assert.deepEqual(forgeCalls, [], message);
    }
  };
  await refusedInEveryFile('dry-run', 'the dry run simulated nothing');
  await refusedInEveryFile('broadcast', 'the first broadcast sent nothing');
  await assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // Without the conflict both go on to Forge (which this test stops at the broadcast).
  writeFileSync(dotEnv, '');
  await run('dry-run');
  assert.deepEqual(forgeCalls, ['script']);
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);

  // The resume keeps the first run's settings, whatever the file says since.
  const saved = await readFile(context.checkpointFile, 'utf8');
  await refusedInEveryFile('broadcast', 'the resume sent nothing');
  writeFileSync(dotEnv, 'V2_EXPECTED_REWARDS_START_EPOCH=99\n');
  await assert.rejects(run('broadcast'), refusal('V2_EXPECTED_REWARDS_START_EPOCH'));
  assert.deepEqual(forgeCalls, [], 'the resume sent nothing');
  assert.equal(await readFile(context.checkpointFile, 'utf8'), saved);
});

test('M006 sends Foundry\'s receipts where it reads them, whatever FOUNDRY_BROADCAST says', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const before = process.env.FOUNDRY_BROADCAST;
  process.env.FOUNDRY_BROADCAST = '/elsewhere';
  t.after(() => { if (before === undefined) delete process.env.FOUNDRY_BROADCAST; else process.env.FOUNDRY_BROADCAST = before; });
  const context = makeContext(8453, 'receipts');
  const observation = await m006.observe(context);
  for (const forkTest of [false, true]) {
    const run = { ...context, forkTest };
    const directory = m006.environment(run, observation, { verificationOwner: ADDRESS.ants }).FOUNDRY_BROADCAST;
    assert.equal(path.join(directory, 'DeployVerificationModules.s.sol', '8453', 'run-latest.json'), receiptPath(run, 'DeployVerificationModules.s.sol'));
  }
});

test('M006 never saves an owner it could not read, so an interrupted broadcast stays resumable', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const context = makeContext(8453, 'unread-owner');
  const checkpoint = m006Checkpoint();
  const deployed = [
    ['AntseedAuditorRegistry', 'auditorRegistry', M006_ADDRESSES.auditorRegistryAddress],
    ['AntseedVerificationRegistry', 'verificationRegistry', M006_ADDRESSES.verificationRegistryAddress],
  ];
  // Two of the four contracts were mined; the first run stopped before their receipts were collected.
  await writeJsonAtomic(context.checkpointFile, { ...checkpoint, contracts: {}, transactions: [] });
  await writeJsonAtomic(path.join(context.receiptDirectory, 'broadcast', 'DeployVerificationModules.s.sol', '8453', 'run-latest.json'), {
    transactions: deployed.map(([contractName, key, contractAddress]) => ({
      hash: checkpoint.contracts[key].transactionHash, transactionType: 'CREATE', contractName, contractAddress,
      arguments: checkpoint.contracts[key].constructorArguments,
    })),
    receipts: deployed.map(([, key]) => ({
      transactionHash: checkpoint.contracts[key].transactionHash, status: '0x1', blockNumber: '0x1', from: ADDRESS.ants, to: null,
    })),
  });
  let failedReads = 0;
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, ...rest) => {
    if (command === 'cast' && args[0] === 'nonce') return { status: 0, stdout: '42', stderr: '' };
    if (command === 'cast' && args[0] === 'codehash') return { status: 0, stdout: `0x${'a'.repeat(64)}`, stderr: '' };
    if (command === 'cast' && args[0] === 'receipt') return { status: 0, stdout: JSON.stringify({ status: '0x1' }), stderr: '' };
    if (command === 'cast' && args[0] === 'code' && M006_DEPLOYMENTS.some(([, field]) => M006_ADDRESSES[field] === args[1])) {
      return { status: 0, stdout: deployed.some(([, , address]) => address === args[1]) ? '0x01' : '0x', stderr: '' };
    }
    if (failedReads === 0 && args[1] === M006_ADDRESSES.verificationRegistryAddress && args[2] === 'owner()(address)') {
      failedReads += 1;
      return { status: 1, stdout: '', stderr: 'rate limited' };
    }
    return baseSpawn(command, args, ...rest);
  });
  syncBuiltinESMExports();

  await assert.rejects(m006.observe(context), /could not read the owner of verificationRegistry .* run the same command again/);
  assert.deepEqual(JSON.parse(await readFile(context.checkpointFile, 'utf8')).contracts, {}, 'nothing was saved');
  assert.equal((await m006.observe(context)).state, 'ready');
  const saved = JSON.parse(await readFile(context.checkpointFile, 'utf8')).contracts;
  assert.deepEqual(deployed.map(([, key]) => saved[key].owner), [ADDRESS.ants, ADDRESS.ants]);
});

test('M006 keeps blank optional env vars out of the Forge child process and pins artifacts from the broadcast build', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  // Simulate a blank optional variable in the ambient shell or .env file.
  process.env.KBF_SLOT_ENABLED = '';
  process.env.V2_REWARDS_START_EPOCH = '   ';

  const context = makeContext(8453, 'build-pin-and-env');
  const addrOrder = M006_DEPLOYMENTS.map(([, field]) => M006_ADDRESSES[field]);
  let artifactBytecode = '0xdead';
  let deployedCount = 0;
  const forgeCalls = [];

  const realReadFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if (String(file).includes(`${path.sep}out${path.sep}`) && String(file).endsWith('.json')) {
      return JSON.stringify({
        bytecode: { object: artifactBytecode },
        deployedBytecode: { object: artifactBytecode, immutableReferences: {} },
      });
    }
    return realReadFile(file, ...args);
  });

  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'forge') {
      forgeCalls.push({ args: [...args], env: options?.env });
      if (args[0] === 'build') {
        // Forge rebuilds with broadcast compiler settings, replacing the stale `0xdead` artifacts.
        artifactBytecode = '0x6001';
        return { status: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'script') {
        // Simulate partial deployment (first two contracts deployed) followed by an interruption.
        deployedCount = 2;
        return { status: 1, stdout: '', stderr: 'interrupted broadcast' };
      }
    }
    if (command === 'cast' && args[0] === 'nonce') {
      return { status: 0, stdout: String(40 + deployedCount), stderr: '' };
    }
    if (command === 'cast' && args[0] === 'code') {
      const idx = addrOrder.indexOf(args[1]);
      if (idx !== -1) return { status: 0, stdout: idx < deployedCount ? artifactBytecode : '0x', stderr: '' };
    }
    return baseSpawn(command, args, options);
  });
  syncBuiltinESMExports();

  const initialObservation = await m006.observe(context);
  const environment = m006.environment(context, initialObservation, { verificationOwner: ADDRESS.ants });
  const wallet = { forgeArgs: ['--account', 'verification-owner'] };
  await assert.rejects(
    m006.phases[0].run(context, 'broadcast', environment, initialObservation, wallet),
    /forge exited with status 1/,
  );

  // 1. Both forge build and forge script received an env where blank optional vars were completely omitted.
  assert.equal(forgeCalls.length, 2);
  assert.deepEqual(forgeCalls[0].args, ['build', '--via-ir']);
  assert.equal(forgeCalls[1].args[0], 'script');
  for (const call of forgeCalls) {
    assert.equal(Object.hasOwn(call.env, 'KBF_SLOT_ENABLED'), false, 'blank KBF_SLOT_ENABLED must not reach forge');
    assert.equal(Object.hasOwn(call.env, 'V2_REWARDS_START_EPOCH'), false, 'blank V2_REWARDS_START_EPOCH must not reach forge');
  }

  // 2. Checkpoint pinned the rebuilt broadcast bytecode (`0x6001`), NOT the stale pre-build bytecode (`0xdead`),
  // so resuming after the partial deployment succeeds once receipts are reconciled and rejects subsequent drift.
  const savedCheckpoint = JSON.parse(await readFile(context.checkpointFile, 'utf8'));
  const completeReceipts = m006Checkpoint();
  savedCheckpoint.contracts = {
    auditorRegistry: completeReceipts.contracts.auditorRegistry,
    verificationRegistry: completeReceipts.contracts.verificationRegistry,
  };
  await writeJsonAtomic(context.checkpointFile, savedCheckpoint);
  assert.equal((await m006.observe(context)).state, 'ready', 'resume succeeds against the rebuilt broadcast artifacts');

  // If artifacts later drift to a third build, resume rejects it.
  artifactBytecode = '0x6002';
  await assert.rejects(m006.observe(context), /local artifact for .* changed since checkpoint was created/);
});

test('M006 rejects resuming an interrupted deployment when sourceCommit or an undeployed artifact changes', async (t) => {
  const { makeContext } = await m006ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  const context = makeContext(8453, 'resume-provenance');
  const first = await m006.observe(context);
  assert.equal(first.deployment.checkpoint.artifactHashes, undefined, 'nothing is built yet at a fresh observation');
  // What the interrupted broadcast's own build saved: every fixture artifact has the runtime code 0x01 and no creation code.
  const built = createHash('sha256').update(':0x01').digest('hex');

  // Simulate an interrupted broadcast: first two contracts deployed, verificationRewards and kbfAuditsV2 undeployed.
  const partialCheckpoint = {
    ...m006Checkpoint(),
    artifactHashes: Object.fromEntries(M006_DEPLOYMENTS.map(([key]) => [key, built])),
  };
  delete partialCheckpoint.contracts.verificationRewards;
  delete partialCheckpoint.contracts.kbfAuditsV2;
  await writeJsonAtomic(context.checkpointFile, partialCheckpoint);

  const addrOrder = M006_DEPLOYMENTS.map(([, field]) => M006_ADDRESSES[field]);
  let currentCommit = 'b'.repeat(40);
  let rewardsBytecode = '0x01';
  const realReadFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if (String(file).endsWith('AntseedVerificationRewards.json')) {
      return JSON.stringify({ deployedBytecode: { object: rewardsBytecode, immutableReferences: {} } });
    }
    return realReadFile(file, ...args);
  });
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, ...rest) => {
    if (command === 'git') return { status: 0, stdout: currentCommit, stderr: '' };
    if (command === 'cast' && args[0] === 'nonce') return { status: 0, stdout: '42', stderr: '' };
    if (command === 'cast' && args[0] === 'code') {
      const idx = addrOrder.indexOf(args[1]);
      if (idx !== -1) return { status: 0, stdout: idx < 2 ? '0x01' : '0x', stderr: '' };
    }
    return baseSpawn(command, args, ...rest);
  });
  syncBuiltinESMExports();

  // Same commit + same undeployed artifact -> ready to resume cleanly.
  assert.equal((await m006.observe(context)).state, 'ready');

  // Changing an undeployed contract's artifact (verificationRewards) is rejected before resuming.
  rewardsBytecode = '0x02';
  await assert.rejects(
    m006.observe(context),
    /local artifact for verificationRewards changed since checkpoint was created/,
  );
  rewardsBytecode = '0x01';

  // Resuming from a different source commit is rejected before sending any resumed transaction.
  currentCommit = 'c'.repeat(40);
  await assert.rejects(
    m006.observe(context),
    /M006 resume sourceCommit mismatch/,
  );
});

// ---------------------------------------------------------------------------
// M007
// ---------------------------------------------------------------------------

const M007_MODULE = '0x0000000000000000000000000000000000000600';
const M007_SLOT_READ = 'moduleSlot(uint8)((address,bool,uint16,uint16,uint16,uint16,bool))';
const M007_AUDITORS = ['0x0000000000000000000000000000000000000a01', '0x0000000000000000000000000000000000000a02'];
const M007_SETTINGS_ENV = {
  TEE_SLOT_ENABLED: 'false', TEE_SLOT_MIN_SELLER_CAP_BPS: '10000', TEE_SLOT_MIN_BUYER_CAP_BPS: '10000',
  TEE_SLOT_MAX_SELLER_BONUS_BPS: '2000', TEE_SLOT_MAX_BUYER_BONUS_BPS: '1500', TEE_SLOT_CAN_REVOKE_BONUSES: 'false',
  TEE_AUDITORS: M007_AUDITORS.join(','),
};
const M007_SETTINGS = {
  teeSlotEnabled: false, teeSlotMinSellerCapBps: 10000, teeSlotMinBuyerCapBps: 10000,
  teeSlotMaxSellerBonusBps: 2000, teeSlotMaxBuyerBonusBps: 1500, teeSlotCanRevokeBonuses: false,
  auditors: M007_AUDITORS,
};

function m007Canonical() {
  return {
    chainId: 8453, network: 'base-mainnet', release: M006_RELEASE,
    contracts: {
      registry: { address: ADDRESS.registry }, identityRegistry: { address: ADDRESS.channels }, emissionsGate: { address: M003.gate },
      auditorRegistry: { address: M006_ADDRESSES.auditorRegistryAddress, deploymentBlock: 100 },
      verificationRegistry: { address: M006_ADDRESSES.verificationRegistryAddress, deploymentBlock: 101 },
      verificationRewards: { address: M006_ADDRESSES.verificationRewardsAddress, deploymentBlock: 102 },
      kbfAuditsV2: { address: M006_ADDRESSES.kbfAuditsV2Address, deploymentBlock: 103 },
    },
    verificationConfiguration: { verificationV2: { deploymentNonce: 40 } },
  };
}

function m007Checkpoint(overrides = {}) {
  const config = {
    ...m007.expectedState(m007Canonical()), owner: ADDRESS.ants, deploymentNonce: 60,
    teeAttestationAuditsAddress: M007_MODULE, bootstrapRevocationNonce: 0, ...overrides,
  };
  const hash = `0x${'6'.repeat(64)}`;
  return {
    ...config, sourceCommit: 'c'.repeat(40),
    contracts: { teeAttestationAudits: {
      address: config.teeAttestationAuditsAddress, owner: config.owner, deployedInRelease: true, deploymentBlock: 200,
      runtimeCodeHash: `0x${'cd'.repeat(32)}`, constructorArguments: m007ConstructorArguments(config), transactionHash: hash,
    } },
    transactions: [{ action: 'deploy teeAttestationAudits', hash, blockNumber: 200, from: config.owner, to: null }],
  };
}

const m007Slot = (module = M007_MODULE, { enabled = true, seller = 10000, buyer = 10000, revoke = false } = {}) =>
  `(${module}, ${enabled}, ${seller}, ${buyer}, 2500, 2500, ${revoke})`;

test('M007 registers one deploy phase and rehearses after M006', () => {
  assert.equal(getDeploymentMigration('M007'), m007);
  assert.deepEqual(m007.phases.map((phase) => phase.id), ['deploy']);
  assert.deepEqual(m007.phases[0].signers(), ['verificationOwner']);
  assert.equal(buildReleaseOwners().get(M007_RELEASE), m007);
  assert.equal(parseDeployArgs(['M007', '--network', 'base-mainnet', '--dry-run']).migration, 'M007');
  assert.throws(() => parseDeployArgs(['M007', '--network', 'base-sepolia', '--dry-run']), /M007 supports base-mainnet only/);
  const rehearsal = resolveRehearsal(m007, { ...REHEARSAL_OPTIONS, migration: 'M007' }, deploymentMigrations);
  assert.deepEqual(rehearsal.migrations.map((entry) => entry.id), ['M006', 'M007']);
  assert.throws(() => m007.validateBaseline({ contracts: {} }), /M007 missing registry/);
  const withoutM006 = m007Canonical();
  delete withoutM006.contracts.auditorRegistry;
  assert.throws(() => m007.validateBaseline(withoutM006), /M007 missing auditorRegistry; run M006 first/);
  const withoutKbf = m007Canonical();
  delete withoutKbf.contracts.kbfAuditsV2;
  assert.throws(() => m007.validateBaseline(withoutKbf), /M007 missing kbfAuditsV2; run M006 first/);
});

test('M007 activation adds one contract to the M006 ones and renders its optional chain config address', () => {
  const baseline = m007Canonical();
  const before = renderNetwork(baseline);
  assert.equal(Object.hasOwn(before, 'teeAttestationAuditsAddress'), false, 'absent until M007');
  const { record, current } = m007ActivationRecords({ network: 'base-mainnet', canonical: baseline }, m007Checkpoint());
  assert.deepEqual(m007.recordErrors(record), []);
  assert.deepEqual(recordErrors(record), []);
  assert.equal(current.release, M007_RELEASE);
  assert.deepEqual(Object.keys(record.contracts), ['teeAttestationAudits']);
  assert.deepEqual(current.verificationConfiguration.verificationV2, baseline.verificationConfiguration.verificationV2, 'M006 configuration kept');
  for (const [key, contract] of Object.entries(baseline.contracts)) assert.equal(current.contracts[key].address, contract.address, `${key} kept`);
  const rendered = renderNetwork(current);
  assert.deepEqual(rendered, { ...before, teeAttestationAuditsAddress: M007_MODULE }, 'nothing else changes, the V2 deploy block included');

  const change = (edit) => {
    const changed = structuredClone(record);
    edit(changed);
    return m007.recordErrors(changed);
  };
  assert.deepEqual(change((r) => { r.contracts.teeAttestationAudits.constructorArguments[0] = ADDRESS.ants; }), ['M007 teeAttestationAudits constructor mismatch']);
  assert.deepEqual(change((r) => { r.contracts.teeAttestationAudits.owner = ADDRESS.channels; }), ['M007 teeAttestationAudits owner mismatch']);
  assert.deepEqual(change((r) => { r.contracts.teeAttestationAudits.address = ADDRESS.channels; }), ['M007 teeAttestationAudits address mismatch']);
  for (const [field, value] of [['teeSlotMinSellerCapBps', 9999], ['teeSlotMinBuyerCapBps', 0], ['teeSlotCanRevokeBonuses', true]]) {
    assert.deepEqual(change((r) => { r.verificationConfiguration.teeAttestation[field] = value; }), ['M007 slot is not bonus-only'], field);
  }
  assert.ok(m007.recordErrors({ ...record, contracts: {} }).length);
});

test('M007 takes bonus limits and auditors, and no setting that lets the TEE slot cut points', () => {
  assert.deepEqual(parseM007Settings({}), {});
  assert.deepEqual(parseM007Settings({ TEE_SLOT_ENABLED: ' ', TEE_AUDITORS: '' }), {}, 'empty is unset');
  assert.deepEqual(parseM007Settings(M007_SETTINGS_ENV), M007_SETTINGS);
  for (const name of ['TEE_SLOT_MIN_SELLER_CAP_BPS', 'TEE_SLOT_MIN_BUYER_CAP_BPS']) {
    for (const value of ['0', '500', '9999']) {
      assert.throws(() => parseM007Settings({ [name]: value }), /must be 10000: the TEE slot never cuts points/, `${name}=${value}`);
    }
  }
  assert.throws(() => parseM007Settings({ TEE_SLOT_CAN_REVOKE_BONUSES: 'true' }), /must be false: the TEE slot never revokes bonuses/);
  for (const name of Object.keys(M007_SETTINGS_ENV).filter((key) => key !== 'TEE_AUDITORS')) {
    for (const value of name.endsWith('_BPS') ? ['10001', '-1', '1.5', 'true'] : ['1', '0', 'yes', 'TRUE']) {
      assert.throws(() => parseM007Settings({ [name]: value }), new RegExp(`${name} must be`), `${name}=${value}`);
    }
  }
  for (const value of [M004_ZERO, '0x12', `${M007_AUDITORS[0]},`]) {
    assert.throws(() => parseM007Settings({ TEE_AUDITORS: value }), /nonzero addresses/, value);
  }
});

test('M007 is active only once the module holds slot 1 and its auditors have the TEE role', () => {
  const reader = ({ slot = m007Slot(), nonce = 0, roles = {} }) => (_rpcUrl, address, signature, args = []) => {
    if (signature === M007_SLOT_READ) {
      assert.deepEqual([address, args], [M006_ADDRESSES.verificationRegistryAddress, ['1']]);
      return slot;
    }
    assert.equal(address, M006_ADDRESSES.auditorRegistryAddress);
    if (signature === 'revocationNonce()(uint256)') return String(nonce);
    if (signature === 'ROLE_TEE_ATTESTATION()(uint32)') return '2';
    if (signature === 'roles(address)(uint32)') return String(roles[args[0]] ?? 0);
    assert.fail(`unexpected read ${address} ${signature}`);
  };
  const isWired = (values, overrides) => m007Wired('http://127.0.0.1:0', m007Checkpoint(overrides), reader(values));
  assert.equal(isWired({}), true);
  assert.equal(isWired({ slot: m007Slot(M004_ZERO, { seller: 0, buyer: 0 }) }), false, 'stopped before the slot');
  assert.equal(isWired({ slot: m007Slot(M007_MODULE, { enabled: false }) }), true, 'deployed disabled');
  assert.throws(() => isWired({ slot: m007Slot(ADDRESS.channels) }), /slot 1 holds another module/);
  for (const unsafe of [{ seller: 9999 }, { buyer: 0 }, { revoke: true }]) {
    assert.throws(() => isWired({ slot: m007Slot(M007_MODULE, unsafe) }), /slot 1 is not bonus-only/, JSON.stringify(unsafe));
  }
  assert.throws(() => isWired({ slot: 'nonsense' }), /cannot read slot 1/);

  const [a, b] = M007_AUDITORS;
  const auditors = { auditors: M007_AUDITORS };
  assert.equal(isWired({ roles: { [a]: 2 } }, auditors), false, 'stopped before the second auditor');
  assert.equal(isWired({ roles: { [a]: 1, [b]: 2 } }, auditors), false, 'a KBF auditor still needs the TEE bit');
  assert.equal(isWired({ roles: { [a]: 3, [b]: 2 } }, auditors), true, 'other roles are kept');
  assert.equal(isWired({ nonce: 1, roles: { [b]: 2 } }, auditors), true, 'a role revoked since the first run is the owner\'s choice');
  assert.equal(isWired({ nonce: 3, roles: { [b]: 2 } }, { ...auditors, bootstrapRevocationNonce: 3 }), false, 'pinned on an auditor registry with earlier revocations');
});

/** A mocked chain for `m007.observe`, as `m006ObserveFixture`. Any command but git and cast fails. */
async function m007ObserveFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m007-observe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envKeys = ['VERIFICATION_OWNER', ...Object.keys(M007_SETTINGS_ENV)];
  for (const key of envKeys) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const artifactsRoot = path.join(CONTRACTS_ROOT, 'out');
  const artifactDirectory = path.join(artifactsRoot, 'AntseedTeeAttestationAudits.sol');
  const artifactFile = path.join(artifactDirectory, 'AntseedTeeAttestationAudits.json');
  const realReadFile = fsPromises.readFile;
  const realReaddir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if (file === artifactFile) return JSON.stringify({ bytecode: { object: '0x01' }, deployedBytecode: { object: '0x01', immutableReferences: {} } });
    // packages/contracts/.env is this folder's, so a developer's own file never reaches these tests.
    if (file === path.join(CONTRACTS_ROOT, '.env')) return realReadFile(path.join(directory, '.env'), ...args);
    return realReadFile(file, ...args);
  });
  t.mock.method(fsPromises, 'readdir', async (dir, ...args) => {
    if (dir === artifactsRoot) return [{ name: path.basename(artifactDirectory), isDirectory: () => true }];
    if (dir === artifactDirectory) return [path.basename(artifactFile)];
    return realReaddir(dir, ...args);
  });
  const makeContext = (name) => {
    const canonical = m007Canonical();
    return {
      network: canonical.network, rpcUrl: 'http://127.0.0.1:0', canonical, expected: m007.expectedState(canonical),
      outputRoot: directory, checkpointFile: path.join(directory, `${name}.json`),
      receiptDirectory: path.join(directory, `receipts-${name}`), forkTest: true,
    };
  };
  const state = {
    chainId: 8453, deployed: false, nonce: undefined, slot: m007Slot(M004_ZERO, { seller: 0, buyer: 0 }), revocationNonce: 0, roles: {}, replies: {},
  };
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    const reply = (stdout) => ({ status: 0, stdout: String(stdout), stderr: '' });
    if (command === 'git') return reply('c'.repeat(40));
    assert.equal(command, 'cast');
    if (args[0] === 'chain-id') return reply(state.chainId);
    if (args[0] === 'receipt') return reply(JSON.stringify({ status: '0x1' }));
    if (args[0] === 'nonce') return reply(state.nonce ?? (state.deployed ? 62 : 60));
    if (args[0] === 'compute-address') {
      assert.deepEqual(args.slice(1, 4), [ADDRESS.ants, '--nonce', '60']);
      return reply(M007_MODULE);
    }
    if (args[0] === 'code') return reply(args[1] !== M007_MODULE || state.deployed ? '0x01' : '0x');
    assert.equal(args[0], 'call', `unexpected command ${command} ${args}`);
    const [, address, signature, ...callArgs] = args;
    const changed = state.replies[`${address} ${signature}`];
    if (changed !== undefined) return reply(changed);
    const replies = {
      'identityRegistry()(address)': ADDRESS.channels,
      'emissionsGate()(address)': M003.gate,
      'owner()(address)': ADDRESS.ants,
      'pendingOwner()(address)': M004_ZERO,
      'auditorRegistry()(address)': M006_ADDRESSES.auditorRegistryAddress,
      [M007_SLOT_READ]: state.slot,
      'revocationNonce()(uint256)': state.revocationNonce,
      'ROLE_TEE_ATTESTATION()(uint32)': 2,
      'roles(address)(uint32)': state.roles[callArgs[0]] ?? 0,
    };
    assert.ok(Object.hasOwn(replies, signature), `unexpected call ${address} ${signature}`);
    return reply(replies[signature]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { directory, envKeys, makeContext, state };
}

test('M007 pins the first run and refuses to start on the wrong owner, slot or ledger', async (t) => {
  const { makeContext, state } = await m007ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;

  const plain = await m007.observe(makeContext('plain'));
  assert.equal(plain.state, 'ready');
  assert.deepEqual(plain.deployment.checkpoint, {
    ...m007.expectedState(m007Canonical()), owner: ADDRESS.ants, deploymentNonce: 60, teeAttestationAuditsAddress: M007_MODULE,
    bootstrapRevocationNonce: 0, sourceCommit: 'c'.repeat(40), contracts: {}, transactions: [],
  });

  Object.assign(process.env, M007_SETTINGS_ENV);
  state.revocationNonce = 3;
  const configured = (await m007.observe(makeContext('configured'))).deployment.checkpoint;
  for (const [field, value] of Object.entries(M007_SETTINGS)) assert.deepEqual(configured[field], value, field);
  assert.equal(configured.bootstrapRevocationNonce, 3);

  const context = makeContext('refused');
  const { auditorRegistryAddress: auditorRegistry, verificationRegistryAddress: registry } = M006_ADDRESSES;
  state.replies = { [`${registry} owner()(address)`]: ADDRESS.channels };
  await assert.rejects(m007.observe(context), /does not own the verification registry/);
  state.replies = { [`${auditorRegistry} owner()(address)`]: ADDRESS.channels };
  await assert.rejects(m007.observe(context), /does not own the auditor registry/);
  delete process.env.TEE_AUDITORS;
  assert.equal((await m007.observe(context)).state, 'ready', 'without auditors the auditor registry is not touched');
  state.replies = { [`${auditorRegistry} emissionsGate()(address)`]: ADDRESS.channels };
  await assert.rejects(m007.observe(context), /auditorRegistry mismatch/);
  state.replies = {};
  state.slot = m007Slot(ADDRESS.channels);
  await assert.rejects(m007.observe(context), /slot 1 already holds a module/);
  state.slot = m007Slot(M004_ZERO);
  context.canonical.contracts.teeAttestationAudits = { address: M007_MODULE };
  await assert.rejects(m007.observe(context), /exists without its history record/);
  state.chainId = 1;
  await assert.rejects(m007.observe(makeContext('chain')), /wrong RPC chain/);
});

test('M007 resumes an interrupted broadcast with the first run\'s values and refuses others', async (t) => {
  const { envKeys, makeContext, state } = await m007ObserveFixture(t);
  const context = makeContext('resumed');
  await writeJsonAtomic(context.checkpointFile, m007Checkpoint({ ...M007_SETTINGS, bootstrapRevocationNonce: 3 }));
  Object.assign(state, { deployed: true, revocationNonce: 3 });

  const created = await m007.observe(context);
  assert.equal(created.state, 'ready', 'stopped before the slot');
  assert.equal(m007.phases[0].guard(created), true);
  const bound = m007.environment(context, created, { verificationOwner: ADDRESS.ants }, {
    TEE_DEPLOYMENT_NONCE: '99', TEE_AUDITORS: ADDRESS.registry, TEE_SLOT_ENABLED: 'true', AUDITOR_REGISTRY: ADDRESS.ants,
  });
  for (const [name, value] of Object.entries(M007_SETTINGS_ENV)) assert.equal(bound[name], value, `${name} from the checkpoint`);
  assert.equal(bound.TEE_DEPLOYMENT_NONCE, '60', 'always the first run\'s N');
  assert.equal(bound.TEE_BOOTSTRAP_REVOCATION_NONCE, '3');
  assert.equal(bound.AUDITOR_REGISTRY, M006_ADDRESSES.auditorRegistryAddress);
  assert.equal(bound.VERIFICATION_REGISTRY, M006_ADDRESSES.verificationRegistryAddress);
  assert.doesNotThrow(() => m007.verifyRoles(context, created, bound));
  assert.throws(() => m007.verifyRoles(context, created, { ...bound, VERIFICATION_OWNER: ADDRESS.channels }), /wrong verificationOwner/);
  const plan = m007.phases[0].plan(context, created);
  assert.equal(plan.pointerChanges['current.contracts.teeAttestationAudits'].after, M007_MODULE);
  assert.match(plan.pointerChanges['auditorRegistry.roles'].after, new RegExp(M007_AUDITORS[1]));

  state.slot = m007Slot(M007_MODULE, { enabled: false });
  state.roles = { [M007_AUDITORS[0]]: 3 };
  assert.equal((await m007.observe(context)).state, 'ready', 'stopped before the second auditor');
  state.roles[M007_AUDITORS[1]] = 2;
  const complete = await m007.observe(context);
  assert.equal(complete.state, 'active');
  assert.equal(m007.phases[0].guard(complete), false);

  // The same values again are fine; each changed one is refused.
  Object.assign(process.env, M007_SETTINGS_ENV, { VERIFICATION_OWNER: ADDRESS.ants });
  assert.equal((await m007.observe(context)).state, 'active');
  for (const [name, value] of [
    ['TEE_SLOT_ENABLED', 'true'], ['TEE_SLOT_MAX_SELLER_BONUS_BPS', '2500'], ['TEE_SLOT_MAX_BUYER_BONUS_BPS', '2500'], ['TEE_AUDITORS', M007_AUDITORS[0]],
  ]) {
    process.env[name] = value;
    await assert.rejects(m007.observe(context), /settings differ from the original deployment/, name);
    process.env[name] = M007_SETTINGS_ENV[name];
  }
  process.env.VERIFICATION_OWNER = ADDRESS.channels;
  await assert.rejects(m007.observe(context), /VERIFICATION_OWNER differs/);
  for (const key of envKeys) delete process.env[key];
  context.expected = { ...context.expected, auditorRegistry: ADDRESS.ants };
  await assert.rejects(m007.observe(context), /checkpoint baseline mismatch/);

  // A first run without settings records none: a resume cannot add one, and the script keeps its own defaults.
  const unset = makeContext('unset');
  await writeJsonAtomic(unset.checkpointFile, m007Checkpoint());
  const observed = await m007.observe(unset);
  const defaults = m007.environment(unset, observed, { verificationOwner: ADDRESS.ants }, { TEE_AUDITORS: ADDRESS.registry });
  for (const name of Object.keys(M007_SETTINGS_ENV)) assert.equal(Object.hasOwn(defaults, name), false, name);
  process.env.TEE_AUDITORS = M007_AUDITORS[0];
  await assert.rejects(m007.observe(unset), /settings differ/);
});

test('M007 refuses a spent nonce, a checkpoint without receipts and a slot taken meanwhile', async (t) => {
  const { makeContext, state } = await m007ObserveFixture(t);
  const pending = makeContext('pending');
  await writeJsonAtomic(pending.checkpointFile, { ...m007Checkpoint(), contracts: {}, transactions: [] });
  assert.equal((await m007.observe(pending)).state, 'ready', 'nothing sent yet');
  state.nonce = 61;
  await assert.rejects(m007.observe(pending), /nonce is in use/);
  state.nonce = undefined;
  state.deployed = true;
  await assert.rejects(m007.observe(pending), /restore confirmed teeAttestationAudits deployment receipts/);

  const taken = makeContext('taken');
  await writeJsonAtomic(taken.checkpointFile, m007Checkpoint());
  state.slot = m007Slot(ADDRESS.channels);
  await assert.rejects(m007.observe(taken), /slot 1 holds another module/);
  state.slot = m007Slot(M007_MODULE, { seller: 5000 });
  await assert.rejects(m007.observe(taken), /slot 1 is not bonus-only/);
});

test('M007 sends nothing while KBF V2 uses another auditor registry than the planned one', async (t) => {
  const { makeContext, state } = await m007ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.TEE_AUDITORS = M007_AUDITORS.join(',');
  // The fixture answers for both registries alike (same gate, same owner) and fails on any forge command.
  const moved = { [`${M006_ADDRESSES.kbfAuditsV2Address} auditorRegistry()(address)`]: ADDRESS.registry };
  const refusal = /kbfAuditsV2 uses another auditor registry than the planned one/;
  const first = makeContext('two-registries');
  assert.equal((await m007.observe(first)).state, 'ready');
  state.replies = moved;
  for (const mode of ['dry-run', 'broadcast']) {
    await assert.rejects(executePhases(m007, { mode, signers: {} }, {}, first), refusal, mode);
  }
  await assert.rejects(readFile(first.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // KBF V2 is moved before the module's create is sent, and again once the module stands but its wiring is open.
  const resumed = makeContext('swapped');
  const checkpoint = m007Checkpoint({ auditors: M007_AUDITORS });
  for (const [deployed, contracts] of [[false, {}], [true, checkpoint.contracts]]) {
    Object.assign(state, { deployed, replies: {} });
    await writeJsonAtomic(resumed.checkpointFile, { ...checkpoint, contracts });
    assert.equal((await m007.observe(resumed)).state, 'ready');
    state.replies = moved;
    await assert.rejects(executePhases(m007, { mode: 'broadcast', signers: {} }, {}, resumed), refusal);
  }

  // Recorded, the owner may move KBF V2 freely.
  Object.assign(state, { slot: m007Slot(), roles: Object.fromEntries(M007_AUDITORS.map((auditor) => [auditor, 2])), replies: {} });
  assert.equal(await m007.finalize(resumed, await m007.observe(resumed), 'broadcast'), true);
  state.replies = moved;
  assert.equal((await m007.observe(resumed)).state, 'active');
});

test('M007 stays active once recorded, sends nothing on a rerun and still checks what cannot change', async (t) => {
  const { directory, makeContext, state } = await m007ObserveFixture(t);
  const context = makeContext('recorded');
  await writeJsonAtomic(context.checkpointFile, m007Checkpoint({ auditors: M007_AUDITORS }));
  Object.assign(state, { deployed: true, slot: m007Slot(), roles: Object.fromEntries(M007_AUDITORS.map((auditor) => [auditor, 2])) });
  const changes = {
    [`${M007_MODULE} owner()(address)`]: ADDRESS.registry,
    [`${M007_MODULE} pendingOwner()(address)`]: ADDRESS.registry,
    [`${M007_MODULE} auditorRegistry()(address)`]: ADDRESS.registry,
  };
  for (const [read, value] of Object.entries(changes)) {
    state.replies = { [read]: value };
    await assert.rejects(m007.observe(context), /wiring or ownership mismatch/, read);
  }
  state.replies = {};
  const completed = await m007.observe(context);
  assert.equal(await m007.finalize(context, completed, 'dry-run'), false);
  assert.equal(await m007.finalize(context, completed, 'broadcast'), true);
  assert.equal(await historyRecordExists(context, M007_RELEASE), true);

  // The owner hands it over, moves it, empties its slot and removes an auditor; a rerun from a checkout
  // without the checkpoint sends nothing: the fixture fails on any forge command.
  Object.assign(state, { replies: changes, slot: m007Slot(M004_ZERO), roles: {} });
  process.env.VERIFICATION_OWNER = ADDRESS.registry;
  assert.equal((await m007.observe(context)).state, 'active');
  const rerun = makeContext('rerun');
  rerun.canonical = JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'current.json'), 'utf8'));
  const result = await executePhases(m007, { mode: 'broadcast', signers: {} }, {}, rerun);
  assert.equal(result.state, 'active');
  assert.deepEqual(result.deployment.checkpoint.transactions, m007Checkpoint().transactions);

  for (const read of ['emissionsGate()(address)', 'identityRegistry()(address)']) {
    state.replies = { [`${M007_MODULE} ${read}`]: ADDRESS.ants };
    await assert.rejects(m007.observe(context), /wiring or ownership mismatch/, read);
  }
  state.replies = {};
  state.deployed = false;
  await assert.rejects(m007.observe(context), /M007 deployment is missing/);
  state.deployed = true;
  // A record of another module is never taken for this deployment.
  const other = m007Checkpoint({ teeAttestationAuditsAddress: ADDRESS.channels });
  await writeJsonAtomic(path.join(directory, 'base-mainnet', 'history', `${M007_RELEASE}.json`), m007ActivationRecords(context, other).record);
  await assert.rejects(m007.observe(context), /M007 history address mismatch/);
});

test('M007 takes only its own create and the owner\'s wiring from its own broadcast file, never M006\'s', async (t) => {
  const { makeContext, state } = await m007ObserveFixture(t);
  const context = makeContext('receipts');
  const checkpoint = { ...m007Checkpoint(), contracts: {}, transactions: [] };
  await writeJsonAtomic(context.checkpointFile, checkpoint);
  const broadcastFile = (target, script) => path.join(target.receiptDirectory, 'broadcast', script, '8453', 'run-latest.json');
  const file = broadcastFile(context, 'DeployTeeAttestation.s.sol');
  // Another deployment's broadcast: not this one's.
  await writeJsonAtomic(file, { chain: 8453, commit: 'c'.repeat(40), receipts: [], transactions: [
    { hash: `0x${'5'.repeat(64)}`, transactionType: 'CREATE', contractName: 'AntseedAuditorRegistry', contractAddress: M006_ADDRESSES.auditorRegistryAddress,
      arguments: [], transaction: { from: ADDRESS.ants, to: null, input: '0x' } },
  ] });
  const observed = await m007.observe(context);
  assert.equal(observed.state, 'ready');
  assert.deepEqual(observed.deployment.checkpoint.transactions, []);
  assert.deepEqual(observed.deployment.checkpoint.contracts, {});

  // A resume whose own create is already recorded: M006's owner calls reach the same auditor registry and verification registry,
  // but Foundry writes them to M006's own file, with or without a create among them.
  const word = (digit) => `0x${digit.repeat(64)}`;
  const owned = (hash, to, name) => ({
    hash, transactionType: to ? 'CALL' : 'CREATE', contractName: name, function: to ? name : null,
    contractAddress: to ?? M006_ADDRESSES.auditorRegistryAddress, arguments: [], transaction: { from: ADDRESS.ants, to, input: '0x' },
  });
  const m006Calls = [
    owned(word('5'), null, 'AntseedAuditorRegistry'),
    owned(word('8'), M006_ADDRESSES.verificationRegistryAddress, 'setModule(uint8,address,(bool,uint16,uint16,uint16,uint16,bool))'),
    owned(word('9'), M006_ADDRESSES.auditorRegistryAddress, 'setAuditorRoles(address,uint32)'),
  ];
  const receiptsOf = (transactions) => transactions.map(({ hash, transaction }) => ({
    transactionHash: hash, status: '0x1', blockNumber: '0x1', from: transaction.from, to: transaction.to,
  }));
  state.deployed = true;
  const resumed = makeContext('resumed');
  const resumedFile = broadcastFile(resumed, 'DeployTeeAttestation.s.sol');
  await writeJsonAtomic(resumed.checkpointFile, m007Checkpoint());
  for (const calls of [m006Calls, m006Calls.slice(1)]) {
    await writeJsonAtomic(broadcastFile(resumed, 'DeployVerificationModules.s.sol'), { chain: 8453, commit: 'c'.repeat(40), receipts: receiptsOf(calls), transactions: calls });
    const untouched = await m007.observe(resumed);
    assert.deepEqual(untouched.deployment.checkpoint.transactions, m007Checkpoint().transactions);
  }
  assert.deepEqual(JSON.parse(await readFile(resumed.checkpointFile, 'utf8')), m007Checkpoint());
  // Its own resumed broadcast, with the owner's calls and no create, is recorded.
  const ownCalls = m006Calls.slice(1);
  await writeJsonAtomic(resumedFile, { chain: 8453, commit: 'c'.repeat(40), receipts: receiptsOf(ownCalls), transactions: ownCalls });
  const own = await m007.observe(resumed);
  assert.deepEqual(own.deployment.checkpoint.transactions.map((transaction) => transaction.hash),
    [...m007Checkpoint().transactions.map((transaction) => transaction.hash), word('8'), word('9')]);

  // A prior M007 broadcast without its checkpoint is never overwritten by a new first run.
  const broadcast = JSON.parse(await readFile(file, 'utf8'));
  broadcast.transactions[0].contractName = 'AntseedTeeAttestationAudits';
  const fresh = makeContext('fresh');
  await writeJsonAtomic(broadcastFile(fresh, 'DeployTeeAttestation.s.sol'), broadcast);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  state.deployed = false;
  await assert.rejects(m007.observe(fresh), /M007 prior broadcast exists/);
});

test('M007 checks every setting its deploy script reads with a default', async () => {
  const script = await readFile(path.join(CONTRACTS_ROOT, 'script/migrations/M007TeeAttestation/DeployTeeAttestation.s.sol'), 'utf8');
  const read = [...script.matchAll(/(?:envOr|_envBps)\(\s*"([A-Z0-9_]+)"/g)].map(([, name]) => name);
  assert.deepEqual(read.sort(), [...M007_OPTIONAL_ENV].sort());
});

test('M007 starts no Forge while packages/contracts/.env gives an optional setting another value than the plan', async (t) => {
  const { directory, makeContext } = await m007ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  // Exported empty: the plan takes the default, and Forge would fill the setting from the file.
  Object.assign(process.env, { TEE_SLOT_ENABLED: '', TEE_AUDITORS: '' });
  const context = makeContext('dotenv');
  const dotEnv = path.join(directory, '.env');
  const forgeCalls = [];
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command !== 'forge') return baseSpawn(command, args, options);
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    if (args[0] === 'script' && !broadcasting) {
      const file = path.join(options.env.FOUNDRY_BROADCAST, 'DeployTeeAttestation.s.sol', '8453', 'dry-run', 'run-latest.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ transactions: [] }));
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const run = async (mode) => {
    forgeCalls.length = 0;
    const observation = await m007.observe(context);
    const environment = m007.environment(context, observation, { verificationOwner: ADDRESS.ants });
    await m007.phases[0].run(context, mode, environment, observation, { forgeArgs: [] });
  };

  for (const [name, value] of [['TEE_SLOT_ENABLED', 'false'], ['TEE_AUDITORS', M007_AUDITORS[0]]]) {
    writeFileSync(dotEnv, `${name}=${value}\n`);
    for (const mode of ['dry-run', 'broadcast']) {
      await assert.rejects(run(mode), new RegExp(`packages/contracts/\\.env .*${name}`));
      assert.deepEqual(forgeCalls, [], mode);
    }
  }
  await assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // Without the conflict both go on to Forge (which this test stops at the broadcast).
  writeFileSync(dotEnv, '');
  await run('dry-run');
  assert.deepEqual(forgeCalls, ['script']);
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);

  // The resume keeps the first run's settings, whatever the file says since.
  const saved = await readFile(context.checkpointFile, 'utf8');
  writeFileSync(dotEnv, 'TEE_SLOT_ENABLED=false\n');
  await assert.rejects(run('broadcast'), /packages\/contracts\/\.env .*TEE_SLOT_ENABLED/);
  assert.deepEqual(forgeCalls, [], 'the resume sent nothing');
  assert.equal(await readFile(context.checkpointFile, 'utf8'), saved);
});

test('M007 broadcasts only what the reviewed dry-run plan holds, and resumes only from the commit and build it started with', async (t) => {
  const { makeContext, state } = await m007ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  Object.assign(process.env, M007_SETTINGS_ENV, { TEE_SLOT_MAX_SELLER_BONUS_BPS: ' ' });
  const context = makeContext('reviewed');
  context.forkTest = false;
  const [phase] = m007.phases;
  let commit = 'c'.repeat(40);
  let onDisk = '0xdead';
  let builds = '0x02';
  let simulates = true;
  const forgeCalls = [];
  const fixtureReadFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => (String(file).endsWith('AntseedTeeAttestationAudits.json')
    ? JSON.stringify({ bytecode: { object: onDisk }, deployedBytecode: { object: '0x01', immutableReferences: {} } })
    : fixtureReadFile(file, ...args)));
  // A live dry run's simulation belongs in the repo's own broadcast directory, which stays untouched.
  const simulation = receiptPath(context, 'DeployTeeAttestation.s.sol', true);
  let simulated = false;
  const realStat = fsPromises.stat;
  t.mock.method(fsPromises, 'stat', async (file, ...args) => (file === simulation && simulated ? {} : realStat(file, ...args)));
  const realRm = fsPromises.rm;
  t.mock.method(fsPromises, 'rm', async (file, ...args) => {
    if (file !== simulation) return realRm(file, ...args);
    simulated = false;
  });
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'git') return { status: 0, stdout: commit, stderr: '' };
    if (command !== 'forge') return baseSpawn(command, args, options);
    if (args.includes('--help')) return { status: 0, stdout: '', stderr: '' };
    assert.equal(options.env.FOUNDRY_OUT, 'out');
    assert.equal(options.env.FOUNDRY_BROADCAST, path.join(CONTRACTS_ROOT, 'broadcast'));
    assert.equal(options.env.TEE_AUDITORS, M007_SETTINGS_ENV.TEE_AUDITORS);
    assert.equal(Object.hasOwn(options.env, 'TEE_SLOT_MAX_SELLER_BONUS_BPS'), false, 'a blank setting never reaches forge');
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    if (args[0] === 'build') onDisk = builds;
    else if (!broadcasting) {
      onDisk = '0x01';
      simulated ||= simulates;
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const run = async (mode) => {
    forgeCalls.length = 0;
    const observation = await m007.observe(context);
    await phase.preflight(context, observation, mode);
    const environment = { ...m007.environment(context, observation, { verificationOwner: ADDRESS.ants }), BASESCAN_API_KEY: 'key' };
    await phase.run(context, mode, environment, observation, { forgeArgs: [] });
    return phase.plan(context, observation).inputs;
  };
  const unsaved = () => assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  await assert.rejects(run('broadcast'), /requires a reviewed --dry-run plan/);
  await run('dry-run');
  // A dry run that writes no simulation never passes the earlier one's file off as its own.
  simulates = false;
  await assert.rejects(run('dry-run'), /wrote no simulation/);
  simulates = true;
  const inputs = await run('dry-run');
  await writeJsonAtomic(path.join(context.outputRoot, context.network, 'pending', `${M007_RELEASE}.plan.json`), {
    migration: 'M007', release: M007_RELEASE, phase: 'deploy', sourceCommit: commit, inputs,
  });

  // Anything the plan names that changed since the review.
  commit = 'd'.repeat(40);
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(sourceCommit\)/);
  commit = 'c'.repeat(40);
  process.env.TEE_AUDITORS = M007_AUDITORS[0];
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(auditors\)/);
  process.env.TEE_AUDITORS = M007_SETTINGS_ENV.TEE_AUDITORS;
  state.revocationNonce = 1;
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(bootstrapRevocationNonce\)/);
  state.revocationNonce = 0;
  assert.deepEqual(forgeCalls, []);

  // The same commit, compiled to other bytecode on the broadcasting machine.
  await assert.rejects(run('broadcast'), /bytecode differs from the reviewed dry-run build/);
  assert.deepEqual(forgeCalls, ['build'], 'nothing was sent');
  await unsaved();
  builds = '0x01';
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);

  // The interrupted broadcast resumes from its checkpoint, with the same commit and build only.
  commit = 'd'.repeat(40);
  await assert.rejects(run('broadcast'), /started at commit c{40}, not d{40}/);
  commit = 'c'.repeat(40);
  builds = '0x02';
  await assert.rejects(run('broadcast'), /bytecode differs from the build this deployment started with/);
  assert.deepEqual(forgeCalls, ['build'], 'the resume sent nothing');
  builds = '0x01';
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast'], 'the original build resumes');
});

// ---------------------------------------------------------------------------
// M008
// ---------------------------------------------------------------------------

const M008_ADDRESSES = {
  epochBoundariesAddress: '0x0000000000000000000000000000000000000700',
  billingAuditsAddress: '0x0000000000000000000000000000000000000701',
};
const M008_STORE = '0x0000000000000000000000000000000000000b10';
const M008_CORE = {
  identityRegistry: ADDRESS.channels, sellerPools: ADDRESS.sellerRewardsPool, emissionsGate: M003.gate,
  auditorRegistry: M006_ADDRESSES.auditorRegistryAddress, verificationRegistry: M006_ADDRESSES.verificationRegistryAddress,
  verificationRewards: M006_ADDRESSES.verificationRewardsAddress,
};
const M008_ENV = [
  'VERIFICATION_OWNER', 'BILLING_AUDITORS',
  'EPOCH_BOUNDARIES_BLOCKHASH_STORE', 'EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE',
];
const M008_AUDITORS = ['0x0000000000000000000000000000000000000a01', '0x0000000000000000000000000000000000000a02'];

function m008Canonical(chainId = 8453) {
  const contracts = { ...M008_CORE, kbfAuditsV2: M006_ADDRESSES.kbfAuditsV2Address };
  return { chainId, contracts: Object.fromEntries(Object.entries(contracts).map(([key, address]) => [key, { address }])) };
}

function m008Checkpoint(overrides = {}) {
  const config = {
    ...M008_CORE, owner: ADDRESS.ants, deploymentNonce: 60, ...M008_ADDRESSES,
    blockhashStore: M008_STORE, allowNoBlockhashStore: false, bootstrapRevocationNonce: 0, ...overrides,
  };
  const constructorArguments = m008ConstructorArguments(config);
  const contracts = Object.fromEntries(M008_DEPLOYMENTS.map(([key, field], index) => [key, {
    address: config[field], owner: key === 'epochBoundaries' ? null : config.owner, deployedInRelease: true,
    deploymentBlock: 200 + index, runtimeCodeHash: `0x${'cd'.repeat(32)}`,
    constructorArguments: constructorArguments[key], transactionHash: `0x${String(index + 1).repeat(64)}`,
  }]));
  const transactions = Object.entries(contracts).map(([key, contract]) => ({
    action: `deploy ${key}`, hash: contract.transactionHash, blockNumber: contract.deploymentBlock, from: config.owner, to: null,
  }));
  return { ...config, sourceCommit: 'b'.repeat(40), contracts, transactions };
}

test('M008 registers one deploy phase and rehearses on top of M006', () => {
  assert.equal(getDeploymentMigration('M008'), m008);
  assert.deepEqual(m008.phases.map((phase) => phase.id), ['deploy']);
  assert.deepEqual(m008.phases[0].signers(), ['verificationOwner']);
  assert.equal(buildReleaseOwners().get(M008_RELEASE), m008);
  assert.equal(parseDeployArgs(['M008', '--network', 'base-mainnet', '--dry-run']).migration, 'M008');
  assert.throws(() => parseDeployArgs(['M008', '--network', 'base-sepolia', '--dry-run']), /M008 supports base-mainnet only/);
  const rehearsal = resolveRehearsal(m008, { ...REHEARSAL_OPTIONS, migration: 'M008' }, deploymentMigrations);
  assert.deepEqual(rehearsal.migrations.map((entry) => entry.id), ['M006', 'M008']);
  assert.throws(() => m008.validateBaseline({ contracts: {} }), /M008 missing identityRegistry/);
  const withoutCore = m008Canonical();
  delete withoutCore.contracts.verificationRewards;
  assert.throws(() => m008.validateBaseline(withoutCore), /M008 missing verificationRewards; it deploys on top of M006/);
});

test('M008 activation records both contracts beside M006\'s and renders them into chain config', () => {
  const core = m006Checkpoint();
  const baseline = m006ActivationRecords(
    { network: 'base-mainnet', canonical: { chainId: 8453, network: 'base-mainnet', release: '004', contracts: {} } }, core,
  ).current;
  const before = renderNetwork(baseline);
  assert.equal(Object.hasOwn(before, 'epochBoundariesAddress'), false, 'optional: absent before M008');
  assert.equal(Object.hasOwn(before, 'billingAuditsAddress'), false);

  const { record, current } = m008ActivationRecords({ network: 'base-mainnet', canonical: baseline }, m008Checkpoint());
  assert.deepEqual(m008.recordErrors(record), []);
  assert.deepEqual(recordErrors(record), []);
  assert.equal(current.release, M008_RELEASE);
  assert.deepEqual(current.verificationConfiguration.verificationV2, baseline.verificationConfiguration.verificationV2, 'M006 configuration kept');
  const rendered = renderNetwork(current);
  for (const [field, address] of Object.entries({ ...M006_ADDRESSES, ...M008_ADDRESSES })) assert.equal(rendered[field], address);
  assert.equal(rendered.verificationV2DeployBlock, 100, 'still the auditor registry\'s block');

  const changed = (change) => {
    const copy = structuredClone(record);
    change(copy);
    return m008.recordErrors(copy);
  };
  assert.ok(changed((r) => { r.contracts.billingAudits.constructorArguments[0] = ADDRESS.ants; }).includes('M008 billingAudits constructor mismatch'));
  assert.ok(changed((r) => { r.contracts.billingAudits.owner = ADDRESS.channels; }).includes('M008 billingAudits owner mismatch'));
  assert.ok(changed((r) => { r.contracts.epochBoundaries.owner = ADDRESS.ants; }).includes('M008 epochBoundaries owner mismatch'));
  assert.ok(changed((r) => { r.contracts.epochBoundaries.address = ADDRESS.ants; }).includes('M008 epochBoundaries address mismatch'));
  const noStore = (r) => {
    r.verificationConfiguration.verificationBilling.blockhashStore = M004_ZERO;
    r.contracts.epochBoundaries.constructorArguments[1] = M004_ZERO;
  };
  assert.deepEqual(changed(noStore), ['M008 Base mainnet needs a block hash store']);
  assert.deepEqual(changed((r) => { noStore(r); r.verificationConfiguration.verificationBilling.allowNoBlockhashStore = true; }), []);
  assert.deepEqual(changed((r) => { delete r.verificationConfiguration.verificationBilling.bootstrapRevocationNonce; }),
    ['M008 invalid bootstrap revocation nonce']);
  assert.ok(m008.recordErrors({ ...record, contracts: {} }).length);
});

test('M008 takes nonzero auditors and nothing else', () => {
  assert.deepEqual(parseM008Wiring({}), {});
  assert.deepEqual(parseM008Wiring({ BILLING_AUDITORS: ` ${M008_AUDITORS.join(' , ')} ` }), { auditors: M008_AUDITORS });
  for (const value of [M004_ZERO, 'nope', `${M008_AUDITORS[0]},`]) {
    assert.throws(() => parseM008Wiring({ BILLING_AUDITORS: value }), /nonzero addresses/);
  }
});

test('M008 refuses zero block hash stores on Base mainnet unless allowed', () => {
  const context = (chainId, contracts = {}) => ({ rpcUrl: 'http://127.0.0.1:0', canonical: { chainId, contracts } });
  const washTrading = { washTradingRegistry: { address: ADDRESS.registry } };
  const read = (_rpcUrl, address, signature) => {
    assert.deepEqual([address, signature], [ADDRESS.registry, 'blockhashStore()(address)']);
    return M008_STORE;
  };
  const noRead = () => assert.fail('nothing to read');
  const explicit = { EPOCH_BOUNDARIES_BLOCKHASH_STORE: M008_STORE };
  const zero = { EPOCH_BOUNDARIES_BLOCKHASH_STORE: M004_ZERO };
  const allowed = { EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: 'true' };
  assert.equal(resolveBlockhashStore(context(8453), explicit, noRead), M008_STORE);
  assert.equal(resolveBlockhashStore(context(8453), { ...explicit, ...allowed }, noRead), M008_STORE);
  assert.equal(resolveBlockhashStore(context(8453, washTrading), {}, read), M008_STORE, 'M001\'s store by default');
  assert.equal(resolveBlockhashStore(context(8453, washTrading), allowed, noRead), M004_ZERO);
  assert.equal(resolveBlockhashStore(context(8453), { ...zero, ...allowed }, noRead), M004_ZERO);
  for (const env of [{}, zero, { ...zero, EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: 'false' }]) {
    assert.throws(() => resolveBlockhashStore(context(8453), env, noRead), /needs EPOCH_BOUNDARIES_BLOCKHASH_STORE/);
  }
  assert.throws(() => resolveBlockhashStore(context(8453, washTrading), {}, () => M004_ZERO), /needs EPOCH_BOUNDARIES_BLOCKHASH_STORE/);
  assert.equal(resolveBlockhashStore(context(84532), {}, noRead), M004_ZERO);
  assert.equal(resolveBlockhashStore(context(84532), zero, noRead), M004_ZERO);
  assert.throws(() => resolveBlockhashStore(context(8453), { EPOCH_BOUNDARIES_BLOCKHASH_STORE: 'nope' }, noRead), /must be an address/);
  assert.throws(() => resolveBlockhashStore(context(84532), { EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: '1' }, noRead), /true or false/);
});

test('M008 binds the deploy environment to the first run\'s settings', () => {
  const context = { forkTest: true, receiptDirectory: '/tmp/m008-test-receipts', canonical: { chainId: 8453 } };
  const signers = { verificationOwner: ADDRESS.ants };
  const shell = {
    BILLING_DEPLOYMENT_NONCE: '99', VERIFICATION_REWARDS: ADDRESS.ants, AUDITOR_REGISTRY: ADDRESS.ants,
    BILLING_AUDITORS: ADDRESS.registry, EPOCH_BOUNDARIES_BLOCKHASH_STORE: ADDRESS.ants, EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE: 'true',
    BILLING_BOOTSTRAP_REVOCATION_NONCE: '9',
  };
  const observation = { state: 'ready', deployment: { checkpoint: m008Checkpoint() } };
  const plain = m008.environment(context, observation, signers, shell);
  assert.equal(plain.BILLING_DEPLOYMENT_NONCE, '60');
  assert.equal(plain.AUDITOR_REGISTRY, M008_CORE.auditorRegistry);
  assert.equal(plain.VERIFICATION_REGISTRY, M008_CORE.verificationRegistry);
  assert.equal(plain.VERIFICATION_REWARDS, M008_CORE.verificationRewards);
  assert.equal(plain.SELLER_POOLS, M008_CORE.sellerPools);
  assert.equal(plain.EXPECTED_IDENTITY_REGISTRY, M008_CORE.identityRegistry);
  assert.equal(plain.EPOCH_BOUNDARIES_BLOCKHASH_STORE, M008_STORE);
  assert.equal(plain.EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE, 'false');
  assert.equal(Object.hasOwn(plain, 'BILLING_AUDITORS'), false, 'never from the shell');

  const checkpoint = m008Checkpoint({ auditors: M008_AUDITORS });
  const full = m008.environment(context, { state: 'ready', deployment: { checkpoint } }, signers, shell);
  assert.equal(full.BILLING_AUDITORS, M008_AUDITORS.join(','));
  assert.equal(plain.BILLING_BOOTSTRAP_REVOCATION_NONCE, '0');
  const pinned = { state: 'ready', deployment: { checkpoint: m008Checkpoint({ bootstrapRevocationNonce: 3 }) } };
  assert.equal(m008.environment(context, pinned, signers, shell).BILLING_BOOTSTRAP_REVOCATION_NONCE, '3');

  assert.doesNotThrow(() => m008.verifyRoles(context, observation, plain));
  assert.throws(() => m008.verifyRoles(context, observation, { ...plain, VERIFICATION_OWNER: ADDRESS.channels }), /wrong verificationOwner/);
  assert.equal(m008.phases[0].guard(observation), true);
  assert.equal(m008.phases[0].guard({ state: 'active' }), false);
  const plan = m008.phases[0].plan({ ...context, canonical: { chainId: 8453, contracts: {} } }, observation);
  assert.deepEqual(Object.keys(plan.pointerChanges).filter((key) => key.startsWith('current.')),
    ['current.contracts.epochBoundaries', 'current.contracts.billingAudits']);
  const planned = (deployment) => m008.phases[0].plan({ ...context, canonical: { chainId: 8453, contracts: {} } }, { state: 'ready', deployment })
    .pointerChanges['auditorRegistry.roles'].after;
  assert.equal(planned({ checkpoint: m008Checkpoint(), grantsSkipped: false }), 'unchanged');
  assert.match(planned({ checkpoint, grantsSkipped: false }), /^ROLE_BILLING added to each of .* that lacks it$/);
  assert.match(planned({ checkpoint, grantsSkipped: true }), /^unchanged: a role was revoked since the first run/);
});

test('M008 is active only once billing holds slot 2 and the asked auditors hold the billing role', () => {
  const billing = M008_ADDRESSES.billingAuditsAddress;
  const complete = { module: billing, revocationNonce: 0, roles: [5, 4] };
  const reader = (state) => (_rpcUrl, address, signature, args = []) => {
    const { verificationRegistry, auditorRegistry } = M008_CORE;
    if (address === auditorRegistry && signature === 'revocationNonce()(uint256)') return String(state.revocationNonce);
    if (address === auditorRegistry && signature === 'roles(address)(uint32)') return String(state.roles[M008_AUDITORS.indexOf(args[0])]);
    if (address === verificationRegistry && signature === 'moduleSlot(uint8)((address,bool,uint16,uint16,uint16,uint16,bool))') {
      assert.deepEqual(args, ['2']);
      return `(${state.module}, true, 0, 0, 0, 0, true)`;
    }
    assert.fail(`unexpected read ${address} ${signature}`);
  };
  const isWired = (settings, state) => m008Wired('http://127.0.0.1:0', m008Checkpoint(settings), reader({ ...complete, ...state }));

  // By default: the slot alone, which the script sets last.
  assert.equal(isWired({}, {}), true);
  assert.equal(isWired({}, { module: M004_ZERO }), false, 'stopped before the slot');
  assert.equal(isWired({}, { module: ADDRESS.ants }), false, 'another module in slot 2');
  assert.equal(isWired({}, { module: 'garbage' }), false, 'an unreadable slot');

  const asked = { auditors: M008_AUDITORS };
  assert.equal(isWired(asked, {}), true);
  assert.equal(isWired(asked, { module: M004_ZERO }), false);
  assert.equal(isWired(asked, { roles: [5, 1] }), false, 'a KBF auditor without the billing role');
  assert.equal(isWired(asked, { revocationNonce: 1, roles: [1, 0] }), true, 'a revocation ends the grants');
  // An auditor registry that had revoked roles before the first run still owes the grants.
  const pinned = { ...asked, bootstrapRevocationNonce: 3 };
  assert.equal(isWired(pinned, { revocationNonce: 3, roles: [5, 1] }), false, 'a grant is missing');
  assert.equal(isWired(pinned, { revocationNonce: 3 }), true);
  assert.equal(isWired(pinned, { revocationNonce: 4, roles: [1, 0] }), true, 'revoked since the first run');
});

/** A mocked chain for `m008.observe`: the test sets what it reads back through `state`. Any command but git and cast fails. */
async function m008ObserveFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'antseed-m008-observe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const key of M008_ENV) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const names = ['AntseedEpochBoundaries', 'AntseedBillingAudits'];
  const artifactsRoot = path.join(CONTRACTS_ROOT, 'out');
  const artifactFiles = new Map(names.map((name) => [
    path.join(artifactsRoot, `${name}.sol`), path.join(artifactsRoot, `${name}.sol`, `${name}.json`),
  ]));
  const realReadFile = fsPromises.readFile;
  const realReaddir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    if ([...artifactFiles.values()].includes(file)) {
      return JSON.stringify({ deployedBytecode: { object: '0x01', immutableReferences: {} } });
    }
    // packages/contracts/.env is this folder's, so a developer's own file never reaches these tests.
    if (file === path.join(CONTRACTS_ROOT, '.env')) return realReadFile(path.join(directory, '.env'), ...args);
    return realReadFile(file, ...args);
  });
  t.mock.method(fsPromises, 'readdir', async (dir, ...args) => {
    if (dir === artifactsRoot) return names.map((name) => ({ name: `${name}.sol`, isDirectory: () => true }));
    if (artifactFiles.has(dir)) return [path.basename(artifactFiles.get(dir))];
    return realReaddir(dir, ...args);
  });

  const makeContext = (name, chainId = 8453) => {
    const canonical = m008Canonical(chainId);
    return {
      network: chainId === 8453 ? 'base-mainnet' : 'base-sepolia', rpcUrl: 'http://127.0.0.1:0', canonical,
      expected: m008.expectedState(canonical), outputRoot: directory, checkpointFile: path.join(directory, `${name}.json`),
      receiptDirectory: path.join(directory, `receipts-${name}`), forkTest: true,
    };
  };
  const state = {
    chainId: 8453, deployed: 0, slotModule: M008_ADDRESSES.billingAuditsAddress, revocationNonce: 0, role: 1,
    /** Replies that replace the defaults, by `<address> <signature>`. */
    replies: {},
  };
  const order = Object.values(M008_ADDRESSES);
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    const reply = (stdout) => ({ status: 0, stdout: String(stdout), stderr: '' });
    if (command === 'git') return reply('b'.repeat(40));
    assert.equal(command, 'cast');
    if (args[0] === 'chain-id') return reply(state.chainId);
    if (args[0] === 'nonce') return reply(60 + state.deployed);
    if (args[0] === 'compute-address') return reply(order[Number(args[args.indexOf('--nonce') + 1]) - 60]);
    if (args[0] === 'code') return reply(order.indexOf(args[1]) < state.deployed ? '0x01' : '0x');
    if (args[0] === 'codehash') return reply(`0x${'cd'.repeat(32)}`);
    if (args[0] === 'receipt') return reply(JSON.stringify({ status: '0x1' }));
    assert.equal(args[0], 'call');
    const [, address, signature] = args;
    // The epoch boundaries have no `owner()`.
    if (address === M008_ADDRESSES.epochBoundariesAddress && signature === 'owner()(address)') return { status: 1, stdout: '', stderr: 'reverted' };
    const replies = {
      'emissionsGate()(address)': M008_CORE.emissionsGate, 'sellerPools()(address)': M008_CORE.sellerPools,
      'auditorRegistry()(address)': M008_CORE.auditorRegistry,
      'rewards()(address)': M008_CORE.verificationRewards, 'identityRegistry()(address)': M008_CORE.identityRegistry,
      'blockhashStore()(address)': M008_STORE, 'owner()(address)': ADDRESS.ants, 'pendingOwner()(address)': M004_ZERO,
      'moduleSlot(uint8)((address,bool,uint16,uint16,uint16,uint16,bool))': `(${state.slotModule}, true, 0, 0, 0, 0, true)`,
      'revocationNonce()(uint256)': state.revocationNonce, 'roles(address)(uint32)': state.role,
      ...(state.replies[`${address} ${signature}`] === undefined ? {} : { [signature]: state.replies[`${address} ${signature}`] }),
    };
    if (!Object.hasOwn(replies, signature)) assert.fail(`unexpected call ${address} ${signature}`);
    return reply(replies[signature]);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return { directory, makeContext, state };
}

test('M008 never shows an earlier simulation in a dry run', async (t) => {
  const { directory, makeContext } = await m008ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = M008_STORE;
  let simulates = true;
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'cast' && args[0] === 'to-check-sum-address') return { status: 0, stdout: args[1], stderr: '' };
    if (command !== 'forge') return baseSpawn(command, args, options);
    assert.equal(args.includes('--broadcast'), false);
    if (simulates) {
      const file = path.join(options.env.FOUNDRY_BROADCAST, 'DeployBillingAudits.s.sol', '8453', 'dry-run', 'run-latest.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ transactions: [{ transactionType: 'CREATE', contractName: 'AntseedEpochBoundaries' }] }));
    }
    return { status: 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const planOf = async () => JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'pending', `${M008_RELEASE}.plan.json`), 'utf8'));

  await executePhases(m008, { mode: 'dry-run', signers: {} }, {}, makeContext('dry-run'));
  const plan = await planOf();
  assert.equal(plan.transactions.length, 1);

  // Without a simulation of its own there is nothing to review, so the reviewed plan stays as it was.
  simulates = false;
  await assert.rejects(executePhases(m008, { mode: 'dry-run', signers: {} }, {}, makeContext('dry-run')), /wrote no simulation/);
  assert.deepEqual(await planOf(), plan);
});

test('M008 checks every setting its deploy script reads with a default', async () => {
  const script = await readFile(path.join(CONTRACTS_ROOT, 'script/migrations/M008BillingAudits/DeployBillingAudits.s.sol'), 'utf8');
  const read = [...script.matchAll(/envOr\(\s*"([A-Z0-9_]+)"/g)].map(([, name]) => name);
  assert.equal(read.length, script.match(/envOr\(/g).length, 'every name is a plain string');
  assert.deepEqual(read.sort(), [...M008_OPTIONAL_ENV].sort());
});

test('M008 starts no Forge while packages/contracts/.env gives an optional setting another value than the plan', async (t) => {
  const { directory, makeContext } = await m008ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = M008_STORE;
  // Exported empty: the plan grants no role, and Forge would fill the list from the file.
  process.env.BILLING_AUDITORS = '';
  const context = makeContext('dotenv');
  const forgeCalls = [];
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'cast' && args[0] === 'to-check-sum-address') return { status: 0, stdout: args[1], stderr: '' };
    if (command !== 'forge') return baseSpawn(command, args, options);
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    if (args[0] === 'script' && !broadcasting) {
      const file = path.join(options.env.FOUNDRY_BROADCAST, 'DeployBillingAudits.s.sol', '8453', 'dry-run', 'run-latest.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ transactions: [] }));
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const run = async (mode) => {
    forgeCalls.length = 0;
    const observation = await m008.observe(context);
    const environment = m008.environment(context, observation, { verificationOwner: ADDRESS.ants });
    await m008.phases[0].run(context, mode, environment, observation, { forgeArgs: [] });
  };
  const refusal = /packages\/contracts\/\.env .*BILLING_AUDITORS/;

  writeFileSync(path.join(directory, '.env'), `BILLING_AUDITORS=${M008_AUDITORS.join(',')}\n`);
  for (const mode of ['dry-run', 'broadcast']) {
    await assert.rejects(run(mode), refusal);
    assert.deepEqual(forgeCalls, [], `the ${mode} never started Forge`);
  }
  await assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // Without the conflict both go on to Forge (which this test stops at the broadcast).
  writeFileSync(path.join(directory, '.env'), `EPOCH_BOUNDARIES_BLOCKHASH_STORE=${M008_STORE}\n`);
  await run('dry-run');
  assert.deepEqual(forgeCalls, ['script']);
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);

  // The resume keeps the first run's settings, whatever the file says since.
  const saved = await readFile(context.checkpointFile, 'utf8');
  writeFileSync(path.join(directory, '.env'), `BILLING_AUDITORS=${M008_AUDITORS[0]}\n`);
  await assert.rejects(run('broadcast'), refusal);
  assert.deepEqual(forgeCalls, [], 'the resume sent nothing');
  assert.equal(await readFile(context.checkpointFile, 'utf8'), saved);
});

test('M008 broadcasts only what the reviewed dry-run plan holds, and resumes only from the commit and build it started with', async (t) => {
  const { makeContext, state } = await m008ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = M008_STORE;
  process.env.BILLING_AUDITORS = M008_AUDITORS.join(',');
  const context = makeContext('reviewed');
  context.forkTest = false;
  const [phase] = m008.phases;
  let commit = 'c'.repeat(40);
  /** Creation code by contract: what `out` holds, and what `forge build` compiles. */
  const original = { AntseedEpochBoundaries: '0x01', AntseedBillingAudits: '0x02' };
  let onDisk = { AntseedEpochBoundaries: '0xdead', AntseedBillingAudits: '0xdead' };
  let builds = { ...original, AntseedBillingAudits: '0x03' };
  let simulates = true;
  const forgeCalls = [];
  const fixtureReadFile = fsPromises.readFile;
  t.mock.method(fsPromises, 'readFile', async (file, ...args) => {
    const name = Object.keys(original).find((contract) => file === path.join(CONTRACTS_ROOT, 'out', `${contract}.sol`, `${contract}.json`));
    return name
      ? JSON.stringify({ bytecode: { object: onDisk[name] }, deployedBytecode: { object: '0x01', immutableReferences: {} } })
      : fixtureReadFile(file, ...args);
  });
  // A live dry run's simulation belongs in the repo's own broadcast directory, which stays untouched.
  const simulation = receiptPath(context, 'DeployBillingAudits.s.sol', true);
  let simulated = false;
  const realStat = fsPromises.stat;
  t.mock.method(fsPromises, 'stat', async (file, ...args) => (file === simulation && simulated ? {} : realStat(file, ...args)));
  const realRm = fsPromises.rm;
  t.mock.method(fsPromises, 'rm', async (file, ...args) => {
    if (file !== simulation) return realRm(file, ...args);
    simulated = false;
  });
  const baseSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'git') return { status: 0, stdout: commit, stderr: '' };
    if (command !== 'forge') return baseSpawn(command, args, options);
    if (args.includes('--help')) return { status: 0, stdout: '', stderr: '' };
    assert.equal(options.env.FOUNDRY_OUT, 'out');
    assert.equal(options.env.FOUNDRY_BROADCAST, path.join(CONTRACTS_ROOT, 'broadcast'));
    const broadcasting = args.includes('--broadcast');
    forgeCalls.push(broadcasting ? 'broadcast' : args[0]);
    if (args[0] === 'build') onDisk = builds;
    else if (!broadcasting) {
      onDisk = original;
      simulated ||= simulates;
    }
    return { status: broadcasting ? 1 : 0, stdout: '', stderr: '' };
  });
  syncBuiltinESMExports();
  const run = async (mode) => {
    forgeCalls.length = 0;
    const observation = await m008.observe(context);
    await phase.preflight(context, observation, mode);
    const environment = { ...m008.environment(context, observation, { verificationOwner: ADDRESS.ants }), BASESCAN_API_KEY: 'key' };
    await phase.run(context, mode, environment, observation, { forgeArgs: [] });
    return phase.plan(context, observation).inputs;
  };

  await assert.rejects(run('broadcast'), /requires a reviewed --dry-run plan/);
  await run('dry-run');
  // A dry run that writes no simulation never passes the earlier one's file off as its own.
  simulates = false;
  await assert.rejects(run('dry-run'), /wrote no simulation/);
  simulates = true;
  const inputs = await run('dry-run');
  assert.deepEqual(Object.keys(inputs.artifactHashes), ['epochBoundaries', 'billingAudits']);
  await writeJsonAtomic(path.join(context.outputRoot, context.network, 'pending', `${M008_RELEASE}.plan.json`), {
    migration: 'M008', release: M008_RELEASE, phase: 'deploy', sourceCommit: commit, inputs,
  });

  // Anything the plan names that changed since the review.
  commit = 'd'.repeat(40);
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(sourceCommit\)/);
  commit = 'c'.repeat(40);
  process.env.BILLING_AUDITORS = M008_AUDITORS[0];
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(auditors\)/);
  process.env.BILLING_AUDITORS = M008_AUDITORS.join(',');
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = ADDRESS.registry;
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(blockhashStore\)/);
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = M008_STORE;
  state.revocationNonce = 1;
  await assert.rejects(run('broadcast'), /reviewed dry-run plan \(bootstrapRevocationNonce\)/);
  state.revocationNonce = 0;
  assert.deepEqual(forgeCalls, []);

  // The same commit, one contract compiled to other bytecode on the broadcasting machine.
  await assert.rejects(run('broadcast'), /billingAudits bytecode differs from the reviewed dry-run build/);
  assert.deepEqual(forgeCalls, ['build'], 'nothing was sent');
  await assert.rejects(readFile(context.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');
  builds = original;
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast']);
  const saved = await readFile(context.checkpointFile, 'utf8');
  assert.deepEqual(JSON.parse(saved).artifactHashes, inputs.artifactHashes);

  // The interrupted broadcast resumes from its checkpoint, with the same commit and build only.
  commit = 'd'.repeat(40);
  await assert.rejects(run('broadcast'), /started at commit c{40}, not d{40}/);
  commit = 'c'.repeat(40);
  builds = { ...original, AntseedEpochBoundaries: '0x03' };
  await assert.rejects(run('broadcast'), /epochBoundaries bytecode differs from the build this deployment started with/);
  assert.deepEqual(forgeCalls, ['build'], 'the resume sent nothing');
  assert.equal(await readFile(context.checkpointFile, 'utf8'), saved);
  builds = original;
  await assert.rejects(run('broadcast'), /forge exited with status 1/);
  assert.deepEqual(forgeCalls, ['build', 'broadcast'], 'the original build resumes');

  // The history record keeps the deployment, not the local build.
  const record = m008ActivationRecords(context, m008Checkpoint({ artifactHashes: inputs.artifactHashes })).record;
  assert.equal(Object.hasOwn(record.verificationConfiguration.verificationBilling, 'artifactHashes'), false);
});

test('M008 pins its settings at the first run, resumes from them and refuses others', async (t) => {
  const { makeContext, state } = await m008ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  await assert.rejects(m008.observe(makeContext('no-store')), /needs EPOCH_BOUNDARIES_BLOCKHASH_STORE/);
  state.chainId = 84532;
  const sepolia = (await m008.observe(makeContext('sepolia', 84532))).deployment.checkpoint;
  assert.equal(sepolia.blockhashStore, M004_ZERO);
  assert.equal(Object.hasOwn(sepolia, 'auditors'), false);
  state.chainId = 8453;

  const asked = {
    EPOCH_BOUNDARIES_BLOCKHASH_STORE: M008_STORE, BILLING_AUDITORS: M008_AUDITORS[0],
  };
  Object.assign(process.env, asked);
  state.revocationNonce = 3;
  const context = makeContext('asked');
  const first = await m008.observe(context);
  assert.equal(first.state, 'ready');
  const { deploymentNonce, auditors, blockhashStore, ...rest } = first.deployment.checkpoint;
  assert.deepEqual({ deploymentNonce, auditors, blockhashStore }, { deploymentNonce: 60, auditors: [M008_AUDITORS[0]], blockhashStore: M008_STORE });
  for (const gone of ['billingShareBps', 'rewardsStartEpoch']) assert.equal(Object.hasOwn(rest, gone), false, gone);
  assert.equal(rest.billingAuditsAddress, M008_ADDRESSES.billingAuditsAddress);
  assert.equal(rest.bootstrapRevocationNonce, 3, 'the auditor registry revoked roles before the first run');
  assert.equal(first.deployment.grantsSkipped, false);

  // The broadcast stopped after the creates; every later run needs nothing from the shell.
  await writeJsonAtomic(context.checkpointFile, m008Checkpoint({ auditors, bootstrapRevocationNonce: rest.bootstrapRevocationNonce }));
  state.deployed = 2;
  for (const key of M008_ENV) delete process.env[key];
  state.slotModule = M004_ZERO;
  assert.equal((await m008.observe(context)).state, 'ready', 'nothing wired');
  state.revocationNonce = 4;
  assert.equal((await m008.observe(context)).deployment.grantsSkipped, true, 'revoked since: the script grants none');
  state.revocationNonce = 3;
  state.slotModule = M008_ADDRESSES.billingAuditsAddress;
  assert.equal((await m008.observe(context)).state, 'ready', 'the auditor has only the KBF role');
  state.role = 5;
  assert.equal((await m008.observe(context)).state, 'active');

  // The same settings again are fine; each other one is refused.
  Object.assign(process.env, asked);
  assert.equal((await m008.observe(context)).state, 'active');
  for (const [name, value, message] of [
    ['BILLING_AUDITORS', M008_AUDITORS[1], /differ from the original deployment/],
    ['EPOCH_BOUNDARIES_BLOCKHASH_STORE', ADDRESS.ants, /block hash store differs/],
    ['EPOCH_BOUNDARIES_ALLOW_NO_BLOCKHASH_STORE', 'true', /ALLOW_NO_BLOCKHASH_STORE differs/],
    ['VERIFICATION_OWNER', ADDRESS.channels, /VERIFICATION_OWNER differs/],
  ]) {
    process.env[name] = value;
    await assert.rejects(m008.observe(context), message, name);
    if (asked[name] === undefined) delete process.env[name];
    else process.env[name] = asked[name];
  }
  context.expected.verificationRewards = ADDRESS.ants;
  await assert.rejects(m008.observe(context), /checkpoint baseline mismatch/);
});

/** Writes `transactions` as M008's broadcast file, each with a confirmed receipt. */
async function writeM008Broadcast(context, transactions) {
  const file = path.join(context.receiptDirectory, 'broadcast', 'DeployBillingAudits.s.sol', '8453', 'run-latest.json');
  await writeJsonAtomic(file, {
    transactions,
    receipts: transactions.map(({ hash, contractAddress, transaction }) => ({
      transactionHash: hash, status: '0x1', blockNumber: '0x10', from: transaction.from, to: transaction.to ?? null, contractAddress,
    })),
  });
}

test('M008 keeps its wiring receipts beside its creates, and none once it is recorded', async (t) => {
  const { makeContext, state } = await m008ObserveFixture(t);
  const context = makeContext('receipts');
  const checkpoint = { ...m008Checkpoint({ auditors: [M008_AUDITORS[0]] }), contracts: {}, transactions: [] };
  const hash = (byte) => `0x${byte.repeat(32)}`;
  const create = (byte, contractName, contractAddress, nonce) => ({
    hash: hash(byte), transactionType: 'CREATE', contractName, contractAddress, arguments: [], transaction: { from: ADDRESS.ants, nonce },
  });
  const grant = {
    hash: hash('a9'), transactionType: 'CALL',
    transaction: { from: ADDRESS.ants, to: M008_CORE.auditorRegistry, nonce: '0x50', input: `0x12345678${M008_AUDITORS[0].slice(2).padStart(64, '0')}` },
  };
  const own = [
    create('a1', 'AntseedEpochBoundaries', M008_ADDRESSES.epochBoundariesAddress, '0x3c'),
    create('a2', 'AntseedBillingAudits', M008_ADDRESSES.billingAuditsAddress, '0x3d'),
  ];
  await writeM008Broadcast(context, [...own, grant]);
  const collected = await m008CollectReceipts(context, checkpoint);
  assert.deepEqual(collected.transactions.map((entry) => entry.hash), [hash('a1'), hash('a2'), hash('a9')]);
  assert.deepEqual(Object.entries(collected.contracts).map(([key, { owner }]) => [key, owner]), [['epochBoundaries', null], ['billingAudits', ADDRESS.ants]]);

  // Recorded, a later owner call in that file never reaches the checkpoint.
  await rm(context.receiptDirectory, { recursive: true, force: true });
  await writeJsonAtomic(context.checkpointFile, m008Checkpoint({ auditors: [M008_AUDITORS[0]] }));
  Object.assign(state, { deployed: 2, role: 5 });
  assert.equal(await m008.finalize(context, await m008.observe(context), 'broadcast'), true);
  await writeM008Broadcast(context, [grant]);
  const recorded = await m008.observe(context);
  assert.equal(recorded.state, 'active');
  assert.equal(recorded.deployment.checkpoint.transactions.length, 2);
});

test('M008 refuses a half-known deployment', async (t) => {
  const { makeContext, state } = await m008ObserveFixture(t);
  const context = makeContext('partial');
  const checkpoint = m008Checkpoint();
  await writeJsonAtomic(context.checkpointFile, checkpoint);
  await assert.rejects(m008.observe(context), /M008 deployment is missing or its nonce is in use/, 'receipts without code');

  state.deployed = 1;
  const { billingAudits, ...boundariesOnly } = checkpoint.contracts;
  assert.ok(billingAudits);
  await writeJsonAtomic(context.checkpointFile, { ...checkpoint, contracts: boundariesOnly });
  assert.equal((await m008.observe(context)).state, 'ready', 'resumes after the first create');
  await writeJsonAtomic(context.checkpointFile, { ...checkpoint, contracts: {} });
  await assert.rejects(m008.observe(context), /restore confirmed epochBoundaries deployment receipts/);

  const unrecorded = makeContext('unrecorded');
  unrecorded.canonical.contracts.billingAudits = { address: M008_ADDRESSES.billingAuditsAddress };
  await assert.rejects(m008.observe(unrecorded), /exist without their history record/);
  state.replies = { [`${M008_CORE.verificationRewards} emissionsGate()(address)`]: ADDRESS.ants };
  await assert.rejects(m008.observe(context), /V2 verification core mismatch/);
});

test('M008 sends nothing while KBF V2 uses another auditor registry than the planned one', async (t) => {
  const { makeContext, state } = await m008ObserveFixture(t);
  process.env.VERIFICATION_OWNER = ADDRESS.ants;
  process.env.EPOCH_BOUNDARIES_BLOCKHASH_STORE = M008_STORE;
  process.env.BILLING_AUDITORS = M008_AUDITORS.join(',');
  // The fixture answers for both registries alike (same gate, same owner) and fails on any forge command.
  const moved = { [`${M006_ADDRESSES.kbfAuditsV2Address} auditorRegistry()(address)`]: ADDRESS.registry };
  const refusal = /kbfAuditsV2 uses another auditor registry than the planned one/;
  const first = makeContext('two-registries');
  assert.equal((await m008.observe(first)).state, 'ready');
  state.replies = moved;
  for (const mode of ['dry-run', 'broadcast']) {
    await assert.rejects(executePhases(m008, { mode, signers: {} }, {}, first), refusal, mode);
  }
  await assert.rejects(readFile(first.checkpointFile, 'utf8'), { code: 'ENOENT' }, 'no checkpoint was saved');

  // KBF V2 is moved between the first create and the resume, and again once both contracts stand but the wiring is open.
  const resumed = makeContext('swapped');
  const checkpoint = m008Checkpoint({ auditors: M008_AUDITORS });
  const { billingAudits: _second, ...boundariesOnly } = checkpoint.contracts;
  for (const [deployed, contracts] of [[1, boundariesOnly], [2, checkpoint.contracts]]) {
    Object.assign(state, { deployed, replies: {} });
    await writeJsonAtomic(resumed.checkpointFile, { ...checkpoint, contracts });
    assert.equal((await m008.observe(resumed)).state, 'ready');
    state.replies = moved;
    await assert.rejects(executePhases(m008, { mode: 'broadcast', signers: {} }, {}, resumed), refusal);
  }

  // Recorded, the owner may move KBF V2 freely.
  Object.assign(state, { role: 5, replies: {} });
  assert.equal(await m008.finalize(resumed, await m008.observe(resumed), 'broadcast'), true);
  state.replies = moved;
  assert.equal((await m008.observe(resumed)).state, 'active');
});

test('M008 once recorded leaves every owner change alone and still checks what cannot change', async (t) => {
  const { directory, makeContext, state } = await m008ObserveFixture(t);
  const billing = M008_ADDRESSES.billingAuditsAddress;
  const changes = Object.fromEntries([
    'owner()(address)', 'pendingOwner()(address)', 'auditorRegistry()(address)', 'sellerPools()(address)',
  ].map((signature) => [`${billing} ${signature}`, ADDRESS.registry]));
  const context = makeContext('recorded');
  const checkpoint = m008Checkpoint();
  await writeJsonAtomic(context.checkpointFile, checkpoint);
  state.deployed = 2;
  for (const [read, value] of Object.entries(changes)) {
    state.replies = { [read]: value };
    await assert.rejects(m008.observe(context), /wiring or ownership mismatch/, read);
  }
  state.replies = {};
  assert.equal(await m008.finalize(context, await m008.observe(context), 'broadcast'), true);
  assert.equal(await historyRecordExists(context, M008_RELEASE), true);

  // Handed over, moved to other registries and its slot emptied: nothing is redone. Nothing is sent either, from a
  // checkout without the checkpoint: the fixture fails on any forge command.
  Object.assign(state, { replies: changes, slotModule: M004_ZERO });
  process.env.VERIFICATION_OWNER = ADDRESS.registry;
  const rerun = makeContext('rerun');
  rerun.canonical = JSON.parse(await readFile(path.join(directory, 'base-mainnet', 'current.json'), 'utf8'));
  const result = await executePhases(m008, { mode: 'broadcast', signers: {} }, {}, rerun);
  assert.equal(result.state, 'active');
  assert.deepEqual(result.deployment.checkpoint.transactions, checkpoint.transactions);
  assert.deepEqual(Object.keys(result.deployment.checkpoint.contracts), ['epochBoundaries', 'billingAudits']);

  // Usage accounting moved to other seller pools, so the ledger names those.
  context.expected.sellerPools = ADDRESS.registry;
  assert.equal((await m008.observe(context)).state, 'active');

  for (const read of [
    `${M008_ADDRESSES.epochBoundariesAddress} emissionsGate()(address)`, `${M008_ADDRESSES.epochBoundariesAddress} blockhashStore()(address)`,
    `${billing} emissionsGate()(address)`, `${billing} rewards()(address)`, `${billing} identityRegistry()(address)`,
  ]) {
    state.replies = { [read]: ADDRESS.ants };
    await assert.rejects(m008.observe(context), /wiring or ownership mismatch/, read);
  }
  state.replies = {};
  const other = m008Checkpoint({ billingAuditsAddress: ADDRESS.channels });
  await writeJsonAtomic(path.join(directory, 'base-mainnet', 'history', `${M008_RELEASE}.json`), m008ActivationRecords(context, other).record);
  await assert.rejects(m008.observe(context), /M008 history address mismatch/);
});
