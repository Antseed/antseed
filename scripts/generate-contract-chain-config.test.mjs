import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CANONICAL_DEPLOYMENTS_ROOT, REPOSITORY_ROOT } from './deployments/runtime/paths.mjs';
import { chainSettings, isCanonicalDeploymentsRoot, readColonyPoolFactories } from './generate-contract-chain-config.mjs';

const CHAIN_CONFIG = path.join(REPOSITORY_ROOT, 'packages/node/src/payments/chain-config.ts');
const FACTORIES = path.join(CANONICAL_DEPLOYMENTS_ROOT, 'colony-pool-factories.json');

function chainConfigs(body) {
  return `import { X } from './x.js';\n\nconst CHAIN_CONFIGS: Record<ChainId, ChainConfig> = {\n${body}\n};\n`;
}

test('reads base-mainnet settings from the checked-in chain-config.ts', async () => {
  const settings = chainSettings(await readFile(CHAIN_CONFIG, 'utf8'), 'base-mainnet');
  assert.match(settings.rpcUrl, /^https:\/\//);
  assert.ok(settings.fallbackRpcUrls.length > 0);
  assert.equal(chainSettings(await readFile(CHAIN_CONFIG, 'utf8'), 'base-local').registryContractAddress,
    '0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9');
});

test('a reformatted rpcUrl is read from its own network, not the next one', () => {
  const source = chainConfigs(`  "base-mainnet": {
    ...DEPLOYED['base-mainnet'],
    // rpcUrl: 'https://commented-out.example',
    usdcEthSwap: { rpcUrl: 'https://nested.example', poolFee: 500 },
    rpcUrl:
      "https://mainnet.example",
    fallbackRpcUrls: ["https://fallback-1.example", 'https://fallback-2.example',],
    note: 'a } brace and a , comma in a string',
  },
  'base-sepolia': {
    rpcUrl: 'https://sepolia.example',
    fallbackRpcUrls: ['https://sepolia-fallback.example'],
    registryContractAddress: '0x81562e904D228Ee05DB473f5c9453F0f0D65ad5A',
  },`);
  assert.deepEqual(chainSettings(source, 'base-mainnet'), {
    rpcUrl: 'https://mainnet.example',
    fallbackRpcUrls: ['https://fallback-1.example', 'https://fallback-2.example'],
    registryContractAddress: null,
  });
  assert.equal(chainSettings(source, 'base-sepolia').rpcUrl, 'https://sepolia.example');
});

test('a network without its own rpcUrl fails instead of taking a neighbour\'s', () => {
  const source = chainConfigs(`  'base-mainnet': {
    chainId: 'base-mainnet',
  },
  'base-sepolia': {
    rpcUrl: 'https://sepolia.example',
  },`);
  assert.throws(() => chainSettings(source, 'base-mainnet'), /No rpcUrl for base-mainnet/);
  assert.throws(() => chainSettings(source, 'base-other'), /No base-other entry/);
});

test('a value that is not a literal fails', () => {
  const computed = chainConfigs(`  'base-mainnet': {
    rpcUrl: process.env.BASE_RPC ?? 'https://mainnet.example',
  },`);
  assert.throws(() => chainSettings(computed, 'base-mainnet'), /rpcUrl must be a string literal/);
  const template = chainConfigs("  'base-mainnet': {\n    rpcUrl: `https://${host}`,\n  },");
  assert.throws(() => chainSettings(template, 'base-mainnet'), /rpcUrl must be a string literal/);
  const shared = chainConfigs(`  'base-mainnet': {
    rpcUrl: 'https://mainnet.example',
    fallbackRpcUrls: SHARED_FALLBACKS,
  },`);
  assert.throws(() => chainSettings(shared, 'base-mainnet'), /fallbackRpcUrls must be an array literal/);
});

test('the canonical deployments directory counts as canonical however it is named', () => {
  assert.equal(isCanonicalDeploymentsRoot(CANONICAL_DEPLOYMENTS_ROOT), true);
  assert.equal(isCanonicalDeploymentsRoot(`${CANONICAL_DEPLOYMENTS_ROOT}/`), true);
  assert.equal(isCanonicalDeploymentsRoot(path.join(CANONICAL_DEPLOYMENTS_ROOT, '..', 'deployments')), true);
  // The deployment runner always passes CONTRACT_DEPLOYMENTS_ROOT, the canonical one included.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    "const m = await import('./scripts/generate-contract-chain-config.mjs'); console.log(m.isCanonicalDeploymentsRoot());"], {
    cwd: REPOSITORY_ROOT,
    env: { ...process.env, CONTRACT_DEPLOYMENTS_ROOT: 'packages/contracts/deployments' },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), 'true');
});

test('pool factories are checked against the registry for the canonical root only', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'chain-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rehearsal = path.join(directory, 'deployments');
  await cp(CANONICAL_DEPLOYMENTS_ROOT, rehearsal, { recursive: true });
  assert.equal(isCanonicalDeploymentsRoot(rehearsal), false);

  const records = JSON.parse(await readFile(FACTORIES, 'utf8'));
  const stale = path.join(directory, 'stale-factories.json');
  records.networks.find((entry) => entry.network === 'base-sepolia').registry = `0x${'12'.repeat(20)}`;
  await writeFile(stale, JSON.stringify(records));

  await readColonyPoolFactories({ root: CANONICAL_DEPLOYMENTS_ROOT, file: FACTORIES });
  await assert.rejects(readColonyPoolFactories({ root: CANONICAL_DEPLOYMENTS_ROOT, file: stale }),
    /base-sepolia registry 0x1212121212121212121212121212121212121212 is not 0x81562e904D228Ee05DB473f5c9453F0f0D65ad5A/);
  await assert.rejects(readColonyPoolFactories({ root: `${CANONICAL_DEPLOYMENTS_ROOT}/`, file: stale }), /recompute its factory/);
  // A rehearsal deploys its own registry, so its records are not held to the canonical factories.
  assert.equal((await readColonyPoolFactories({ root: rehearsal, file: stale })).length, records.networks.length);
});
