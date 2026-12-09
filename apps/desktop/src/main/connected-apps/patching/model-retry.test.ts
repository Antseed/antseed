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

/** Timers the test fires by hand, in the order they were set. */
function fakeTimers() {
  const pending: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
  return {
    setTimer: (run: () => void, ms: number) => {
      const timer = { run, ms, cleared: false };
      pending.push(timer);
      return timer;
    },
    clearTimer: (timer: unknown) => { (timer as { cleared: boolean }).cleared = true; },
    /** Delays of the timers still waiting. */
    waiting: () => pending.filter((timer) => !timer.cleared).map((timer) => timer.ms),
    fireNext: () => {
      const timer = pending.find((candidate) => !candidate.cleared);
      assert.ok(timer, 'a retry is waiting');
      timer.cleared = true;
      timer.run();
    },
  };
}

test('each retry waits longer than the last, and the app shows the error once they run out', () => {
  const timers = fakeTimers();
  const retried: string[] = [];
  const gaveUp: string[] = [];
  const retry = createModelRetry({ retry: (name) => retried.push(name), giveUp: (name) => gaveUp.push(name), ...timers });
  retry.schedule('opencode');
  for (const delay of MODEL_RETRY_DELAYS_MS) {
    assert.deepEqual(timers.waiting(), [delay]);
    timers.fireNext();
    // The retry's write still has no list: it schedules the next one.
    retry.schedule('opencode', { continued: true });
  }
  assert.equal(retried.length, MODEL_RETRY_DELAYS_MS.length);
  assert.deepEqual(gaveUp, ['opencode']);
  assert.deepEqual(timers.waiting(), []);
  assert.equal(retry.pending('opencode'), false);
});

test('a write that is not a retry starts over at the first delay', () => {
  const timers = fakeTimers();
  const retry = createModelRetry({ retry: () => {}, giveUp: () => {}, ...timers });
  retry.schedule('opencode');
  timers.fireNext();
  retry.schedule('opencode', { continued: true });
  assert.deepEqual(timers.waiting(), [MODEL_RETRY_DELAYS_MS[1]]);
  // A reconnect after a key change: back to the first delay, with one retry waiting, not two.
  retry.schedule('opencode');
  assert.deepEqual(timers.waiting(), [MODEL_RETRY_DELAYS_MS[0]]);
});

test('a disconnect, a write with the list or quit leaves no retry waiting', () => {
  const timers = fakeTimers();
  const retried: string[] = [];
  const retry = createModelRetry({ retry: (name) => retried.push(name), giveUp: () => {}, ...timers });
  retry.schedule('opencode');
  retry.schedule('pi');
  retry.schedule('zed');
  retry.clear('opencode');
  assert.equal(retry.pending('opencode'), false);
  assert.equal(retry.pending('pi'), true);
  retry.clearAll();
  assert.deepEqual(timers.waiting(), []);
  assert.deepEqual(retried, []);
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

test('a reconnect that leaves an app with no models reads the list again and patches it once the gateway answers', async () => {
  await withOpencode(async (patch, readModels) => {
    const timers = fakeTimers();
    const retry = createModelRetry({
      retry: () => {
        void (async () => {
          const written = writeConfigPatch(patch, patchTarget(endpoint, await working()));
          if (written.savedModelsKept === false) retry.schedule('opencode', { continued: true });
          else retry.clear('opencode');
        })();
      },
      giveUp: () => assert.fail('the list loaded on the first retry'),
      ...timers,
    });
    // At launch after quit took the patch off: the list can't be read and nothing is saved.
    const written = writeConfigPatch(patch, patchTarget(endpoint, await failing()));
    assert.equal(written.savedModelsKept, false);
    assert.deepEqual(await readModels(), {});
    retry.schedule('opencode');
    timers.fireNext();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(Object.keys((await readModels()) ?? {}), ['model-a']);
    assert.equal(retry.pending('opencode'), false);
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
});
