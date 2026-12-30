import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultConfig } from '../../../config/defaults.js';
import { resolvePluginPackage } from '../../../plugins/registry.js';
import { applySellerSetupRpcUrl, buildSellerSetupProviderEntry, getSellerSetupCredentialHint, parsePriceAnswer, setupCachedPriceProblem, setupBaseUrlProblem, setupPricingWarnings, setupProviderModelWarnings, setupServiceIdProblem, setupServiceKind, setupServiceNeeded, setupSharedVideoWarning, setupUnitBillingAnswer, setupUpstreamModelAnswer } from './setup.js';

test('resolvePluginPackage resolves trusted plugin aliases', () => {
  assert.equal(resolvePluginPackage('openai'), '@antseed/provider-openai');
  assert.equal(resolvePluginPackage('@custom/provider'), '@custom/provider');
});

test('buildSellerSetupProviderEntry builds seller provider config shape', () => {
  const entry = buildSellerSetupProviderEntry({
    plugin: 'openai',
    baseUrl: 'https://api.together.ai',
    inputUsdPerMillion: 1,
    outputUsdPerMillion: 2,
    services: {
      'kimi-k2.5': {
        upstreamModel: 'moonshotai/Kimi-K2.5',
        categories: ['math', 'coding'],
      },
    },
  });

  assert.equal(entry.plugin, 'openai');
  assert.equal(entry.baseUrl, 'https://api.together.ai');
  assert.equal(entry.defaults?.inputUsdPerMillion, 1);
  assert.equal(entry.defaults?.outputUsdPerMillion, 2);
  assert.deepEqual(entry.services['kimi-k2.5']?.categories, ['math', 'coding']);
});

test('getSellerSetupCredentialHint matches the selected plugin', () => {
  assert.equal(getSellerSetupCredentialHint('anthropic'), 'export ANTHROPIC_API_KEY=<key>');
  assert.equal(getSellerSetupCredentialHint('local-llm'), 'start your local LLM runtime (no API key required)');
  assert.equal(getSellerSetupCredentialHint('typesafe'), 'export TYPESAFE_API_KEY=<key>');
  assert.equal(getSellerSetupCredentialHint('chutes-e2ee'), 'export CHUTES_API_KEY=<key>');
});

test('getSellerSetupCredentialHint points openai-responses at the Codex sign-in, not OPENAI_API_KEY', () => {
  assert.equal(getSellerSetupCredentialHint('openai'), 'export OPENAI_API_KEY=<key>');
  assert.equal(getSellerSetupCredentialHint('openai-responses'), 'sign in to Codex on this machine (~/.codex/auth.json)');
});

test('applySellerSetupRpcUrl stores valid custom RPC URLs, ignores blanks, and clears with dash', () => {
  const config = createDefaultConfig();

  applySellerSetupRpcUrl(config, '  ');
  assert.equal(config.payments.crypto?.rpcUrl, undefined);

  applySellerSetupRpcUrl(config, 'https://base.example/rpc');
  assert.equal(config.payments.crypto?.chainId, 'base-mainnet');
  assert.equal(config.payments.crypto?.rpcUrl, 'https://base.example/rpc');

  applySellerSetupRpcUrl(config, '-');
  assert.equal(config.payments.crypto?.chainId, 'base-mainnet');
  assert.equal(config.payments.crypto?.rpcUrl, undefined);
});

test('applySellerSetupRpcUrl rejects invalid custom RPC URLs', () => {
  const config = createDefaultConfig();

  assert.throws(() => applySellerSetupRpcUrl(config, 'not-a-url'), /valid http\(s\) URL/);
  assert.throws(() => applySellerSetupRpcUrl(config, 'ftp://base.example'), /http:\/\/ or https:\/\//);
});

test('seller setup keeps a default cached-input price, even without input and output defaults', () => {
  assert.deepEqual(buildSellerSetupProviderEntry({ plugin: 'openai', inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 }).defaults,
    { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.1 });
  assert.equal(buildSellerSetupProviderEntry({ plugin: 'openai' }).defaults, undefined);
});

test('seller setup asks again for a price that is not a number, or a cached-input price above input', () => {
  assert.equal(parsePriceAnswer(' '), undefined);
  assert.equal(parsePriceAnswer('0.5'), 0.5);
  assert.equal(parsePriceAnswer('0'), 0);
  for (const typo of ['abc', '-1', '1,5', 'Infinity']) assert.equal(parsePriceAnswer(typo), null);
  assert.match(setupCachedPriceProblem(50000, 0.0001) ?? '', /At most the input price \(\$0\.0001\): buyers skip/);
  assert.equal(setupCachedPriceProblem(0.0001, 0.0001), null);
  assert.equal(setupCachedPriceProblem(0.05, 0.5), null);
});

test('setupUpstreamModelAnswer keeps a Runware service off a model the plugin would refuse at start', () => {
  const problem = (answer: { problem?: string } | object) => ('problem' in answer ? answer.problem : '') ?? '';
  // The service id buyers know, with the upstream answer left blank, is not a Runware model.
  assert.match(problem(setupUpstreamModelAnswer('runware-video', 'bytedance/seedance-2.5/text-to-video', '')), /runware-video serves only bytedance:seedance@2\.5[^]*bytedance\/seedance-2\.5\/text-to-video would stop the seller[^]*or env if the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON maps/);
  assert.deepEqual(setupUpstreamModelAnswer('runware-video', 'bytedance/seedance-2.5/text-to-video', ' bytedance:seedance@2.5 '), { upstreamModel: 'bytedance:seedance@2.5' });
  // A service named by its own model saves none.
  assert.deepEqual(setupUpstreamModelAnswer('runware-video', 'klingai:kling-video@3-pro', ''), {});
  // Other plugins take any upstream model.
  assert.deepEqual(setupUpstreamModelAnswer('fal-video', 'bytedance/seedance-2.5/text-to-video', ''), {});
  assert.deepEqual(setupUpstreamModelAnswer('fal-video', 'seedance', 'env'), { upstreamModel: 'env' });
});

test('setupUpstreamModelAnswer keeps a Runware image service off a model ID that is no Runware AIR', () => {
  const problem = (answer: { problem?: string } | object) => ('problem' in answer ? answer.problem : '') ?? '';
  // The documented service alias, with the upstream answer left blank, would stop the seller at start.
  assert.match(problem(setupUpstreamModelAnswer('runware-image', 'qwen-image', '')), /runware-image serves a Runware model ID \(AIR\), such as runware:108@1; qwen-image would stop the seller[^]*or env if/);
  assert.deepEqual(setupUpstreamModelAnswer('runware-image', 'qwen-image', ' runware:108@1 '), { upstreamModel: 'runware:108@1' });
  // A service named by its AIR would read as peer@service, so its ID is refused before the model is asked.
  assert.match(setupServiceIdProblem('runware-image', 'runware:108@1', []) ?? '', /can't contain "@"/);
  assert.equal(setupServiceIdProblem('runware-video', 'klingai:kling-video@3-pro', []), null);
  assert.deepEqual(setupUpstreamModelAnswer('runware-image', 'qwen-image', 'env'), { fromEnv: true });
  assert.match(problem(setupUpstreamModelAnswer('runware-image', 'qwen-image', 'runware:108@1', 'env')), /mapped all here or all in the seller's environment/);
  assert.equal(setupServiceIdProblem('runware-image', 'Qwen-Image', ['qwen-image'])?.includes('only by case'), true);
});

test('setupUpstreamModelAnswer leaves a custom Runware service to the seller\'s environment alias map, never mixed with config aliases', () => {
  assert.deepEqual(setupUpstreamModelAnswer('runware-video', 'scene', 'env'), { fromEnv: true });
  assert.deepEqual(setupUpstreamModelAnswer('runware-video', 'scene', ' ENV ', 'env'), { fromEnv: true });
  // A model named here replaces the environment's whole map at start, so the two can't mix in one provider.
  const mixed = /mapped all here or all in the seller's environment/;
  assert.match((setupUpstreamModelAnswer('runware-video', 'scene', 'env', 'inline') as { problem: string }).problem, mixed);
  assert.match((setupUpstreamModelAnswer('runware-video', 'fast', 'bytedance:seedance@2.0-fast', 'env') as { problem: string }).problem, mixed);
  // A service named by its own model saves no alias, so it goes beside environment-mapped ones.
  assert.deepEqual(setupUpstreamModelAnswer('runware-video', 'klingai:kling-video@3-pro', '', 'env'), {});
});

test('setupServiceIdProblem refuses an ID a seller can\'t announce or its plugin would get split', () => {
  for (const plugin of ['runware-video', 'openai']) {
    assert.match(setupServiceIdProblem(plugin, 'x'.repeat(65), []) ?? '', /at most 64 characters/);
    assert.equal(setupServiceIdProblem(plugin, 'x'.repeat(64), []), null);
    assert.match(setupServiceIdProblem(plugin, 'scene,fast', []) ?? '', /can't contain a comma/);
  }
});

test('setupServiceIdProblem refuses a case-only twin only for a plugin that reads its aliases case-blind', () => {
  assert.match(setupServiceIdProblem('runware-video', 'Demo', ['demo']) ?? '', /Demo differs from demo, added already, only by case/);
  assert.equal(setupServiceIdProblem('runware-video', 'demo-2', ['demo']), null);
  // fal-video serves each ID as its own endpoint, so case-distinct IDs are two services.
  assert.equal(setupServiceIdProblem('fal-video', 'Demo', ['demo']), null);
  assert.equal(setupServiceIdProblem('@someone/custom-plugin', 'Demo', ['demo']), null);
});

test('the wizard warns, without refusing, about a video service another provider of the same plugin offers', async () => {
  const { videoOfferedBy } = await import('../../../config/seller-start.js');
  const others = {
    runware: { plugin: '@antseed/provider-runware-video', services: { seedance: {}, old: { enabled: false } } },
    fal: { plugin: 'fal-video', services: { kling: {} } },
    openai: { plugin: 'openai', services: { chat: {} } },
  };
  // Either may be started alone with --provider, so the ID is taken.
  assert.equal(setupServiceIdProblem('runware-video', 'seedance', []), null);
  assert.equal(videoOfferedBy(others, 'runware-video', 'seedance'), 'runware');
  assert.match(setupSharedVideoWarning('runware', 'runware-b', 'seedance'), /Provider runware offers the video service seedance too, and the seller won't start runware and runware-b together[^]*--provider/);
  // Another plugin's offer, a turned-off one, or a service that isn't video are no concern.
  assert.equal(videoOfferedBy(others, 'runware-video', 'kling'), undefined);
  assert.equal(videoOfferedBy(others, 'runware-video', 'old'), undefined);
  assert.equal(videoOfferedBy(others, 'openai', 'chat'), undefined);
});

test('setupServiceKind asks a video plugin\'s services only what its plugin does not announce', () => {
  assert.equal(setupServiceKind('runware-video', 'bytedance:seedance@2.5'), 'video');
  assert.equal(setupServiceKind('@antseed/provider-fal-video', 'fal-ai/kling-video'), 'video');
  assert.equal(setupServiceKind('openai', 'gpt-image-1'), 'image');
  assert.equal(setupServiceKind('openai', 'gpt-4o'), 'text');
  // An image plugin's services make images, whatever their model IDs look like.
  assert.equal(setupServiceKind('runware-image', 'runware:108@1'), 'image');
  assert.equal(setupServiceKind('@antseed/provider-runware-image', 'bfl:5@1'), 'image');
});

test('setupBaseUrlProblem refuses a base URL a plugin that sends its key there would not start on', () => {
  for (const url of ['http://runware.example', 'https://runware.example?x=1', 'https://runware.example#a', 'https://user:pass@runware.example', 'not a url']) {
    assert.match(setupBaseUrlProblem('runware-video', url) ?? '', /starts only on https/, url);
  }
  for (const url of ['https://runware.example', 'http://localhost:8080']) assert.equal(setupBaseUrlProblem('runware-video', url), null);
  assert.equal(setupBaseUrlProblem('openai', 'http://upstream.example'), null);
});

test('setupProviderModelWarnings names a provider whose Runware models the seller\'s alias map would decide', () => {
  const byId = { plugin: 'runware-video', services: { 'bytedance:seedance@2.5': {} } };
  // Named by its own model ID, the service starts with whatever the seller's environment maps it to.
  assert.deepEqual(setupProviderModelWarnings('runware', byId, {}), [
    "runware/bytedance:seedance@2.5 is named by its own model ID, so the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON, if set, maps it instead; keep it free of it",
  ]);
  const remapped = setupProviderModelWarnings('runware', byId, { ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ 'bytedance:seedance@2.5': 'old-model' }) });
  assert.match(remapped[0] ?? '', /runware\/bytedance:seedance@2\.5 maps to old-model, which its plugin does not serve/);
  // One service naming another model puts the provider's map in the config, so the environment's no longer applies.
  const aliased = { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' }, 'klingai:kling-video@3-pro': {} } };
  assert.deepEqual(setupProviderModelWarnings('runware', aliased, { ANTSEED_SERVICE_ALIAS_MAP_JSON: '{not json' }), []);
  assert.deepEqual(setupProviderModelWarnings('fal', { plugin: 'fal-video', services: { wan: {} } }, {}), []);
});

test('setupProviderModelWarnings tells the seller to keep the environment mapping a service it answered env for', () => {
  const entry = { plugin: 'runware-video', services: { scene: {}, 'klingai:kling-video@3-pro': {} } };
  const env = { ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ scene: 'bytedance:seedance@2.5' }) };
  assert.deepEqual(setupProviderModelWarnings('runware', entry, env, ['scene']), [
    "The seller's ANTSEED_SERVICE_ALIAS_MAP_JSON must map runware/scene to the Runware model each serves, or the seller refuses to start",
    "runware/klingai:kling-video@3-pro is named by its own model ID, so the seller's ANTSEED_SERVICE_ALIAS_MAP_JSON, if set, maps it instead; keep it free of it",
  ]);
  // Never told to keep the map free of the service it needs.
  assert.ok(setupProviderModelWarnings('runware', entry, env, ['scene']).every((line) => !/runware\/scene[^,]* keep it free/.test(line)));
  // This shell's map not mapping it is named too.
  assert.match(setupProviderModelWarnings('runware', entry, {}, ['scene']).join('\n'), /runware\/scene maps to scene, which its plugin does not serve/);
});

test('setupUnitBillingAnswer requires the pricing a unit-priced plugin needs to start, and keeps it optional for others', () => {
  const falVideo = JSON.stringify({ 'fal-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.27, match: { resolution: '720p' } }] } });
  assert.match(setupUnitBillingAnswer('runware-video', '').problem ?? '', /runware-video needs unit pricing for the fal-video protocol[^]*type env/);
  // The seller's environment may price it instead, as a service manager can set.
  assert.deepEqual(setupUnitBillingAnswer('runware-video', ' ENV '), { fromEnv: true });
  // One model priced here replaces the environment's whole map at start, so a provider can't mix the two.
  assert.match(setupUnitBillingAnswer('runware-video', 'env', 'inline').problem ?? '', /all here or all in the seller's environment/);
  assert.match(setupUnitBillingAnswer('runware-video', falVideo, 'env').problem ?? '', /all here or all in the seller's environment/);
  assert.deepEqual(setupUnitBillingAnswer('runware-video', 'env', 'env'), { fromEnv: true });
  assert.deepEqual(Object.keys(setupUnitBillingAnswer('runware-video', falVideo, 'inline').models ?? {}), ['fal-video']);
  assert.match(setupUnitBillingAnswer('runware-video', '   ').problem ?? '', /fal-video/);
  assert.match(setupUnitBillingAnswer('runware-video', JSON.stringify({ 'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } })).problem ?? '', /fal-video/);
  assert.ok(setupUnitBillingAnswer('runware-video', '{not json').problem);
  assert.deepEqual(Object.keys(setupUnitBillingAnswer('runware-video', falVideo).models ?? {}), ['fal-video']);
  assert.deepEqual(setupUnitBillingAnswer('openai', ''), {});
  assert.match(setupUnitBillingAnswer('fal-image', '').problem ?? '', /openai-images/);
  // The npm package name, as typed for a custom package, needs the same pricing as the alias.
  assert.match(setupUnitBillingAnswer('@antseed/provider-runware-video', '').problem ?? '', /fal-video/);
  assert.deepEqual(Object.keys(setupUnitBillingAnswer('@antseed/provider-runware-video', falVideo).models ?? {}), ['fal-video']);
});

test('setupPricingWarnings names a service whose env pricing this shell does not supply', () => {
  const entry = { plugin: 'runware-video', services: { seedance: { upstreamModel: 'bytedance:seedance@2.5' } } };
  const perSecond = { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.27 }] };
  assert.deepEqual(setupPricingWarnings('runware', entry, {}), [
    "runware/seedance needs unit pricing for the fal-video protocol, or the seller refuses to start, unless the seller's own ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON prices it",
  ]);
  assert.deepEqual(setupPricingWarnings('runware', entry, { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ seedance: { 'fal-video': perSecond } }) }), []);
  // Priced in the config: the environment doesn't count.
  assert.deepEqual(setupPricingWarnings('runware', { ...entry, services: { seedance: { ...entry.services.seedance, unitBillingModels: { 'fal-video': perSecond } } } } as never, {}), []);
});

test('setupServiceNeeded keeps the wizard asking until a plugin that needs its services listed has one', () => {
  assert.match(setupServiceNeeded('runware-video', []) ?? '', /runware-video starts only with its services listed and priced: add at least one/);
  assert.equal(setupServiceNeeded('runware-video', ['seedance']), null);
  // A plugin that serves without a list may be saved without one.
  assert.equal(setupServiceNeeded('openai', []), null);
  assert.equal(setupServiceNeeded('free-model-router', []), null);
});
