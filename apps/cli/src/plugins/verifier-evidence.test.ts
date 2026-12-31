import assert from 'node:assert/strict';
import test from 'node:test';
import type { AntseedVerifierPlugin, VerifyResult } from '@antseed/node';
import { MAX_ATTESTED_BODY_INJECT_LENGTH, MAX_ATTESTED_CONFIG_JSON_LENGTH, TEE_REQUIRED_CLAIMS, teeScope } from '@antseed/node/tee-status';
import { TeeVerification } from '../proxy/tee-verification.js';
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

test('an outage under the real verifier is transient: no verdict is kept and the next request checks again', async () => {
  const module = new URL('../../../../packages/antseed-verifier/dist/index.js', import.meta.url).href;
  const { default: plugin } = await import(module) as { default: AntseedVerifierPlugin };
  const peer = { peerId: 'a'.repeat(40), capabilities: caps };
  const check = async (send: () => Promise<{ statusCode: number; headers: Record<string, string>; body: Uint8Array }>) => {
    let sent = 0;
    const service = new TeeVerification(policy);
    const verify = () => service.verify(peer, policy, () =>
      runVerifier(policy, peer.peerId, caps, () => async () => { sent += 1; return send(); }, undefined, async () => plugin));
    const outcomes = [await verify(), await verify()];
    return { outcomes, sent, failure: service.teeFailure(peer) };
  };
  const answer = (statusCode: number) => async () => ({ statusCode, headers: {}, body: new Uint8Array() });

  for (const send of [async () => { throw new Error('peer unreachable'); }, answer(503)]) {
    const { outcomes, sent, failure } = await check(send);
    for (const outcome of outcomes) {
      assert.equal(outcome.ok, false);
      assert.equal(outcome.transient, true);
      assert.equal(outcome.sellerNodeVerified, false);
      assert.match(outcome.reason ?? '', /attestation request failed: peer unreachable|HTTP 503/);
    }
    assert.equal(sent, 2, 'the seller is asked again');
    assert.equal(failure, null, 'an outage is not held against the seller');
  }
  // The prover's own refusal is a verdict: it is kept, and the seller is not asked again at once.
  const refused = await check(answer(404));
  assert.equal(refused.outcomes[1]!.transient, undefined);
  assert.equal(refused.sent, 1);
  assert.match(refused.failure ?? '', /HTTP 404/);
});

test('a verifier cannot make a pass transient', async () => {
  const passed = await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims, metadata: { transient: true } }));
  assert.equal(passed.transient, undefined);
  for (const transient of ['true', 1, false]) {
    assert.equal((await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: false, claims: [], metadata: { transient } }))).transient, undefined);
  }
});

test('runVerifier forwards well-formed metadata.teeFacts of the TEE verifier only', async () => {
  const teeFacts = {
    schemaVersion: 1 as const, nodeVerified: true, providerTeeVerified: false, providerFreshnessBound: false, providerMeasured: false, providerGpuCcStatus: 'absent' as const,
  };
  const run = (metadata: Record<string, unknown>) => runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: true, claims, metadata }));
  assert.deepEqual((await run({ teeFacts: { ...teeFacts, note: 'x' } })).teeFacts, teeFacts);
  for (const bad of [{ ...teeFacts, schemaVersion: 2 }, { ...teeFacts, providerMeasured: 'true' }, 'private', null]) {
    const outcome = await run({ teeFacts: bad });
    assert.equal(outcome.teeFacts, undefined);
    assert.equal(outcome.sellerNodeVerified, true);
  }
  // A failed round still says the buyer's own policy is unusable.
  const malformed = await runVerifier(policy, 'seller', caps, reach, undefined, loader({ ok: false, claims: [], metadata: { teeFacts: { ...teeFacts, nodeVerified: false, malformedPolicy: true } } }));
  assert.equal(malformed.teeFacts?.malformedPolicy, true);
});

test('an upstreams claim that is not the whole list of the returned config is no proof', async () => {
  const UPSTREAMS = 'antseed-verifier:seller-node-upstreams';
  const [attested, lab] = ['https://upstream.example', 'https://api.openai.com'];
  const origins = (count: number) => Array.from({ length: count }, (_, index) => `https://lab${index}.models.example`);
  const run = async (listed: string[], configured?: string[]) => {
    const outcome = await runVerifier(policy, 'seller', caps, reach, undefined, loader({
      ok: true,
      claims: [...claims, { claim: 'antseed-verifier:seller-provider-tee-genuine', ok: true }, { claim: UPSTREAMS, ok: true, detail: listed.join(', ') }],
      metadata: configured ? { sellerConfig: { platform: 'dstack', configJson: JSON.stringify({ seller: { providers: Object.fromEntries(
        configured.map((baseUrl) => [baseUrl, { plugin: 'openai', baseUrl, services: {} }])) } }) } } : {},
    }));
    assert.equal(outcome.sellerNodeVerified, true);
    const claim = outcome.claims!.find((entry) => entry.claim === UPSTREAMS)!;
    // Read as the console does, which gets no config.
    return { ok: claim.ok, whole: claim.detail === listed.join(', '), scope: teeScope({ claims: outcome.claims! }) };
  };
  assert.deepEqual(await run([attested], [attested]), { ok: true, whole: true, scope: 'end-to-end' });
  assert.deepEqual(await run([lab, attested], [lab, attested]), { ok: true, whole: true, scope: 'seller-node' });
  assert.deepEqual(await run([attested], [lab, attested]), { ok: false, whole: true, scope: 'seller-node' });
  assert.deepEqual(await run(origins(100), origins(100)), { ok: true, whole: true, scope: 'seller-node' });
  // No config comes back this large, and the list is cut.
  assert.deepEqual(await run(origins(10_000)), { ok: false, whole: false, scope: 'seller-node' });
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
