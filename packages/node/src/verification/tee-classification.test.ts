import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifyTeeEvidence,
  DEFAULT_TEE_UPSTREAM_POLICY,
  formatTeeBadge,
  inspectAttestedBodyInject,
  isValidTeeRequirement,
  maxTeeRequirement,
  parseAttestedTeeFacts,
  resolveAttestedDestinations,
  teeProofRows,
  teeTierSatisfies,
  TEE_PLUGIN_DEFAULT_URLS,
  TEE_PROVIDER_CLAIM,
  TEE_PROVIDER_GPU_CC_CLAIM,
  TEE_PROVIDER_MEASURED_CLAIM,
  TEE_REQUIRED_CLAIMS,
  TEE_UPSTREAMS_CLAIM,
  type AttestedSellerConfig,
  type AttestedTeeFacts,
  type TeeClaim,
  type TeeEvidence,
} from './tee-status.js';

const NOW = 1_000;
const nodeClaims = TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true }));
const nodeFacts: AttestedTeeFacts = {
  schemaVersion: 1, nodeVerified: true, providerTeeVerified: false, providerFreshnessBound: false, providerMeasured: false, providerGpuCcStatus: 'absent',
};

function config(providers: unknown, extra: Partial<AttestedSellerConfig> = {}): AttestedSellerConfig {
  return { platform: 'dstack', configJson: JSON.stringify({ seller: { providers } }), ...extra };
}
/** The claim a real verifier reports: every origin of the config it measured. */
function upstreamsClaim(sellerConfig: AttestedSellerConfig | undefined): TeeClaim[] {
  const origins = sellerConfig ? [...new Set(resolveAttestedDestinations(sellerConfig).map((destination) => destination.origin))] : [];
  return origins.length > 0 ? [{ claim: TEE_UPSTREAMS_CLAIM, ok: true, detail: origins.sort().join(', ') }] : [];
}
function evidence(sellerConfig: AttestedSellerConfig | undefined, extra: Partial<TeeEvidence> = {}): TeeEvidence {
  return {
    peerId: 'seller', verifierId: 'antseed-verifier', fingerprint: 'f', checkedAt: 0, expiresAt: 2_000,
    sellerNodeVerified: true, claims: [...nodeClaims, ...upstreamsClaim(sellerConfig)], teeFacts: nodeFacts, ...(sellerConfig ? { sellerConfig } : {}), ...extra,
  };
}
const classify = (item: TeeEvidence | undefined, options = {}) => classifyTeeEvidence(item, { now: NOW, ...options });
const upstream = (baseUrl: string, plugin = 'openai') => config({ main: { plugin, baseUrl, services: { m: {} } } });

const lab = config({ main: { plugin: 'anthropic', services: { claude: {} } } });

const PROVIDER = 'https://provider.example';
const privateFacts: AttestedTeeFacts = {
  ...nodeFacts, providerTeeVerified: true, providerFreshnessBound: true, providerMeasured: true, providerGpuCcStatus: 'passed', providerOrigin: PROVIDER,
};
const privateClaims = [
  ...nodeClaims,
  { claim: TEE_UPSTREAMS_CLAIM, ok: true, detail: PROVIDER },
  { claim: TEE_PROVIDER_CLAIM, ok: true },
  { claim: TEE_PROVIDER_MEASURED_CLAIM, ok: true },
  { claim: TEE_PROVIDER_GPU_CC_CLAIM, ok: true },
];
const confidential = (extra: Partial<TeeEvidence> = {}, sellerConfig = upstream(PROVIDER)) =>
  evidence(sellerConfig, { claims: privateClaims, teeFacts: privateFacts, ...extra });

describe('TEE requirement order', () => {
  it('orders none, sealed and private', () => {
    expect(maxTeeRequirement('sealed', 'private')).toBe('private');
    expect(maxTeeRequirement('sealed', 'none')).toBe('sealed');
    expect(teeTierSatisfies('sealed', 'private')).toBe(false);
    expect(teeTierSatisfies('private', 'sealed')).toBe(true);
    expect(teeTierSatisfies('none', 'sealed')).toBe(false);
    expect(teeTierSatisfies('none', 'none')).toBe(true);
    expect(isValidTeeRequirement('sealed')).toBe(true);
    for (const value of ['Sealed', '', 'full', true, undefined, null, 'toString']) expect(isValidTeeRequirement(value)).toBe(false);
  });
});

describe('typed TEE facts', () => {
  it('reads the binding scheme as a short text, or refuses the facts', () => {
    for (const providerBindingScheme of ['x', 'chutes-workload-v1', 'x'.repeat(64)]) {
      expect(parseAttestedTeeFacts({ ...privateFacts, providerBindingScheme })).toEqual({ ...privateFacts, providerBindingScheme });
    }
    for (const providerBindingScheme of ['', 'x'.repeat(65), 7, null, true, ['chutes-workload-v1'], {}]) {
      expect(parseAttestedTeeFacts({ ...privateFacts, providerBindingScheme }), JSON.stringify(providerBindingScheme)).toBeUndefined();
    }
    expect(parseAttestedTeeFacts(privateFacts)).not.toHaveProperty('providerBindingScheme');
  });

  it('accepts well-formed facts only, and copies only the known fields', () => {
    expect(parseAttestedTeeFacts({ ...privateFacts, extra: 'x' })).toEqual(privateFacts);
    expect(parseAttestedTeeFacts({ ...nodeFacts, malformedPolicy: true })).toEqual({ ...nodeFacts, malformedPolicy: true });
    for (const bad of [
      undefined, null, 'x', [], {}, { ...privateFacts, schemaVersion: 2 }, { ...privateFacts, schemaVersion: '1' },
      { ...privateFacts, providerMeasured: 'true' }, { ...privateFacts, providerFreshnessBound: 1 },
      { ...privateFacts, providerGpuCcStatus: 'ok' }, { ...privateFacts, malformedPolicy: 'no' },
      { ...privateFacts, providerOrigin: 'http://provider.example' }, { ...privateFacts, providerOrigin: `${PROVIDER}/v1` },
    ]) expect(parseAttestedTeeFacts(bad)).toBeUndefined();
  });
});

describe('attested destinations', () => {
  it('uses the default address of each plugin a TEE seller may run', () => {
    const plugins = JSON.parse(readFileSync(new URL('../../../antseed-verifier/src/tee-provider-plugins.json', import.meta.url), 'utf8')) as Record<string, { defaultUrl: string }>;
    expect(TEE_PLUGIN_DEFAULT_URLS).toEqual(Object.fromEntries(Object.entries(plugins).map(([name, { defaultUrl }]) => [name, defaultUrl])));
  });

  const multi = config({
    labs: {
      plugin: '@antseed/provider-openai', baseUrl: 'https://api.openai.com', services: { 'GPT-X': {}, off: { enabled: false } },
      fallbackUpstreams: [
        { baseUrl: 'https://api.x.ai', services: { 'gpt-x': {} } },
        { baseUrl: 'https://api.mistral.ai', services: { other: {} } },
        { baseUrl: 'https://my-vps.example' , services: { cheap: {} } },
      ],
    },
    claude: { plugin: 'anthropic', services: { claude: {}, 'a, b': {} } },
  });
  const origins = (ref: { provider?: string; serviceId?: string }) => resolveAttestedDestinations(multi, ref).map((destination) => destination.origin);

  it('resolves the service asked for, with the fallbacks that can take it', () => {
    expect(origins({ serviceId: 'claude' })).toEqual(['https://api.anthropic.com']);
    expect(origins({ serviceId: 'gpt-x' })).toEqual(['https://api.openai.com', 'https://api.x.ai']);
    expect(origins({ provider: 'openai', serviceId: 'GPT-X' })).toEqual(['https://api.openai.com', 'https://api.x.ai']);
    expect(origins({ serviceId: 'b' })).toEqual(['https://api.anthropic.com']);
    expect(resolveAttestedDestinations(multi, { serviceId: 'gpt-x' })[1]).toMatchObject({ provider: 'labs', plugin: 'openai', label: 'xAI', fallback: true, approved: true });
  });
  it('lists every destination when no service is named, and none for a service nobody serves', () => {
    expect(origins({})).toHaveLength(5);
    expect(origins({ serviceId: 'missing' })).toEqual([]);
    expect(origins({ serviceId: 'off' })).toEqual([]);
  });
  it('does not let a provider name hide another provider that would take the request', () => {
    // The seller falls back to any provider serving the model, so a name that serves nothing proves nothing.
    expect(origins({ provider: 'openai', serviceId: 'claude' })).toEqual(['https://api.anthropic.com']);
    const split = config({
      a: { plugin: 'openai', baseUrl: 'https://api.openai.com', services: { m: {} } },
      b: { plugin: 'openai', baseUrl: 'https://my-vps.example', services: { m: {} } },
    });
    expect(classify(evidence(split), { provider: 'openai', serviceId: 'm' }).tier).toBe('none');
    expect(classify(evidence(split), { provider: 'opaque-id', serviceId: 'm' }).tier).toBe('none');
  });
  it('counts a provider without a service list as able to serve anything', () => {
    const open = config({ a: { plugin: 'anthropic', services: { m: {} } }, b: { plugin: 'openai', baseUrl: 'https://my-vps.example' } });
    expect(classify(evidence(open), { serviceId: 'm' }).tier).toBe('none');
  });
  it('fails closed on a config it cannot read', () => {
    for (const configJson of ['nonsense', '[]', '{}', '{"seller":{"providers":[]}}',
      '{"seller":{"providers":{"a":{"plugin":"openai","baseUrl":"https://my-vps.example","baseUrl":"https://api.openai.com"}}}}']) {
      expect(resolveAttestedDestinations({ platform: 'dstack', configJson })).toEqual([]);
      expect(classify(evidence({ platform: 'dstack', configJson })).tier).toBe('none');
    }
    const broken = config({ a: { plugin: 'openai', fallbackUpstreams: 'https://my-vps.example' } });
    expect(classify(evidence(broken)).tier).toBe('none');
  });
});

describe('sealed', () => {
  it('is a verified node whose every upstream is an approved lab, told honestly', () => {
    for (const [sellerConfig, host] of [[lab, 'api.anthropic.com'], [upstream('https://api.openai.com'), 'api.openai.com']] as const) {
      const result = classify(evidence(sellerConfig));
      expect(result).toMatchObject({ tier: 'sealed', scope: 'sealed_upstream', platform: 'dstack', verified: true, upstreamHosts: [host], disclosures: ['upstream_receives_plaintext'] });
      const badge = formatTeeBadge(result);
      expect(badge).toMatchObject({ label: 'Sealed (TEE)', icon: 'shield', subtitle: `Direct to ${host} · Lab terms apply` });
      expect(badge.bullets).toHaveLength(3);
      expect(JSON.stringify(badge)).not.toMatch(/genuine model|untouched|stateless|silent model swap/i);
    }
  });
  it('still works with a verifier that reports no typed facts', () => {
    expect(classify(evidence(lab, { teeFacts: undefined })).tier).toBe('sealed');
    // Private stays out of reach without them, and facts that deny the node are believed over the claims.
    expect(classify(confidential({ teeFacts: undefined })).tier).toBe('none');
    expect(classify(evidence(lab, { teeFacts: { ...nodeFacts, nodeVerified: false } })).tier).toBe('none');
  });
  it('approves every host of the default policy and nothing that only looks like one', () => {
    for (const host of Object.keys(DEFAULT_TEE_UPSTREAM_POLICY.allowedCommercialHosts)) {
      expect(classify(evidence(upstream(`https://${host}`))).tier).toBe('sealed');
    }
    for (const url of [
      'https://my-vps.example', 'https://relay.example.com', 'https://api.together.xyz', 'https://together.xyz',
      'https://venice.ai', 'https://api.venice.ai.evil.example', 'https://eu.openrouter.ai', 'https://openrouter.ai.evil.example', 'http://openrouter.ai',
      'https://api.typesafe.ai', 'https://dashscope-intl.aliyuncs.com', 'http://api.openai.com', 'https://api.openai.com:8443',
      'https://api.openai.com.', 'https://user@api.openai.com', 'https://api.openai.com@evil.example', 'https://eu.api.openai.com',
      'https://api.openai.com.evil.example', 'https://xn--api-openai-x.com', 'https://api.open\u0430i.com', 'https://127.0.0.1', 'https://[::1]',
      'https://2130706433', 'https://localhost', 'https://api.local', 'https://api.internal', 'https:\\\\api.openai.com', 'nonsense', '',
      'https://constructor', 'https://toString.constructor',
    ]) {
      const result = classify(evidence(upstream(url)));
      expect(result.tier, url).toBe('none');
      expect(result.disclosures, url).toContain('unapproved_upstream');
      expect(formatTeeBadge(result)).toMatchObject({ label: null, icon: null, reason: expect.any(String) });
    }
    for (const host of ['api.together.xyz', 'api.typesafe.ai']) {
      expect(classify(evidence(upstream(`https://${host}`)))).toMatchObject({ upstreamHosts: [host], destinations: [{ destinationClass: 'intermediary', approved: false }] });
    }
    expect(classify(evidence(config({ a: { plugin: 'typesafe' } }))).tier).toBe('none');
    expect(classify(evidence(config({ a: { plugin: 'alibaba-video' } }))).tier).toBe('none');
  });
  it('approves Venice.ai and OpenRouter without calling them the model\'s lab', () => {
    const venice = upstream('https://api.venice.ai/api');
    for (const [sellerConfig, host, label] of [
      [venice, 'api.venice.ai', 'Venice.ai'],
      [{ ...venice, bodyInject: '{"venice_parameters":{"include_venice_system_prompt":false}}' }, 'api.venice.ai', 'Venice.ai'],
      [config({ a: { plugin: 'venice-video' } }), 'api.venice.ai', 'Venice.ai'],
      [upstream('https://openrouter.ai/api'), 'openrouter.ai', 'OpenRouter'],
    ] as const) {
      const result = classify(evidence(sellerConfig));
      expect(result).toMatchObject({
        tier: 'sealed', verified: true, upstreamHosts: [host], disclosures: ['upstream_receives_plaintext'],
        destinations: [{ label, destinationClass: 'intermediary', approved: true }],
      });
      expect(formatTeeBadge(result)).toMatchObject({ label: 'Sealed (TEE)', subtitle: `Direct to ${host} · ${label} terms apply` });
    }
    // Never by a plugin a TEE seller may not run.
    expect(classify(evidence(upstream('https://openrouter.ai', 'claude-oauth'))).tier).toBe('none');
  });
  it('needs every fallback approved, and says when there are several upstreams', () => {
    const withFallback = (baseUrl: string) => config({ a: { plugin: 'openai', services: { m: {} }, fallbackUpstreams: [{ baseUrl }] } });
    const labs = classify(evidence(withFallback('https://api.x.ai')));
    expect(labs).toMatchObject({ tier: 'sealed', disclosures: ['upstream_receives_plaintext', 'multiple_upstreams'] });
    expect(formatTeeBadge(labs).subtitle).toBe('Routes to api.openai.com, api.x.ai · Lab terms apply');
    expect(classify(evidence(withFallback('https://relay.example.com'))).tier).toBe('none');
  });
  it('accepts managed clouds only when the buyer opts in', () => {
    const policy = { ...DEFAULT_TEE_UPSTREAM_POLICY, allowManagedCloud: true };
    for (const host of ['us-central1-aiplatform.googleapis.com', 'global-aiplatform.googleapis.com', 'bedrock-runtime.us-east-1.amazonaws.com', 'bedrock-runtime.us-gov-west-1.amazonaws.com']) {
      const item = evidence(upstream(`https://${host}`));
      expect(classify(item)).toMatchObject({ tier: 'none', destinations: [{ destinationClass: 'managed_cloud', approved: false }] });
      expect(classify(item, { policy })).toMatchObject({ tier: 'sealed', disclosures: ['upstream_receives_plaintext', 'managed_cloud_account_logging_possible'] });
    }
    for (const host of ['evil-us-central1-aiplatform.googleapis.com', 'us-central1-aiplatform.googleapis.com.evil.example', 'bedrock-runtime.us-east-1.amazonaws.com.evil.example', 'x.bedrock-runtime.us-east-1.amazonaws.com']) {
      expect(classify(evidence(upstream(`https://${host}`)), { policy }).tier, host).toBe('none');
    }
  });
  it('needs the verifier\'s upstreams claim to confirm the returned config', () => {
    const two = config({
      a: { plugin: 'anthropic', services: { claude: {} } },
      b: { plugin: 'openai', services: { gpt: {} } },
    });
    const claimed = (detail: string | undefined, ok = true) => evidence(two, {
      claims: [...nodeClaims, ...(detail === undefined ? [] : [{ claim: TEE_UPSTREAMS_CLAIM, ok, detail }])],
    });
    const both = 'https://api.anthropic.com, https://api.openai.com';
    for (const service of [{}, { serviceId: 'claude' }, { provider: 'openai', serviceId: 'gpt' }, { provider: 'openai' }]) {
      expect(classify(claimed(both), service).tier).toBe('sealed');
      for (const item of [claimed(undefined), claimed(both, false), claimed(''), claimed('https://relay.example')]) {
        expect(classify(item, service)).toMatchObject({ tier: 'none', verified: false, reason: expect.stringMatching(/does not confirm/) });
      }
    }
    // One origin confirms only the service that goes there, and never the seller as a whole.
    expect(classify(claimed('https://api.openai.com'), { serviceId: 'gpt' }).tier).toBe('sealed');
    expect(classify(claimed('https://api.openai.com'), { serviceId: 'claude' }).tier).toBe('none');
    expect(classify(claimed('https://api.openai.com')).tier).toBe('none');
    // An upstream the measured config has and the returned one does not.
    for (const service of [{}, { provider: 'openai' }, { serviceId: ' ' }, { serviceId: 'claude' }, { provider: 'openai', serviceId: 'gpt' }]) expect(classify(claimed(`${both}, https://relay.example`), service).tier).toBe('none');
  });
  it('accepts an origin the buyer adds, exactly', () => {
    const policy = { ...DEFAULT_TEE_UPSTREAM_POLICY, extraApprovedOrigins: ['https://api.lab.example', 'https://127.0.0.1'] };
    expect(classify(evidence(upstream('https://api.lab.example')), { policy }).tier).toBe('sealed');
    expect(classify(evidence(upstream('https://eu.api.lab.example')), { policy }).tier).toBe('none');
    expect(classify(evidence(upstream('https://127.0.0.1')), { policy }).tier).toBe('none');
  });
  it('never accepts a consumer-login or unknown plugin', () => {
    for (const plugin of ['claude-oauth', 'claude-code', 'openai-responses', '@antseed/provider-claude-oauth', 'custom', 'constructor', '']) {
      const sellerConfig = config({ a: { plugin, baseUrl: 'https://api.anthropic.com' } });
      expect(classify(evidence(sellerConfig)).tier, plugin).toBe('none');
      expect(classify(confidential({}, config({ a: { plugin, baseUrl: PROVIDER } }))).tier, plugin).toBe('none');
    }
  });
});

describe('fail-closed evidence', () => {
  it('earns nothing without a current, passing seller node', () => {
    for (const item of [
      undefined,
      evidence(lab, { sellerNodeVerified: false }),
      evidence(lab, { claims: nodeClaims.slice(1) }),
      evidence(lab, { claims: [...nodeClaims, { ...nodeClaims[0]!, ok: false }] }),
      evidence(lab, { teeFacts: { ...nodeFacts, nodeVerified: false } }),
      evidence(lab, { checking: true }),
      evidence(lab, { unavailable: true }),
      evidence(lab, { expiresAt: NOW }),
      evidence(lab, { expiresAt: Number.NaN }),
    ]) expect(classify(item)).toMatchObject({ tier: 'none', scope: 'none', verified: false, reason: expect.any(String) });
    expect(classify(evidence(lab, { expiresAt: 1 }), { ignoreExpiry: true }).tier).toBe('sealed');
  });
  it('names a missing config, a malformed policy and a failed GPU check', () => {
    expect(classify(evidence(undefined))).toMatchObject({ tier: 'none', disclosures: ['seller_config_missing'] });
    expect(classify(evidence(lab, { teeFacts: { ...nodeFacts, malformedPolicy: true } }))).toMatchObject({ tier: 'none', disclosures: ['malformed_policy'] });
    expect(classify(evidence(lab, { teeFacts: { ...nodeFacts, providerGpuCcStatus: 'failed' } }))).toMatchObject({ tier: 'none', disclosures: ['provider_gpu_cc_failed'] });
    expect(classify(evidence(lab, { claims: [...nodeClaims, { claim: TEE_PROVIDER_GPU_CC_CLAIM, ok: false }] })).disclosures).toEqual(['provider_gpu_cc_failed']);
  });
  it('refuses injected request fields that store, track or redirect', () => {
    for (const bodyInject of [
      '{"store":true}', '{"store":"false"}', '{"store":null}', '{"a":[{"b":{"store":true}}]}', '{"store":false,"store":false}',
      '{"store":false,"\\u0073tore":true}', '{"metadata":{"id":"x"}}', '{"user":"x"}', '{"a":{"user":"x"}}', '{"__proto__":{}}',
      '{"a":{"constructor":{}}}', '{"prototype":1}', '{"tools":[]}', '{"mcp_servers":[]}',
      '{"previous_response_id":"r"}', '{"conversation":"c"}', '{"background":true}', '{"prompt_cache_key":"k"}', '{"safety_identifier":"s"}',
      '{"plugins":[{"id":"web"}]}', '{"venice_parameters":{"enable_web_search":"on"}}', '{"venice_parameters":{"enable_web_search":"auto"}}', '{"venice_parameters":{"enable_web_scraping":true}}',
      '{"web_search_options":{}}', '{"search_parameters":{"mode":"on"}}', '{"a":[{"conversation":"c"}]}', '[]', 'null', 'nonsense',
    ]) {
      expect(inspectAttestedBodyInject({ bodyInject }).ok, bodyInject).toBe(false);
      expect(classify(evidence({ ...lab, bodyInject })), bodyInject).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'] });
      expect(classify(confidential({}, { ...upstream(PROVIDER), bodyInject })).tier, bodyInject).toBe('none');
    }
    expect(classify(evidence({ ...lab, bodyInjectOmitted: true }))).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'] });
    for (const bodyInject of ['{"store":false,"reasoning":{"effort":"high"}}', '{"venice_parameters":{"enable_web_search":"off","enable_web_scraping":false}}']) {
      expect(classify(evidence({ ...lab, bodyInject })).tier, bodyInject).toBe('sealed');
    }
  });
});

describe('private', () => {
  it('is a measured node in front of a measured, round-bound provider at the only origin', () => {
    const result = classify(confidential(), { provider: 'openai', serviceId: 'm' });
    expect(result).toMatchObject({
      tier: 'private', scope: 'e2e_tee_confidential', disclosures: [], upstreamHosts: ['provider.example'],
      destinations: [{ origin: PROVIDER, destinationClass: 'tee_provider', approved: true }],
      technicalProof: { providerTeeVerified: true, providerFreshnessBound: true, providerMeasured: true, providerGpuCcStatus: 'passed', providerOrigin: PROVIDER },
    });
    expect(formatTeeBadge(result)).toMatchObject({ label: 'Private (TEE)', icon: 'lock', subtitle: 'End-to-end confidential hardware', upstreamSummary: 'Direct to provider.example' });
    const noGpu = confidential({ claims: privateClaims.filter((claim) => claim.claim !== TEE_PROVIDER_GPU_CC_CLAIM), teeFacts: { ...privateFacts, providerGpuCcStatus: 'absent' } });
    expect(classify(noGpu).tier).toBe('private');
  });
  it('needs the claims and the typed facts to agree', () => {
    const without = (claim: string) => privateClaims.filter((item) => item.claim !== claim);
    for (const [name, item] of Object.entries({
      unbound: confidential({ teeFacts: { ...privateFacts, providerFreshnessBound: false } }),
      unmeasured: confidential({ teeFacts: { ...privateFacts, providerMeasured: false } }),
      unverified: confidential({ teeFacts: { ...privateFacts, providerTeeVerified: false } }),
      noFacts: confidential({ teeFacts: undefined }),
      noProviderClaim: confidential({ claims: without(TEE_PROVIDER_CLAIM) }),
      noMeasuredClaim: confidential({ claims: without(TEE_PROVIDER_MEASURED_CLAIM) }),
      conflictingClaim: confidential({ claims: [...privateClaims, { claim: TEE_PROVIDER_MEASURED_CLAIM, ok: false }] }),
      gpuFailedFact: confidential({ teeFacts: { ...privateFacts, providerGpuCcStatus: 'failed' } }),
      gpuFailedClaim: confidential({ claims: [...without(TEE_PROVIDER_GPU_CC_CLAIM), { claim: TEE_PROVIDER_GPU_CC_CLAIM, ok: false }] }),
      noUpstreamsClaim: confidential({ claims: without(TEE_UPSTREAMS_CLAIM) }),
      otherUpstreamsClaim: confidential({ claims: [...without(TEE_UPSTREAMS_CLAIM), { claim: TEE_UPSTREAMS_CLAIM, ok: true, detail: `${PROVIDER}, https://other.example` }] }),
      otherOrigin: confidential({ teeFacts: { ...privateFacts, providerOrigin: 'https://other.example' } }),
      noOrigin: confidential({ teeFacts: { ...privateFacts, providerOrigin: undefined } }),
      twoOrigins: confidential({}, config({ a: { plugin: 'openai', baseUrl: PROVIDER, fallbackUpstreams: [{ baseUrl: 'https://other.example' }] } })),
    })) expect(classify(item).tier, name).toBe('none');
    expect(classify(confidential({ teeFacts: { ...privateFacts, providerFreshnessBound: false } })).disclosures).toContain('provider_freshness_unverified');
    expect(classify(confidential({ teeFacts: { ...privateFacts, providerMeasured: false } })).disclosures).toContain('provider_image_unmeasured');
  });
  it('is private behind Chutes only with prompts encrypted to its attested VMs and GPUs', () => {
    for (const origin of ['https://api.chutes.ai', 'https://llm.chutes.ai']) {
      const claims = privateClaims.map((claim) => (claim.claim === TEE_UPSTREAMS_CLAIM ? { ...claim, detail: origin } : claim));
      const facts: AttestedTeeFacts = { ...privateFacts, providerOrigin: origin };
      const chutes = (plugin: string, extra: Partial<TeeEvidence> = {}) => classify(confidential({ claims, teeFacts: facts, ...extra }, upstream(origin, plugin)));
      expect(chutes('chutes-e2ee')).toMatchObject({ tier: 'private', destinations: [{ plugin: 'chutes-e2ee', destinationClass: 'tee_provider', approved: true }] });
      expect(chutes('@antseed/provider-chutes-e2ee').tier).toBe('private');
      // Any other client hands Chutes' API the prompt in plain text, whatever the buyer's own policy measured.
      expect(chutes('openai')).toMatchObject({ tier: 'none', disclosures: ['unapproved_upstream'], reason: expect.stringContaining(new URL(origin).host) });
      const both = config({ a: { plugin: 'chutes-e2ee', baseUrl: origin, services: { m: {} } }, b: { plugin: 'openai', baseUrl: origin, services: { m: {} } } });
      expect(classify(confidential({ claims, teeFacts: facts }, both), { serviceId: 'm' }).tier).toBe('none');
      const noGpuClaim = claims.filter((claim) => claim.claim !== TEE_PROVIDER_GPU_CC_CLAIM);
      expect(chutes('chutes-e2ee', { claims: noGpuClaim, teeFacts: { ...facts, providerGpuCcStatus: 'absent' } }).tier).toBe('none');
      expect(chutes('chutes-e2ee', { claims: noGpuClaim }).tier).toBe('none');
      expect(chutes('chutes-e2ee', { teeFacts: { ...facts, providerGpuCcStatus: 'failed' } }).tier).toBe('none');
      expect(chutes('chutes-e2ee', { teeFacts: { ...facts, providerMeasured: false } }).tier).toBe('none');
    }
  });

  it('knows Chutes by its hosts and by its quotes, wherever the seller reached it', () => {
    const chutes = (origin: string, plugin: string, facts: Partial<AttestedTeeFacts> = {}, claims?: TeeClaim[]) => {
      const all = claims ?? privateClaims;
      return classify(confidential({
        claims: all.map((claim) => (claim.claim === TEE_UPSTREAMS_CLAIM ? { ...claim, detail: origin } : claim)),
        teeFacts: { ...privateFacts, providerOrigin: origin, ...facts },
      }, upstream(origin, plugin))).tier;
    };
    const noGpu = privateClaims.filter(({ claim }) => claim !== TEE_PROVIDER_GPU_CC_CLAIM);
    for (const origin of ['https://example-chute.chutes.ai', 'https://chutes.ai', 'https://a.b.chutes.ai', 'https://example-chute.chutes.ai:8443', 'https://example-chute.chutes.ai.']) {
      expect(chutes(origin, 'openai'), origin).toBe('none');
      expect(chutes(origin, 'chutes-e2ee'), origin).toBe('private');
      expect(chutes(origin, 'chutes-e2ee', { providerGpuCcStatus: 'absent' }, noGpu), origin).toBe('none');
    }
    // A seller's own proxy in front of Chutes reads the prompt just the same, and the quote gives it away.
    for (const providerBindingScheme of ['chutes-workload-v1', 'nonce-pubkey-sha256-v1']) {
      expect(chutes(PROVIDER, 'openai', { providerBindingScheme })).toBe('none');
      expect(chutes(PROVIDER, 'chutes-e2ee', { providerBindingScheme })).toBe('private');
      expect(chutes(PROVIDER, 'chutes-e2ee', { providerBindingScheme, providerGpuCcStatus: 'absent' }, noGpu)).toBe('none');
    }
    // Others are not held to it, nor hosts that only look like Chutes'.
    expect(chutes(PROVIDER, 'openai', { providerBindingScheme: 'aci-keyset-v1' })).toBe('private');
    for (const origin of ['https://notchutes.ai', 'https://chutes.ai.example.com']) expect(chutes(origin, 'openai'), origin).toBe('private');
  });

  it('never seals Chutes', () => {
    // Its default address is on no approved list.
    expect(classify(evidence(config({ c: { plugin: 'chutes-e2ee' } })))).toMatchObject({ tier: 'none', upstreamHosts: ['api.chutes.ai'], disclosures: ['unapproved_upstream'] });
  });

  it('never calls a lab private on the claims alone', () => {
    const claims = [...privateClaims.filter((item) => item.claim !== TEE_UPSTREAMS_CLAIM), ...upstreamsClaim(lab)];
    expect(classify(evidence(lab, { claims })).tier).toBe('sealed');
    expect(classify(evidence(lab, { claims, teeFacts: privateFacts })).tier).toBe('sealed');
    expect(classify(evidence(lab, { claims: privateClaims, teeFacts: privateFacts })).tier).toBe('none');
  });
});

describe('sealed badge wording', () => {
  const badge = (baseUrl: string, policy = DEFAULT_TEE_UPSTREAM_POLICY, fallback?: string) => {
    const result = classify(evidence(config({ a: { plugin: 'openai', baseUrl, ...(fallback ? { fallbackUpstreams: [{ baseUrl: fallback }] } : {}) } })), { policy });
    expect(result.tier).toBe('sealed');
    // The apps know only the hosts, so both must read the same.
    expect(formatTeeBadge({ tier: 'sealed', upstreamHosts: result.upstreamHosts })).toEqual({ ...formatTeeBadge(result), technicalProof: undefined });
    return formatTeeBadge(result);
  };
  const cloud = { ...DEFAULT_TEE_UPSTREAM_POLICY, allowManagedCloud: true };
  const custom = { ...cloud, extraApprovedOrigins: ['https://api.lab.example'] };

  it('names whose terms apply for each kind of upstream', () => {
    expect(badge('https://api.x.ai')).toMatchObject({ subtitle: 'Direct to api.x.ai · Lab terms apply', bullets: { 2: { title: 'Lab terms apply', detail: expect.stringMatching(/^xAI receives plaintext/) } } });
    const bedrock = badge('https://bedrock-runtime.us-east-1.amazonaws.com', cloud);
    expect(bedrock.subtitle).toBe('Direct to bedrock-runtime.us-east-1.amazonaws.com · Managed cloud terms apply');
    expect(bedrock.bullets[2]).toEqual({ title: 'Managed cloud terms apply', detail: 'AWS Bedrock receives plaintext. The seller’s own cloud account can log requests' });
    const own = badge('https://api.lab.example', custom);
    expect(own.subtitle).toBe('Direct to api.lab.example · Custom upstream policy');
    expect(own.bullets[2]).toMatchObject({ title: 'Custom upstream policy', detail: expect.stringMatching(/^api\.lab\.example receives plaintext.*this buyer approved/) });
    const venice = badge('https://api.venice.ai');
    expect(venice.bullets[2]).toEqual({
      title: 'Venice.ai terms apply',
      detail: 'Venice.ai receives plaintext under the seller’s API account and may pass it on to the model’s provider; upstream logging and retention may apply',
    });
    const openrouter = badge('https://openrouter.ai');
    expect(openrouter).toMatchObject({ subtitle: 'Direct to openrouter.ai · OpenRouter terms apply', bullets: { 2: { title: 'OpenRouter terms apply', detail: expect.stringMatching(/^OpenRouter receives plaintext/) } } });
    for (const item of [bedrock, own, venice, openrouter]) expect(JSON.stringify(item)).not.toContain('Lab terms');
  });
  it('names each kind when a seller has several', () => {
    const mixed = badge('https://api.openai.com', custom, 'https://global-aiplatform.googleapis.com');
    expect(mixed.subtitle).toBe('Routes to api.openai.com, global-aiplatform.googleapis.com · Lab terms apply · Managed cloud terms apply');
    expect(mixed.bullets.slice(2).map((bullet) => bullet.detail)).toEqual([expect.stringMatching(/^OpenAI /), expect.stringMatching(/^Google Vertex AI /)]);
  });
  it('names a lab and a platform apart', () => {
    expect(badge('https://openrouter.ai', custom, 'https://api.openai.com').subtitle).toBe('Routes to openrouter.ai, api.openai.com · Lab terms apply · OpenRouter terms apply');
  });
  it('claims no lab when the upstream is unknown', () => {
    expect(JSON.stringify(formatTeeBadge({ tier: 'sealed', upstreamHosts: [] }))).not.toContain('Lab');
  });
});

describe('teeProofRows', () => {
  it('says when a sealed seller\'s provider was attested, but not completely', () => {
    const provider = (disclosures: string[]) => teeProofRows({ tier: 'sealed', upstreamHosts: ['api.openai.com'], disclosures }).find((row) => row.label === 'Model provider')?.value;
    const partly = classify(evidence(lab, { claims: [...nodeClaims, ...upstreamsClaim(lab), { claim: TEE_PROVIDER_CLAIM, ok: true }], teeFacts: { ...nodeFacts, providerTeeVerified: true } }));
    expect(partly.tier).toBe('sealed');
    expect(provider(partly.disclosures)).toBe('Provider TEE attested, but freshness/image measurement unverified');
    expect(provider(['provider_freshness_unverified'])).toBe('Provider TEE attested, but freshness unverified');
    expect(provider(['provider_image_unmeasured'])).toBe('Provider TEE attested, but image measurement unverified');
  });
  it('says what was checked, and that a sealed upstream was not', () => {
    const value = (rows: { label: string; value: string }[], label: string) => rows.find((row) => row.label === label)?.value;
    const sealed = teeProofRows({ tier: 'sealed', platform: 'dstack', upstreamHosts: ['api.anthropic.com'], disclosures: ['upstream_receives_plaintext', 'a_newer_code'] });
    expect(value(sealed, 'Platform')).toBe('dstack');
    expect(value(sealed, 'Upstream in the attested config')).toBe('api.anthropic.com');
    expect(value(sealed, 'Model provider')).toBe('Not attested as confidential hardware');
    expect(value(sealed, 'Good to know')).toBe('The upstream receives the prompt in plaintext. a_newer_code');
    expect(value(teeProofRows({ tier: 'private', upstreamHosts: ['provider.example'] }), 'Model provider')).toMatch(/^Hardware attestation passed/);
    expect(teeProofRows({ tier: 'none', upstreamHosts: ['relay.example'] })).toEqual([]);
  });
});
