#!/usr/bin/env node

import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { canonicalModelKey } from '../../../packages/node/dist/model-identity.js';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const VENICE_URL = 'https://api.venice.ai/api/v1/models?type=all';
const OUTPUT_URL = new URL('../../../packages/node/src/model-metadata.json', import.meta.url);
const TAG_ORDER = [
  'Uncensored',
  'Coding',
  'Reasoning',
  'Vision',
  'Web search',
  'Audio input',
  'Video input',
  'Roleplay',
  'Anime',
  'Fast',
  'Open weights',
];

async function fetchCatalog(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  const payload = await response.json();
  if (!Array.isArray(payload?.data)) throw new Error(`Invalid model catalog from ${url}`);
  return payload.data;
}

function explicitlyOpenWeights(description) {
  return typeof description === 'string'
    && !/\bproprietary\b/i.test(description)
    && /(?<!\bbased on )\b(open[- ]source(?:d)?|open[- ]weights?|open[- ]weight(?:ed)?)\b/i.test(description);
}

/** Hugging Face repositories a catalog names that are not public, so nobody can download the weights there. */
const CLOSED_REPOSITORIES = new Set([
  'dphnAI/24B-3.2-RP-K2-final',
  'inference-net/schematron-v2-granite-4.0-h-micro',
  'inference-net/schematron-v2-llama-3.2-3b',
  'Qwen/Qwen3-Coder-480B-A35B-Instruct-Turbo',
  'Qwen/Qwen3-TTS',
]);

/** Venice ids of modified models whose `modelSource` is the original model's repository, so it says nothing about their own weights. */
const LINKED_TO_ORIGINAL = new Set(['e2ee-deepseek-v4-1-flash-1017-abliterated']);

/** Whether a catalog names a public Hugging Face repository, given as `owner/name` or as its URL. */
function hasPublicWeights(repository) {
  const id = /^(?:https:\/\/huggingface\.co\/)?([^/:]+\/[^/:]+?)\/?$/.exec(repository ?? '')?.[1];
  return id !== undefined && !CLOSED_REPOSITORIES.has(id);
}

function tagsFromOpenRouter(model) {
  const tags = new Set();
  const name = model.name ?? model.id;
  if (model.reasoning) tags.add('Reasoning');
  if (model.architecture?.input_modalities?.includes('image')) tags.add('Vision');
  if (/\b(sonar|search)\b/i.test(name)
    && (model.pricing?.web_search != null || model.supported_parameters?.includes('web_search_options'))) {
    tags.add('Web search');
  }
  if (/\b(codex|coder|codestral|code[- ]?audit)\b/i.test(name)) tags.add('Coding');
  if (/\brole[- ]?play\b/i.test(name)) tags.add('Roleplay');
  if (/\b(fast|flash|turbo|lightning|spark|highspeed)\b/i.test(name)) tags.add('Fast');
  if (hasPublicWeights(model.hugging_face_id) || explicitlyOpenWeights(model.description)) tags.add('Open weights');
  return tags;
}

function tagsFromVenice(model) {
  const tags = new Set();
  const spec = model.model_spec ?? {};
  const capabilities = spec.capabilities ?? {};
  const name = spec.name ?? model.id;
  if (spec.uncensored === true) tags.add('Uncensored');
  if (capabilities.optimizedForCode === true) tags.add('Coding');
  if (capabilities.supportsReasoning === true) tags.add('Reasoning');
  if (capabilities.supportsVision === true) tags.add('Vision');
  if (/\b(sonar|search)\b/i.test(name)
    && (capabilities.supportsWebSearch === true || spec.supportsWebSearch === true)) tags.add('Web search');
  if (capabilities.supportsAudioInput === true) tags.add('Audio input');
  if (capabilities.supportsVideoInput === true) tags.add('Video input');
  if (/\brole[- ]?play\b/i.test(name)) tags.add('Roleplay');
  if (/\banime\b/i.test(name)) tags.add('Anime');
  if (spec.traits?.includes('fastest') || /\b(fast|flash|turbo|lightning|spark|highspeed)\b/i.test(name)) {
    tags.add('Fast');
  }
  const linked = !LINKED_TO_ORIGINAL.has(model.id) && hasPublicWeights(spec.modelSource);
  if (linked || explicitlyOpenWeights(spec.description)) tags.add('Open weights');
  return tags;
}

function preferredOpenRouterId(id) {
  const slash = id.lastIndexOf('/');
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function isCanonicalOpenRouterModel(model) {
  return typeof model.id === 'string'
    && !model.id.startsWith('openrouter/')
    && !model.id.startsWith('~')
    && !model.id.includes(':')
    // A router picks a model for each request; it is not one.
    && model.architecture?.tokenizer !== 'Router';
}

/** Venice ids of models OpenRouter lists under a name the canonical key does not match. */
const OPENROUTER_ID_BY_VENICE_ID = {
  'amazon-ergo-1-0': 'ergo-1.0',
  'muse-glimmer-1-5': 'muse-glimmer-1.5',
  'nano-banana-2-1': 'gemini-nano-banana-2.1',
  'nano-banana-3': 'gemini-nano-banana-3',
  'nvidia-nemotron-3-5-super-vl-120b-a12b': 'nemotron-3.5-super-vl',
  'xiaomi-mimo-v2-6-flash': 'mimo-v2.6-flash',
};

/** Names so generic that a seller's own service could match them and be reported as the public model. */
const GENERIC_KEYS = new Set(['extract', 'glimpse', 'pareto', 'step-5', 'summarize'].map(canonicalModelKey));

function mergeModel(byCanonicalKey, id, source, sourceId, tags) {
  const key = canonicalModelKey(id);
  if (!key || GENERIC_KEYS.has(key)) return;
  const entry = byCanonicalKey.get(key) ?? { id, tags: new Set(), sources: {} };
  for (const tag of tags) entry.tags.add(tag);
  const sourceIds = entry.sources[source] ?? new Set();
  sourceIds.add(sourceId);
  entry.sources[source] = sourceIds;
  byCanonicalKey.set(key, entry);
}

/** The registry's `models`, from the rows of both catalogs. */
export function buildModels(openRouter, venice) {
  const byCanonicalKey = new Map();

  // Prefer OpenRouter's unqualified slug as the registry key when both
  // maintained catalogs describe the same canonical model.
  for (const model of openRouter) {
    if (!isCanonicalOpenRouterModel(model)) continue;
    mergeModel(byCanonicalKey, preferredOpenRouterId(model.id), 'openrouter', model.id, tagsFromOpenRouter(model));
  }
  for (const model of venice) {
    mergeModel(byCanonicalKey, OPENROUTER_ID_BY_VENICE_ID[model.id] ?? model.id, 'venice', model.id, tagsFromVenice(model));
  }

  const aliasesByModel = {
    'e2ee-gemma-4-26b-a4b-uncensored-p': ['gemma-4-26b-uncensored-p'],
    'e2ee-qwen3-6-35b-a3b-uncensored-p': ['qwen3.6-35b-uncensored-p'],
    'olafangensan-glm-4.7-flash-heretic': ['glm-4.7-flash-heretic'],
    'qwen3.6-plus': ['qwen3.6-plus-uncensored'],
    'venice-uncensored-role-play': ['venice-role-play-uncensored'],
    ...Object.fromEntries(Object.entries(OPENROUTER_ID_BY_VENICE_ID).map(([veniceId, id]) => [id, [veniceId]])),
  };
  for (const [modelId, aliases] of Object.entries(aliasesByModel)) {
    const entry = byCanonicalKey.get(canonicalModelKey(modelId));
    if (entry) entry.aliases = aliases;
  }

  const models = {};
  for (const entry of [...byCanonicalKey.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const sources = {};
    if (entry.sources.openrouter) sources.openrouter = [...entry.sources.openrouter].sort();
    if (entry.sources.venice) sources.venice = [...entry.sources.venice].sort();
    models[entry.id] = {
      tags: TAG_ORDER.filter((tag) => entry.tags.has(tag)),
      ...(entry.aliases ? { aliases: entry.aliases } : {}),
      sources,
    };
  }
  return models;
}

async function main() {
  const [openRouter, venice] = await Promise.all([
    fetchCatalog(OPENROUTER_URL),
    fetchCatalog(VENICE_URL),
  ]);
  const models = buildModels(openRouter, venice);

  const registry = {
    version: 2,
    reviewedAt: new Date().toISOString().slice(0, 10),
    sources: {
      openrouter: { label: 'OpenRouter model catalog', url: OPENROUTER_URL },
      venice: { label: 'Venice model catalog', url: VENICE_URL },
    },
    tagDefinitions: {
      Uncensored: 'The maintained upstream catalog explicitly marks the model uncensored.',
      Coding: 'The upstream catalog identifies the model as code-optimized or its official model name is code-specific.',
      Reasoning: 'The upstream catalog explicitly identifies reasoning support.',
      Vision: 'The upstream catalog explicitly identifies image input support.',
      'Web search': 'The upstream catalog identifies a search-specialized model with integrated web search.',
      'Audio input': 'The upstream catalog explicitly identifies audio input support.',
      'Video input': 'The upstream catalog explicitly identifies video input support.',
      Roleplay: 'The official model name identifies a roleplay specialization.',
      Anime: 'The official model name identifies an anime image specialization.',
      Fast: 'The official model name or maintained upstream trait identifies a speed-optimized variant.',
      'Open weights': 'A maintained upstream catalog names the public repository of the model weights, or its description explicitly identifies the model as open-source or open-weight.',
    },
    models,
  };

  await writeFile(OUTPUT_URL, `${JSON.stringify(registry, null, 2)}\n`);
  const taggedCount = Object.values(models).filter((entry) => entry.tags.length > 0).length;
  console.log(`Updated ${fileURLToPath(OUTPUT_URL)} with ${Object.keys(models).length} models (${taggedCount} tagged).`);
}

if (import.meta.main) await main();
