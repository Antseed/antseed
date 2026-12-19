import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeConfigPatchWithCapabilities, writtenModelCapabilities, type ConfigPatchTarget, type WrittenModels } from '@antseed/connected-apps/config-patch';
import { createConfigChangeLog, runningAppNeedsRestart, type ConfigChangeLog } from './config-changes.js';

const target = (overrides: Partial<ConfigPatchTarget> = {}): ConfigPatchTarget => ({
  origin: 'http://127.0.0.1:10378',
  apiKey: 'key-one',
  models: [{ id: 'model-a', label: 'Model A' }, { id: 'model-b', label: 'Model B' }],
  modelsLoaded: true,
  defaultModel: 'model-a',
  ...overrides,
});

/**
 * What a write of `t` gives an app that lists `modelIds` (the target's by
 * default), has a selection, and states each model's window, reply limit and
 * image input, as OpenCode does.
 */
const listed = (t: ConfigPatchTarget, modelIds = t.models.map((model) => model.id)): Required<WrittenModels> => {
  const byId = new Map([...(t.unlistedModels ?? []), ...t.models].map((model) => [model.id, model]));
  return {
    modelIds,
    defaulted: [],
    capabilities: Object.fromEntries(modelIds.flatMap((id) => {
      const model = byId.get(id);
      return model ? [[id, writtenModelCapabilities(model)]] : [];
    })),
  };
};

function record(log: ConfigChangeLog, name: string, t: ConfigPatchTarget): boolean {
  return log.recordWrite(name, t, listed(t));
}

function clock(start = 1_000) {
  let at = start;
  return { now: () => at, advance: (ms: number) => { at += ms; } };
}

test('a failed Codex rebuild that would add a model keeps the active catalog fingerprint', () => {
  const log = createConfigChangeLog();
  const first = target({ models: [{ id: 'model-a' }] });
  const retained = { 'model-a': { contextWindow: 32_768 } };
  assert.equal(log.recordWrite('codex', first, listed(first), retained), true);
  const expanded = target();
  assert.equal(log.recordWrite('codex', expanded, listed(expanded), retained), false);
  assert.equal(log.recordWrite('codex', expanded, listed(expanded), { ...retained, 'model-b': { contextWindow: 65_536 } }), true);
});

test('a re-apply that writes what the app\'s config already says is not a change', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  assert.equal(record(log, 'codex', target()), true);
  const connectedAt = log.changedAt()['codex'];
  time.advance(5_000);
  // A privacy switch that leaves the app's models as they were, listed in another order.
  assert.equal(record(log, 'codex', target({ models: [{ id: 'model-b', label: 'Model B' }, { id: 'model-a', label: 'Model A' }] })), false);
  assert.equal(log.changedAt()['codex'], connectedAt);
});

test('a new key, gateway or model list is a change, for that app only', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  record(log, 'codex', target());
  record(log, 'opencode', target());
  const opencodeAt = log.changedAt()['opencode'];
  for (const changed of [
    target({ apiKey: 'key-two' }),
    target({ apiKey: 'key-two', origin: 'https://gateway.example.com' }),
    target({ apiKey: 'key-two', origin: 'https://gateway.example.com', models: [{ id: 'model-c', label: 'Model C' }] }),
  ]) {
    time.advance(1_000);
    assert.equal(record(log, 'codex', changed), true);
    assert.equal(log.changedAt()['codex'], time.now());
  }
  assert.equal(log.changedAt()['opencode'], opencodeAt);
});

test('a model list the gateway could not return leaves the app\'s list as it was', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  record(log, 'codex', target());
  time.advance(1_000);
  assert.equal(record(log, 'codex', target({ models: [], modelsLoaded: false, defaultModel: undefined })), false);
  // The connection still counts when the list can't be read.
  assert.equal(record(log, 'codex', target({ models: [], modelsLoaded: false, apiKey: 'key-two' })), true);
  // A gateway that really serves no text models empties the list.
  time.advance(1_000);
  assert.equal(record(log, 'codex', target({ models: [], modelsLoaded: true, apiKey: 'key-two', defaultModel: undefined })), true);
});

test('a model whose window, reply limit or image input changed under the same id is a change, and a running app restarts', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  const small = { id: 'model-a', label: 'Model A', contextWindow: 128_000, maxOutputTokens: 8_192, images: true };
  record(log, 'opencode', target({ models: [small] }));
  time.advance(1_000);
  const managed = { launchedAt: time.now() };
  const running = { running: true };
  for (const changed of [
    { ...small, contextWindow: 32_768 },
    { ...small, contextWindow: 32_768, maxOutputTokens: 4_096 },
    { ...small, contextWindow: 32_768, maxOutputTokens: 4_096, images: false },
  ]) {
    time.advance(1_000);
    assert.equal(record(log, 'opencode', target({ models: [changed] })), true, JSON.stringify(changed));
    assert.equal(runningAppNeedsRestart(running, managed, log.changedAt()['opencode'] ?? null), true);
  }
});

test('a limit left unset and the same default spelled out are one config', () => {
  const log = createConfigChangeLog(clock().now);
  record(log, 'opencode', target({ models: [{ id: 'model-a', label: 'Model A' }] }));
  // The writers fill in 280,000 / 8,192 / image input for a model that announces nothing.
  assert.equal(record(log, 'opencode', target({ models: [{ id: 'model-a', label: 'Model A', contextWindow: 280_000, maxOutputTokens: 8_192, images: true }] })), false);
});

test('a capability of a model the app does not list, or a list that could not be read, changes nothing', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  const unlisted = { id: 'model-c', label: 'Model C', contextWindow: 64_000 };
  const write = (t: ConfigPatchTarget) => log.recordWrite('opencode', t, listed(t, ['model-a', 'model-b']));
  write(target({ unlistedModels: [unlisted] }));
  time.advance(1_000);
  // The app isn't on model-c, so its config doesn't carry it.
  assert.equal(write(target({ unlistedModels: [{ ...unlisted, contextWindow: 16_000 }] })), false);
  // Unread: the app keeps the list written last, so the fingerprint stays too.
  assert.equal(log.recordWrite('opencode', target({ models: [], modelsLoaded: false, defaultModel: undefined }), { modelIds: ['model-a', 'model-b'], defaulted: [], capabilities: {} }), false);
});

test('a capability the app\'s config doesn\'t state changes nothing for it', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  // T3 Code lists model ids only: its write states no window, reply limit or image input.
  const idsOnly = (t: ConfigPatchTarget): WrittenModels => ({ modelIds: t.models.map((model) => model.id), defaulted: [] });
  const small = { id: 'model-a', label: 'Model A', contextWindow: 128_000 };
  log.recordWrite('t3code', target({ models: [small] }), idsOnly(target({ models: [small] })));
  time.advance(1_000);
  const managed = { launchedAt: time.now() };
  time.advance(1_000);
  const changed = target({ models: [{ ...small, contextWindow: 32_768, images: false }] });
  assert.equal(log.recordWrite('t3code', changed, idsOnly(changed)), false);
  assert.equal(runningAppNeedsRestart({ running: true }, managed, log.changedAt()['t3code'] ?? null), false);
  // Droid states the reply limit alone: a new window under the same limit is no change for it.
  const droid = (t: ConfigPatchTarget): WrittenModels => ({
    ...listed(t),
    capabilities: Object.fromEntries(Object.entries(listed(t).capabilities).map(([id, caps]) => [id, { maxOutputTokens: caps.maxOutputTokens }])),
  });
  const roomy = { id: 'model-a', label: 'Model A', contextWindow: 200_000, maxOutputTokens: 8_192 };
  log.recordWrite('droid', target({ models: [roomy] }), droid(target({ models: [roomy] })));
  const wider = target({ models: [{ ...roomy, contextWindow: 400_000 }] });
  assert.equal(log.recordWrite('droid', wider, droid(wider)), false);
});

test('an app connected again after a disconnect has a changed config', () => {
  const log = createConfigChangeLog(clock().now);
  record(log, 'codex', target());
  log.forget('codex');
  assert.equal(log.changedAt()['codex'], undefined);
  assert.equal(record(log, 'codex', target()), true);
});

test('an app the desktop started needs a restart only when its config changed after it started', () => {
  const time = clock();
  const log = createConfigChangeLog(time.now);
  record(log, 'codex', target());
  time.advance(1_000);
  const managed = { launchedAt: time.now() };
  const running = { running: true };
  time.advance(1_000);
  // A privacy switch that rewrites the same config: no "Restart required".
  record(log, 'codex', target());
  assert.equal(runningAppNeedsRestart(running, managed, log.changedAt()['codex'] ?? null), false);
  // A new key does.
  time.advance(1_000);
  record(log, 'codex', target({ apiKey: 'key-two' }));
  assert.equal(runningAppNeedsRestart(running, managed, log.changedAt()['codex'] ?? null), true);
  // An app that isn't running has nothing to restart.
  assert.equal(runningAppNeedsRestart({ running: false }, managed, log.changedAt()['codex'] ?? null), false);
  // One the desktop didn't start may predate the config, as before.
  assert.equal(runningAppNeedsRestart(running, undefined, null), true);
  assert.equal(runningAppNeedsRestart(running, managed, null), false);
});

test('a low-trust seller coming or going changes an app\'s config only when it changes what the app lists', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'antseed-desktop-config-changes-'));
  try {
    const configPath = path.join(dir, 'opencode.json');
    const patch = {
      configPath,
      providerKey: 'antseed',
      npm: '@antseed/tool-provider',
      providerName: 'Antseed',
      baseURL: 'http://127.0.0.1:{buyerPort}/v1',
    };
    const model = (id: string) => ({ id, label: id });
    const write = (log: ConfigChangeLog, t: ConfigPatchTarget) => log.recordWrite('opencode', t, writeConfigPatchWithCapabilities(patch, t, undefined));
    const selectInApp = async (id: string) => {
      const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
      await writeFile(configPath, JSON.stringify({ ...config, model: `antseed/${id}` }), 'utf8');
    };

    // An app on a listed model: low-trust sellers and the default don't reach its config.
    await writeFile(configPath, JSON.stringify({ model: 'antseed/model-a' }), 'utf8');
    const onListed = createConfigChangeLog(clock().now);
    assert.equal(write(onListed, target({ unlistedModels: [model('model-x')] })), true);
    assert.equal(write(onListed, target({ unlistedModels: [model('model-x'), model('model-y')], defaultModel: 'model-b' })), false);
    assert.equal(write(onListed, target({ unlistedModels: [] })), false);

    // An app on an unlisted model lists it: another low-trust model coming or
    // going is no change, its own model going (the app moves to the default) is.
    await selectInApp('model-x');
    const onUnlisted = createConfigChangeLog(clock().now);
    assert.equal(write(onUnlisted, target({ unlistedModels: [model('model-x')] })), true);
    assert.equal(write(onUnlisted, target({ unlistedModels: [model('model-x'), model('model-y')] })), false);
    assert.equal(write(onUnlisted, target({ unlistedModels: [model('model-x')] })), false);
    assert.equal(write(onUnlisted, target({ unlistedModels: [] })), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an app Antseed gave its default model needs no restart when the same target is applied again', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'antseed-desktop-config-changes-'));
  try {
    const configPath = path.join(dir, 'opencode.json');
    const patch = {
      configPath,
      providerKey: 'antseed',
      npm: '@antseed/tool-provider',
      providerName: 'Antseed',
      baseURL: 'http://127.0.0.1:{buyerPort}/v1',
    };
    const time = clock();
    const log = createConfigChangeLog(time.now);
    const write = (t: ConfigPatchTarget) => log.recordWrite('opencode', t, writeConfigPatchWithCapabilities(patch, t, undefined));
    const needsRestart = (managed: { launchedAt: number }) =>
      runningAppNeedsRestart({ running: true }, managed, log.changedAt()['opencode'] ?? null);

    // OpenCode with no model selected: the patch selects the target's default.
    await writeFile(configPath, JSON.stringify({}), 'utf8');
    assert.equal(write(target()), true);
    assert.equal((JSON.parse(await readFile(configPath, 'utf8')) as { model?: string }).model, 'antseed/model-a');
    time.advance(1_000);
    const managed = { launchedAt: time.now() };
    const connectedAt = log.changedAt()['opencode'];

    // The same target again (a privacy switch that leaves the models as they were).
    time.advance(1_000);
    assert.equal(write(target()), false);
    assert.equal(log.changedAt()['opencode'], connectedAt);
    assert.equal(needsRestart(managed), false);

    // The user switching models inside the app isn't Antseed's change.
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
    await writeFile(configPath, JSON.stringify({ ...config, model: 'antseed/model-b' }), 'utf8');
    time.advance(1_000);
    assert.equal(write(target()), false);
    assert.equal(needsRestart(managed), false);

    // A real model-list change is.
    time.advance(1_000);
    assert.equal(write(target({ models: [...target().models, { id: 'model-c', label: 'Model C' }] })), true);
    assert.equal(log.changedAt()['opencode'], time.now());
    assert.equal(needsRestart(managed), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
