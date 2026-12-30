/** SPEC section 9.1: compiled Zig guests, TLS 1.3, real crypto and the worker sandbox, end to end. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SessionClaimId } from '../src/types.js';
import { claimPassed } from '../src/types.js';
import { sha256Hex } from '../src/crypto/canonical.js';
import { hashResponse } from '../src/crypto/keys.js';
import { ANTHROPIC_HOST, OPENAI_HOST } from '../src/tls/ca-fixtures.js';
import { MockUpstreamCluster } from '../src/tls/mock-upstreams.js';
import {
  BuyerClient,
  FRONTIER_FALLBACK_MODEL,
  FRONTIER_SERVICE,
  OPUS,
  anthropicSseText,
  bootEnclave,
  createWorld,
  guestWasm,
  launchEnclave,
  type EnclaveSpec,
  type PocWorld,
} from '../src/harness.js';

let cluster: MockUpstreamCluster;
let world: PocWorld;

beforeAll(async () => {
  cluster = await MockUpstreamCluster.start();
  world = createWorld(cluster.trustBundle, cluster.connectTargets());
});
afterAll(() => cluster.stop());
beforeEach(() => {
  cluster.anthropic.reset();
  cluster.openai.reset();
});

const connect = async (spec: EnclaveSpec) => BuyerClient.connect(world, (await launchEnclave(world, spec)).runtime);
const reseller = (): EnclaveSpec => ({ mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller') });
const opusRequest = (extra: object = {}) => ({
  model: OPUS, max_tokens: 500, messages: [{ role: 'user', content: 'What is a TEE?' }], ...extra,
});

const ANSWER = 'A trusted execution environment isolates code and data from the host operating system. '.repeat(6);

describe('happy paths', () => {
  it('1. Mode A reseller, JSON over E2E', async () => {
    const buyer = await connect(reseller());
    expect(buyer.attestation.claims).toHaveLength(5);
    expect(buyer.attestation.claims.every((c) => c.ok && c.claim.startsWith('antseed-verifier:'))).toBe(true);

    const usage = { freshInputTokens: 25, cachedInputTokens: 0, outputTokens: 12 };
    const body = opusRequest({ temperature: 0.2 });
    const out = await buyer.send({ body, needAuth: usage });

    expect(out.verification).toMatchObject({ ok: true });
    expect(out.badge).toMatchObject({
      tier: 'te_verified_reseller', fullTeVerified: true, verbatimUpstreamVerified: true, privacyScope: 'node_confidential',
      disclosures: ['upstream_zdr_not_enforced_by_tee'],
    });
    expect(out.statusCode).toBe(200);
    expect(JSON.parse(out.text).content[0].text).toBe('Hello from the real upstream.');
    expect(out.receipt).toMatchObject({
      outputDisposition: 'verbatim_upstream_passthrough', executionMode: 'mode_a_open_reseller', e2eEncrypted: true,
      verbatimCallIndex: 0,
      billingAudit: {
        billingContract: 'exact_upstream_usage', maxBillableFreshInputTokens: 25, maxBillableOutputTokens: 12, upstreamAuthoritative: true,
      },
    });
    const [call] = out.receipt!.upstreamCalls;
    expect(call).toMatchObject({
      upstreamHost: ANTHROPIC_HOST, tlsVersion: 'TLSv1.3', servedModel: OPUS, httpStatus: 200, sctCount: 2,
      promptBinding: { envelopeMode: 'PASS_THROUGH_EXACT', exactPassthrough: true, injectedBytesBucket: '0' },
    });
    // The receipt describes the request that the upstream really received.
    const [received] = cluster.anthropic.requests;
    expect(received!.json).toEqual(body);
    expect(call!.sanitizedUpstreamReqHash).toBe(sha256Hex(Buffer.from(received!.bodyText)));
  });

  it('2. Mode A reseller, live SSE over E2E', async () => {
    const buyer = await connect(reseller());
    const textChunks = ['Live ', 'streaming ', 'through ', 'the enclave ✓'];
    cluster.anthropic.enqueue({
      textChunks, chunkDelayMs: 40, usage: { freshInputTokens: 31, cachedInputTokens: 7, outputTokens: 19 },
    });
    const arrivals: Array<{ at: number; text: string }> = [];
    const out = await buyer.send({
      body: opusRequest({ stream: true }),
      needAuth: { freshInputTokens: 31, cachedInputTokens: 7, outputTokens: 19 },
      onPlaintext: (chunk) => arrivals.push({ at: Date.now(), text: chunk.toString('utf8') }),
    });

    expect(out.verification).toMatchObject({ ok: true });
    expect(out.badge).toMatchObject({ tier: 'te_verified_reseller', fullTeVerified: true, privacyScope: 'node_confidential' });
    expect(out.contentType).toBe('text/event-stream');
    expect(anthropicSseText(out.text)).toBe(textChunks.join(''));

    // Each delta was decrypted on arrival, not after the stream had ended.
    const deltas = textChunks.map((t) => arrivals.findIndex((a) => a.text.includes(JSON.stringify(t).slice(1, -1))));
    expect(new Set(deltas).size).toBe(textChunks.length);
    expect(deltas).toEqual([...deltas].sort((a, b) => a - b));
    expect(arrivals.at(-1)!.at - arrivals[0]!.at).toBeGreaterThanOrEqual(120);
    expect(arrivals[0]!.at).toBeLessThan(out.receipt!.upstreamCalls[0]!.completedAtMs);

    expect(out.receipt!.buyerResponseHash).toBe(hashResponse(out.responseBytes));
    expect(out.receipt!.upstreamCalls[0]).toMatchObject({
      streamCompletedCleanly: true,
      usage: { inputTokens: 38, freshInputTokens: 31, cachedInputTokens: 7, outputTokens: 19 },
    });
    expect(out.receipt!.billingAudit.upstreamAuthoritative).toBe(true);
  });

  it('3. Mode A open logic, failover from 503 to the second upstream', async () => {
    const buyer = await connect({
      mode: 'mode_a_open_logic', wasm: guestWasm('mode_a_router'),
      policy: { allowedUpstreams: ['anthropic', 'openai'] },
    });
    cluster.anthropic.enqueue({ errorStatus: 503 });
    const out = await buyer.send({
      path: '/v1/chat/completions',
      body: { model: FRONTIER_SERVICE, max_tokens: 300, messages: [{ role: 'user', content: 'Route me' }] },
    });

    expect(out.verification).toMatchObject({ ok: true });
    expect(out.badge).toMatchObject({
      tier: 'te_verified_open_logic', fullTeVerified: true, verbatimUpstreamVerified: true, privacyScope: 'node_confidential',
    });
    expect(out.receipt).toMatchObject({ outputDisposition: 'verbatim_handle', verbatimCallIndex: 1 });
    expect(out.receipt!.upstreamCalls).toMatchObject([
      { callIndex: 0, upstreamHost: ANTHROPIC_HOST, httpStatus: 503, scrubbedErrorCode: 'UPSTREAM_OVERLOADED' },
      { callIndex: 1, upstreamHost: OPENAI_HOST, httpStatus: 200, servedModel: FRONTIER_FALLBACK_MODEL },
    ]);
    expect(JSON.parse(out.text).choices[0].message.content).toBe('Hello from the real upstream.');
    expect(cluster.openai.receivedStoreFields).toEqual([false]);
  });

  describe('4. Mode B private logic, verbatim with a sealed knowledge base', () => {
    const KB = 'SEALED-KB: refunds are accepted within 30 days of purchase.';
    const PREFIX = 'SEALED-PREFIX: you are the support desk.';
    const spec = (): EnclaveSpec => ({
      mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent'), sealedAssets: { 0: KB, 1: PREFIX },
    });

    it.each([{ kind: 'JSON', stream: false }, { kind: 'SSE', stream: true }])('$kind', async ({ stream }) => {
      const buyer = await connect(spec());
      const messages = [{ role: 'user', content: 'Can I get a refund?' }];
      const out = await buyer.send({ body: opusRequest({ messages, system: 'Be brief.', stream }) });

      expect(out.verification).toMatchObject({ ok: true });
      expect(out.badge).toMatchObject({
        tier: 'te_verified_private_logic', fullTeVerified: true, verbatimUpstreamVerified: true, privacyScope: 'node_confidential',
        upstreamSourceVerified: true, deliveredBytesVerbatim: true, hostTransformVerified: false,
      });
      expect(out.badge.disclosures).toContain('private_prompt_influence');
      expect(out.receipt!.outputDisposition).toBe('verbatim_handle');
      const [call] = out.receipt!.upstreamCalls;
      expect(call!.sanitizedUpstreamReqHash).toBeUndefined();
      expect(call!.promptBinding).toMatchObject({
        envelopeMode: 'PREFIX_AUGMENT', buyerPayloadPreserved: true, exactPassthrough: false, paramsDowngraded: false, injectedBytesBucket: '1-1kb',
      });

      // The upstream got prefix, knowledge base, then the buyer's own prompt.
      const { json } = cluster.anthropic.requests[0]!;
      const system = JSON.stringify(json.system);
      const order = [PREFIX, KB, 'Be brief.'].map((s) => system.indexOf(s));
      expect(order.every((at) => at >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(json).toMatchObject({ messages, max_tokens: 500 });
      // The buyer learns that something was injected, but not what.
      const visible = out.text + JSON.stringify(out.receipt) + JSON.stringify(buyer.session);
      expect(visible).not.toContain('SEALED-');
      expect(stream ? anthropicSseText(out.text) : JSON.parse(out.text).content[0].text).toBe('Hello from the real upstream.');
    });
  });

  describe('5. Mode B private logic, host-audited transforms', () => {
    const spec = (op: '1' | '2'): EnclaveSpec => ({
      mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_host_transform'), sealedAssets: { 0: 'private kb', 1: op },
    });
    // The source is verified, but the delivered bytes are the transform's, not the upstream's.
    const badge = {
      tier: 'te_verified_private_logic', fullTeVerified: true, upstreamSourceVerified: true, hostTransformVerified: true,
      deliveredBytesVerbatim: false, verbatimUpstreamVerified: false,
      disclosures: expect.arrayContaining(['host_audited_transform']),
    };

    it('op 1: envelope-wrap-v1 with typed citations', async () => {
      const buyer = await connect(spec('1'));
      const out = await buyer.send({ body: opusRequest() });
      expect(out.verification).toMatchObject({ ok: true });
      expect(out.badge).toMatchObject(badge);
      expect(out.receipt).toMatchObject({ outputDisposition: 'host_audited_transform', hostTransformId: 'envelope-wrap-v1' });
      const wrapped = JSON.parse(out.text);
      expect(wrapped).toMatchObject({
        antseedEnvelopeVersion: 1,
        providerMeta: { schemaVersion: 1, citations: [{ docId: 'kb/policy-v1', chunkIndex: 0, scoreBps: 9500 }] },
      });
      expect(sha256Hex(Buffer.from(wrapped.upstreamContent))).toBe(out.receipt!.upstreamCalls[0]!.upstreamRespHash);
    });

    it('op 2: pii-redact-v1 on email, SSN and API key', async () => {
      const buyer = await connect(spec('2'));
      cluster.anthropic.enqueue({
        textChunks: [`${ANSWER} Mail jane.doe@example.com, SSN 123-45-6789, key sk-ant-abcdefghijklmnop1234567890.`],
      });
      const out = await buyer.send({ body: opusRequest() });
      expect(out.verification).toMatchObject({ ok: true });
      expect(out.badge).toMatchObject(badge);
      expect(JSON.parse(out.text).content[0].text)
        .toBe(`${ANSWER} Mail [REDACTED_EMAIL], SSN [REDACTED_SSN], key [REDACTED_SECRET].`);
      expect(out.receipt).toMatchObject({
        outputDisposition: 'host_audited_transform', hostTransformId: 'pii-redact-v1',
        transformAudit: { op: 'pii-redact-v1', redactionCount: 3 },
      });
    });
  });

  it('6. Mode B private agent that writes its own response', async () => {
    const buyer = await connect({ mode: 'mode_b_private_transformed', wasm: guestWasm('mode_b_private_synth') });
    cluster.anthropic.enqueue({ textChunks: [ANSWER], usage: { outputTokens: 90 } });
    const out = await buyer.send({ body: opusRequest() });
    expect(out.verification).toMatchObject({ ok: true });
    expect(out.receipt).toMatchObject({
      outputDisposition: 'wasm_synthesized', antiDecoy: { passed: true, primaryCallCount: 1, mixedModelUsed: false },
    });
    expect(out.badge).toMatchObject({
      tier: 'te_private_agent_transformed', fullTeVerified: false, verbatimUpstreamVerified: false, privacyScope: 'node_confidential',
      upstreamSourceVerified: false, deliveredBytesVerbatim: false, hostTransformVerified: false,
    });
    expect(out.badge.disclosures).toContain('post_processed_output');
    expect(JSON.parse(out.text)).toMatchObject({ providerAnnotation: 'private-agent-v1', content: [{ text: ANSWER }] });
  });

  it('7. legacy seller with an unmeasured runtime falls back to tee_hw_only', async () => {
    const buyer = await connect({ ...reseller(), td: { mrTd: Buffer.alloc(48, 0x77) } });
    const passed = (id: SessionClaimId) => claimPassed(buyer.attestation.claims, id);
    expect([passed('seller-node-tee-genuine'), passed('seller-bound')]).toEqual([true, true]);
    expect(passed('seller-node-measured-runtime')).toBe(false);
    expect(buyer.attestation.session).toBeUndefined();
    expect(buyer.badgeWithoutReceipt(false)).toMatchObject({
      tier: 'tee_hw_only', fullTeVerified: false, verbatimUpstreamVerified: false, privacyScope: 'integrity_only',
    });
  });

  it('8. provisioning happens once', async () => {
    const booted = bootEnclave(world, reseller());
    expect(booted.runtime).toMatchObject({ state: 'PROVISIONING', hasSigningKey: false, loaderLocked: false });
    const [first, second] = [await booted.seal(), await booted.seal()];
    await booted.runtime.provision(first);
    expect(booted.runtime).toMatchObject({ state: 'SERVING', hasSigningKey: true, loaderLocked: true });
    await expect(booted.runtime.provision(second)).rejects.toMatchObject({ code: 'ERR_LOADER_LOCKED' });
    await expect(booted.runtime.getProvisioningQuote(Buffer.alloc(32))).rejects.toMatchObject({ code: 'ERR_WRONG_STATE' });

    // The attempt did not disturb the loaded workload.
    const buyer = await BuyerClient.connect(world, booted.runtime);
    expect((await buyer.send({ body: opusRequest() })).badge.tier).toBe('te_verified_reseller');
  });

  it('9. two concurrent requests finishing out of order both verify', async () => {
    const buyer = await connect(reseller());
    const finished: string[] = [];
    const send = async (requestId: string, stream: boolean) => {
      const out = await buyer.send({ requestId, body: opusRequest({ stream }) });
      finished.push(requestId);
      return out;
    };
    cluster.anthropic.enqueue({ chunkDelayMs: 60 });
    const slow = send('req-1', true);
    await expect.poll(() => cluster.anthropic.requests.length, { interval: 5, timeout: 5000 }).toBe(1);
    const fast = send('req-2', false);
    const [first, second] = await Promise.all([slow, fast]);

    expect(finished).toEqual(['req-2', 'req-1']);
    expect([first.verification.ok, second.verification.ok]).toEqual([true, true]);
    expect([first.badge.tier, second.badge.tier]).toEqual(['te_verified_reseller', 'te_verified_reseller']);
    expect([first.receipt!.receiptSeq, second.receipt!.receiptSeq]).toEqual([1, 0]);
  });
});
