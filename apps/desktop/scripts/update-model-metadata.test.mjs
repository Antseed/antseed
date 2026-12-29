import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildModels } from './update-model-metadata.mjs';

const openRouterRow = (id, architecture = {}) => ({ id, name: id, architecture });
const veniceRow = (id) => ({ id, model_spec: { name: id } });

test('the generator leaves out generic names and model routers, from either catalog', () => {
  const generic = ['extract', 'glimpse', 'glimpse-latest', 'pareto', 'Pareto', 'step-5', 'step5', 'summarize'];
  const models = buildModels(
    [
      openRouterRow('z-ai/glm-5.3'),
      ...generic.map((id) => openRouterRow(`vendor/${id}`)),
      openRouterRow('nvidia/switchyard', { tokenizer: 'Router' }),
    ],
    generic.map(veniceRow),
  );
  assert.deepEqual(Object.keys(models), ['glm-5.3']);
});

test('the generator gives a model the catalogs name differently one entry', () => {
  const models = buildModels([openRouterRow('amazon/ergo-1.0')], [veniceRow('amazon-ergo-1-0')]);
  assert.deepEqual(models, {
    'ergo-1.0': {
      tags: [],
      aliases: ['amazon-ergo-1-0'],
      sources: { openrouter: ['amazon/ergo-1.0'], venice: ['amazon-ergo-1-0'] },
    },
  });
});

test('the generator tags open weights from the repository a catalog names, not only from the description', () => {
  const models = buildModels(
    [
      { ...openRouterRow('z-ai/glm-5.3'), hugging_face_id: 'zai-org/GLM-5.3', description: 'A large-scale reasoning model.' },
      { ...openRouterRow('openai/gpt-6-astra'), hugging_face_id: null, description: 'A flagship model.' },
      { ...openRouterRow('vendor/closed-repo'), hugging_face_id: 'inference-net/schematron-v2-llama-3.2-3b' },
      { ...openRouterRow('vendor/described'), description: 'An open-weight model.' },
    ],
    [
      { id: 'linked', model_spec: { name: 'linked', modelSource: 'https://huggingface.co/zai-org/GLM-5.3-Flash' } },
      // Both name the original's repository, but only one of them is what it holds.
      { id: 'e2ee-deepseek-v4-1-flash-1017', model_spec: { name: 'original', modelSource: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017' } },
      { id: 'e2ee-deepseek-v4-1-flash-1017-abliterated', model_spec: { name: 'modified', modelSource: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017' } },
      { id: 'vendor-page', model_spec: { name: 'vendor-page', modelSource: 'https://example.com/docs/model' } },
    ],
  );
  const open = Object.keys(models).filter((id) => models[id].tags.includes('Open weights'));
  assert.deepEqual(open, ['described', 'e2ee-deepseek-v4-1-flash-1017', 'glm-5.3', 'linked']);
});
