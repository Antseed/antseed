import assert from 'node:assert/strict';
import { test } from 'vitest';
import { availableModelTags, modelMetadataFor, modelTagsFor, registeredModelIdFor } from './model-metadata.js';

test('curated registry labels known models from maintained catalogs', () => {
  assert.deepEqual(modelTagsFor('lustify-v8'), ['Uncensored']);
  assert.deepEqual(modelTagsFor('Lustify V8'), ['Uncensored']);
  assert.deepEqual(modelTagsFor('gpt-5.2-codex'), ['Coding', 'Reasoning', 'Vision']);
  assert.deepEqual(modelTagsFor('sonar-pro'), ['Vision', 'Web search']);
  assert.deepEqual(modelTagsFor('deepseek-r1'), ['Reasoning', 'Open weights']);
});

test('models with public weights are tagged Open weights, and closed ones are not', () => {
  for (const id of ['glm-5.3', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1214', 'kimi-k3.1-pro', 'gpt-oss-120b']) {
    assert.ok(modelTagsFor(id).includes('Open weights'), id);
  }
  for (const id of ['gpt-6-astra', 'claude-opus-5.5', 'gemini-4-neon', 'grok-4.7', 'qwen3.8-max']) {
    assert.ok(!modelTagsFor(id).includes('Open weights'), id);
  }
});

test('models the catalogs added since the last update are registered', () => {
  for (const id of ['arlen-1', 'hy4.1-flash', 'kimi-k3.2-flash', 'kling-v4-5-preview-reference-to-video', 'toolcall-fast']) {
    assert.equal(registeredModelIdFor(id), id);
  }
});

test('curated aliases resolve to the same reviewed model metadata', () => {
  assert.deepEqual(modelTagsFor('glm-4.7-flash-heretic'), ['Uncensored', 'Reasoning', 'Fast', 'Open weights']);
  assert.deepEqual(modelTagsFor('venice-role-play-uncensored'), ['Uncensored', 'Vision', 'Roleplay']);
});

test('a model the catalogs name differently has one registry id', () => {
  for (const [openRouterId, veniceId, id] of [
    ['meta/muse-glimmer-1.5', 'muse-glimmer-1-5', 'muse-glimmer-1.5'],
    ['amazon/ergo-1.0', 'amazon-ergo-1-0', 'ergo-1.0'],
    ['google/gemini-nano-banana-2.1', 'nano-banana-2-1', 'gemini-nano-banana-2.1'],
    ['google/gemini-nano-banana-3', 'nano-banana-3', 'gemini-nano-banana-3'],
    ['nvidia/nemotron-3.5-super-vl', 'nvidia-nemotron-3-5-super-vl-120b-a12b', 'nemotron-3.5-super-vl'],
    ['xiaomi/mimo-v2.6-flash', 'xiaomi-mimo-v2-6-flash', 'mimo-v2.6-flash'],
  ] as const) {
    assert.equal(registeredModelIdFor(openRouterId), id);
    assert.equal(registeredModelIdFor(veniceId), id);
  }
});

test('generic names and model routers are not registered as public models', () => {
  for (const id of ['extract', 'glimpse', 'pareto', 'pipeline/step-5', 'step-5', 'summarize', 'switchyard', 'jev-router']) assert.equal(registeredModelIdFor(id), null);
});

test('available tags are deduplicated, sorted, and limited to supported UI capabilities', () => {
  assert.deepEqual(
    availableModelTags(['gpt-5.2-codex', 'sonar-pro', 'google/gemini-2.5-pro', 'totally-unknown']),
    ['Coding', 'Reasoning', 'Vision', 'Web search'],
  );
});

test('metadata retains provenance without trusting seller categories', () => {
  const metadata = modelMetadataFor('lustify-v8');
  assert.deepEqual(metadata?.sources, { venice: ['lustify-v8'] });
  assert.deepEqual(modelTagsFor('totally-uncensored-model'), []);
  assert.equal(modelMetadataFor('totally-uncensored-model'), null);
});
