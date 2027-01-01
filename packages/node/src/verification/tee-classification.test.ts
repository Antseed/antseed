import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  classifyTeeEvidence,
  DEFAULT_TEE_UPSTREAM_POLICY,
  effectiveTeeLevel,
  formatTeeBadge,
  inspectAttestedBodyInject,
  isValidTeeRequirement,
  maxTeeRequirement,
  parseAttestedTeeFacts,
  parseTeeResponseFields,
  prepareTeeEvidence,
  requestedTeeLevel,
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

it('reads teeLevel and the older requireTee as one level, the stricter of the two', () => {
  for (const asked of [null, undefined, {}, { requireTee: false }, { teeLevel: 'none' }, { teeLevel: 'platinum' }]) expect(effectiveTeeLevel(asked)).toBe('none');
  for (const asked of [{ requireTee: true }, { teeLevel: 'sealed' }, { requireTee: true, teeLevel: 'none' }, { requireTee: true, teeLevel: 'platinum' }]) expect(effectiveTeeLevel(asked)).toBe('sealed');
  for (const requireTee of [true, false, undefined]) expect(effectiveTeeLevel({ requireTee, teeLevel: 'private' })).toBe('private');
});

describe('typed TEE facts', () => {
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
  it('are read from the config once for a verdict, whatever service it is for', () => {
    let reads = 0;
    const counted: AttestedSellerConfig = { platform: 'dstack', get configJson() { reads += 1; return multi.configJson; } };
    const item = evidence(counted);
    reads = 0;
    expect(classify(item, { serviceId: 'claude' }).tier).toBe('sealed');
    expect(reads).toBe(1);
    // A listing judges every service of a seller by one verdict.
    reads = 0;
    const judge = prepareTeeEvidence(item);
    const services = [{ serviceId: 'claude' }, { serviceId: 'gpt', provider: 'openai' }, { serviceId: 'nobody-serves-this' }, {}];
    const judged = services.map((service) => judge(service, NOW));
    expect(reads).toBe(1);
    expect(judged).toEqual(services.map((service) => classify(item, service)));
    expect(judge({ serviceId: 'claude' }, item.expiresAt)).toMatchObject({ tier: 'none', reason: 'The attestation is out of date' });
  });
  it('are judged from the evidence, whatever a caller does to an earlier result', () => {
    const judge = prepareTeeEvidence(evidence(lab));
    const first = judge({}, NOW);
    for (const destination of first.destinations) destination.approved = false;
    first.destinations[0]!.origin = 'https://my-vps.example';
    first.technicalProof.sellerNodeVerified = false;
    first.technicalProof.claims.forEach((claim) => { claim.ok = false; });
    expect(judge({ serviceId: 'claude' }, NOW)).toEqual(classify(evidence(lab), { serviceId: 'claude' }));
    expect(judge({ serviceId: 'claude' }, NOW).tier).toBe('sealed');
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

describe('the TEE fields of a response', () => {
  it('are read as sent, without what is malformed', () => {
    const fields = { teeTier: 'sealed', teeUpstreams: ['api.example.com'], teeDisclosures: ['upstream_receives_plaintext'], teePlatform: 'dstack' };
    expect(parseTeeResponseFields({ ...fields, peerId: '<peerId>' })).toEqual(fields);
    expect(parseTeeResponseFields({ teeTier: 'none', teeUpstreams: ['relay.example', 7], teeDisclosures: 'x', teePlatform: 'other' }))
      .toEqual({ teeTier: 'none', teeUpstreams: ['relay.example'], teeDisclosures: [] });
  });
  it('are none without a tier this buyer knows', () => {
    for (const teeTier of [undefined, null, 'platinum', 1]) expect(parseTeeResponseFields({ teeTier, teeUpstreams: ['api.example.com'], teePlatform: 'dstack' })).toEqual({});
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
      'https://my-vps.example', 'https://api.together.xyz', 'https://together.xyz', 'https://eu.openrouter.ai', 'https://venice.ai',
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
    expect(classify(evidence(upstream('https://api.together.xyz')))).toMatchObject({ upstreamHosts: ['api.together.xyz'], destinations: [{ destinationClass: 'intermediary', approved: false }] });
    expect(classify(evidence(config({ a: { plugin: 'alibaba-video' } }))).tier).toBe('none');
  });
  it('approves Venice.ai and OpenRouter as platforms, on their own terms and never a lab\'s', () => {
    for (const [sellerConfig, host, label] of [
      [upstream('https://api.venice.ai/api'), 'api.venice.ai', 'Venice.ai'],
      [config({ a: { plugin: 'venice-video' } }), 'api.venice.ai', 'Venice.ai'],
      [upstream('https://openrouter.ai/api'), 'openrouter.ai', 'OpenRouter'],
    ] as const) {
      const result = classify(evidence(sellerConfig));
      expect(result).toMatchObject({ tier: 'sealed', upstreamHosts: [host], disclosures: ['upstream_receives_plaintext'], destinations: [{ destinationClass: 'intermediary', label, approved: true }] });
      const badge = formatTeeBadge(result);
      expect(badge.subtitle).toBe(`Direct to ${host} · ${label} terms apply`);
      expect(badge.bullets[2]).toMatchObject({ title: `${label} terms apply`, detail: expect.stringMatching(/receives plaintext .*may pass it on/) });
      expect(JSON.stringify(badge)).not.toMatch(/Lab terms|Custom upstream/);
      expect(formatTeeBadge({ tier: 'sealed', upstreamHosts: [host] })).toEqual({ ...badge, technicalProof: undefined });
    }
    // A buyer can still leave one out of its own policy.
    const { 'openrouter.ai': _left, ...allowedCommercialHosts } = DEFAULT_TEE_UPSTREAM_POLICY.allowedCommercialHosts;
    expect(classify(evidence(upstream('https://openrouter.ai')), { policy: { ...DEFAULT_TEE_UPSTREAM_POLICY, allowedCommercialHosts } }))
      .toMatchObject({ tier: 'none', destinations: [{ destinationClass: 'intermediary', approved: false }] });
  });
  it('accepts no web access a seller turns on at a platform', () => {
    const venice = upstream('https://api.venice.ai/api');
    const openRouter = upstream('https://openrouter.ai/api');
    for (const bodyInject of [
      '{"plugins":[{"id":"web"}]}', '{"plugins":[]}', '{"venice_parameters":{"enable_web_search":"auto"}}', '{"venice_parameters":{"enable_web_search":"on"}}',
      '{"venice_parameters":{"enable_web_search":true}}', '{"venice_parameters":{"enable_web_scraping":true}}', '{"enable_web_search":"OFF"}', '{"enable_web_scraping":null}',
    ]) {
      for (const sellerConfig of [venice, openRouter]) expect(classify(evidence({ ...sellerConfig, bodyInject })), bodyInject).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'] });
    }
    const off = '{"store":false,"venice_parameters":{"enable_web_search":"off","enable_web_scraping":false}}';
    expect(classify(evidence({ ...venice, bodyInject: off })).tier).toBe('sealed');
  });
  describe('OpenRouter\'s web-searching :online models', () => {
    const OPENROUTER = 'https://openrouter.ai/api';
    const LAB = 'https://api.openai.com';
    const ONLINE = 'vendor/model:online';
    const tiers = (sellerConfig: AttestedSellerConfig, ...serviceIds: string[]) =>
      [undefined, ...serviceIds].map((serviceId) => classify(evidence(sellerConfig), { serviceId }).tier);
    const seller = (services: unknown, baseUrl = OPENROUTER, fallbackUpstreams?: unknown[]) =>
      config({ main: { plugin: 'openai', baseUrl, services, ...(fallbackUpstreams ? { fallbackUpstreams } : {}) } });

    it('never earn Sealed by the service\'s own id, in any case', () => {
      expect(tiers(seller({ m: {} }), 'm')).toEqual(['sealed', 'sealed']);
      for (const id of ['m:online', 'vendor/m:Online', 'vendor/m:free:online', 'a, m:online']) {
        const [service] = id.split(',').slice(-1);
        expect(tiers(seller({ [id]: {} }), service!.trim()), id).toEqual(['none', 'none']);
      }
      expect(classify(evidence(seller({ 'm:online': {} })))).toMatchObject({ disclosures: ['upstream_storage_enabled'], reason: expect.stringMatching(/web search/) });
      // Other variants, and a model merely named so, search nothing.
      expect(tiers(seller({ 'm:free': {}, 'online/m-online': {} }), 'm:free')).toEqual(['sealed', 'sealed']);
    });
    it('count as the model the service is sent on as, for that service only', () => {
      const mixed = seller({ web: { upstreamModel: ONLINE }, plain: { upstreamModel: 'vendor/model' }, off: { upstreamModel: ONLINE, enabled: false } });
      expect(tiers(mixed, 'web', 'WEB', 'plain')).toEqual(['none', 'none', 'none', 'sealed']);
      // A disabled service is never sent, and an id that only looks online is replaced by its model.
      expect(tiers(seller({ plain: {}, off: { upstreamModel: ONLINE, enabled: false } }), 'plain')).toEqual(['sealed', 'sealed']);
      expect(tiers(seller({ 'm:online': { upstreamModel: 'vendor/model' } }), 'm:online')).toEqual(['sealed', 'sealed']);
      // A disabled duplicate key with a plain alias is dropped at seller startup and never masks an enabled :online service.
      expect(tiers(seller({ 'm:online': {}, 'M:ONLINE': { upstreamModel: 'vendor/model', enabled: false } }), 'm:online')).toEqual(['none', 'none']);
    });
    it('count behind a fallback, its own or the primary\'s inherited', () => {
      const own = seller({ m: {}, other: {} }, LAB, [{ baseUrl: OPENROUTER, services: { m: { upstreamModel: ONLINE }, other: {} } }]);
      expect(tiers(own, 'm', 'other')).toEqual(['none', 'none', 'sealed']);
      for (const fallback of [{ baseUrl: OPENROUTER }, { baseUrl: OPENROUTER, services: { M: {} } }]) {
        expect(tiers(seller({ m: { upstreamModel: ONLINE } }, LAB, [fallback]), 'm')).toEqual(['none', 'none']);
      }
      // The fallback's own model replaces the primary's, and one that doesn't serve the service gets no request for it.
      expect(tiers(seller({ m: { upstreamModel: ONLINE } }, LAB, [{ baseUrl: OPENROUTER, services: { m: { upstreamModel: 'vendor/model' } } }]), 'm')).toEqual(['sealed', 'sealed']);
      expect(tiers(seller({ m: { upstreamModel: ONLINE }, other: {} }, LAB, [{ baseUrl: OPENROUTER, services: { other: {} } }]), 'm', 'other')).toEqual(['sealed', 'sealed', 'sealed']);
    });
    it('count when the seller injects them into every request that reaches OpenRouter', () => {
      for (const bodyInject of [{ model: ONLINE }, { models: [ONLINE] }, { models: ['vendor/model', ONLINE] }]) {
        const injected = { bodyInject: JSON.stringify(bodyInject) };
        expect(tiers({ ...seller({ m: {} }), ...injected }, 'm'), injected.bodyInject).toEqual(['none', 'none']);
        expect(tiers({ ...seller({ m: {} }, LAB, [{ baseUrl: OPENROUTER }]), ...injected }, 'm')).toEqual(['none', 'none']);
        expect(tiers({ ...seller({ m: {} }, LAB), ...injected }, 'm')).toEqual(['sealed', 'sealed']);
      }
      expect(tiers({ ...seller({ m: {} }), bodyInject: '{"model":"vendor/model","models":["vendor/other"]}' }, 'm')).toEqual(['sealed', 'sealed']);
    });
  });
  describe('Venice models with web access turned on in their id', () => {
    const VENICE = 'https://api.venice.ai/api';
    const LAB = 'https://api.openai.com';
    const seller = (services: unknown, baseUrl = VENICE, extra: object = {}) => config({ main: { plugin: 'openai', baseUrl, services, ...extra } });
    const check = (sellerConfig: AttestedSellerConfig) => classify(evidence(sellerConfig), { serviceId: 'm' });
    const ON = [
      ':enable_web_search=on', ':enable_web_search=auto', ':enable_web_scraping=on', ':enable_web_scraping=true', ':ENABLE_WEB_SEARCH=On', ':enable_web_search', ':enable_web_search=',
      ':a=1&enable_web_search=on', ':foo:enable_web_search=on', ':enable_web_search=off&enable_web_scraping=on', ':enable_web_search=off&enable_web_search=on', ':enable%5Fweb_search=on',
    ];
    const OFF = ['', ':enable_web_search=off', ':enable_web_search=false', ':enable_web_search=OFF&enable_web_scraping=False', ':include_venice_system_prompt=false', ':foo:a=1'];

    it('never earn Sealed, as the upstream model, an injected one or the service\'s own id', () => {
      for (const options of ON) {
        const web = `venice-uncensored${options}`;
        for (const sellerConfig of [
          seller({ m: { upstreamModel: web } }),
          seller({ m: {} }, LAB, { fallbackUpstreams: [{ baseUrl: VENICE, services: { m: { upstreamModel: web } } }] }),
          { ...seller({ m: {} }), bodyInject: JSON.stringify({ model: web }) },
          { ...seller({ m: {} }), bodyInject: JSON.stringify({ models: ['venice-uncensored', web] }) },
        ]) {
          expect(check(sellerConfig), sellerConfig.configJson).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'], reason: expect.stringMatching(/Venice\.ai's web search or scraping/) });
        }
        expect(classify(evidence(seller({ [web]: {} })), { serviceId: web }).tier, web).toBe('none');
      }
    });
    it('earn it when the id leaves web access off, or never reaches Venice', () => {
      for (const options of OFF) {
        const plain = `venice-uncensored${options}`;
        expect(check(seller({ m: { upstreamModel: plain } })).tier, plain).toBe('sealed');
        expect(check({ ...seller({ m: {} }), bodyInject: JSON.stringify({ model: plain }) }).tier, plain).toBe('sealed');
      }
      const web = 'venice-uncensored:enable_web_search=on';
      expect(check(seller({ m: { upstreamModel: web } }, LAB)).tier).toBe('sealed');
      expect(check(seller({ m: {}, web: { upstreamModel: web } })).tier).toBe('sealed');
    });
  });
  it('needs every fallback approved, and says when there are several upstreams', () => {
    const withFallback = (baseUrl: string) => config({ a: { plugin: 'openai', services: { m: {} }, fallbackUpstreams: [{ baseUrl }] } });
    const labs = classify(evidence(withFallback('https://api.x.ai')));
    expect(labs).toMatchObject({ tier: 'sealed', disclosures: ['upstream_receives_plaintext', 'multiple_upstreams'] });
    expect(formatTeeBadge(labs).subtitle).toBe('Routes to api.openai.com, api.x.ai · Lab terms apply');
    expect(classify(evidence(withFallback('https://api.together.xyz'))).tier).toBe('none');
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
  it('holds a failed GPU check against the services that reach the attested provider, or against all while it names none', () => {
    const LAB = 'https://api.openai.com';
    const seller = config({
      attested: { plugin: 'openai', baseUrl: PROVIDER, services: { own: {}, mixed: {} }, fallbackUpstreams: [{ baseUrl: LAB, services: { mixed: {} } }] },
      lab: { plugin: 'anthropic', services: { claude: {} } },
    });
    const claims = [...nodeClaims, ...upstreamsClaim(seller), { claim: TEE_PROVIDER_CLAIM, ok: true }, { claim: TEE_PROVIDER_MEASURED_CLAIM, ok: true }, { claim: TEE_PROVIDER_GPU_CC_CLAIM, ok: false }];
    const failedFacts: AttestedTeeFacts = { ...privateFacts, providerGpuCcStatus: 'failed' };
    const judge = (extra: Partial<TeeEvidence> = {}) => Object.fromEntries(['own', 'mixed', 'claude', 'missing'].map((serviceId) => {
      const { tier, disclosures } = classify(evidence(seller, { claims, teeFacts: failedFacts, ...extra }), { serviceId });
      return [serviceId, disclosures.includes('provider_gpu_cc_failed') ? 'failed' : tier];
    }));
    const all = { own: 'failed', mixed: 'failed', claude: 'failed', missing: 'failed' };
    expect(judge()).toEqual({ ...all, claude: 'sealed' });
    // No verified quote says which provider the check was about.
    expect(judge({ teeFacts: { ...failedFacts, providerOrigin: undefined } })).toEqual(all);
    expect(judge({ teeFacts: { ...failedFacts, providerTeeVerified: false } })).toEqual(all);
    expect(judge({ claims: claims.filter(({ claim }) => claim !== TEE_PROVIDER_CLAIM) })).toEqual(all);
    expect(judge({ teeFacts: undefined })).toEqual(all);
  });
  it('refuses injected request fields that store, track or redirect', () => {
    for (const bodyInject of [
      '{"store":true}', '{"store":"false"}', '{"store":null}', '{"a":[{"b":{"store":true}}]}', '{"store":false,"store":false}',
      '{"store":false,"\\u0073tore":true}', '{"metadata":{"id":"x"}}', '{"user":"x"}', '{"a":{"user":"x"}}', '{"__proto__":{}}',
      '{"a":{"constructor":{}}}', '{"prototype":1}', '{"tools":[]}', '{"mcp_servers":[]}',
      '{"previous_response_id":"r"}', '{"conversation":"c"}', '{"background":true}', '{"prompt_cache_key":"k"}', '{"safety_identifier":"s"}',
      '{"web_search_options":{}}', '{"search_parameters":{"mode":"on"}}', '{"a":[{"conversation":"c"}]}', '[]', 'null', 'nonsense',
    ]) {
      expect(inspectAttestedBodyInject({ bodyInject }).ok, bodyInject).toBe(false);
      expect(classify(evidence({ ...lab, bodyInject })), bodyInject).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'] });
      expect(classify(confidential({}, { ...upstream(PROVIDER), bodyInject })).tier, bodyInject).toBe('none');
    }
    expect(classify(evidence({ ...lab, bodyInjectOmitted: true }))).toMatchObject({ tier: 'none', disclosures: ['upstream_storage_enabled'] });
    expect(classify(evidence({ ...lab, bodyInject: '{"store":false,"reasoning":{"effort":"high"}}' })).tier).toBe('sealed');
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
  it('is judged by the upstreams the service itself can reach, on a seller that has others', () => {
    const LAB = 'https://api.openai.com';
    const seller = config({
      attested: { plugin: 'openai', baseUrl: PROVIDER, services: { own: {}, mixed: {} }, fallbackUpstreams: [{ baseUrl: LAB, services: { mixed: {} } }] },
      lab: { plugin: 'anthropic', services: { claude: {} } },
    });
    const claimed = (detail: string) => privateClaims.map((claim) => (claim.claim === TEE_UPSTREAMS_CLAIM ? { ...claim, detail } : claim));
    const claims = claimed(`https://api.anthropic.com, ${LAB}, ${PROVIDER}`);
    const tier = (serviceId?: string, extra: Partial<TeeEvidence> = {}) => classify(confidential({ claims, ...extra }, seller), serviceId ? { serviceId } : {}).tier;
    expect(tier('own')).toBe('private');
    // Its own fallback is another origin, or no service says which one is meant.
    expect(tier('mixed')).toBe('none');
    expect(tier()).toBe('none');
    expect(tier('claude')).toBe('sealed');
    // The claim leaves an upstream out that the service can reach, or names one the returned config doesn't.
    expect(tier('own', { claims: claimed(LAB) })).toBe('none');
    // Nor is a list proof when it leaves out one that only the seller's other services reach.
    for (const partial of [PROVIDER, `${LAB}, ${PROVIDER}`]) expect(tier('own', { claims: claimed(partial) })).toBe('none');
    expect(tier('own', { claims: claimed(`https://other.example, ${PROVIDER}`) })).toBe('none');
    expect(tier('own', { teeFacts: { ...privateFacts, providerOrigin: LAB } })).toBe('none');
    // What the attested provider lacks is no word on a service that never goes there.
    const unmeasured = { ...privateFacts, providerMeasured: false };
    expect(classify(confidential({ claims, teeFacts: unmeasured }, seller), { serviceId: 'own' }).disclosures).toContain('provider_image_unmeasured');
    expect(classify(confidential({ claims, teeFacts: unmeasured }, seller), { serviceId: 'claude' }).disclosures).toEqual(['upstream_receives_plaintext']);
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
    for (const item of [bedrock, own]) expect(JSON.stringify(item)).not.toContain('Lab terms');
  });
  it('names each kind when a seller has several', () => {
    const mixed = badge('https://api.openai.com', custom, 'https://global-aiplatform.googleapis.com');
    expect(mixed.subtitle).toBe('Routes to api.openai.com, global-aiplatform.googleapis.com · Lab terms apply · Managed cloud terms apply');
    expect(mixed.bullets.slice(2).map((bullet) => bullet.detail)).toEqual([expect.stringMatching(/^OpenAI /), expect.stringMatching(/^Google Vertex AI /)]);
  });
  it('keeps a platform apart from a lab', () => {
    const mixed = badge('https://api.openai.com', custom, 'https://openrouter.ai');
    expect(mixed.subtitle).toBe('Routes to api.openai.com, openrouter.ai · Lab terms apply · OpenRouter terms apply');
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

it('reads the TEE level a request asks for, and refuses one it does not know', () => {
  expect([requestedTeeLevel(undefined, undefined), requestedTeeLevel('0', undefined), requestedTeeLevel('1', undefined)]).toEqual(['none', 'none', 'sealed']);
  expect([requestedTeeLevel('0', ' Private '), requestedTeeLevel('1', 'sealed')]).toEqual(['private', 'sealed']);
  for (const level of ['', 'none', 'platinum', 'sealed, private']) expect(requestedTeeLevel('1', level)).toBe('invalid');
});
