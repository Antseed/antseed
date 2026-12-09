import assert from 'node:assert/strict';
import test from 'node:test';
import type { GatewayModelEntry } from '../../gateway/models.js';
import type { GatewayEndpoint } from '../../gateway/service.js';
import { appModelsFromEntries, appModelsReader, patchTarget } from './app-models.js';

const seller = (n: string, fields: Record<string, unknown>) => ({ peerId: n.repeat(40), ...fields });
const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const trusted = { effectiveReputationScore: 80 };
const lowTrust = { effectiveReputationScore: 10 };

const ids = (models: Array<{ id: string }>) => models.map((model) => model.id);

test('an app without funds starts on a free model, even one only low-trust sellers serve', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'trusted-paid', type: 'text', peers: [seller('a', { ...trusted, ...paid })] },
    { id: 'low-trust-free', type: 'text', peers: [seller('b', { ...lowTrust, ...free })] },
    { id: 'low-trust-paid', type: 'text', peers: [seller('c', { ...lowTrust, ...paid })] },
  ];
  const { models, recommended } = appModelsFromEntries(entries);
  assert.deepEqual(ids(models).sort(), ['low-trust-free', 'trusted-paid']);
  assert.equal(recommended[0]?.id, 'low-trust-free');
});

test('a trusted free model leaves the low-trust ones out of the apps', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'trusted-paid', type: 'text', peers: [seller('a', { ...trusted, ...paid })] },
    { id: 'trusted-free', type: 'text', peers: [seller('d', { ...trusted, ...free })] },
    { id: 'low-trust-free', type: 'text', peers: [seller('b', { ...lowTrust, ...free })] },
  ];
  const { models, recommended } = appModelsFromEntries(entries);
  assert.deepEqual(ids(models).sort(), ['trusted-free', 'trusted-paid']);
  assert.deepEqual(ids(recommended), ['trusted-free', 'trusted-paid']);
});

test('a trusted image model alone still leaves the apps their text models', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'image', type: 'image', peers: [seller('a', { ...trusted, minImageUsdPerImage: 0.01 })] },
    { id: 'text-a', type: 'text', peers: [seller('b', { ...lowTrust, ...paid })] },
    { id: 'text-b', type: 'text', peers: [seller('c', { ...lowTrust, ...free })] },
  ];
  const { models, recommended } = appModelsFromEntries(entries);
  assert.deepEqual(ids(models).sort(), ['text-a', 'text-b']);
  assert.equal(recommended[0]?.id, 'text-b');
});

test('a fresh read after a privacy switch skips the cached model list', async () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const forced: boolean[] = [];
  const deps = {
    fetchEntries: async (_endpoint: GatewayEndpoint, options: { force?: boolean } = {}) => {
      forced.push(options.force === true);
      return [];
    },
    log: () => {},
  };
  await appModelsReader({ freshModels: true }, deps)(endpoint);
  await appModelsReader({}, deps)(endpoint);
  assert.deepEqual(forced, [true, false]);
});

test('text models the apps leave out stay at hand for an app already on one', () => {
  const entries: GatewayModelEntry[] = [
    { id: 'trusted-free', type: 'text', peers: [seller('a', { ...trusted, ...free })] },
    { id: 'low-trust-paid', type: 'text', peers: [seller('b', { ...lowTrust, ...paid })] },
    { id: 'low-trust-image', type: 'image', peers: [seller('c', { ...lowTrust, minImageUsdPerImage: 0.01 })] },
  ];
  const { models, unlisted, modelsLoaded } = appModelsFromEntries(entries);
  assert.deepEqual(ids(models), ['trusted-free']);
  assert.deepEqual(ids(unlisted), ['low-trust-paid']);
  assert.equal(modelsLoaded, true);
});

test('a list that could not be read is told apart from an empty one', async () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const read = (fetchEntries: () => Promise<GatewayModelEntry[]>) => appModelsReader({}, { fetchEntries, log: () => {} })(endpoint);
  const empty = await read(async () => []);
  assert.deepEqual(empty.models, []);
  assert.equal(empty.modelsLoaded, true);
  const failed = await read(async () => { throw new Error('HTTP 502'); });
  assert.deepEqual(failed.models, []);
  assert.equal(failed.modelsLoaded, false);
});

test('the patch target carries the models, the unlisted models and whether the list loaded', () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const entries: GatewayModelEntry[] = [
    { id: 'z-ai/glm-5', type: 'text', capabilities: { reasoning: true }, peers: [seller('a', { ...trusted, ...free })] },
    { id: 'low-trust', type: 'text', peers: [seller('b', { ...lowTrust, ...paid })] },
  ];
  const target = patchTarget(endpoint, appModelsFromEntries(entries));
  assert.deepEqual(target.models, [{ id: 'z-ai/glm-5', label: 'z-ai/glm-5', reasoning: true }]);
  assert.deepEqual(target.unlistedModels, [{ id: 'low-trust', label: 'low-trust' }]);
  assert.equal(target.modelsLoaded, true);
  assert.equal(target.defaultModel, 'z-ai/glm-5');
  assert.equal(patchTarget(endpoint, { models: [], unlisted: [], recommended: [], modelsLoaded: false }).modelsLoaded, false);
});

test('the apps are told the window, reply limit and image input the sellers announce', () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const entries: GatewayModelEntry[] = [
    // As the gateway lists them: its guaranteed (lowest) limits, and each seller's own.
    {
      id: 'small-7b', type: 'text', context_length: 32_768, max_output_tokens: 4_096, architecture: { input_modalities: ['text'] },
      peers: [seller('a', { ...trusted, ...free, capabilities: { contextWindow: 32_768, maxOutputTokens: 4_096, inputs: ['text'] } })],
    },
    {
      id: 'vision', type: 'text', architecture: { input_modalities: ['image', 'text'] },
      peers: [
        seller('b', { ...trusted, ...paid, capabilities: { contextWindow: 200_000, inputs: ['text', 'image'] } }),
        // The gateway may route to either seller, so the smaller window is the one an app can count on.
        seller('c', { ...trusted, ...paid, capabilities: { contextWindow: 128_000, inputs: ['text', 'image'] } }),
      ],
    },
    // One seller says multimodal by category, the other says nothing: the gateway
    // may route to the quiet one, so images are off.
    {
      id: 'half-known', type: 'text',
      peers: [seller('e', { ...trusted, ...paid, categories: ['multimodal'] }), seller('f', { ...trusted, ...paid })],
    },
    // A seller announcing nothing: the app keeps its defaults, as before.
    { id: 'quiet', type: 'text', peers: [seller('d', { ...trusted, ...paid })] },
  ];
  const byId = Object.fromEntries(patchTarget(endpoint, appModelsFromEntries(entries)).models.map((model) => [model.id, model]));
  assert.deepEqual(byId['small-7b'], { id: 'small-7b', label: 'small-7b', contextWindow: 32_768, maxOutputTokens: 4_096, images: false });
  assert.deepEqual(byId['vision'], { id: 'vision', label: 'vision', contextWindow: 128_000, images: true });
  assert.deepEqual(byId['half-known'], { id: 'half-known', label: 'half-known', images: false });
  assert.deepEqual(byId['quiet'], { id: 'quiet', label: 'quiet' });
});

test('an empty input list is an announcement, and no announcement leaves image input to the app', () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const entries: GatewayModelEntry[] = [
    { id: 'says-nothing-taken', type: 'text', peers: [seller('a', { ...trusted, ...paid, capabilities: { inputs: [] } })] },
    { id: 'says-nothing', type: 'text', peers: [seller('b', { ...trusted, ...paid, capabilities: {} })] },
  ];
  const byId = Object.fromEntries(patchTarget(endpoint, appModelsFromEntries(entries)).models.map((model) => [model.id, model]));
  assert.equal(byId['says-nothing-taken']?.images, false);
  assert.equal('images' in (byId['says-nothing'] ?? {}), false);
});

test('a seller\'s input list says more than its multimodal category', () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const entries: GatewayModelEntry[] = [
    // The gateway lists what every seller takes: text only, whatever the category says.
    {
      id: 'text-by-gateway', type: 'text', architecture: { input_modalities: ['text'] },
      peers: [seller('a', { ...trusted, ...paid, categories: ['multimodal'], capabilities: { inputs: ['text'] } })],
    },
    // No gateway list: the seller's own list wins over its category.
    { id: 'text-by-seller', type: 'text', peers: [seller('b', { ...trusted, ...paid, categories: ['multimodal'], capabilities: { inputs: ['text'] } })] },
    // A category alone still counts when the seller lists nothing.
    { id: 'category-only', type: 'text', peers: [seller('c', { ...trusted, ...paid, categories: ['multimodal'] })] },
  ];
  const byId = Object.fromEntries(patchTarget(endpoint, appModelsFromEntries(entries)).models.map((model) => [model.id, model]));
  assert.equal(byId['text-by-gateway']?.images, false);
  assert.equal(byId['text-by-seller']?.images, false);
  assert.equal(byId['category-only']?.images, true);
});

test('the apps are asked for the reply limit the chat asks for: at most 32,000, and 16,384 while a quiet seller may answer', () => {
  const endpoint = { mode: 'local', origin: 'http://127.0.0.1:1', apiKey: 'key' } as GatewayEndpoint;
  const entries: GatewayModelEntry[] = [
    // Every seller announces: the lowest, capped at the chat's ceiling.
    { id: 'long-replies', type: 'text', max_output_tokens: 64_000, peers: [seller('a', { ...trusted, ...paid, capabilities: { maxOutputTokens: 64_000 } })] },
    // One seller announces 64,000, the other nothing: the quiet one may answer, so the chat's default.
    {
      id: 'mixed', type: 'text',
      peers: [seller('b', { ...trusted, ...paid, capabilities: { maxOutputTokens: 64_000 } }), seller('c', { ...trusted, ...paid })],
    },
    // Below both caps: as announced.
    { id: 'short', type: 'text', max_output_tokens: 4_096, peers: [seller('d', { ...trusted, ...paid, capabilities: { maxOutputTokens: 4_096 } })] },
  ];
  const byId = Object.fromEntries(patchTarget(endpoint, appModelsFromEntries(entries)).models.map((model) => [model.id, model]));
  assert.equal(byId['long-replies']?.maxOutputTokens, 32_000);
  assert.equal(byId['mixed']?.maxOutputTokens, 16_384);
  assert.equal(byId['short']?.maxOutputTokens, 4_096);
});
