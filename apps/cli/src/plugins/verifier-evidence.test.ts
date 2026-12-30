import assert from 'node:assert/strict';
import test from 'node:test';
import type { AntseedVerifierPlugin, VerifyResult } from '@antseed/node';
import { MAX_ATTESTATION_EVIDENCE_LENGTH, MAX_ATTESTED_BODY_INJECT_LENGTH, MAX_ATTESTED_CONFIG_JSON_LENGTH, TEE_REQUIRED_CLAIMS } from '@antseed/node/tee-status';
import { runVerifier } from './verifier.js';

const claims = TEE_REQUIRED_CLAIMS.map((claim) => ({ claim, ok: true }));
const policy = { require: true, prefer: ['antseed-verifier'] };
const caps = ['verifier.antseed-verifier'];
function loader(result: VerifyResult, name = 'antseed-verifier') {
  return async (): Promise<AntseedVerifierPlugin> => ({ name, type: 'verifier', version: '0.1.0', displayName: 'Test', description: 'Test', verify: () => result });
}
const reach = () => async () => ({ statusCode: 200, headers: {}, body: new Uint8Array() });

test('TEE badge requires genuine-node and seller-binding claims without changing generic CLI verification', async () => {
  const passed = await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims }));
  assert.equal(passed.ok, true);
  assert.equal(passed.sellerNodeVerified, true);
  assert.equal(passed.version, '0.1.0');
  assert.deepEqual(passed.claims, claims);
  for (const result of [
    { ok: true, claims: [] },
    { ok: false, claims },
    { ok: true, claims: claims.slice(1) },
    { ok: true, claims: [...claims, { ...claims[0]!, ok: false }] },
    { ok: true, claims: null } as unknown as VerifyResult,
    { ok: true, claims: [{ claim: 'anything', ok: 'yes' }] } as unknown as VerifyResult,
  ]) {
    const failed = await runVerifier(policy, 'seller', caps, reach, undefined, loader(result));
    assert.equal(failed.ok, result.ok);
    assert.equal(failed.sellerNodeVerified, false);
    const optional = await runVerifier({ require: false }, 'seller', caps, reach, undefined, loader(result));
    assert.equal(optional.ok, true);
    assert.equal(optional.sellerNodeVerified, false);
  }
});

test('missing/unavailable/wrong verifier never produces positive evidence', async () => {
  assert.equal((await runVerifier(policy, 'seller', [], reach)).ok, false);
  assert.equal((await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims }, 'other'))).ok, false);
  const unavailable = await runVerifier(policy, 'seller', caps, reach, undefined, async () => { throw new Error('SDK unavailable'); });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.transient, true);
});

test('runVerifier forwards sanitized metadata.sellerConfig only on passing seller-node attestations', async () => {
  const dstackConfig = {
    platform: 'dstack' as const,
    configJson: JSON.stringify({ providers: [{ plugin: 'openai', baseUrl: 'https://api.example.com' }] }),
    bodyInject: '{"seed":1}',
  };
  const passed = await runVerifier(policy, 'seller', caps, reach, undefined, loader({
    ok: true,
    claims,
    metadata: { sellerConfig: dstackConfig },
  }));
  assert.equal(passed.ok, true);
  assert.equal(passed.sellerNodeVerified, true);
  assert.deepEqual(passed.sellerConfig, dstackConfig);

  // Oversized bodyInject (> 8,192 chars) is omitted with bodyInjectOmitted: true while preserving configJson.
  const csConfig = {
    platform: 'confidential-space' as const,
    configJson: JSON.stringify({ providers: [{ plugin: 'openai' }] }),
    bodyInject: 'x'.repeat(MAX_ATTESTED_BODY_INJECT_LENGTH + 1),
  };
  const oversizedInject = await runVerifier(policy, 'seller', caps, reach, undefined, loader({
    ok: true,
    claims,
    metadata: { sellerConfig: csConfig },
  }));
  assert.equal(oversizedInject.sellerNodeVerified, true);
  assert.deepEqual(oversizedInject.sellerConfig, {
    platform: 'confidential-space',
    configJson: csConfig.configJson,
    bodyInjectOmitted: true,
  });

  // Omitted when metadata is absent.
  const absent = await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims }));
  assert.equal(absent.sellerNodeVerified, true);
  assert.equal('sellerConfig' in absent, false);

  // Omitted when seller-node verification fails even if metadata was provided.
  const failed = await runVerifier(policy, 'seller', caps, reach, undefined, loader({
    ok: false,
    claims: claims.map((c) => ({ ...c, ok: false })),
    metadata: { sellerConfig: dstackConfig },
  }));
  assert.equal(failed.sellerNodeVerified, false);
  assert.equal('sellerConfig' in failed, false);

  // Malformed or throwing metadata is safely dropped without breaking sellerNodeVerified.
  const throwingSellerConfig = {};
  Object.defineProperty(throwingSellerConfig, 'platform', {
    enumerable: true,
    get() { throw new Error('getter boom'); },
  });
  const throwingMetadata = {};
  Object.defineProperty(throwingMetadata, 'sellerConfig', {
    enumerable: true,
    get() { throw new Error('metadata boom'); },
  });
  for (const badMetadata of [
    { sellerConfig: { platform: 'unknown', configJson: '{}' } },
    { sellerConfig: { platform: 'dstack', configJson: 'not-json' } },
    { sellerConfig: { platform: 'dstack', configJson: '[]' } },
    { sellerConfig: { platform: 'dstack', configJson: `{"k":"${'a'.repeat(MAX_ATTESTED_CONFIG_JSON_LENGTH)}"}` } },
    { sellerConfig: { platform: 'dstack', configJson: '{}', bodyInject: '{}', bodyInjectOmitted: true } },
    { sellerConfig: throwingSellerConfig },
    throwingMetadata,
  ] as Array<Record<string, unknown>>) {
    const sanitized = await runVerifier(policy, 'seller', caps, reach, undefined, loader({
      ok: true,
      claims,
      metadata: badMetadata,
    }));
    assert.equal(sanitized.ok, true);
    assert.equal(sanitized.sellerNodeVerified, true);
    assert.equal('sellerConfig' in sanitized, false);
  }
});

test('runVerifier keeps the raw attestation round of a passing seller node, and only a well-formed one', async () => {
  const attestation = { nonce: '1'.repeat(64), channelBinding: 'c'.repeat(64), evidence: { 'seller-bound': 'YQ==' }, localOverrides: [] };
  const run = (result: Record<string, unknown>) => runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims, ...result } as VerifyResult));
  assert.deepEqual((await run({ attestation })).attestation, attestation);
  assert.equal('attestation' in await run({ ok: false, attestation }), false);
  for (const bad of [
    undefined, { ...attestation, nonce: '../x' }, { ...attestation, localOverrides: undefined }, { ...attestation, evidence: { cap: 1 } },
    { ...attestation, evidence: { cap: 'a'.repeat(MAX_ATTESTATION_EVIDENCE_LENGTH) } },
  ]) {
    const outcome = await run({ attestation: bad });
    assert.equal(outcome.sellerNodeVerified, true);
    assert.equal('attestation' in outcome, false);
  }
});
