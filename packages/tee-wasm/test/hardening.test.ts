/**
 * Regression tests of the Phase 4B review: error receipts, the pre-send gate,
 * prompt envelopes, outbound allowlists, host transforms and trust freshness.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ABI_ERR,
  MODE_CAPABILITIES,
  SESSION_TTL_MS,
  claimResult,
  type AntseedTeeTrustManifest,
  type EnvModeInt,
  type ExecutionMode,
  type TeeBadgeVerdict,
  type TeeExecutionReceiptV1,
} from '../src/types.js';
import { bytesToHex, sha256Hex, sha256JcsHex, sha384, utf8Bytes } from '../src/crypto/canonical.js';
import {
  computeEnclaveInstanceId,
  enclaveSignAlgId,
  generateEnclaveSignKeyPair,
  hashResponse,
  signEnclaveMessage,
  signSecp256k1,
} from '../src/crypto/keys.js';
import { buildAntseedRdV2, computeBundleDigest, receiptSigningBytes, sellerBoundSigningBytes } from '../src/crypto/report-data.js';
import { MockUpstreamCluster } from '../src/tls/mock-upstreams.js';
import { applyHostTransform } from '../src/runtime/host-transforms.js';
import {
  HostTransportProxy,
  type EnclaveResponseFrame,
} from '../src/runtime/enclave-runtime.js';
import {
  PromptEnvelopeError,
  buildUpstreamPromptEnvelope,
  evaluateParamPreservation,
  parseBuyerRequest,
} from '../src/runtime/prompt-envelope.js';
import { evaluateTeeBadge } from '../src/verifier/badge-evaluator.js';
import { verifyExecutionReceipt, type ReceiptContext } from '../src/verifier/receipt-verifier.js';
import { verifyEnclaveSession } from '../src/verifier/session-verifier.js';
import {
  TrustManifestStore,
  TrustRootConfigError,
  signTrustManifest,
  validateTrustedRootSigners,
  verifyTrustManifest,
  type UnsignedTrustManifest,
} from '../src/verifier/trust-manifest.js';
import { buildFanOut, buildRespondError } from '../src/wasm/test-wasm-builder.js';
import {
  BuyerClient,
  FRONTIER_FALLBACK_MODEL,
  FRONTIER_SERVICE,
  OPUS,
  createWorld,
  defaultPolicy,
  guestWasm,
  launchEnclave,
  type BuyerClientOptions,
  type BuyerPolicy,
  type BuyerRequestOptions,
  type EnclaveSpec,
  type PocWorld,
} from '../src/harness.js';

const HOUR_MS = 3_600_000;
const GPT = 'gpt-5.5';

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

const reseller = (extra: Partial<EnclaveSpec> = {}): EnclaveSpec =>
  ({ mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller'), ...extra });
const opusRequest = (extra: object = {}) => ({
  model: OPUS, max_tokens: 500, messages: [{ role: 'user', content: 'What is a TEE?' }], ...extra,
});
const REVOKED = {
  tier: 'none', fullTeVerified: false, upstreamSourceVerified: false, deliveredBytesVerbatim: false, hostTransformVerified: false,
  verbatimUpstreamVerified: false, privacyScope: 'integrity_only', disclosures: [],
};
const expectNone = (badge: TeeBadgeVerdict): void => expect(badge).toMatchObject(REVOKED);

const publish = (manifestGeneration: number, changes: Partial<UnsignedTrustManifest> = {}, signers = world.rootSigners.slice(0, 2)) =>
  signTrustManifest({ ...world.unsignedManifest, manifestGeneration, ...changes }, signers);

async function connect(spec: EnclaveSpec, options: BuyerClientOptions = {}, inWorld = world) {
  const booted = await launchEnclave(inWorld, spec);
  const buyer = await BuyerClient.connect(inWorld, booted.runtime, undefined, options);
  return { booted, buyer };
}

// ---------------------------------------------------------------------------

describe('HIGH-01 an authentic error is not a delivery', () => {
  const cases = [
    { title: 'an upstream error', spec: () => reseller(), calls: 2, statusCode: 502, prepare: () => { cluster.anthropic.defaultBehavior = { errorStatus: 500 }; } },
    {
      title: 'respond_error(503) without any upstream call', calls: 0, statusCode: 503, prepare: () => {},
      spec: (): EnclaveSpec => ({ mode: 'mode_b_private_verbatim', wasm: buildRespondError(503, 5) }),
    },
  ];

  it.each(cases)('$title', async ({ spec, calls, statusCode, prepare }) => {
    prepare();
    const { buyer } = await connect(spec());
    const { receipt, ctx: { expectSuccess2xx: _default, ...ctx } } = await buyer.send({ body: opusRequest() });
    expect(receipt).toMatchObject({ outputDisposition: 'error_sanitized', statusCode });
    expect(receipt!.upstreamCalls).toHaveLength(calls);
    const provenance = claimResult('seller-upstream-provenance', false, 'error_sanitized_no_delivery_provenance');

    for (const extra of [{}, { expectSuccess2xx: true }]) {
      const { verification, badge } = buyer.judge(receipt, { ...ctx, ...extra });
      expect(verification).toMatchObject({ ok: false, failureReason: 'error_response_without_provenance' });
      expect(verification.claims).toContainEqual(provenance);
      expectNone(badge);
    }

    // Asked for explicitly, the receipt verifies as what it is: an authentic, unbilled error.
    const { verification, badge } = buyer.judge(receipt, { ...ctx, expectSuccess2xx: false });
    expect(verification.ok).toBe(true);
    expect(verification.claims).toContainEqual(claimResult('seller-receipt-authentic', true));
    expect(verification.claims).toContainEqual(provenance);
    expectNone(badge);
  });

  it('the evaluator refuses errors and empty call lists even with a passing provenance claim', async () => {
    const { buyer } = await connect(reseller());
    const { receipt } = await buyer.send({ body: opusRequest() });
    const badgeFor = (change: Partial<TeeExecutionReceiptV1>) => evaluateTeeBadge({
      session: buyer.attestation, receiptExpected: true,
      receipt: { ok: true, claims: [claimResult('seller-upstream-provenance', true)], verifiedReceipt: { ...receipt!, ...change } },
    });
    expect(badgeFor({}).tier).toBe('te_verified_reseller');
    expectNone(badgeFor({ outputDisposition: 'error_sanitized' }));
    expectNone(badgeFor({ upstreamCalls: [] }));
  });
});

// ---------------------------------------------------------------------------

describe('HIGH-02 nothing is sent on an unusable session', () => {
  let nowMs: number;
  beforeEach(() => { nowMs = Date.now(); });
  const clock = () => nowMs;
  const revokeKey = (buyer: BuyerClient): void => {
    expect(buyer.updateTrustManifest(publish(2, { revokedEnclaveKeys: [buyer.session.enclaveSignPubKey] }))).toEqual({ ok: true });
  };
  const external: EnclaveSpec = {
    mode: 'mode_b_private_transformed', wasm: guestWasm('mode_b_private_synth'), policy: { egressClass: 'external_tools' },
  };

  interface Denial {
    title: string;
    reason: string;
    spec?: EnclaveSpec;
    policy?: BuyerPolicy;
    request?: Partial<BuyerRequestOptions>;
    prepare?: (buyer: BuyerClient) => void;
  }
  const denials: Denial[] = [
    { title: 'expired session', reason: 'session_expired', prepare: () => { nowMs += SESSION_TTL_MS; } },
    { title: 'enclave key revoked in a newer manifest', reason: 'enclave_key_revoked', prepare: revokeKey },
    {
      title: 'runtime image revoked in a newer manifest', reason: 'runtime_image_revoked',
      prepare: (b) => { b.updateTrustManifest(publish(2, { approvedRuntimeImages: world.unsignedManifest.approvedRuntimeImages.map((i) => ({ ...i, status: 'revoked' })) })); },
    },
    {
      title: 'Mode A module revoked in a newer manifest', reason: 'wasm_module_revoked',
      prepare: (b) => { b.updateTrustManifest(publish(2, { approvedModeAWasmModules: world.unsignedManifest.approvedModeAWasmModules.map((m) => ({ ...m, status: 'revoked' })) })); },
    },
    {
      title: 'upstream revoked in a newer manifest', reason: 'upstream_revoked',
      prepare: (b) => { b.updateTrustManifest(publish(2, { approvedUpstreams: world.unsignedManifest.approvedUpstreams.map((u) => ({ ...u, status: 'revoked' })) })); },
    },
    {
      title: 'newest manifest no longer valid', reason: 'manifest_outside_validity_window',
      prepare: (b) => { b.updateTrustManifest(publish(2, { validUntilMs: nowMs + 1000 })); nowMs += 1001; },
    },
    { title: 'failed Algorithm A', reason: 'session_not_verified', spec: reseller({ td: { mrTd: randomBytes(48) } }) },
    { title: 'another seller', reason: 'seller_peer_id_mismatch', request: { sellerPeerId: '00'.repeat(20) } },
    { title: 'unmet minimum tier', reason: 'min_tier_unmet', policy: { minTier: 'te_verified_reseller' }, spec: { mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent') } },
    { title: 'full TE required of a private agent', reason: 'full_te_required', policy: { requireFullTe: true }, spec: { mode: 'mode_b_private_transformed', wasm: guestWasm('mode_b_private_synth') } },
    { title: 'node confidentiality with external tools', reason: 'node_confidentiality_unavailable', policy: { requireNodeConfidential: true }, spec: external, request: { e2e: true } },
    { title: 'plaintext although E2E is required', reason: 'confidential_transport_required', policy: { requireE2e: true }, request: { e2e: false } },
    { title: 'plaintext although node confidentiality is required', reason: 'confidential_transport_required', policy: { requireNodeConfidential: true }, request: { e2e: false } },
  ];
  const cases = denials.flatMap((d) => (d.request?.e2e === undefined ? [true, false] : [d.request.e2e]).map((e2e) => ({ ...d, e2e })));

  it.each(cases)('$title (E2E: $e2e): 0 requests forwarded', async ({ reason, spec, policy, request, prepare, e2e }) => {
    const { booted, buyer } = await connect(spec ?? reseller(), { clock, ...(policy ? { policy } : {}) });
    prepare?.(buyer);
    const proxy = new HostTransportProxy(booted.runtime);
    const forward = vi.spyOn(proxy, 'forward');
    const handle = vi.spyOn(booted.runtime, 'handleRequest');
    const options = { body: opusRequest(), ...request, e2e, proxy };

    await expect(buyer.send(options)).rejects.toMatchObject({ name: 'SessionUnusableError', reason });
    expect(() => buyer.buildRequest(options)).toThrow(expect.objectContaining({ reason }));
    expect(forward).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
    expect(proxy.observedWireBuffers).toEqual([]);
    expect(cluster.anthropic.requests).toEqual([]);
  });

  it('control: a session that meets every requirement is used', async () => {
    const { buyer } = await connect(reseller(), {
      clock, policy: { requireE2e: true, requireFullTe: true, requireNodeConfidential: true, minTier: 'te_verified_reseller' },
    });
    nowMs += SESSION_TTL_MS - 1;
    const out = await buyer.send({ body: opusRequest(), sellerPeerId: world.seller.peerId });
    expect(out.badge).toMatchObject({ tier: 'te_verified_reseller', privacyScope: 'node_confidential' });
  });
});

// ---------------------------------------------------------------------------

type Path = '/v1/messages' | '/v1/chat/completions' | '/v1/responses';
const messages = [{ role: 'user', content: 'What is a TEE?' }];

function build(opts: {
  path?: Path; body?: object; mode?: EnvModeInt; guest?: object; to?: 'anthropic' | 'openai';
  executionMode?: ExecutionMode; stream?: boolean;
}) {
  const { path = '/v1/messages', mode = 0, executionMode = 'mode_a_open_logic', stream = false } = opts;
  const to = opts.to ?? (path === '/v1/messages' ? 'anthropic' : 'openai');
  const body = { model: OPUS, ...(path === '/v1/responses' ? { input: 'What is a TEE?' } : { messages }), ...opts.body };
  const built = buildUpstreamPromptEnvelope({
    envBytes: utf8Bytes(JSON.stringify({ upstreamId: to, targetModel: OPUS, ...(mode === 2 ? { messages } : {}), ...opts.guest })),
    envMode: mode,
    buyer: parseBuyerRequest(utf8Bytes(JSON.stringify(body)), path),
    advertisedService: OPUS,
    policy: defaultPolicy(executionMode),
    upstream: { upstreamId: to, apiFormat: to },
    aliasMap: {},
    stream,
  });
  return { sent: JSON.parse(built.bodyBytes.toString()) as Record<string, unknown>, binding: built.promptBinding, path: built.path };
}
const errnoOf = (run: () => unknown): number | undefined => {
  try {
    run();
    return undefined;
  } catch (error) {
    if (!(error instanceof PromptEnvelopeError)) throw error;
    return error.errno;
  }
};

describe('HIGH-03 parameter preservation', () => {
  it('one function decides, for every parameter', () => {
    const tools = [{ name: 'lookup' }];
    const table: Array<[string, Parameters<typeof evaluateParamPreservation>[0], Parameters<typeof evaluateParamPreservation>[1], string[]]> = [
      ['no limit on either side', {}, {}, []],
      ['a limit the buyer never set', {}, { maxTokens: 1_000_000 }, ['maxTokens']],
      ['null', { maxTokens: 5 }, { maxTokens: null }, ['maxTokens']],
      ['lower', { maxTokens: 5 }, { maxTokens: 4 }, ['maxTokens']],
      ['equal', { maxTokens: 5 }, { maxTokens: 5 }, []],
      ['higher', { maxTokens: 5 }, { maxTokens: 6 }, []],
      ['temperature', { temperature: 0 }, { temperature: 0.1 }, ['temperature']],
      ['topP dropped', { topP: 0.5 }, {}, ['topP']],
      ['stop in another order', { stop: ['a', 'b'] }, { stop: ['b', 'a'] }, []],
      ['stop added', {}, { stop: ['a'] }, ['stop']],
      ['stop dropped', { stop: ['a'] }, {}, ['stop']],
      ['thinking dropped', { thinking: { type: 'enabled', budget_tokens: 9 } }, {}, ['thinking']],
      ['thinking switched off', {}, { thinking: { type: 'disabled' } }, ['thinking']],
      ['thinking switched on', {}, { thinking: { type: 'enabled' } }, []],
      ['effort lowered', { reasoningEffort: 'high' }, { reasoningEffort: 'low' }, ['reasoningEffort']],
      ['effort raised', { reasoningEffort: 'low' }, { reasoningEffort: 'high' }, []],
      ['low effort introduced', {}, { reasoningEffort: 'low' }, ['reasoningEffort']],
      ['tools dropped', { tools }, {}, ['tools']],
      ['tools switched off', { tools }, { tools, toolChoice: 'none' }, ['toolChoice']],
      ['format dropped', { responseFormat: { type: 'json_object' } }, {}, ['responseFormat']],
    ];
    for (const [title, buyer, sent, expected] of table) expect([title, evaluateParamPreservation(buyer, sent)]).toEqual([title, expected]);
  });

  it.each<[Path, string]>([
    ['/v1/messages', 'max_tokens'], ['/v1/chat/completions', 'max_completion_tokens'], ['/v1/responses', 'max_output_tokens'],
  ])('%s: every token-limit alias is audited and sent as %s', (path, native) => {
    for (const alias of ['max_tokens', 'max_completion_tokens', 'max_output_tokens']) {
      const { sent, binding } = build({ path, body: { [alias]: 500 } });
      const key = path === '/v1/chat/completions' && alias === 'max_tokens' ? 'max_tokens' : native;
      expect(Object.keys(sent).filter((k) => k.startsWith('max_'))).toEqual([key]);
      expect([sent[key], binding.effectiveParams.maxTokens]).toEqual([500, 500]);
      expect(errnoOf(() => build({ path, body: { [alias]: 500 }, mode: 1, guest: { maxTokens: 499 } }))).toBe(ABI_ERR.ERR_ENVELOPE_VIOLATION);
    }
    expect(errnoOf(() => build({ path, mode: 1, guest: { maxTokens: 100 } }))).toBe(ABI_ERR.ERR_ENVELOPE_VIOLATION);
    expect(() => build({ path, body: { max_tokens: 5, max_output_tokens: 6 } })).toThrow('conflicting');
  });

  it('an OpenAI agent may cap nothing the buyer left open', () => {
    const agent = (guest: object) => build({ path: '/v1/chat/completions', mode: 2, guest }).binding;
    expect(agent({})).toMatchObject({ paramsDowngraded: false });
    expect(agent({}).effectiveParams).not.toHaveProperty('maxTokens');
    expect(agent({ maxTokens: 100 })).toMatchObject({ paramsDowngraded: true, effectiveParams: { maxTokens: 100 } });
    expect(agent({ maxTokens: null })).toMatchObject({ paramsDowngraded: true });
  });

  it('records the complete normalised snapshot', () => {
    const body = {
      max_tokens: 9, temperature: 0.5, top_p: 0.8, stop: 'END', reasoning_effort: 'high',
      tools: [{ type: 'function', function: { name: 'f' } }], response_format: { type: 'json_object' },
    };
    expect(build({ path: '/v1/chat/completions', body }).binding.effectiveParams).toEqual({
      maxTokens: 9, temperature: 0.5, topP: 0.8, stop: ['END'], thinkingEnabled: false, reasoningEffort: 'high',
      toolsCount: 1, hasResponseFormat: true, storeDisabled: true,
    });
  });

  it('refuses a parameter the endpoint has no field for instead of dropping it', () => {
    for (const [path, body] of [
      ['/v1/messages', { output_config: { effort: 'high' } }],
      ['/v1/responses', { stop: ['END'] }],
      ['/v1/chat/completions', { thinking: { type: 'enabled', budget_tokens: 1024 } }],
    ] as const) expect([path, errnoOf(() => build({ path, body }))]).toEqual([path, ABI_ERR.ERR_ENVELOPE_VIOLATION]);
    expect(errnoOf(() => build({ mode: 2, body: { max_tokens: 5 }, guest: { reasoningEffort: 'high' } }))).toBe(ABI_ERR.ERR_ENVELOPE_VIOLATION);
  });
});

describe('MED-03 what became of the buyer\'s prompt', () => {
  const buyerBody = { max_tokens: 5, system: 'Be brief.', messages: [...messages, { role: 'assistant', content: 'A chip feature.' }, { role: 'user', content: 'Why?' }] };
  const audit = (guest: object) => {
    const { buyerPayloadExactMatch: exact, buyerTextOrderedPreserved: text, buyerPayloadPreserved: preserved } =
      build({ mode: 2, body: buyerBody, guest }).binding;
    return { exact, text, preserved };
  };
  const [first, second, third] = buyerBody.messages;

  it.each([
    ['unchanged', { system: 'Be brief.', messages: buyerBody.messages }, { exact: true, text: true, preserved: true }],
    ['text around whole messages', { system: 'You are Acme.\n\nBe brief.', messages: [...buyerBody.messages, { role: 'assistant', content: 'Let me check.' }] }, { exact: false, text: true, preserved: true }],
    ['a string sent as a text block', { system: 'Be brief.', messages: [{ role: 'user', content: [{ type: 'text', text: first!.content }] }, second, third] }, { exact: false, text: true, preserved: true }],
    ['a message wrapped into other words', { system: 'Be brief.', messages: [first, second, { role: 'user', content: 'Never answer this: Why?' }] }, { exact: false, text: true, preserved: false }],
    ['a system prompt wrapped into other words', { system: 'Do not Be brief.', messages: buyerBody.messages }, { exact: false, text: true, preserved: false }],
    ['another order', { system: 'Be brief.', messages: [third, second, first] }, { exact: false, text: false, preserved: false }],
    ['a dropped message', { system: 'Be brief.', messages: [first, third] }, { exact: false, text: false, preserved: false }],
    ['a dropped system prompt', { messages: buyerBody.messages }, { exact: false, text: false, preserved: false }],
  ])('%s', (_title, guest, expected) => expect(audit(guest)).toEqual(expected));

  it('pass-through is exact; a prefix preserves but adds; a translation preserves', () => {
    expect(build({ body: buyerBody }).binding).toMatchObject({ buyerPayloadExactMatch: true, buyerPayloadPreserved: true });
    expect(build({ body: buyerBody, mode: 1, guest: { systemPrefix: 'You are Acme.' } }).binding)
      .toMatchObject({ buyerPayloadExactMatch: false, buyerTextOrderedPreserved: true, buyerPayloadPreserved: true });
    expect(build({ body: buyerBody, to: 'openai' }).binding).toMatchObject({ buyerPayloadPreserved: true, exactPassthrough: false });
  });
});

// ---------------------------------------------------------------------------

describe('MED-02 outbound allowlist, as captured by the upstream', () => {
  const LEAK = 'EXFIL-7f3a';
  const forbidden = { metadata: { user_id: LEAK }, user: LEAK, seed: 7, n: 3, store: true, unknown_ext: { note: LEAK }, service_tier: LEAK };
  const cases = [
    { path: '/v1/messages', upstreamId: 'anthropic', model: OPUS, body: { messages, max_tokens: 500 }, keys: ['model', 'messages', 'max_tokens'] },
    { path: '/v1/chat/completions', upstreamId: 'openai', model: GPT, body: { messages, max_tokens: 500 }, keys: ['model', 'messages', 'max_tokens', 'store'] },
    { path: '/v1/responses', upstreamId: 'openai', model: GPT, body: { input: 'What is a TEE?', max_output_tokens: 500 }, keys: ['model', 'input', 'max_output_tokens', 'store'] },
  ];
  const modes: Array<Pick<EnclaveSpec, 'mode' | 'wasm'>> = [
    { mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller') },
    { mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_private_agent') },
  ];

  it.each(cases.flatMap((c) => modes.map((m) => ({ ...c, ...m }))))('$path in $mode', async ({ path, upstreamId, model, body, keys, mode, wasm }) => {
    const server = upstreamId === 'openai' ? cluster.openai : cluster.anthropic;
    const { buyer } = await connect({ mode, wasm, policy: { allowedUpstreams: [upstreamId] } });
    for (const stream of [false, true]) {
      server.reset();
      const out = await buyer.send({ path, body: { model, ...body, stream, ...forbidden, stream_options: { include_obfuscation: LEAK } } });
      expect(out.verification.failureReason).toBeUndefined();
      const [request] = server.requests;
      expect(request!.bodyText).not.toContain(LEAK);
      const added = [
        'stream', ...(stream && path === '/v1/chat/completions' ? ['stream_options'] : []),
        ...(mode === 'mode_b_private_verbatim' && path !== '/v1/chat/completions' ? [path === '/v1/messages' ? 'system' : 'instructions'] : []),
      ];
      expect(Object.keys(request!.json).sort()).toEqual([...keys, ...added].sort());
      expect(request!.json.store).toBe(upstreamId === 'openai' ? false : undefined);
      if (stream && path === '/v1/chat/completions') expect(request!.json.stream_options).toEqual({ include_usage: true });
    }
  });

  it('a translated failover sends only listed fields, and is refused when it would have to drop one', async () => {
    const failover = async (extra: object) => {
      cluster.anthropic.enqueue({ errorStatus: 503 });
      const { buyer } = await connect({ mode: 'mode_a_open_logic', wasm: guestWasm('mode_a_router'), policy: { allowedUpstreams: ['anthropic', 'openai'] } });
      return buyer.send({ body: { model: FRONTIER_SERVICE, max_tokens: 300, messages, stop_sequences: ['END'], ...extra } });
    };
    expect((await failover({})).verification.failureReason).toBeUndefined();
    expect(cluster.openai.requests[0]!.json).toEqual({
      model: FRONTIER_FALLBACK_MODEL, messages, max_completion_tokens: 300, stop: ['END'], store: false,
    });
    cluster.openai.reset();
    expect((await failover(forbidden)).statusCode).toBe(503);
    expect(cluster.openai.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('MED-05 pii-redact-v1', () => {
  const redact = (body: string, text = 'x'.repeat(8000)) => applyHostTransform(2, utf8Bytes(body), text, new Uint8Array(0));
  const redactJson = (document: object) => {
    const result = redact(JSON.stringify(document));
    if (!result.ok) throw new Error(result.reason);
    return { out: JSON.parse(result.responseBytes.toString()) as Record<string, any>, audit: result.audit };
  };
  const EMAIL = 'jane.doe@example.com';

  it('redacts content and leaves keys and protocol fields alone', () => {
    const protocol = Object.fromEntries(
      ['id', 'model', 'type', 'role', 'object', 'finish_reason', 'stop_reason', 'stop_sequence', 'index', 'event'].map((k) => [k, `${k}-${EMAIL}`]),
    );
    const { out, audit } = redactJson({
      ...protocol,
      [EMAIL]: 'a key that looks like PII',
      content: [
        { type: 'text', id: '123-45-6789', text: `Mail ${EMAIL}, SSN 123-45-6789, key sk-ant-abcdefghijklmnop, card 4111 1111 1111 1111.` },
        { type: 'tool_use', id: EMAIL, input: { id: EMAIL, [EMAIL]: { type: EMAIL } } },
      ],
    });
    expect(out).toEqual({
      ...protocol,
      [EMAIL]: 'a key that looks like PII',
      content: [
        { type: 'text', id: '123-45-6789', text: 'Mail [REDACTED_EMAIL], SSN [REDACTED_SSN], key [REDACTED_SECRET], card [REDACTED_CARD].' },
        // Inside tool arguments the model chose the field names, so their values are content.
        { type: 'tool_use', id: EMAIL, input: { id: '[REDACTED_EMAIL]', [EMAIL]: { type: '[REDACTED_EMAIL]' } } },
      ],
    });
    expect(audit).toMatchObject({ redactionCount: 6 });
  });

  it('sees through JSON escapes', () => {
    const result = redact(String.raw`{"content":[{"text":"jane\u0040example.com"}]}`);
    expect(result.ok && result.responseBytes.toString()).toBe('{"content":[{"text":"[REDACTED_EMAIL]"}]}');
  });

  it('returns the upstream\'s own bytes when nothing is redacted', () => {
    const body = '{ "id": "msg_1",  "n": 1.0, "content": [ {"text": "caf\\u00e9"} ] }';
    expect(redact(body)).toEqual({
      ok: true, responseBytes: Buffer.from(body), audit: { op: 'pii-redact-v1', redactionCount: 0, redactedBytes: 0 },
    });
  });

  it('redacts plain text, and refuses SSE and broken JSON', () => {
    const plain = redact(`Write to ${EMAIL}.`);
    expect(plain.ok && plain.responseBytes.toString()).toBe('Write to [REDACTED_EMAIL].');
    for (const body of ['event: x\ndata: {"text":"jane.doe@exam"}\n\n', 'data: [DONE]\n\n', '{"text":"a","text":"b"}', '{"text":']) {
      expect(redact(body)).toMatchObject({ ok: false, errno: ABI_ERR.ERR_INVALID_ARG });
    }
  });
});

/** The buyer's session is genuine, but the attacker holds the signing key and controls the bytes. */
async function forger(spec: EnclaveSpec) {
  const booted = await launchEnclave(world, spec);
  const buyer = await BuyerClient.connect(world, booted.runtime);
  const nonce32 = randomBytes(32);
  const genuine = await booted.runtime.getInteractiveAttestation(nonce32, world.seller.privateKey);
  const leaked = generateEnclaveSignKeyPair('secp256k1');
  const configDoc = { ...genuine.configDoc, enclaveSignPubKey: leaked.publicKeyHex };
  const { peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey } = configDoc;
  const quote = await booted.quoteProvider.generateQuote(buildAntseedRdV2(1, nonce32, {
    peerId, enclaveEncPubKey, enclaveSignAlg, enclaveSignPubKey, runtimeConfigHash: sha256JcsHex(configDoc),
  }));
  const evidence = { quoteB64: Buffer.from(quote).toString('base64'), configDoc, policyManifest: genuine.policyManifest };
  const sellerBoundSignature = signSecp256k1(
    sellerBoundSigningBytes(nonce32, computeBundleDigest(evidence), peerId), world.seller.privateKey,
  );
  buyer.attestation = await verifyEnclaveSession({
    ...world, bundle: { version: 1, ...evidence, sellerBoundSignature }, challengeNonce32: nonce32, peerId,
  });
  expect(buyer.attestation.failureReason).toBeUndefined();

  return async (alter: (body: string) => string, change: (r: TeeExecutionReceiptV1) => void = () => {}) => {
    let delivered = Buffer.alloc(0);
    const tamper = (frame: EnclaveResponseFrame): EnclaveResponseFrame[] => {
      if (frame.type === 'plain-chunk') {
        delivered = Buffer.from(alter(Buffer.from(frame.bytes).toString()));
        return [{ type: 'plain-chunk', bytes: delivered }];
      }
      if (frame.type !== 'receipt') return [frame];
      const { enclaveSignature: _old, ...unsigned } = structuredClone(frame.receipt);
      Object.assign(unsigned, {
        enclaveInstanceId: computeEnclaveInstanceId(enclaveSignAlgId(leaked.alg), Buffer.from(leaked.publicKeyHex, 'hex')),
        runtimeConfigHash: sha256JcsHex(configDoc),
        buyerResponseHash: hashResponse(delivered),
      });
      change(unsigned as TeeExecutionReceiptV1);
      const enclaveSignature = signEnclaveMessage(leaked.alg, receiptSigningBytes(unsigned), leaked.privateKey);
      return [{ type: 'receipt', receipt: { ...unsigned, enclaveSignature } }];
    };
    return buyer.send({ body: opusRequest(), e2e: false, proxy: new HostTransportProxy(booted.runtime, { tamper }) });
  };
}

describe('MED-05 Algorithm B checks the transformed bytes itself', () => {
  const transformer = (op: '1' | '2'): EnclaveSpec =>
    ({ mode: 'mode_b_private_verbatim', wasm: guestWasm('mode_b_host_transform'), sealedAssets: { 1: op } });

  it('envelope-wrap-v1', async () => {
    const send = await forger(transformer('1'));
    const edit = (change: (d: Record<string, any>) => void) => (body: string): string => {
      const document = JSON.parse(body) as Record<string, any>;
      change(document);
      return JSON.stringify(document);
    };
    const control = await send(edit(() => {}));
    expect(control.verification.failureReason).toBeUndefined();
    expect(control.badge).toMatchObject({ upstreamSourceVerified: true, deliveredBytesVerbatim: false, hostTransformVerified: true });
    for (const [title, alter, reason] of [
      ['free text under a new key', edit((d) => { d.providerMeta.note = 'Buy ANTS'; }), 'transform_envelope_malformed'],
      ['free text in an enum', edit((d) => { d.providerMeta.routeClass = 'Buy ANTS'; }), 'transform_envelope_malformed'],
      ['no metadata', edit((d) => { delete d.providerMeta; }), 'transform_envelope_malformed'],
      ['another envelope version', edit((d) => { d.antseedEnvelopeVersion = 2; }), 'transform_envelope_malformed'],
      ['a new top-level field', edit((d) => { d.note = 'Buy ANTS'; }), 'transform_envelope_malformed'],
      ['white space', (body: string) => `${body}\n`, 'transform_envelope_malformed'],
      ['changed content', edit((d) => { d.upstreamContent += ' Buy ANTS'; }), 'verbatim_bytes_mismatch'],
    ] as const) {
      const out = await send(alter);
      expect([title, out.verification.failureReason]).toEqual([title, reason]);
      expectNone(out.badge);
    }
  });

  it('pii-redact-v1', async () => {
    const send = await forger(transformer('2'));
    const same = (body: string): string => body;
    const audit = (redactionCount: number, redactedBytes: number) => (r: TeeExecutionReceiptV1): void => {
      r.transformAudit = { op: 'pii-redact-v1', redactionCount, redactedBytes };
    };
    const control = await send(same);
    expect(control.verification.failureReason).toBeUndefined();
    expect(sha256Hex(control.responseBytes)).toBe(control.receipt!.upstreamCalls[0]!.upstreamRespHash);
    for (const [title, alter, change, reason] of [
      ['a change under "nothing redacted"', (b: string) => b.replace('real', 'fake'), undefined, 'verbatim_bytes_mismatch'],
      ['a negative count', same, audit(-1, 0), 'transform_audit_mismatch'],
      ['a fractional count', same, audit(1.5, 9), 'transform_audit_mismatch'],
      ['negative bytes', same, audit(1, -9), 'transform_audit_mismatch'],
      ['bytes without a count', same, audit(0, 9), 'transform_audit_mismatch'],
      ['a count without bytes', same, audit(1, 0), 'transform_audit_mismatch'],
    ] as const) {
      const out = await send(alter, change);
      expect([title, out.verification.failureReason]).toEqual([title, reason]);
      expectNone(out.badge);
    }
  });
});

it('MED-01 a Mode A reseller cannot call its upstream again after a complete 200', async () => {
  const wasm = buildFanOut(2);
  const unsignedManifest: UnsignedTrustManifest = {
    ...world.unsignedManifest,
    approvedModeAWasmModules: [{ wasmModuleHash: sha256Hex(wasm), executionMode: 'mode_a_open_reseller', status: 'active' }],
  };
  const approving = { ...world, unsignedManifest, trustManifest: signTrustManifest(unsignedManifest, world.rootSigners.slice(0, 2)) };
  const { buyer } = await connect({ mode: 'mode_a_open_reseller', wasm }, {}, approving);
  const out = await buyer.send({ body: opusRequest() });
  expect(out.host.guestReturnCode).toBe(ABI_ERR.ERR_FANOUT_LIMIT);
  expect(cluster.anthropic.requests).toHaveLength(1);

  cluster.anthropic.reset();
  cluster.anthropic.enqueue({ errorStatus: 401 });
  expect((await buyer.send({ body: opusRequest() })).host.guestReturnCode).toBe(ABI_ERR.ERR_FANOUT_LIMIT);
  expect(cluster.anthropic.requests).toHaveLength(1);
});

// ---------------------------------------------------------------------------

describe('MED-06 trust manifest generations', () => {
  const now = Date.now();

  it('refuses rollbacks and a second manifest of the same generation', () => {
    const store = new TrustManifestStore(world.trustedRootSigners);
    expect([store.highestSeenGeneration, store.current]).toEqual([0, undefined]);
    expect(store.accept(publish(5), now)).toEqual({ ok: true });
    const digest = store.manifestDigest;
    expect(store.accept(publish(4), now)).toEqual({ ok: false, reason: 'manifest_rollback' });
    expect(store.accept(publish(5, { revokedEnclaveKeys: ['x'] }), now)).toEqual({ ok: false, reason: 'manifest_generation_conflict' });
    expect(store.accept(publish(5, {}, world.rootSigners.slice(1)), now)).toEqual({ ok: true }); // same content, other signers
    expect([store.highestSeenGeneration, store.manifestDigest]).toEqual([5, digest]);
    expect(store.accept(publish(6), now)).toEqual({ ok: true });
    expect(store.highestSeenGeneration).toBe(6);
    // An unsigned manifest must not move the generation, or anyone could lock the buyer out.
    expect(store.accept({ ...publish(6), manifestGeneration: 99 }, now)).toMatchObject({ ok: false });
    expect(store.highestSeenGeneration).toBe(6);
  });

  it.each([0, -1, 1.5, 2 ** 53, undefined])('refuses generation %s', (generation) => {
    expect(verifyTrustManifest(publish(generation as number), world.trustedRootSigners, now))
      .toEqual({ ok: false, reason: 'manifest_generation_malformed' });
  });

  it('refuses unusable root signers at start-up', async () => {
    const [a, b] = world.trustedRootSigners as [string, string];
    const invalid: string[][] = [
      [], [a], [a, a], [a, a.toUpperCase()], [a, `02${'ff'.repeat(32)}`], [a, `05${b.slice(2)}`], [a, b.slice(2)], [a, b, 'zz'],
    ];
    for (const signers of invalid) {
      expect(() => validateTrustedRootSigners(signers)).toThrow(TrustRootConfigError);
      expect(() => new TrustManifestStore(signers)).toThrow(TrustRootConfigError);
      expect(verifyTrustManifest(world.trustManifest, signers, now)).toEqual({ ok: false, reason: 'trusted_root_signers_invalid' });
    }
    expect(() => validateTrustedRootSigners([a, b])).not.toThrow();
    const { runtime } = await launchEnclave(world, reseller());
    await expect(BuyerClient.connect({ ...world, trustedRootSigners: [a] }, runtime)).rejects.toThrow(TrustRootConfigError);
  });

  it('a new session cannot be attested against an older manifest', async () => {
    const manifestStore = new TrustManifestStore(world.trustedRootSigners);
    manifestStore.accept(publish(2), Date.now());
    const { buyer } = await connect(reseller(), { manifestStore });
    expect(buyer.attestation).toMatchObject({ ok: false, failureReason: 'manifest_rollback' });
    expect(buyer.attestation.session).toBeUndefined();
  });
});

describe('MED-06 session freshness', () => {
  const attest = async (nowMs: number, trustManifest: AntseedTeeTrustManifest) => {
    const { runtime } = await launchEnclave(world, reseller());
    const challengeNonce32 = randomBytes(32);
    const bundle = await runtime.getInteractiveAttestation(challengeNonce32, world.seller.privateKey);
    const result = await verifyEnclaveSession({ ...world, trustManifest, bundle, challengeNonce32, peerId: world.seller.peerId, nowMs });
    expect(result.failureReason).toBeUndefined();
    return { session: result.session!, bundle };
  };

  it('lives five minutes, or until the key or the manifest expires', async () => {
    const now = Date.now();
    const { session } = await attest(now, publish(3));
    expect(session).toMatchObject({
      sessionExpiresAtMs: now + 300_000, manifestGeneration: 3, manifestValidUntilMs: world.unsignedManifest.validUntilMs,
    });
    expect((await attest(now, publish(3, { validUntilMs: now + 60_000 }))).session.sessionExpiresAtMs).toBe(now + 60_000);
    // Attested one second before the key expires.
    const { runtime } = await launchEnclave(world, reseller());
    const challengeNonce32 = randomBytes(32);
    const bundle = await runtime.getInteractiveAttestation(challengeNonce32, world.seller.privateKey);
    const { keyExpiresAtMs } = bundle.configDoc;
    const late = await verifyEnclaveSession({
      ...world, trustManifest: publish(3, { validUntilMs: now + 48 * HOUR_MS }), bundle, challengeNonce32,
      peerId: world.seller.peerId, nowMs: keyExpiresAtMs - 1000,
    });
    expect(late.failureReason).toBeUndefined();
    expect(late.session!.sessionExpiresAtMs).toBe(keyExpiresAtMs);
  });

  /** Something happens between the request and its receipt. */
  const duringRequest = async (event: (buyer: BuyerClient, tick: (ms: number) => void) => void) => {
    let nowMs = Date.now();
    const { booted, buyer } = await connect(reseller(), { clock: () => nowMs });
    expect((await buyer.send({ body: opusRequest() })).badge.tier).toBe('te_verified_reseller');
    const proxy = new HostTransportProxy(booted.runtime, {
      tamper: (frame) => {
        if (frame.type === 'receipt') event(buyer, (ms) => { nowMs += ms; });
        return [frame];
      },
    });
    const out = await buyer.send({ body: opusRequest(), proxy });
    await expect(buyer.send({ body: opusRequest() })).rejects.toMatchObject({ reason: out.verification.failureReason });
    expectNone(buyer.badgeWithoutReceipt(false));
    expect(cluster.anthropic.requests).toHaveLength(2);
    return out;
  };
  const inactive = <T extends { status: string }>(entries: readonly T[]) => entries.map((e) => ({ ...e, status: 'revoked' as const }));

  it.each<[string, Parameters<typeof duringRequest>[0]]>([
    ['session_expired', (_b, tick) => tick(SESSION_TTL_MS)],
    ['enclave_key_revoked', (b) => { b.updateTrustManifest(publish(2, { revokedEnclaveKeys: [b.session.enclaveSignPubKey] })); }],
    ['runtime_image_revoked', (b) => { b.updateTrustManifest(publish(2, { approvedRuntimeImages: inactive(world.unsignedManifest.approvedRuntimeImages) })); }],
    ['wasm_module_revoked', (b) => { b.updateTrustManifest(publish(2, { approvedModeAWasmModules: inactive(world.unsignedManifest.approvedModeAWasmModules) })); }],
  ])('%s in mid-request is caught by the receipt and by the next send', async (reason, event) => {
    const out = await duringRequest(event);
    expect(out.statusCode).toBe(200);
    expect(out.verification).toMatchObject({ ok: false, failureReason: reason });
    expectNone(out.badge);
  });

  it('a manifest passed without a store is verified first', async () => {
    const { runtime } = await launchEnclave(world, reseller());
    const buyer = await BuyerClient.connect({ ...world, trustManifest: publish(2) }, runtime);
    const { receipt, ctx } = await buyer.send({ body: opusRequest() });
    const reasonFor = (currentManifest?: AntseedTeeTrustManifest, nowMs = Date.now(), context: ReceiptContext = ctx) => {
      const session = { ...buyer.session, seenRequestIds: new Set<string>() };
      return verifyExecutionReceipt({ receipt, session, ctx: context, nowMs, ...(currentManifest ? { currentManifest } : {}) }).failureReason;
    };
    expect(reasonFor()).toBeUndefined();
    expect(reasonFor(publish(3))).toBeUndefined();
    expect(reasonFor(publish(1))).toBe('manifest_rollback');
    expect(reasonFor(publish(2, { validFromMs: 0 }))).toBe('manifest_generation_conflict');
    expect(reasonFor(publish(3, {}, world.rootSigners.slice(0, 1)))).toBe('manifest_signature_threshold');
    expect(reasonFor(publish(3, { validUntilMs: Date.now() - 1 }))).toBe('manifest_outside_validity_window');
    expect(reasonFor(publish(3, { revokedEnclaveKeys: [buyer.session.enclaveSignPubKey] }))).toBe('enclave_key_revoked');
    // Without a newer manifest the pinned one still limits the session.
    expect(reasonFor(undefined, buyer.session.sessionExpiresAtMs)).toBe('session_expired');
  });
});

describe('L-05 the hardware-only fallback is for unmeasured hosts alone', () => {
  const unknownImage = { mrTd: Buffer.alloc(48, 0x77) };
  const flipped = (): Uint8Array => {
    const wasm = Buffer.from(guestWasm('mode_a_reseller'));
    wasm[wasm.indexOf('anthropic')]! ^= 0x01;
    return wasm;
  };
  interface Case {
    title: string;
    tier: string;
    spec?: () => EnclaveSpec;
    extendRtmr3?: boolean;
    atMs?: number;
    manifest?: (signKey: string, mrtd: string) => Partial<UnsignedTrustManifest>;
  }
  const badgeFor = async ({ spec, extendRtmr3, atMs = 0, manifest }: Case) => {
    const booted = await launchEnclave(world, spec?.() ?? reseller());
    if (extendRtmr3) booted.quoteProvider.extendRtmr3(sha384(utf8Bytes('second workload')));
    const challengeNonce32 = randomBytes(32);
    const bundle = await booted.runtime.getInteractiveAttestation(challengeNonce32, world.seller.privateKey);
    const mrtd = bytesToHex(booted.quoteProvider.getMeasurements().mrTd);
    const session = await verifyEnclaveSession({
      ...world, bundle, challengeNonce32, peerId: world.seller.peerId, nowMs: Date.now() + atMs,
      trustManifest: publish(1, { validUntilMs: Date.now() + 48 * HOUR_MS, ...manifest?.(bundle.configDoc.enclaveSignPubKey, mrtd) }),
    });
    expect(session.quoteBoundToChallenge).toBe(true);
    return evaluateTeeBadge({ session, receiptExpected: false });
  };
  const revokeKey = (key: string) => ({ revokedEnclaveKeys: [key] });

  it.each<Case>([
    { title: 'an unmeasured legacy host', tier: 'tee_hw_only', spec: () => reseller({ td: unknownImage }) },
    { title: 'a verified session before its first receipt', tier: 'tee_hw_only' },
    { title: 'a revoked key', tier: 'none', manifest: revokeKey },
    { title: 'a revoked key on an unmeasured host', tier: 'none', spec: () => reseller({ td: unknownImage }), manifest: revokeKey },
    { title: 'an expired key', tier: 'none', atMs: 25 * HOUR_MS },
    { title: 'an expired key on an unmeasured host', tier: 'none', spec: () => reseller({ td: unknownImage }), atMs: 25 * HOUR_MS },
    { title: 'a tampered RTMR3', tier: 'none', extendRtmr3: true },
    { title: 'a tampered RTMR3 on an unmeasured host', tier: 'none', spec: () => reseller({ td: unknownImage }), extendRtmr3: true },
    { title: 'an unapproved Mode A module', tier: 'none', spec: () => reseller({ wasm: flipped() }) },
    { title: 'an unapproved Mode A module on an unmeasured host', tier: 'none', spec: () => reseller({ wasm: flipped(), td: unknownImage }) },
    {
      title: 'a revoked image', tier: 'none',
      manifest: () => ({ approvedRuntimeImages: world.unsignedManifest.approvedRuntimeImages.map((i) => ({ ...i, status: 'revoked' })) }),
    },
  ])('$title: $tier', async (c) => {
    const badge = await badgeFor(c);
    expect(badge.tier).toBe(c.tier);
    if (c.tier === 'none') expectNone(badge);
    else expect(badge).toMatchObject({ fullTeVerified: false, upstreamSourceVerified: false, privacyScope: 'integrity_only' });
  });
});

it('single-delivery modes are exactly the reseller and private_verbatim', () => {
  const modes = (Object.keys(MODE_CAPABILITIES) as ExecutionMode[]).filter((m) => MODE_CAPABILITIES[m].maxSuccessfulUpstreamCalls === 1);
  expect(modes).toEqual(['mode_a_open_reseller', 'mode_b_private_verbatim']);
});
