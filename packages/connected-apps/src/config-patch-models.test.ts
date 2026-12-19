/**
 * Which models each writer lists and selects across refreshes: a model the
 * user picked inside the app survives while the gateway serves it (even
 * unlisted, or under another of its ids), and a gateway that serves no text
 * models empties the list where one that could not be read keeps it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fakeCodexScript } from './fixtures/fake-codex.test.js';
import { parse, parseDocument } from 'yaml';

import {
  activeCodexCatalogWindows, finishConfigPatch, finishConfigPatchWithCapabilities, removeConfigPatch, writeConfigPatch, writeConfigPatchWithCapabilities,
  type ConfigPatchDef, type ConfigPatchModel, type ConfigPatchTarget, type ModelCapabilities, type WrittenModels,
} from './config-patch.js';

const KEY = 'antseed_test_0123456789';
const A = { id: 'model-a', label: 'Model A' };
const B = { id: 'model-b', label: 'Model B' };
const C = { id: 'model-c', label: 'Model C' };

const target = (models: ConfigPatchModel[], extra: Partial<ConfigPatchTarget> = {}): ConfigPatchTarget => ({
  origin: 'http://localhost:8379', apiKey: KEY, models, modelsLoaded: true, defaultModel: models[0]?.id, ...extra,
});

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'antseed-model-pick-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const readJson = async (file: string): Promise<Record<string, any>> => JSON.parse(await readFile(file, 'utf8'));
const readYaml = async (file: string): Promise<Record<string, any>> => (parse(await readFile(file, 'utf8')) ?? {}) as Record<string, any>;

/** One writer: its patch, and how to read (and, as the user would in the app, change) its list and selection. */
type Writer = {
  name: string;
  patch: (dir: string) => ConfigPatchDef;
  /** Each model and the capabilities the config states, or null if the tool keeps no list. */
  readModels: (dir: string) => Promise<ModelEntry[] | null>;
  /** Every selection the config holds (Crush has two). */
  selected: (dir: string) => Promise<unknown[]>;
  select: (dir: string, id: string) => Promise<void>;
};

type ModelEntry = [string, Partial<ModelCapabilities>];
type OpencodeModel = { attachment: boolean; modalities: { input: string[] }; limit: { context: number; output: number } };
type DroidModel = { model: string; maxOutputTokens: number };
type PiModel = { id: string; contextWindow: number; maxTokens: number };
type CrushModel = { id: string; context_window: number; default_max_tokens: number };
type GooseModel = { name: string; context_limit: number };
type HermesModel = { context_length: number };
type ZedModel = { name: string; max_tokens: number };

async function listedIds(writer: Writer, dir: string): Promise<string[] | undefined> {
  return (await writer.readModels(dir))?.map(([id]) => id);
}

async function editJson(file: string, edit: (config: Record<string, any>) => void): Promise<void> {
  const config = await readJson(file);
  edit(config);
  await writeFile(file, JSON.stringify(config), 'utf8');
}

const WRITERS: Writer[] = [
  {
    name: 'OpenCode',
    patch: (dir) => ({ configPath: path.join(dir, 'opencode.json'), providerKey: 'antseed', npm: '@ai-sdk/openai-compatible', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}/v1' }),
    readModels: async (dir) => {
      const models = (await readJson(path.join(dir, 'opencode.json')))['provider']['antseed']['models'] as Record<string, OpencodeModel>;
      return Object.entries(models).map<ModelEntry>(([id, model]) => {
        assert.equal(model.attachment, model.modalities.input.includes('image'), id);
        return [id, { contextWindow: model.limit.context, maxOutputTokens: model.limit.output, images: model.attachment }];
      });
    },
    selected: async (dir) => [(await readJson(path.join(dir, 'opencode.json')))['model']?.replace(/^antseed\//, '')],
    select: (dir, id) => editJson(path.join(dir, 'opencode.json'), (config) => { config['model'] = `antseed/${id}`; }),
  },
  {
    name: 'Droid',
    patch: (dir) => ({ format: 'droid', configPath: path.join(dir, 'droid.json'), providerKey: 'antseed', providerName: 'Antseed Auto', baseURL: 'http://localhost:{buyerPort}/v1', originator: 'droid' }),
    readModels: async (dir) => {
      const models = ((await readJson(path.join(dir, 'droid.json')))['customModels'] ?? []) as DroidModel[];
      return models.map<ModelEntry>((entry) => [entry.model, { maxOutputTokens: entry.maxOutputTokens }]);
    },
    selected: async (dir) => {
      const config = await readJson(path.join(dir, 'droid.json'));
      const id = config['sessionDefaultSettings']?.['model'];
      return [(config['customModels'] ?? []).find((entry: { id: string }) => entry.id === id)?.model ?? id];
    },
    select: (dir, id) => editJson(path.join(dir, 'droid.json'), (config) => {
      // Droid selects an entry; the one for this model, however its id is written.
      config['sessionDefaultSettings']['model'] = config['customModels'].find((entry: { model: string }) => entry.model.toLowerCase() === id.toLowerCase()).id;
    }),
  },
  {
    name: 'pi',
    patch: (dir) => ({ format: 'pi', configPath: path.join(dir, 'models.json'), settingsPath: path.join(dir, 'settings.json'), providerKey: 'antseed', baseURL: 'http://localhost:{buyerPort}/v1', api: 'openai-completions' }),
    readModels: async (dir) => {
      const models = (await readJson(path.join(dir, 'models.json')))['providers']['antseed']['models'] as PiModel[];
      return models.map<ModelEntry>((model) => [model.id, { contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens }]);
    },
    selected: async (dir) => [(await readJson(path.join(dir, 'settings.json')))['defaultModel']],
    select: (dir, id) => editJson(path.join(dir, 'settings.json'), (settings) => { settings['defaultModel'] = id; }),
  },
  {
    name: 'Crush',
    patch: (dir) => ({ format: 'crush', configPath: path.join(dir, 'crush.json'), providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}/v1' }),
    readModels: async (dir) => {
      const models = (await readJson(path.join(dir, 'crush.json')))['providers']['antseed']['models'] as CrushModel[];
      return models.map<ModelEntry>((model) => [model.id, { contextWindow: model.context_window, maxOutputTokens: model.default_max_tokens }]);
    },
    selected: async (dir) => {
      const models = (await readJson(path.join(dir, 'crush.json')))['models'];
      return [models['large']['model'], models['small']['model']];
    },
    select: (dir, id) => editJson(path.join(dir, 'crush.json'), (config) => {
      config['models']['large']['model'] = id;
      config['models']['small']['model'] = id;
    }),
  },
  {
    name: 'goose',
    patch: (dir) => ({ format: 'goose', configPath: path.join(dir, 'config.yaml'), providerKey: 'openai', baseURL: 'http://localhost:{buyerPort}' }),
    readModels: async (dir) => {
      const models = (await readJson(path.join(dir, 'custom_providers', 'custom_antseed.json')))['models'] as GooseModel[];
      return models.map<ModelEntry>((model) => [model.name, { contextWindow: model.context_limit }]);
    },
    selected: async (dir) => [(await readYaml(path.join(dir, 'config.yaml')))['GOOSE_MODEL']],
    select: async (dir, id) => {
      const file = path.join(dir, 'config.yaml');
      await writeFile(file, (await readFile(file, 'utf8')).replace(/^GOOSE_MODEL:.*$/m, `GOOSE_MODEL: "${id}"`), 'utf8');
    },
  },
  {
    name: 'Hermes',
    patch: (dir) => ({ format: 'hermes', configPath: path.join(dir, 'hermes.yaml'), providerKey: 'antseed', baseURL: 'http://localhost:{buyerPort}/v1' }),
    readModels: async (dir) => {
      const models = (await readYaml(path.join(dir, 'hermes.yaml')))['providers']['antseed']['models'] as Record<string, HermesModel>;
      return Object.entries(models).map<ModelEntry>(([id, model]) => [id, { contextWindow: model.context_length }]);
    },
    selected: async (dir) => {
      const config = await readYaml(path.join(dir, 'hermes.yaml'));
      return [config['model']['default'], config['providers']['antseed']['default_model']];
    },
    select: async (dir, id) => {
      const file = path.join(dir, 'hermes.yaml');
      const document = parseDocument(await readFile(file, 'utf8'));
      document.setIn(['model', 'default'], id);
      await writeFile(file, document.toString(), 'utf8');
    },
  },
  {
    name: 'Zed',
    patch: (dir) => ({ format: 'zed', configPath: path.join(dir, 'zed.json'), providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}/v1' }),
    readModels: async (dir) => {
      const models = (await readJson(path.join(dir, 'zed.json')))['language_models']['openai_compatible']['Antseed']['available_models'] as ZedModel[];
      return models.map<ModelEntry>((model) => [model.name, { contextWindow: model.max_tokens }]);
    },
    selected: async (dir) => [(await readJson(path.join(dir, 'zed.json')))['agent']['default_model']['model']],
    select: (dir, id) => editJson(path.join(dir, 'zed.json'), (config) => { config['agent']['default_model']['model'] = id; }),
  },
  {
    name: 'Claude Code',
    patch: (dir) => ({ format: 'claude-code', configPath: path.join(dir, 'claude.json'), providerKey: 'antseed', baseURL: 'http://localhost:{buyerPort}' }),
    readModels: async () => null,
    selected: async (dir) => [(await readJson(path.join(dir, 'claude.json')))['model']],
    select: (dir, id) => editJson(path.join(dir, 'claude.json'), (config) => { config['model'] = id; }),
  },
  {
    name: 'Codex',
    patch: (dir) => ({ format: 'codex', configPath: path.join(dir, 'config.toml'), providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}/v1' }),
    readModels: async () => null,
    selected: async (dir) => [/^model = "(.*)"$/m.exec(await readFile(path.join(dir, 'config.toml'), 'utf8'))?.[1]],
    select: async (dir, id) => {
      const file = path.join(dir, 'config.toml');
      await writeFile(file, (await readFile(file, 'utf8')).replace(/^model = ".*"$/m, `model = "${id}"`), 'utf8');
    },
  },
];

for (const writer of WRITERS) {
  test(`${writer.name}: a model the user picked stays while the gateway serves it unlisted, and goes once it doesn't`, async () => {
    await withDir(async (dir) => {
      const patch = writer.patch(dir);
      writeConfigPatch(patch, target([A, B, C]));
      await writer.select(dir, C.id);
      // A privacy switch: only low-trust sellers serve C now, so the list leaves it out.
      writeConfigPatch(patch, target([A, B], { unlistedModels: [C] }));
      for (const selected of await writer.selected(dir)) assert.equal(selected, C.id);
      const listed = await listedIds(writer, dir);
      if (listed) assert.deepEqual(listed, [A.id, B.id, C.id]);
      // A refresh with C still unlisted lists it once.
      writeConfigPatch(patch, target([A, B], { unlistedModels: [C] }));
      if (listed) assert.deepEqual(await listedIds(writer, dir), [A.id, B.id, C.id]);
      // Gone from the gateway: replaced by the default, and no longer listed.
      writeConfigPatch(patch, target([A, B], { defaultModel: B.id }));
      for (const selected of await writer.selected(dir)) assert.equal(selected, B.id);
      if (listed) assert.deepEqual(await listedIds(writer, dir), [A.id, B.id]);
      // A model the target doesn't serve at all is never added.
      await writer.select(dir, A.id);
      writeConfigPatch(patch, target([A, B], { unlistedModels: [C] }));
      if (listed) assert.deepEqual(await listedIds(writer, dir), [A.id, B.id]);
      removeConfigPatch(patch);
    });
  });

  test(`${writer.name}: a model the gateway now lists under another of its ids stays selected`, async () => {
    await withDir(async (dir) => {
      const patch = writer.patch(dir);
      // The same model by the buyer's canonical rule, listed by a different id each read.
      const short = { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' };
      const long = { id: 'z-ai/glm-5.3-flash', label: 'GLM 5.3 Flash' };
      const titled = { id: 'GLM-5.3-Flash', label: 'GLM 5.3 Flash' };
      writeConfigPatch(patch, target([A, short]));
      await writer.select(dir, short.id);
      writeConfigPatch(patch, target([A, long]));
      for (const selected of await writer.selected(dir)) assert.equal(selected, long.id);
      writeConfigPatch(patch, target([A, titled]));
      for (const selected of await writer.selected(dir)) assert.equal(selected, titled.id);
      writeConfigPatch(patch, target([A, short]));
      for (const selected of await writer.selected(dir)) assert.equal(selected, short.id);
      removeConfigPatch(patch);
    });
  });

  test(`${writer.name}: an exact id beats a canonical match, and a dated variant is another model`, async () => {
    await withDir(async (dir) => {
      const patch = writer.patch(dir);
      const short = { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' };
      const long = { id: 'z-ai/glm-5.3-flash', label: 'GLM 5.3 Flash' };
      writeConfigPatch(patch, target([A, short]));
      await writer.select(dir, short.id);
      // Both ids listed: the selection stays on the one it names.
      writeConfigPatch(patch, target([A, long, short]));
      for (const selected of await writer.selected(dir)) assert.equal(selected, short.id);
      // `deepseek-v4-1-flash-1017` is not `deepseek-v4.1-flash`: the selection falls back to the default.
      const dated = { id: 'deepseek-v4-1-flash-1017', label: 'DeepSeek V4.1 Flash 1017' };
      const plain = { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' };
      writeConfigPatch(patch, target([A, dated]));
      await writer.select(dir, dated.id);
      writeConfigPatch(patch, target([A, plain]));
      for (const selected of await writer.selected(dir)) assert.equal(selected, A.id);
      removeConfigPatch(patch);
    });
  });
}

for (const writer of WRITERS) {
  test(`${writer.name}: a write reports the models the config got, not the target's`, async () => {
    await withDir(async (dir) => {
      const patch = writer.patch(dir);
      // The models and the default; the capabilities have their own test.
      const writeModels = (t: ConfigPatchTarget) => {
        const { modelIds, defaulted } = writeConfigPatch(patch, t);
        return { modelIds, defaulted };
      };
      // A first write selects the default: the tool had none.
      assert.deepEqual(writeModels(target([A, B], { unlistedModels: [C] })), { modelIds: [A.id, B.id], defaulted: [A.id] });
      // On a listed model: unlisted ones and the default don't reach the config.
      await writer.select(dir, B.id);
      assert.deepEqual(writeModels(target([A, B], { unlistedModels: [C], defaultModel: A.id })), { modelIds: [A.id, B.id], defaulted: [] });
      // On an unlisted model: it is listed, and only it.
      writeConfigPatch(patch, target([A, B, C]));
      await writer.select(dir, C.id);
      const extra = { id: 'model-d', label: 'Model D' };
      assert.deepEqual(writeModels(target([A, B], { unlistedModels: [C, extra] })), { modelIds: [A.id, B.id, C.id], defaulted: [] });
      removeConfigPatch(patch);
    });
  });
}

const LISTING_WRITERS = WRITERS.filter((writer) => !['Claude Code', 'Codex'].includes(writer.name));

for (const writer of LISTING_WRITERS) {
  test(`${writer.name}: a gateway serving no text models empties the list; one that could not be read keeps it`, async () => {
    await withDir(async (dir) => {
      const patch = writer.patch(dir);
      writeConfigPatch(patch, target([A, B]));
      writeConfigPatch(patch, { ...target([]), modelsLoaded: false });
      assert.deepEqual(await listedIds(writer, dir), [A.id, B.id]);
      // Without the flag, an empty list still reads as one that didn't load.
      writeConfigPatch(patch, { origin: 'http://localhost:8379', apiKey: KEY, models: [] });
      assert.deepEqual(await listedIds(writer, dir), [A.id, B.id]);
      writeConfigPatch(patch, target([]));
      assert.deepEqual(await listedIds(writer, dir), []);
      // The models come back.
      writeConfigPatch(patch, target([A]));
      assert.deepEqual(await listedIds(writer, dir), [A.id]);
      removeConfigPatch(patch);
    });
  });
}

test('T3 Code: a gateway serving no text models empties the list; one that could not be read keeps it', async () => {
  await withDir(async (dir) => {
    const configPath = path.join(dir, 'settings.json');
    const patch: ConfigPatchDef = { format: 't3code', configPath, providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}' };
    const listed = async () => (await readJson(configPath))['providerInstances']['antseed']['config']['customModels'];
    writeConfigPatch(patch, target([A, B]));
    writeConfigPatch(patch, { ...target([]), modelsLoaded: false });
    assert.deepEqual(await listed(), [A.id, B.id]);
    writeConfigPatch(patch, target([]));
    assert.deepEqual(await listed(), []);
  });
});

test('Hermes and goose: a gateway serving no text models keeps discovery off in Hermes, and leaves goose without dynamic_models', async () => {
  await withDir(async (dir) => {
    const hermesPath = path.join(dir, 'hermes.yaml');
    const hermes: ConfigPatchDef = { format: 'hermes', configPath: hermesPath, providerKey: 'antseed', baseURL: 'http://localhost:{buyerPort}/v1' };
    writeConfigPatch(hermes, target([A]));
    writeConfigPatch(hermes, target([]));
    const provider = (await readYaml(hermesPath))['providers']['antseed'];
    // Discovery would list the gateway's image and video models as chat models.
    assert.equal(provider['discover_models'], false);
    assert.equal(provider['default_model'], undefined);

    const goosePath = path.join(dir, 'goose', 'config.yaml');
    const goose: ConfigPatchDef = { format: 'goose', configPath: goosePath, providerKey: 'openai', baseURL: 'http://localhost:{buyerPort}' };
    writeConfigPatch(goose, target([A]));
    writeConfigPatch(goose, target([]));
    const custom = await readJson(path.join(dir, 'goose', 'custom_providers', 'custom_antseed.json'));
    assert.deepEqual(custom['models'], []);
    // Goose refuses dynamic_models: false without models.
    assert.equal('dynamic_models' in custom, false);
  });
});

test('Droid: a gateway serving no text models removes our entries and gives the user their own default back', async () => {
  await withDir(async (dir) => {
    const configPath = path.join(dir, 'droid.json');
    const patch: ConfigPatchDef = { format: 'droid', configPath, providerKey: 'antseed', providerName: 'Antseed Auto', baseURL: 'http://localhost:{buyerPort}/v1', originator: 'droid' };
    const mine = { model: 'mine', id: 'custom:mine', baseUrl: 'https://mine.example' };
    const original = { customModels: [mine], sessionDefaultSettings: { model: 'custom:mine', reasoningEffort: 'high' } };
    await writeFile(configPath, JSON.stringify(original), 'utf8');
    writeConfigPatch(patch, target([A, B]));
    writeConfigPatch(patch, target([]));
    assert.deepEqual(await readJson(configPath), original);
    // The models come back, and disconnect still restores the original.
    writeConfigPatch(patch, target([A]));
    assert.equal((await readJson(configPath))['customModels'].length, 2);
    assert.equal(removeConfigPatch(patch), true);
    assert.deepEqual(await readJson(configPath), original);
  });
});

type CodexHarness = {
  configPath: string;
  catalogPath: string;
  patch: ConfigPatchDef;
  /** A patch as the desktop runs it: the config write, then the catalog. Returns what each reported. */
  apply: (t: ConfigPatchTarget) => Promise<{ written: WrittenModels; catalog: WrittenModels['capabilities'] | undefined }>;
  /** From now on Codex accepts (true) or rejects the catalogs it is asked to check. */
  acceptCatalogs: (accept: boolean) => Promise<void>;
  failBuild: () => Promise<void>;
  /** The top-level `model_context_window` as written, or undefined when the config has none. */
  contextWindow: () => Promise<string | undefined>;
  /** Each catalog model's window by slug. */
  catalogWindows: () => Promise<Record<string, number>>;
};

/**
 * A Codex install for one test: a stub `codex` on PATH that answers the
 * catalog's bundled-model query (`validate: false` makes it reject the
 * catalog), and the config's paths.
 */
async function withCodexPatch(fn: (codex: CodexHarness) => Promise<void>, { validate = true }: { validate?: boolean } = {}): Promise<void> {
  await withDir(async (dir) => {
    const bin = path.join(dir, 'bin');
    await mkdir(bin);
    const verdict = path.join(dir, 'validate-exit');
    const acceptCatalogs = (accept: boolean) => writeFile(verdict, accept ? '0' : '1', 'utf8');
    await acceptCatalogs(validate);
    await writeFile(path.join(bin, 'codex'), fakeCodexScript(`exit $(cat '${verdict}')`), { mode: 0o755 });
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${bin}${path.delimiter}${originalPath}`;
    try {
      const configPath = path.join(dir, 'config.toml');
      const catalogPath = path.join(dir, 'antseed-models.json');
      const patch: ConfigPatchDef = { format: 'codex', configPath, providerKey: 'antseed', providerName: 'Antseed', baseURL: 'http://localhost:{buyerPort}/v1' };
      await fn({
        configPath,
        catalogPath,
        patch,
        apply: async (t) => {
          const written = writeConfigPatchWithCapabilities(patch, t);
          return { written, catalog: await finishConfigPatchWithCapabilities(patch, t) };
        },
        acceptCatalogs,
        failBuild: () => writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n'),
        contextWindow: async () => /^model_context_window = (\S+)(?: #.*)?$/m.exec(await readFile(configPath, 'utf8'))?.[1],
        catalogWindows: async () => Object.fromEntries((await readJson(catalogPath))['models']
          .map((model: { slug: string; context_window: number }) => [model.slug, model.context_window])),
      });
    } finally {
      process.env['PATH'] = originalPath;
    }
  });
}

test('Codex: the catalog lists a model the user is on that the gateway serves unlisted, and goes with the text models', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, catalogPath, patch, apply }) => {
    await apply(target([A, B, C]));
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace(/^model = ".*"$/m, `model = "${C.id}"`), 'utf8');
    await apply(target([A, B], { unlistedModels: [C] }));
    const slugs = async () => (await readJson(catalogPath))['models'].map((model: { slug: string }) => model.slug);
    assert.deepEqual(await slugs(), [A.id, B.id, C.id]);

    // Unread: the catalog stays as it was.
    await apply({ ...target([]), modelsLoaded: false });
    assert.deepEqual(await slugs(), [A.id, B.id, C.id]);
    // No text models at all: no catalog naming models the gateway doesn't serve.
    await apply(target([]));
    assert.equal(existsSync(catalogPath), false);
    assert.ok(!(await readFile(configPath, 'utf8')).includes('model_catalog_json'));
    removeConfigPatch(patch);
  });
});

// What the gateway reports per model reaches each app's config: a small
// text-only model must not be listed with the default window or image input.
const SMALL: ConfigPatchModel = { id: 'small-7b', label: 'Small 7B', contextWindow: 32_768, maxOutputTokens: 4_096, images: false };
const ROOMY: ConfigPatchModel = { id: 'roomy', label: 'Roomy', contextWindow: 200_000, maxOutputTokens: 64_000, images: true };
// A reply limit as large as the window leaves the prompt no room: half the window.
const TIGHT: ConfigPatchModel = { id: 'tight', label: 'Tight', contextWindow: 8_192, maxOutputTokens: 8_192, images: false };
// A caller that reports no capabilities gets what every model got before.
const PLAIN: ConfigPatchModel = { id: 'plain', label: 'Plain' };

const EXPECTED_CAPS: Record<string, ModelCapabilities> = {
  [SMALL.id]: { contextWindow: 32_768, maxOutputTokens: 4_096, images: false },
  [ROOMY.id]: { contextWindow: 200_000, maxOutputTokens: 64_000, images: true },
  [TIGHT.id]: { contextWindow: 8_192, maxOutputTokens: 4_096, images: false },
  [PLAIN.id]: { contextWindow: 280_000, maxOutputTokens: 8_192, images: true },
};

for (const writer of WRITERS) {
  test(`${writer.name}: the write reports exactly the capabilities in the config`, async () => {
    await withDir(async (dir) => {
      if (writer.name === 'pi') await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ lastChangelogVersion: '0.86.0' }));
      const { capabilities } = writeConfigPatchWithCapabilities(writer.patch(dir), target([SMALL, ROOMY, TIGHT, PLAIN]));
      const models = await writer.readModels(dir);
      assert.deepEqual(capabilities, Object.fromEntries(models ?? []));
      if (!models) return;
      const caps = Object.fromEntries(models);
      for (const [id, expected] of Object.entries(EXPECTED_CAPS)) {
        const written = caps[id];
        assert.ok(written, `${writer.name} lists ${id}`);
        for (const field of Object.keys(written) as Array<keyof ModelCapabilities>) {
          assert.equal(written[field], expected[field], `${writer.name} ${id} ${field}`);
        }
      }
    });
  });
}

test('Codex: existing callers can omit capabilities and still await a void finish', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ patch, contextWindow }) => {
    const t = target([SMALL]);
    const expected: WrittenModels = { modelIds: [SMALL.id], defaulted: [SMALL.id] };
    assert.deepEqual(writeConfigPatch(patch, t), expected);
    const finish = (): Promise<void> => finishConfigPatch(patch, t);
    assert.equal(await finish(), undefined);
    assert.equal(await contextWindow(), undefined);
  });
});

test('Codex: a failed rebuild reports the windows still in use, even if the gateway limits changed', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ apply, failBuild, contextWindow, catalogWindows, patch }) => {
    const t = target([SMALL, ROOMY]);
    const first = await apply(t);
    assert.ok(first.catalog);
    await failBuild();
    assert.deepEqual((await apply(t)).catalog, first.catalog);
    const changed = target([{ ...SMALL, contextWindow: 65_536 }, ROOMY, TIGHT]);
    assert.deepEqual((await apply(changed)).catalog, first.catalog);
    assert.equal((await catalogWindows())[SMALL.id], 32_768);
    assert.equal(await contextWindow(), undefined);
    removeConfigPatch(patch);
  });
});

test('Codex: a previous fallback goes when the catalog lands, a matching user value stays', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, patch, apply, contextWindow, acceptCatalogs, failBuild }) => {
    await apply(target([SMALL]));
    assert.equal(await contextWindow(), '280000');
    await acceptCatalogs(true);
    await apply(target([SMALL]));
    assert.equal(await contextWindow(), undefined);
    await writeFile(configPath, 'model_context_window = 280000\n' + await readFile(configPath, 'utf8'));
    assert.equal((await apply(target([SMALL]))).catalog, undefined);
    assert.equal(await contextWindow(), '280000');
    await failBuild();
    assert.deepEqual((await apply(target([SMALL, ROOMY]))).catalog, { [SMALL.id]: {} });
    await apply(target([], { modelsLoaded: false }));
    assert.equal(await contextWindow(), '280000');
    removeConfigPatch(patch);
  }, { validate: false });
});

test('Codex: startup preserves an ambiguous legacy window and reports how to opt into catalog windows', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, patch, apply, contextWindow, catalogWindows }) => {
    // Start with a validated catalog and the bare override and selection record older releases left behind.
    const t = target([SMALL]);
    await apply(t);
    await writeFile(configPath, 'model_context_window = 280000\n' + await readFile(configPath, 'utf8'));
    await writeFile(`${configPath}.antseed.selection.json`, JSON.stringify({ model_context_window: '128_000' }));
    const notices: string[] = [];
    const refresh = async (next: ConfigPatchTarget) => {
      writeConfigPatchWithCapabilities(patch, next);
      return finishConfigPatchWithCapabilities(patch, next, { onNotice: (message) => notices.push(message) });
    };
    assert.equal(await refresh(t), undefined);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /model_context_window.*remove.*keep/i);
    assert.equal(await refresh(target([], { modelsLoaded: false })), undefined);
    assert.equal(await contextWindow(), '280000');
    const config = await readFile(configPath, 'utf8');
    notices.length = 0;
    await writeFile(configPath, config.replace('280000', '280000 # keep my window'));
    assert.equal(await refresh(t), undefined);
    assert.equal(await contextWindow(), '280000');
    await writeFile(configPath, config.replace('model_context_window = 280000\n', ''));
    assert.equal((await refresh(t))?.[SMALL.id]?.contextWindow, 32_768);
    assert.deepEqual(notices, []);
    assert.equal(await contextWindow(), undefined);
    assert.equal((await catalogWindows())[SMALL.id], 32_768);
    removeConfigPatch(patch);
    assert.equal(await contextWindow(), '128_000');
  });
});

test('Codex: a failed ownership write still reports the restored catalog', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withCodexPatch(async ({ configPath, patch, apply, catalogWindows }) => {
    const first = await apply(target([SMALL]));
    const record = `${configPath}.antseed.catalog.json`;
    await chmod(record, 0o400);
    try {
      await assert.rejects(apply(target([{ ...SMALL, contextWindow: 65_536 }, ROOMY])), /EACCES|permission/i);
      assert.equal((await catalogWindows())[SMALL.id], 32_768);
      assert.ok(patch.format === 'codex');
      assert.deepEqual(activeCodexCatalogWindows(patch), first.catalog);
    } finally {
      await chmod(record, 0o600);
      removeConfigPatch(patch);
    }
  });
});

test('pi: old and unverified installs only get models usable with the shared reserve', async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    for (const version of [undefined, '0.85.0', '0.86.0-rc.1']) {
      const original = { lastChangelogVersion: version, compaction: { reserveTokens: 16_384 } };
      await writeFile(patch.settingsPath, JSON.stringify(original));
      assert.throws(() => writeConfigPatch(patch, target([TIGHT])), /Pi 0\.86/);
      const written = writeConfigPatch(patch, target([TIGHT, SMALL], { defaultModel: TIGHT.id }));
      assert.deepEqual(written.modelIds, [SMALL.id]);
      const settings = await readJson(patch.settingsPath);
      assert.equal(settings['defaultModel'], SMALL.id);
      assert.equal(settings['compaction'].reserveTokens, 16_384);
      assert.deepEqual((await readJson(patch.configPath))['providers']['antseed'].models.map((m: PiModel) => m.id), [SMALL.id]);
      removeConfigPatch(patch);
    }
  });
});

test('pi: a legacy install with a small custom reserve can keep a tight model', async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    const original = { lastChangelogVersion: '0.85.0', compaction: { reserveTokens: 2_048 } };
    await writeFile(patch.settingsPath, JSON.stringify(original));
    assert.deepEqual(writeConfigPatch(patch, target([TIGHT])).modelIds, [TIGHT.id]);
    assert.deepEqual((await readJson(patch.settingsPath))['compaction'], original.compaction);
    removeConfigPatch(patch);
    assert.deepEqual(await readJson(patch.settingsPath), original);
  });
});

test('pi: a failed settings refresh keeps the previous budgets restorable', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    const original = { lastChangelogVersion: '0.86.0', compaction: { modelOverrides: { 'antseed/tight': { reserveTokens: 9000 } } } };
    await writeFile(patch.settingsPath, JSON.stringify(original));
    writeConfigPatch(patch, target([TIGHT]));
    const models = await readFile(patch.configPath, 'utf8');
    const settings = await readFile(patch.settingsPath, 'utf8');
    await chmod(patch.settingsPath, 0o400);
    try {
      for (const model of [PLAIN, SMALL]) {
        assert.throws(() => writeConfigPatch(patch, target([model])), /EACCES|permission/i);
        assert.equal(await readFile(patch.configPath, 'utf8'), models);
        assert.equal(await readFile(patch.settingsPath, 'utf8'), settings);
      }
    } finally {
      await chmod(patch.settingsPath, 0o600);
    }
    removeConfigPatch(patch);
    assert.deepEqual(await readJson(patch.settingsPath), original);
  });
});

test('pi: a denied first settings write leaves no new catalog or selection record', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    await writeFile(patch.settingsPath, JSON.stringify({ lastChangelogVersion: '0.86.0' }), { mode: 0o400 });
    try {
      assert.throws(() => writeConfigPatch(patch, target([TIGHT])), /EACCES|permission/i);
      assert.equal(existsSync(patch.configPath), false);
      assert.equal(existsSync(`${patch.settingsPath}.antseed.selection.json`), false);
    } finally {
      await chmod(patch.settingsPath, 0o600);
    }
  });
});

test('pi: a failed window reduction leaves the live model and its reserve in sync', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    await writeFile(patch.settingsPath, JSON.stringify({ lastChangelogVersion: '0.86.0' }));
    const large = { ...ROOMY, maxOutputTokens: 32_000 };
    const smaller = { ...large, contextWindow: 32_000 };
    writeConfigPatch(patch, target([large]));
    await chmod(patch.settingsPath, 0o400);
    try {
      assert.throws(() => writeConfigPatch(patch, target([smaller])), /EACCES|permission/i);
      const models = (await readJson(patch.configPath))['providers'].antseed.models;
      const overrides = (await readJson(patch.settingsPath))['compaction'].modelOverrides;
      assert.equal(models[0].contextWindow, 200_000);
      assert.equal(overrides['antseed/roomy'].reserveTokens, 32_000);
    } finally {
      await chmod(patch.settingsPath, 0o600);
    }
    writeConfigPatch(patch, target([smaller]));
    assert.equal((await readJson(patch.configPath))['providers'].antseed.models[0].contextWindow, 32_000);
    removeConfigPatch(patch);
    assert.deepEqual(await readJson(patch.settingsPath), { lastChangelogVersion: '0.86.0' });
  });
});

test('pi: disconnect restores a changed provider without resurrecting a cleared default model', async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    await writeFile(patch.settingsPath, JSON.stringify({ lastChangelogVersion: '0.86.0', defaultProvider: 'first', defaultModel: 'old' }));
    writeConfigPatch(patch, target([TIGHT]));
    await editJson(patch.settingsPath, (settings) => {
      settings['defaultProvider'] = 'second';
      delete settings['defaultModel'];
    });
    writeConfigPatch(patch, target([TIGHT]));
    removeConfigPatch(patch);
    assert.deepEqual(await readJson(patch.settingsPath), { lastChangelogVersion: '0.86.0', defaultProvider: 'second' });
  });
});

test('pi: switching models uses the active window without changing other providers', async () => {
  await withDir(async (dir) => {
    const writer = WRITERS.find((item) => item.name === 'pi')!;
    const patch = writer.patch(dir);
    const file = path.join(dir, 'settings.json');
    const original = { lastChangelogVersion: '0.86.0', compaction: { reserveTokens: 16_384, modelOverrides: { 'other/tight': { reserveTokens: 512 } } } };
    await writeFile(file, JSON.stringify(original));
    writeConfigPatch(patch, target([ROOMY, TIGHT]));
    // Pi resolves each field by provider/model, then the ordinary setting, then its default.
    const threshold = async () => {
      const { defaultProvider, defaultModel, compaction } = await readJson(file);
      const entry = compaction.modelOverrides?.[`${defaultProvider}/${defaultModel}`];
      const window = (await writer.readModels(dir))!.find(([id]) => id === defaultModel)![1].contextWindow!;
      return window - (entry?.reserveTokens ?? compaction.reserveTokens ?? 16_384);
    };
    assert.equal(await threshold(), 136_000);
    await writer.select(dir, TIGHT.id);
    assert.equal(await threshold(), 4_096);
    const { compaction } = await readJson(file);
    assert.equal(compaction.modelOverrides['antseed/tight'].keepRecentTokens, 2_048);
    assert.equal(compaction.modelOverrides['other/tight'].reserveTokens, 512);
    assert.equal(compaction.reserveTokens, 16_384);
    writeConfigPatch(patch, target([], { modelsLoaded: false }));
    assert.equal(await threshold(), 4_096);
    removeConfigPatch(patch);
    assert.deepEqual(await readJson(file), original);
  });
});

test('pi: refresh restores old budgets and disconnect keeps edits and the other provider', async () => {
  await withDir(async (dir) => {
    const patch = WRITERS.find((item) => item.name === 'pi')!.patch(dir);
    assert.ok(patch.format === 'pi');
    const gooey = { ...patch, providerKey: 'antseed-gooeypi' };
    const file = path.join(dir, 'settings.json');
    const key = 'antseed/team/tight';
    const model = { ...TIGHT, id: 'team/tight' };
    const prior = { reserveTokens: 12_000, keepRecentTokens: 6_000 };
    await writeFile(file, JSON.stringify({ lastChangelogVersion: '0.86.1', compaction: { modelOverrides: { [key]: prior } } }));
    const overrides = async () => (await readJson(file))['compaction'].modelOverrides;
    writeConfigPatch(patch, target([model]));
    assert.deepEqual((await overrides())[key], { reserveTokens: 4_096, keepRecentTokens: 2_048 });
    writeConfigPatch(patch, target([PLAIN]));
    assert.deepEqual((await overrides())[key], prior);
    writeConfigPatch(patch, target([model]));
    writeConfigPatch(gooey, target([TIGHT]));
    await editJson(file, (settings) => { settings['compaction'].modelOverrides[key].keepRecentTokens = 800; });
    removeConfigPatch(patch);
    assert.deepEqual((await overrides())[key], { ...prior, keepRecentTokens: 800 });
    assert.equal((await overrides())['antseed-gooeypi/tight'].reserveTokens, 4_096);
    removeConfigPatch(gooey);
    assert.deepEqual(await overrides(), { [key]: { ...prior, keepRecentTokens: 800 } });
  });
});

test('Codex: with the catalog in use each model gets its own window, and no top-level window overrides it', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, patch, apply, contextWindow, catalogWindows }) => {
    const { written, catalog } = await apply(target([SMALL, ROOMY, PLAIN]));
    assert.deepEqual(await catalogWindows(), { [SMALL.id]: 32_768, [ROOMY.id]: 200_000, [PLAIN.id]: 280_000 });
    // The config itself states no window; the catalog that landed states each model's.
    assert.deepEqual(written.capabilities, {});
    assert.deepEqual(catalog, { [SMALL.id]: { contextWindow: 32_768 }, [ROOMY.id]: { contextWindow: 200_000 }, [PLAIN.id]: { contextWindow: 280_000 } });
    // Codex applies a top-level window to whatever model the session is on,
    // over the catalog's: with none, a switch to SMALL gets 32,768 and back to ROOMY 200,000.
    assert.equal(await contextWindow(), undefined);
    // The user moves to another model inside Codex: the next refresh adds no window back.
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace(/^model = ".*"$/m, `model = "${SMALL.id}"`), 'utf8');
    await apply(target([SMALL, ROOMY, PLAIN]));
    assert.equal(await contextWindow(), undefined);
    // Nor does a refresh that couldn't read the list: the catalog stays, so no fallback.
    await apply({ ...target([]), modelsLoaded: false });
    assert.equal(await contextWindow(), undefined);
    assert.deepEqual(await catalogWindows(), { [SMALL.id]: 32_768, [ROOMY.id]: 200_000, [PLAIN.id]: 280_000 });
    // No text models: the catalog goes, and the fallback comes back.
    await apply(target([]));
    assert.equal(await contextWindow(), '280000');
    removeConfigPatch(patch);
  });
});

test('Codex: a window the user had is theirs again on disconnect, and one they set while connected stays', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, patch, apply, contextWindow }) => {
    await writeFile(configPath, 'model = "gpt-5"\nmodel_context_window = 128_000\n', 'utf8');
    await apply(target([SMALL, ROOMY]));
    assert.equal(await contextWindow(), undefined);
    removeConfigPatch(patch);
    assert.equal(await contextWindow(), '128_000');

    // A window the user writes in while connected is theirs: a refresh doesn't drop it.
    await apply(target([SMALL, ROOMY]));
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace(/^(model_provider = .*)$/m, '$1\nmodel_context_window = 64000'), 'utf8');
    await apply(target([SMALL, ROOMY]));
    assert.equal(await contextWindow(), '64000');
    removeConfigPatch(patch);
  });
});

test('Codex: a catalog Codex rejects goes, and the fallback window comes back with it', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ catalogPath, patch, apply, contextWindow }) => {
    const { catalog } = await apply(target([SMALL, ROOMY]));
    assert.equal(existsSync(catalogPath), false);
    assert.equal(await contextWindow(), '280000');
    // No catalog in use: Codex reads no window of a model from it.
    assert.equal(catalog, undefined);
    removeConfigPatch(patch);
  }, { validate: false });
});

test('Codex: a refreshed catalog Codex rejects leaves a window the user set while connected', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ configPath, catalogPath, patch, apply, acceptCatalogs, contextWindow }) => {
    await apply(target([SMALL, ROOMY]));
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace(/^(model_provider = .*)$/m, '$1\nmodel_context_window = 64000'), 'utf8');
    await acceptCatalogs(false);
    await apply(target([SMALL, ROOMY]));
    assert.equal(existsSync(catalogPath), false);
    assert.equal(await contextWindow(), '64000');
    removeConfigPatch(patch);
  });
});

test('Codex: the legacy buyer proxy gets no catalog and keeps the fallback window', { skip: process.platform === 'win32' }, async () => {
  await withCodexPatch(async ({ catalogPath, patch, apply, contextWindow }) => {
    await apply(target([SMALL, ROOMY]));
    assert.equal(await contextWindow(), undefined);
    writeConfigPatch(patch, 8377);
    await finishConfigPatch(patch, 8377);
    assert.equal(existsSync(catalogPath), false);
    assert.equal(await contextWindow(), '280000');
    removeConfigPatch(patch);
  });
});
