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

test('curated aliases resolve to the same reviewed model metadata', () => {
  assert.deepEqual(modelTagsFor('glm-4.7-flash-heretic'), ['Uncensored', 'Reasoning', 'Fast']);
  assert.deepEqual(modelTagsFor('venice-role-play-uncensored'), ['Uncensored', 'Vision', 'Roleplay']);
});

test('a model the catalogs name differently has one registry id', () => {
  for (const [openRouterId, veniceId, id] of [
    ['meta/muse-glimmer-1.5', 'muse-glimmer-1-5', 'muse-glimmer-1.5'],
    ['amazon/ergo-1.0', 'amazon-ergo-1-0', 'ergo-1.0'],
    ['google/gemini-nano-banana-3', 'nano-banana-3', 'gemini-nano-banana-3'],
  ] as const) {
    assert.equal(registeredModelIdFor(openRouterId), id);
    assert.equal(registeredModelIdFor(veniceId), id);
  }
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
