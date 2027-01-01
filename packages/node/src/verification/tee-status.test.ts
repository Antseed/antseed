import { describe, expect, it } from 'vitest';
import {
  MAX_ATTESTED_BODY_INJECT_LENGTH,
  MAX_ATTESTED_CONFIG_JSON_LENGTH,
  passedSellerNodeClaims,
  isFreshSellerNodeEvidence,
  parseAttestedSellerConfig,
  teeScope,
  teeUpstreams,
  TEE_PROVIDER_CLAIM,
  TEE_PROVIDER_CODE_CLAIM,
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
  it('is end-to-end only when the provider TEE is genuine and its code is proven', () => {
    const genuine = { claim: TEE_PROVIDER_CLAIM, ok: true };
    const proven = { claim: TEE_PROVIDER_CODE_CLAIM, ok: true };
    expect(teeScope({ claims })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, genuine, proven] })).toBe('end-to-end');
    // A genuine TDX quote alone could come from a VM that relays prompts to a model API outside any TEE.
    expect(teeScope({ claims: [...claims, genuine] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, genuine, { ...proven, ok: false }] })).toBe('seller-node');
    // A match with a buyer's own list can hold for an old quote or another app on the same base system.
    const listed = { claim: 'antseed-verifier:seller-provider-measured-image', ok: true };
    expect(teeScope({ claims: [...claims, genuine, listed] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, genuine, listed, { ...proven, ok: false }] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, proven] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, { ...genuine, ok: false }, proven] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, genuine, { ...genuine, ok: false }, proven] })).toBe('seller-node');
    expect(teeScope({ claims: [...claims, genuine, proven, { ...proven, ok: false }] })).toBe('seller-node');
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
