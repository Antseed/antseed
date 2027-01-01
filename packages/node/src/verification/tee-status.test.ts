import { describe, expect, it } from 'vitest';
import {
  MAX_ATTESTED_BODY_INJECT_LENGTH,
  MAX_ATTESTED_CONFIG_JSON_LENGTH,
  passedSellerNodeClaims,
  isFreshSellerNodeEvidence,
  parseAttestedSellerConfig,
  teeOfferAt,
  teeOfferChain,
  teeScope,
  teeUpstreams,
  TEE_PROVIDER_CLAIM,
  TEE_REQUIRED_CLAIMS,
  TEE_UPSTREAMS_CLAIM,
  type AttestedSellerConfig,
  type TeeEvidence,
} from './tee-status.js';
import type { VerifyResult } from '../interfaces/plugin.js';

describe('seller-node TEE evidence', () => {
  const claims = TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true }));
  it('requires both claims and rejects missing, unrelated and conflicting duplicate claims', () => {
    expect(passedSellerNodeClaims(claims)).toBe(true);
    expect(passedSellerNodeClaims([...claims, claims[0]!])).toBe(true);
    expect(passedSellerNodeClaims([])).toBe(false);
    expect(passedSellerNodeClaims(claims.slice(1))).toBe(false);
    expect(passedSellerNodeClaims([{ claim: 'inference-verified', ok: true }])).toBe(false);
    expect(passedSellerNodeClaims([...claims, { ...claims[0]!, ok: false }])).toBe(false);
  });
  it('accepts only fresh successful evidence that is neither checking nor unavailable', () => {
    const sellerConfig: AttestedSellerConfig = {
      platform: 'dstack',
      configJson: '{"seller":{"providers":{}}}',
    };
    const evidence: TeeEvidence = { peerId: 'seller', verifierId: 'antseed-verifier', fingerprint: 'caps', checkedAt: 100, expiresAt: 200, sellerNodeVerified: true, claims, sellerConfig };
    expect(isFreshSellerNodeEvidence(undefined, 100)).toBe(false);
    expect(isFreshSellerNodeEvidence(evidence, 199)).toBe(true);
    expect(isFreshSellerNodeEvidence(evidence, 200)).toBe(false);
    expect(isFreshSellerNodeEvidence({ ...evidence, sellerNodeVerified: false }, 150)).toBe(false);
    expect(isFreshSellerNodeEvidence({ ...evidence, unavailable: true }, 150)).toBe(false);
    expect(isFreshSellerNodeEvidence({ ...evidence, checking: true }, 150)).toBe(false);
  });
  it('is end-to-end only when the provider TEE claim passes', () => {
    expect(teeScope({ claims })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, { claim: TEE_PROVIDER_CLAIM, ok: true }] })).toBe('end-to-end');
    expect(teeScope({ claims: [...claims, { claim: TEE_PROVIDER_CLAIM, ok: false }] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, { claim: TEE_PROVIDER_CLAIM, ok: true }, { claim: TEE_PROVIDER_CLAIM, ok: false }] })).toBe('seller-node');
    // The provider's quote covers one origin: a seller with another is not end-to-end as a whole.
    const upstreams = (detail: string) => [...claims, { claim: TEE_PROVIDER_CLAIM, ok: true }, { claim: TEE_UPSTREAMS_CLAIM, ok: true, detail }];
    expect(teeScope({ claims: upstreams('https://provider.example') })).toBe('end-to-end');
    expect(teeScope({ claims: upstreams('https://api.openai.com, https://provider.example') })).toBe('seller-node');
    // A list that leaves an upstream of the returned config out, says nothing or failed is not a single upstream.
    const config = (...urls: string[]) => ({
      platform: 'dstack' as const,
      configJson: JSON.stringify({ seller: { providers: Object.fromEntries(urls.map((baseUrl) => [baseUrl, { plugin: 'openai', baseUrl, services: {} }])) } }),
    });
    expect(teeScope({ claims: upstreams('https://provider.example'), sellerConfig: config('https://provider.example') })).toBe('end-to-end');
    expect(teeScope({ claims: upstreams('https://provider.example'), sellerConfig: config('https://provider.example', 'https://api.openai.com') })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, { claim: TEE_PROVIDER_CLAIM, ok: true }], sellerConfig: config('https://provider.example') })).toBe('seller-node');
    expect(teeScope({ claims: upstreams('') })).toBe('seller-node');
    expect(teeScope({ claims: upstreams('https://provider.example').map((claim) => (claim.claim === TEE_UPSTREAMS_CLAIM ? { ...claim, ok: false } : claim)) })).toBe('seller-node');
  });
  it('reads the attested upstream hosts of a passing seller node', () => {
    const upstreams = { claim: TEE_UPSTREAMS_CLAIM, ok: true, detail: 'https://api.example.com, https://backup.example:8443, nonsense' };
    expect(teeUpstreams({ claims: [...claims, upstreams] })).toEqual(['api.example.com', 'backup.example:8443']);
    expect(teeUpstreams({ claims })).toEqual([]);
    expect(teeUpstreams({ claims: [...claims, { ...upstreams, ok: false }] })).toEqual([]);
  });
  it('supports optional metadata on VerifyResult', () => {
    const result: VerifyResult = {
      ok: true,
      claims,
      metadata: {
        sellerConfig: {
          platform: 'dstack',
          configJson: '{"seller":{}}',
        },
      },
    };
    expect(parseAttestedSellerConfig(result.metadata?.['sellerConfig'])).toEqual({
      platform: 'dstack',
      configJson: '{"seller":{}}',
    });
  });
});

describe('parseAttestedSellerConfig', () => {
  const sampleConfig = '{"seller":{"providers":{"main":{"plugin":"openai","baseUrl":"https://api.example.com/v1"}}}}';
  const makeJsonObjectOfLength = (length: number): string => `{"k":"${'v'.repeat(length - 8)}"}`;

  it('parses valid dstack and confidential-space payloads without mutating input or copying extra keys', () => {
    const dstackRaw = Object.assign(Object.create(null), {
      platform: 'dstack',
      configJson: sampleConfig,
      bodyInject: '{"reasoning":true}',
      extra: 'ignored',
    });
    const dstack = parseAttestedSellerConfig(dstackRaw);
    expect(dstack).toEqual({
      platform: 'dstack',
      configJson: sampleConfig,
      bodyInject: '{"reasoning":true}',
    });
    expect(dstack).not.toBe(dstackRaw);
    expect('bodyInjectOmitted' in dstack!).toBe(false);
    expect('extra' in (dstack as unknown as Record<string, unknown>)).toBe(false);

    const cs = parseAttestedSellerConfig({
      platform: 'confidential-space',
      configJson: sampleConfig,
      bodyInjectOmitted: false,
    });
    expect(cs).toEqual({
      platform: 'confidential-space',
      configJson: sampleConfig,
    });
    expect('bodyInject' in cs!).toBe(false);
    expect('bodyInjectOmitted' in cs!).toBe(false);
  });

  it('enforces exact configJson length cap (262,144 passes, 262,145 drops to undefined)', () => {
    const atCap = makeJsonObjectOfLength(MAX_ATTESTED_CONFIG_JSON_LENGTH);
    const overCap = makeJsonObjectOfLength(MAX_ATTESTED_CONFIG_JSON_LENGTH + 1);
    expect(atCap).toHaveLength(262_144);
    expect(overCap).toHaveLength(262_145);

    expect(parseAttestedSellerConfig({ platform: 'dstack', configJson: atCap })).toEqual({
      platform: 'dstack',
      configJson: atCap,
    });
    expect(parseAttestedSellerConfig({ platform: 'dstack', configJson: overCap })).toBeUndefined();
  });

  it('enforces exact bodyInject cap (8,192 preserved, 8,193 omitted with bodyInjectOmitted: true and idempotent re-parse)', () => {
    const atCap = makeJsonObjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH);
    const overCap = makeJsonObjectOfLength(MAX_ATTESTED_BODY_INJECT_LENGTH + 1);
    expect(atCap).toHaveLength(8_192);
    expect(overCap).toHaveLength(8_193);

    const preserved = parseAttestedSellerConfig({
      platform: 'dstack',
      configJson: sampleConfig,
      bodyInject: atCap,
    });
    expect(preserved).toEqual({
      platform: 'dstack',
      configJson: sampleConfig,
      bodyInject: atCap,
    });
    expect('bodyInjectOmitted' in preserved!).toBe(false);

    const omitted = parseAttestedSellerConfig({
      platform: 'confidential-space',
      configJson: sampleConfig,
      bodyInject: overCap,
    });
    expect(omitted).toEqual({
      platform: 'confidential-space',
      configJson: sampleConfig,
      bodyInjectOmitted: true,
    });
    expect('bodyInject' in omitted!).toBe(false);
    expect(parseAttestedSellerConfig(omitted)).toEqual(omitted);
  });

  it.each<[string, unknown]>([
    ['empty string', ''],
    ['malformed JSON', '{bad'],
    ['a repeated key', '{"seller":{"providers":{}},"\\u0073eller":{}}'],
    ['a repeated nested key', '{"seller":{"a":{"baseUrl":"https://a.example","baseUrl":"https://b.example"}}}'],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
    ['JSON number', '42'],
    ['JSON string', '"hello"'],
    ['JSON boolean', 'true'],
    ['non-string number', 123],
    ['null', null],
    ['object', { seller: {} }],
  ])('rejects invalid configJson (%s)', (_label, configJson) => {
    expect(parseAttestedSellerConfig({ platform: 'dstack', configJson })).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>]>([
    ['empty bodyInject', { bodyInject: '' }],
    ['non-string bodyInject (number)', { bodyInject: 123 }],
    ['non-string bodyInject (null)', { bodyInject: null }],
    ['non-string bodyInject (object)', { bodyInject: { a: 1 } }],
    ['contradictory bodyInject with bodyInjectOmitted: true', { bodyInject: '{"a":1}', bodyInjectOmitted: true }],
    ['contradictory oversized bodyInject with bodyInjectOmitted: true', { bodyInject: 'x'.repeat(8_193), bodyInjectOmitted: true }],
    ['non-boolean bodyInjectOmitted (string)', { bodyInjectOmitted: 'true' }],
    ['non-boolean bodyInjectOmitted (number)', { bodyInjectOmitted: 1 }],
    ['non-boolean bodyInjectOmitted (null)', { bodyInjectOmitted: null }],
  ])('rejects invalid bodyInject / bodyInjectOmitted (%s)', (_label, fields) => {
    expect(parseAttestedSellerConfig({
      platform: 'dstack',
      configJson: sampleConfig,
      ...fields,
    })).toBeUndefined();
  });

  it('rejects non-object inputs, invalid platforms, class instances, and throwing getters without throwing', () => {
    class CustomConfig {
      platform = 'dstack';
      configJson = sampleConfig;
    }
    for (const bad of [
      undefined,
      null,
      true,
      42,
      'dstack',
      [],
      new Map(),
      new CustomConfig(),
      { platform: 'nitro', configJson: sampleConfig },
      { platform: '', configJson: sampleConfig },
      { configJson: sampleConfig },
    ]) {
      expect(parseAttestedSellerConfig(bad)).toBeUndefined();
    }

    const hostile = new Proxy({}, {
      get() {
        throw new Error('boom');
      },
    });
    expect(() => parseAttestedSellerConfig(hostile)).not.toThrow();
    expect(parseAttestedSellerConfig(hostile)).toBeUndefined();
  });
});

describe('teeOfferChain', () => {
  const offer = (teeTier: string | undefined, teeOffer?: unknown): Record<string, unknown> => ({ ...(teeTier ? { teeTier } : {}), ...(teeOffer === undefined ? {} : { teeOffer }) });
  const tiers = (top: Record<string, unknown>) => teeOfferChain(top).map(({ teeTier }) => teeTier);

  it('follows the offers inside an offer only while each is of a stronger tier, also one that holds itself', () => {
    expect(tiers(offer('none', offer('sealed', offer('private'))))).toEqual(['none', 'sealed', 'private']);
    expect(tiers(offer(undefined, offer('private', offer('sealed'))))).toEqual([undefined, 'private']);
    expect(tiers(offer('sealed', offer('sealed', offer('private'))))).toEqual(['sealed']);
    const loop = offer('sealed');
    loop['teeOffer'] = loop;
    expect(tiers(loop)).toEqual(['sealed']);
  });

  it('ignores what is no offer, and ranks by the tier the reader gives', () => {
    for (const teeOffer of [null, 'private', 3, [offer('private')]]) expect(tiers(offer('none', teeOffer))).toEqual(['none']);
    expect(teeOfferChain(offer('none', offer('private')), () => undefined)).toHaveLength(1);
  });

  it('has the offer a request for a level gets, none when no offer meets it', () => {
    const both = offer('none', offer('sealed'));
    expect([teeOfferAt(both, 'none'), teeOfferAt(both, 'sealed'), teeOfferAt(both, 'private'), teeOfferAt(undefined, 'none')]).toEqual([both, both['teeOffer'], undefined, undefined]);
    expect(teeOfferAt(both, 'sealed', () => undefined)).toBeUndefined();
  });
});
