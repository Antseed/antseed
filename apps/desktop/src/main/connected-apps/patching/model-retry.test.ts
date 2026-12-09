import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeConfigPatch, type ConfigPatchDef } from '@antseed/connected-apps/config-patch';
import type { GatewayModelEntry } from '../../gateway/models.js';
import type { GatewayEndpoint } from '../../gateway/service.js';
import { appModelsReader, patchTarget, unloadedModelsError, type AppModels } from './app-models.js';
import { createModelRetry, MODEL_RETRY_DELAYS_MS } from './model-retry.js';

test('each retry waits longer than the last, and the app shows the error once they run out', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let retried = 0;
  const gaveUp: string[] = [];
  const retry = createModelRetry({
    retry: (name) => {
      retried += 1;
      // The retry's write still has no list: it schedules the next one.
      retry.schedule(name, { continued: true });
    },
    giveUp: (name) => gaveUp.push(name),
  });
  retry.schedule('opencode');
  for (const [index, delay] of MODEL_RETRY_DELAYS_MS.entries()) {
    t.mock.timers.tick(delay - 1);
    assert.equal(retried, index, `not before ${delay} ms`);
    t.mock.timers.tick(1);
    assert.equal(retried, index + 1, `at ${delay} ms`);
  }
  assert.deepEqual(gaveUp, ['opencode']);
  // Nothing waits after giving up.
  t.mock.timers.tick(Math.max(...MODEL_RETRY_DELAYS_MS) * 2);
  assert.equal(retried, MODEL_RETRY_DELAYS_MS.length);
});

test('a write that is not a retry starts over at the first delay', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let retried = 0;
  const retry = createModelRetry({ retry: () => { retried += 1; }, giveUp: () => assert.fail('no retry ran out') });
  retry.schedule('opencode');
  t.mock.timers.tick(MODEL_RETRY_DELAYS_MS[0]!);
  retry.schedule('opencode', { continued: true });
  // A reconnect after a key change: back to the first delay, with one retry waiting, not two.
  retry.schedule('opencode');
  t.mock.timers.tick(MODEL_RETRY_DELAYS_MS[0]!);
  assert.equal(retried, 2);
  t.mock.timers.tick(MODEL_RETRY_DELAYS_MS[1]!);
  assert.equal(retried, 2);
});

test('a disconnect, a write with the list or quit leaves no retry waiting', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retried: string[] = [];
  const retry = createModelRetry({ retry: (name) => retried.push(name), giveUp: () => {} });
  retry.schedule('opencode');
  retry.schedule('pi');
  retry.schedule('zed');
  retry.clear('opencode');
  t.mock.timers.tick(MODEL_RETRY_DELAYS_MS[0]!);
  assert.deepEqual(retried.sort(), ['pi', 'zed']);
  retry.schedule('pi', { continued: true });
  retry.schedule('zed', { continued: true });
  retry.clearAll();
  t.mock.timers.tick(Math.max(...MODEL_RETRY_DELAYS_MS) * 2);
  assert.deepEqual(retried.sort(), ['pi', 'zed']);
});

// The desktop's path for one app, on a real OpenCode config: read the list as
// the key sees it, refuse an explicit connect without it, write, and retry.
const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
const ENTRIES: GatewayModelEntry[] = [
  { id: 'model-a', type: 'text', peers: [{ peerId: 'a'.repeat(40), effectiveReputationScore: 80, inputUsdPerMillion: 0, outputUsdPerMillion: 0 }] },
];

async function withOpencode(fn: (patch: ConfigPatchDef, readModels: () => Promise<Record<string, unknown> | null>) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'antseed-desktop-model-retry-'));
  try {
    const configPath = path.join(dir, 'opencode.json');
    const patch: ConfigPatchDef = { configPath, providerKey: 'antseed', npm: '@ai-sdk/openai-compatible', providerName: 'Antseed', baseURL: 'http://127.0.0.1:{buyerPort}/v1' };
    const readModels = async () => existsSync(configPath)
      ? (JSON.parse(await readFile(configPath, 'utf8')) as { provider: { antseed: { models: Record<string, unknown> } } }).provider.antseed.models
      : null;
    await fn(patch, readModels);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const reader = (fetchEntries: () => Promise<GatewayModelEntry[]>) =>
  (): Promise<AppModels> => appModelsReader({ freshModels: true }, { fetchEntries, log: () => {} })(endpoint);
const failing = reader(async () => { throw new Error('HTTP 502'); });
const working = reader(async () => ENTRIES);

test('connecting while the model list cannot be read fails with why, and writes nothing', async () => {
  await withOpencode(async (patch, readModels) => {
    const models = await failing();
    const error = unloadedModelsError(patch, 'OpenCode', models);
    assert.match(error?.message ?? '', /HTTP 502/);
    assert.match(error?.message ?? '', /OpenCode would have none to use/);
    // The connect stops here: no `models: {}` config for a card that says connected.
    assert.equal(await readModels(), null);
    // Once the list loads, the same connect goes through.
    assert.equal(unloadedModelsError(patch, 'OpenCode', await working()), null);
  });
});

test('a reconnect that leaves an app with no models reads the list again and patches it once the gateway answers', async (t) => {
  await withOpencode(async (patch, readModels) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let retries = 0;
    const retryOnce = async (): Promise<void> => {
      retries += 1;
      const written = writeConfigPatch(patch, patchTarget(endpoint, await working()));
      if (written.savedModelsKept === false) retry.schedule('opencode', { continued: true });
      else retry.clear('opencode');
    };
    let retryWrite: Promise<void> | undefined;
    const retry = createModelRetry({
      retry: () => { retryWrite = retryOnce(); },
      giveUp: () => assert.fail('the list loaded on the first retry'),
    });
    // At launch after quit took the patch off: the list can't be read and nothing is saved.
    const written = writeConfigPatch(patch, patchTarget(endpoint, await failing()));
    assert.equal(written.savedModelsKept, false);
    assert.deepEqual(await readModels(), {});
    retry.schedule('opencode');
    t.mock.timers.tick(MODEL_RETRY_DELAYS_MS[0]!);
    assert.ok(retryWrite);
    await retryWrite;
    assert.deepEqual(Object.keys((await readModels()) ?? {}), ['model-a']);
    // The write had the list: no further retry.
    t.mock.timers.tick(Math.max(...MODEL_RETRY_DELAYS_MS) * 2);
    assert.equal(retries, 1);
  });
});

test('a transient failure keeps the models already saved, with nothing to retry', async () => {
  await withOpencode(async (patch, readModels) => {
    writeConfigPatch(patch, patchTarget(endpoint, await working()));
    const written = writeConfigPatch(patch, patchTarget(endpoint, await failing()));
    assert.equal(written.savedModelsKept, true);
    assert.deepEqual(Object.keys((await readModels()) ?? {}), ['model-a']);
  });
});

test('an app that needs no static list connects without one', async () => {
  const codex: ConfigPatchDef = { format: 'codex', configPath: '/nonexistent/config.toml', providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://127.0.0.1:{buyerPort}/v1' };
  assert.equal(unloadedModelsError(codex, 'Codex', await failing()), null);
  // goose and Hermes find the gateway's models themselves when their config lists none.
  const goose: ConfigPatchDef = { format: 'goose', configPath: '/nonexistent/config.yaml', providerKey: 'openai', baseURL: 'http://127.0.0.1:{buyerPort}' };
  const hermes: ConfigPatchDef = { format: 'hermes', configPath: '/nonexistent/hermes.yaml', providerKey: 'antseed', baseURL: 'http://127.0.0.1:{buyerPort}/v1' };
  assert.equal(unloadedModelsError(goose, 'goose', await failing()), null);
  assert.equal(unloadedModelsError(hermes, 'Hermes', await failing()), null);
});
