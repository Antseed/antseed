import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DESKTOP_DEFAULT_MAX_INPUT_USD_PER_MILLION,
  DESKTOP_DEFAULT_MAX_OUTPUT_USD_PER_MILLION,
  DESKTOP_DEFAULT_MIN_PEER_REPUTATION,
  DESKTOP_DEFAULT_PEER_REFRESH_INTERVAL_MS,
  DESKTOP_DEFAULT_METADATA_FETCH_TIMEOUT_MS,
  DESKTOP_DEFAULT_SELLER_MAX_CONCURRENT_BUYERS,
  ensureConfig,
  readConfig,
} from './config-io.js';

async function makeTempConfigPath(): Promise<{ dir: string; configPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-desktop-config-'));
  return { dir, configPath: join(dir, 'config.json') };
}

function readBuyerMaxPricing(config: Record<string, unknown>): { input: unknown; output: unknown } {
  const buyer = config.buyer as { maxPricing?: { defaults?: Record<string, unknown> } } | undefined;
  const defaults = buyer?.maxPricing?.defaults ?? {};
  return {
    input: defaults.inputUsdPerMillion,
    output: defaults.outputUsdPerMillion,
  };
}

function readBuyerRoutingPreferences(config: Record<string, unknown>): Record<string, unknown> {
  const buyer = config.buyer as { routingPreferences?: Record<string, unknown> } | undefined;
  return buyer?.routingPreferences ?? {};
}

test('ensureConfig creates config with desktop buyer max pricing defaults', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await ensureConfig(configPath);

  const config = await readConfig(configPath);
  const pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, DESKTOP_DEFAULT_MAX_INPUT_USD_PER_MILLION);
  assert.equal(pricing.output, DESKTOP_DEFAULT_MAX_OUTPUT_USD_PER_MILLION);
  assert.equal((config.buyer as { minPeerReputation?: number }).minPeerReputation, DESKTOP_DEFAULT_MIN_PEER_REPUTATION);
  assert.equal((config.buyer as { peerRefreshIntervalMs?: number }).peerRefreshIntervalMs, DESKTOP_DEFAULT_PEER_REFRESH_INTERVAL_MS);
  assert.equal((config.buyer as { metadataFetchTimeoutMs?: number }).metadataFetchTimeoutMs, DESKTOP_DEFAULT_METADATA_FETCH_TIMEOUT_MS);
  assert.equal((config.buyer as { disableMetadataV2Services?: boolean }).disableMetadataV2Services, false);
  assert.deepEqual(readBuyerRoutingPreferences(config), {
    preferFreePeers: false,
    maxInputUsdPerMillion: 25,
    minTrustScore: 60,
    allowedPeerIds: [],
    blockedPeerIds: [],
  });
  assert.equal(
    (config.seller as { maxConcurrentBuyers?: number }).maxConcurrentBuyers,
    DESKTOP_DEFAULT_SELLER_MAX_CONCURRENT_BUYERS,
  );
});

test('ensureConfig preserves buyer max pricing above desktop defaults across restarts', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  // First launch creates default config (5 / 30).
  await ensureConfig(configPath);

  // User raises buyer maxPricing caps (e.g., via Gateway Settings or CLI).
  const saved = await readConfig(configPath);
  const buyer = saved.buyer as Record<string, unknown>;
  const updatedMaxPricing = {
    defaults: {
      inputUsdPerMillion: 15,
      outputUsdPerMillion: 75,
      cachedInputUsdPerMillion: 7,
    },
    services: {
      'example-model': {
        inputUsdPerMillion: 20,
        outputUsdPerMillion: 80,
      },
    },
  };
  const rawBefore = `${JSON.stringify({
    ...saved,
    buyer: {
      ...buyer,
      maxPricing: updatedMaxPricing,
    },
  }, null, 2)}\n`;
  await writeFile(configPath, rawBefore);

  // Full Desktop relaunch runs ensureConfig again and should not rewrite or clamp saved caps.
  await ensureConfig(configPath);

  const rawAfter = await readFile(configPath, 'utf-8');
  assert.equal(rawAfter, rawBefore);
  const afterRestart = JSON.parse(rawAfter) as Record<string, unknown>;
  const pricing = readBuyerMaxPricing(afterRestart);
  assert.equal(pricing.input, 15);
  assert.equal(pricing.output, 75);
  assert.deepEqual((afterRestart.buyer as { maxPricing?: unknown }).maxPricing, updatedMaxPricing);
});

test('ensureConfig preserves buyer max pricing above desktop defaults while migrating other legacy fields', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    identity: { displayName: 'Existing User' },
    buyer: {
      proxyPort: 8377,
      minPeerReputation: 50,
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 100,
          outputUsdPerMillion: 100,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  const config = await readConfig(configPath);
  const pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 100);
  assert.equal(pricing.output, 100);
  assert.equal((config.buyer as { minPeerReputation?: number }).minPeerReputation, DESKTOP_DEFAULT_MIN_PEER_REPUTATION);
  assert.equal((config.buyer as { peerRefreshIntervalMs?: number }).peerRefreshIntervalMs, DESKTOP_DEFAULT_PEER_REFRESH_INTERVAL_MS);
  assert.equal((config.identity as { displayName?: string }).displayName, 'Existing User');
});

test('ensureConfig preserves buyer max pricing when only one value is above desktop defaults', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 4,
          outputUsdPerMillion: 90,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  let config = await readConfig(configPath);
  let pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 4);
  assert.equal(pricing.output, 90);

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 12,
          outputUsdPerMillion: 20,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  config = await readConfig(configPath);
  pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 12);
  assert.equal(pricing.output, 20);
});

test('ensureConfig replaces negative or invalid buyer max pricing with desktop defaults and preserves zero', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: -1,
          outputUsdPerMillion: 'invalid',
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  let config = await readConfig(configPath);
  let pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, DESKTOP_DEFAULT_MAX_INPUT_USD_PER_MILLION);
  assert.equal(pricing.output, DESKTOP_DEFAULT_MAX_OUTPUT_USD_PER_MILLION);

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 15,
          outputUsdPerMillion: -5,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  config = await readConfig(configPath);
  pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 15);
  assert.equal(pricing.output, DESKTOP_DEFAULT_MAX_OUTPUT_USD_PER_MILLION);

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 0,
          outputUsdPerMillion: 0,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  config = await readConfig(configPath);
  pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 0);
  assert.equal(pricing.output, 0);
});

test('ensureConfig fills missing buyer max pricing defaults for existing configs', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    identity: { displayName: 'Missing Pricing' },
    buyer: {
      proxyPort: 9123,
      minPeerReputation: 42,
    },
  }, null, 2));

  await ensureConfig(configPath);

  const config = await readConfig(configPath);
  const pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, DESKTOP_DEFAULT_MAX_INPUT_USD_PER_MILLION);
  assert.equal(pricing.output, DESKTOP_DEFAULT_MAX_OUTPUT_USD_PER_MILLION);
  assert.equal((config.buyer as { proxyPort?: number }).proxyPort, 9123);
  assert.equal((config.buyer as { minPeerReputation?: number }).minPeerReputation, 42);
  assert.equal((config.buyer as { peerRefreshIntervalMs?: number }).peerRefreshIntervalMs, DESKTOP_DEFAULT_PEER_REFRESH_INTERVAL_MS);
  assert.equal((config.buyer as { disableMetadataV2Services?: boolean }).disableMetadataV2Services, false);
});

test('ensureConfig preserves valid buyer peer refresh interval and metadata v2 setting', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    buyer: {
      peerRefreshIntervalMs: 30_000,
      metadataFetchTimeoutMs: 2_000,
      disableMetadataV2Services: true,
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 4,
          outputUsdPerMillion: 20,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  const config = await readConfig(configPath);
  assert.equal((config.buyer as { peerRefreshIntervalMs?: number }).peerRefreshIntervalMs, 30_000);
  assert.equal((config.buyer as { metadataFetchTimeoutMs?: number }).metadataFetchTimeoutMs, 2_000);
  assert.equal((config.buyer as { disableMetadataV2Services?: boolean }).disableMetadataV2Services, true);
});

test('ensureConfig preserves valid buyer routing preferences', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const peerId = 'a'.repeat(40);
  await writeFile(configPath, JSON.stringify({
    buyer: {
      routingPreferences: {
        preferFreePeers: true,
        maxInputUsdPerMillion: 8,
        minTrustScore: 72,
        allowedPeerIds: [peerId],
        blockedPeerIds: [],
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  const config = await readConfig(configPath);
  assert.deepEqual(readBuyerRoutingPreferences(config), {
    preferFreePeers: true,
    maxInputUsdPerMillion: 8,
    minTrustScore: 72,
    allowedPeerIds: [peerId],
    blockedPeerIds: [],
  });
});

test('ensureConfig preserves buyer max pricing at or below desktop defaults', async (t) => {
  const { dir, configPath } = await makeTempConfigPath();
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(configPath, JSON.stringify({
    buyer: {
      maxPricing: {
        defaults: {
          inputUsdPerMillion: 4,
          outputUsdPerMillion: 20,
        },
      },
    },
  }, null, 2));

  await ensureConfig(configPath);

  const raw = await readFile(configPath, 'utf-8');
  const config = JSON.parse(raw) as Record<string, unknown>;
  const pricing = readBuyerMaxPricing(config);
  assert.equal(pricing.input, 4);
  assert.equal(pricing.output, 20);
});
