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
