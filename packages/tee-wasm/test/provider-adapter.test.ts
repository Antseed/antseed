/** `TeeWasmProvider`: the enclave behind the seller node's `Provider` interface. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider } from '@antseed/node';
import type { SerializedHttpRequest, SerializedHttpResponse, SerializedHttpResponseChunk } from '@antseed/protocol/http';
import { TRANSPORT_ENCLAVE_E2E_CAP, VERIFICATION_TEE_RECEIPT_CAP } from '@antseed/protocol/messages';
import type { E2eResponseChunkV1, TeeExecutionReceiptV1 } from '../src/types.js';
import { E2eResponseDecryptor } from '../src/crypto/keys.js';
import { MockUpstreamCluster } from '../src/tls/mock-upstreams.js';
import { EnclaveRuntime, EnclaveRuntimeError, type EnclaveRequestResult, type EnclaveRuntimeErrorCode } from '../src/runtime/enclave-runtime.js';
import {
  TEE_WASM_BUYER_PEER_HEADER,
  TEE_WASM_CHANNEL_ID_HEADER,
  TEE_WASM_E2E_CONTENT_TYPE_HEADER,
  TEE_WASM_E2E_HEADER,
  TEE_WASM_E2E_SCHEME,
  TeeWasmProvider,
  type TeeWasmProviderOptions,
  type TeeWasmProviderRuntime,
} from '../src/provider.js';
import { BuyerClient, OPUS, anthropicSseText, createWorld, guestWasm, launchEnclave, type PocWorld } from '../src/harness.js';

let cluster: MockUpstreamCluster;
let world: PocWorld;
let runtime: EnclaveRuntime;
let buyer: BuyerClient;

beforeAll(async () => {
  cluster = await MockUpstreamCluster.start();
  world = createWorld(cluster.trustBundle, cluster.connectTargets());
  ({ runtime } = await launchEnclave(world, { mode: 'mode_a_open_reseller', wasm: guestWasm('mode_a_reseller') }));
  buyer = await BuyerClient.connect(world, runtime);
});
afterAll(() => cluster.stop());
beforeEach(() => cluster.anthropic.reset());

const PRICING = { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 25 } };
const REPLY = 'Hello from the real upstream.';

function createProvider(options: Partial<TeeWasmProviderOptions> = {}) {
  const receipts: TeeExecutionReceiptV1[] = [];
  const results: EnclaveRequestResult[] = [];
  const provider = new TeeWasmProvider({
    runtime, name: 'tee-wasm', services: [OPUS], pricing: PRICING,
    onReceipt: (receipt) => { receipts.push(receipt); },
    onRequestResult: (result) => { results.push(result); },
    ...options,
  });
  return { provider, receipts, results };
}

/** The bytes a buyer would put on the wire, and what it needs to judge the answer. */
function buildRequest({ stream = false, e2e = false }: { stream?: boolean; e2e?: boolean } = {}) {
  const built = buyer.buildRequest({
    e2e, body: { model: OPUS, max_tokens: 500, messages: [{ role: 'user', content: 'What is a TEE?' }], ...(stream ? { stream } : {}) },
  });
  const http: SerializedHttpRequest = {
    requestId: built.requestId, method: 'POST', path: built.request.path,
    headers: {
      'Content-Type': 'application/json', [TEE_WASM_BUYER_PEER_HEADER]: buyer.keys.peerId,
      ...(built.e2e ? { [TEE_WASM_E2E_HEADER]: TEE_WASM_E2E_SCHEME } : { [TEE_WASM_CHANNEL_ID_HEADER]: buyer.channelId }),
    },
    body: built.wire.transport === 'e2e' ? Buffer.from(JSON.stringify(built.wire.envelope)) : built.request.bodyBytes,
  };
  return { ...built, http };
}

/** Algorithm B and the badge over what the provider really returned. */
function judge(built: ReturnType<typeof buildRequest>, receipt: TeeExecutionReceiptV1 | undefined, responseBytes: Buffer, statusCode: number) {
  return buyer.judge(receipt, {
    requestId: built.requestId, channelId: buyer.channelId, buyerPeerId: buyer.keys.peerId, sellerPeerId: world.seller.peerId,
    advertisedService: OPUS, request: built.request, responseBytes, statusCode, usedE2e: built.e2e !== undefined,
    ...(built.e2e ? { buyerEphPub: built.e2e.buyerEphPub, e2eStreamComplete: true } : {}), expectSuccess2xx: true,
  });
}

/** Records the callbacks in call order. A slow chunk consumer shows whether the provider waits for it. */
function recordStream(delayMs = 0) {
  const starts: SerializedHttpResponse[] = [];
  const chunks: SerializedHttpResponseChunk[] = [];
  const order: string[] = [];
  let busy = false;
  return {
    starts, chunks, order,
    callbacks: {
      onResponseStart: (response: SerializedHttpResponse) => { starts.push(response); order.push('start'); },
      onResponseChunk: async (chunk: SerializedHttpResponseChunk) => {
        expect(busy, 'a chunk arrived before the previous one was taken').toBe(false);
        busy = true;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        busy = false;
        chunks.push(chunk);
        order.push(chunk.done ? 'done' : 'chunk');
      },
    },
  };
}

function decrypt(built: ReturnType<typeof buildRequest>, body: Uint8Array): Buffer {
  const decryptor = new E2eResponseDecryptor(built.e2e!.context);
  const lines = Buffer.from(body).toString('utf8').split('\n');
  expect(lines.pop()).toBe(''); // every line is terminated
  const plaintext = Buffer.concat(lines.map((line) => decryptor.push(JSON.parse(line) as E2eResponseChunkV1)));
  decryptor.assertComplete();
  return plaintext;
}

const errorOf = (response: SerializedHttpResponse) =>
  (JSON.parse(Buffer.from(response.body).toString('utf8')) as { error: { code: string; message: string } }).error;

describe('plaintext transport', () => {
  it('serves JSON through handleRequest with a receipt that verifies', async () => {
    const { provider, receipts, results } = createProvider();
    const built = buildRequest();
    const response = await provider.handleRequest(built.http);

    expect(response).toMatchObject({ requestId: built.requestId, statusCode: 200, headers: { 'content-type': 'application/json' } });
    expect(JSON.parse(Buffer.from(response.body).toString('utf8')).content[0].text).toBe(REPLY);
    expect(receipts).toHaveLength(1);
    expect(results).toMatchObject([{ statusCode: 200, upstreamFailures: [] }]);
    expect(results[0]!.receipt).toEqual(receipts[0]);

    const { verification, badge } = judge(built, receipts[0], Buffer.from(response.body), response.statusCode);
    expect(verification).toMatchObject({ ok: true });
    // The host read this request, and the badge says so.
    expect(badge).toMatchObject({ tier: 'te_verified_reseller', fullTeVerified: true, privacyScope: 'integrity_only' });
  });

  it('streams SSE live, in order, and returns the whole transcript', async () => {
    const { provider, receipts } = createProvider();
    const textChunks = ['Live ', 'streaming ', 'through ', 'the adapter ✓'];
    cluster.anthropic.enqueue({ textChunks, chunkDelayMs: 30 });
    const built = buildRequest({ stream: true });
    const stream = recordStream(5);
    const response = await provider.handleRequestStream(built.http, stream.callbacks);

    expect(stream.starts).toHaveLength(1);
    expect(stream.starts[0]).toMatchObject({ requestId: built.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' } });
    const data = stream.chunks.slice(0, -1);
    expect(data.length).toBeGreaterThan(1);
    expect(data.every((c) => !c.done && c.requestId === built.requestId)).toBe(true);
    expect(stream.chunks.at(-1)).toEqual({ requestId: built.requestId, data: new Uint8Array(0), done: true });
    expect(stream.order).toEqual(['start', ...data.map(() => 'chunk'), 'done']);

    expect(Buffer.concat(data.map((c) => c.data)).equals(Buffer.from(response.body))).toBe(true);
    const transcript = Buffer.from(response.body).toString('utf8');
    expect(anthropicSseText(transcript)).toBe(textChunks.join(''));
    expect(transcript).toContain('message_stop');
    expect(judge(built, receipts[0], Buffer.from(response.body), 200).verification).toMatchObject({ ok: true });
  });

  it('takes the identity from the resolver first, then from the headers in any case', async () => {
    const { provider, receipts } = createProvider({ resolveIdentity: () => ({ channelId: 'channel-from-host' }) });
    const { http } = buildRequest();
    const headers = { 'X-Antseed-Buyer-Peer-Id': buyer.keys.peerId.toUpperCase(), [TEE_WASM_CHANNEL_ID_HEADER]: 'channel-from-buyer' };
    expect((await provider.handleRequest({ ...http, headers })).statusCode).toBe(200);
    expect(receipts[0]).toMatchObject({ buyerPeerId: buyer.keys.peerId, channelId: 'channel-from-host' });
  });

  it('refuses a request without a buyer or a channel', async () => {
    const { provider, receipts } = createProvider();
    for (const missing of [TEE_WASM_BUYER_PEER_HEADER, TEE_WASM_CHANNEL_ID_HEADER]) {
      const { http } = buildRequest();
      delete http.headers[missing];
      const response = await provider.handleRequest(http);
      expect([response.statusCode, errorOf(response).code]).toEqual([400, 'ERR_INVALID_REQUEST']);
    }
    expect(receipts).toHaveLength(0);
    expect(cluster.anthropic.requests).toHaveLength(0);
  });
});

describe('antseed-e2e-v1 transport', () => {
  it('returns JSON as encrypted lines that only the buyer can read', async () => {
    const { provider, receipts } = createProvider();
    const built = buildRequest({ e2e: true });
    const response = await provider.handleRequest(built.http);

    expect(response).toMatchObject({
      statusCode: 200, headers: { [TEE_WASM_E2E_HEADER]: TEE_WASM_E2E_SCHEME, [TEE_WASM_E2E_CONTENT_TYPE_HEADER]: 'application/json' },
    });
    expect(Buffer.from(response.body).includes(REPLY)).toBe(false);
    const plaintext = decrypt(built, response.body);
    expect(JSON.parse(plaintext.toString('utf8')).content[0].text).toBe(REPLY);
    const { verification, badge } = judge(built, receipts[0], plaintext, 200);
    expect(verification).toMatchObject({ ok: true });
    expect(badge).toMatchObject({ tier: 'te_verified_reseller', privacyScope: 'node_confidential' });
  });

  it('streams SSE as encrypted lines, one per chunk', async () => {
    const { provider, receipts } = createProvider();
    cluster.anthropic.enqueue({ textChunks: ['sealed ', 'live ', 'stream'], chunkDelayMs: 20 });
    const built = buildRequest({ stream: true, e2e: true });
    const stream = recordStream();
    const response = await provider.handleRequestStream(built.http, stream.callbacks);

    expect(stream.starts).toHaveLength(1);
    expect(stream.starts[0]!.headers).toMatchObject({
      [TEE_WASM_E2E_HEADER]: TEE_WASM_E2E_SCHEME, [TEE_WASM_E2E_CONTENT_TYPE_HEADER]: 'text/event-stream',
    });
    const data = stream.chunks.slice(0, -1);
    expect(data.length).toBeGreaterThan(1);
    for (const chunk of data) expect(Buffer.from(chunk.data).toString('utf8')).toMatch(/^\{[^\n]+\}\n$/);
    expect(stream.order.at(-1)).toBe('done');
    const plaintext = decrypt(built, response.body);
    expect(anthropicSseText(plaintext.toString('utf8'))).toBe('sealed live stream');
    const { verification, badge } = judge(built, receipts[0], plaintext, 200);
    expect(verification).toMatchObject({ ok: true });
    expect(badge.privacyScope).toBe('node_confidential');
  });

  it('refuses a malformed envelope, an unknown scheme and an envelope under another buyer\'s name', async () => {
    const { provider } = createProvider();
    const valid = buildRequest({ e2e: true }).http;
    const withBody = (body: string): SerializedHttpRequest => ({ ...valid, body: Buffer.from(body) });
    const envelope = JSON.parse(Buffer.from(valid.body).toString('utf8')) as object;
    const cases: Array<[SerializedHttpRequest, string]> = [
      [withBody('not json'), 'ERR_E2E_ENVELOPE_REJECTED'],
      [withBody('null'), 'ERR_E2E_ENVELOPE_REJECTED'],
      [withBody('{}'), 'ERR_E2E_ENVELOPE_REJECTED'],
      [withBody(JSON.stringify({ ...envelope, tagB64: 'AAAAAAAAAAAAAAAAAAAAAA==' })), 'ERR_E2E_ENVELOPE_REJECTED'],
      [withBody('{"version":1,"version":1}'), 'ERR_DUPLICATE_JSON_KEY'],
      [{ ...valid, headers: { ...valid.headers, [TEE_WASM_E2E_HEADER]: 'antseed-e2e-v0' } }, 'ERR_E2E_ENVELOPE_REJECTED'],
      [{ ...valid, headers: { ...valid.headers, [TEE_WASM_BUYER_PEER_HEADER]: 'ab'.repeat(20) } }, 'ERR_E2E_ENVELOPE_REJECTED'],
    ];
    for (const [req, code] of cases) {
      const response = await provider.handleRequest(req);
      expect([response.statusCode, errorOf(response).code]).toEqual([400, code]);
      expect(response.headers[TEE_WASM_E2E_HEADER]).toBeUndefined();
    }
    // None of them used up the genuine request.
    expect((await provider.handleRequest(valid)).statusCode).toBe(200);
  });
});

describe('capacity and failures', () => {
  it('counts a request while it runs and never after it ended', async () => {
    const { provider } = createProvider({ maxConcurrency: 3 });
    expect(provider.getCapacity()).toEqual({ current: 0, max: 3 });
    cluster.anthropic.enqueue({ textChunks: ['slow'], chunkDelayMs: 50 }, { textChunks: ['slow'], chunkDelayMs: 50 });
    const running = [provider.handleRequest(buildRequest().http), provider.handleRequestStream(buildRequest({ stream: true }).http, recordStream().callbacks)];
    expect(provider.getCapacity()).toEqual({ current: 2, max: 3 });
    for (const { statusCode } of await Promise.all(running)) expect(statusCode).toBe(200);
    expect(provider.getCapacity().current).toBe(0);

    const { http } = buildRequest();
    const invalid = await provider.handleRequest({ ...http, body: Buffer.from('{"model":') });
    expect([invalid.statusCode, errorOf(invalid).code]).toEqual([400, 'ERR_INVALID_REQUEST']);
    expect(provider.getCapacity().current).toBe(0);

    const { http: once } = buildRequest();
    expect((await provider.handleRequest(once)).statusCode).toBe(200);
    const replayed = await provider.handleRequest(once);
    expect([replayed.statusCode, errorOf(replayed).code]).toEqual([409, 'ERR_REPLAYED_REQUEST']);
    expect(provider.getCapacity().current).toBe(0);
  });

  it('answers 429 beyond maxConcurrency without reaching the enclave', async () => {
    const { provider } = createProvider({ maxConcurrency: 1 });
    const first = provider.handleRequest(buildRequest().http);
    const second = await provider.handleRequest(buildRequest().http);
    expect([second.statusCode, errorOf(second).code]).toEqual([429, 'ERR_CAPACITY']);
    expect((await first).statusCode).toBe(200);
    expect(cluster.anthropic.requests).toHaveLength(1);
  });

  const failingRuntime = (error: unknown): TeeWasmProviderRuntime => ({ handleRequest: () => Promise.reject(error) });

  it.each([
    ['ERR_INVALID_REQUEST', 400], ['ERR_DUPLICATE_JSON_KEY', 400], ['ERR_E2E_ENVELOPE_REJECTED', 400], ['ERR_REPLAYED_REQUEST', 409],
    ['ERR_WRONG_STATE', 503], ['ERR_KEY_EXPIRED', 503],
  ] satisfies Array<[EnclaveRuntimeErrorCode, number]>)('maps %s to %i without the text of the exception', async (code, statusCode) => {
    const { provider } = createProvider({ runtime: failingRuntime(new EnclaveRuntimeError(code, 'sk-SECRET in a reason')) });
    const response = await provider.handleRequest(buildRequest().http);
    expect([response.statusCode, errorOf(response).code]).toEqual([statusCode, code]);
    expect(Buffer.from(response.body).toString('utf8')).not.toContain('SECRET');
  });

  it('hides an unexpected exception behind a 500', async () => {
    const { provider } = createProvider({ runtime: failingRuntime(new TypeError('sk-SECRET')) });
    const response = await provider.handleRequest(buildRequest().http);
    expect([response.statusCode, errorOf(response).code]).toEqual([500, 'ERR_INTERNAL']);
    expect(Buffer.from(response.body).toString('utf8')).not.toContain('SECRET');
  });

  it('starts and ends the stream itself when the enclave refuses the request', async () => {
    const { provider } = createProvider();
    const stream = recordStream();
    const { http } = buildRequest({ stream: true });
    const response = await provider.handleRequestStream({ ...http, method: 'GET' }, stream.callbacks);
    expect(response.statusCode).toBe(400);
    expect(stream.starts).toEqual([response]);
    expect(stream.chunks).toEqual([{ requestId: http.requestId, data: new Uint8Array(0), done: true }]);
    expect(provider.getCapacity().current).toBe(0);
  });

  it('never ends a stream normally that broke off inside the enclave', async () => {
    const { provider } = createProvider({
      runtime: {
        handleRequest: async (_req, onFrame) => {
          onFrame({ type: 'head', statusCode: 200, contentType: 'text/event-stream', streaming: true });
          onFrame({ type: 'plain-chunk', bytes: Buffer.from('data: 1\n\n') });
          throw new Error('sk-SECRET');
        },
      },
    });
    const stream = recordStream();
    const failure = await provider.handleRequestStream(buildRequest({ stream: true }).http, stream.callbacks).catch((e: Error) => e);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toContain('SECRET');
    expect(stream.order).toEqual(['start', 'chunk']);
    expect(provider.getCapacity().current).toBe(0);
  });

  it('keeps the receipt and the full response when the buyer is gone or a hook fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { provider, receipts } = createProvider({ onRequestResult: () => Promise.reject(new Error('disk full')) });
      let calls = 0;
      const response = await provider.handleRequestStream(buildRequest({ stream: true }).http, {
        onResponseStart: () => undefined,
        onResponseChunk: () => { calls++; throw new Error('connection closed'); },
      });
      expect(response.statusCode).toBe(200);
      expect(Buffer.from(response.body).toString('utf8')).toContain('message_stop');
      expect(calls).toBe(1); // nothing is sent after a gap
      expect(receipts).toHaveLength(1);

      const aborted = recordStream();
      const quiet = await provider.handleRequestStream(buildRequest({ stream: true }).http, { ...aborted.callbacks, signal: AbortSignal.abort() });
      expect(quiet.statusCode).toBe(200);
      expect(aborted.order).toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('provider surface', () => {
  it('advertises the enclave capabilities once, besides the caller\'s own', () => {
    expect(createProvider().provider.peerCapabilities).toEqual([VERIFICATION_TEE_RECEIPT_CAP, TRANSPORT_ENCLAVE_E2E_CAP]);
    const { provider } = createProvider({ peerCapabilities: ['example.v1', TRANSPORT_ENCLAVE_E2E_CAP, 'example.v1'] });
    expect(provider.peerCapabilities).toEqual([VERIFICATION_TEE_RECEIPT_CAP, TRANSPORT_ENCLAVE_E2E_CAP, 'example.v1']);
  });

  it('answers the seller\'s own health probe, which names no buyer, without reporting a receipt', async () => {
    const { provider, receipts, results } = createProvider();
    const asProvider: Provider = provider;
    const { http } = buildRequest();
    const probe = { ...http, requestId: 'health-1', headers: { 'content-type': 'application/json' } };
    expect((await asProvider.handleHealthProbe!(probe)).statusCode).toBe(200);
    expect([receipts.length, results.length]).toEqual([0, 0]);
  });

  it('terminates the enclave on stop() only when asked to', async () => {
    const terminate = vi.fn();
    const idle: TeeWasmProviderRuntime = { handleRequest: () => Promise.reject(new Error('unused')), terminate };
    await createProvider({ runtime: idle }).provider.stop();
    expect(terminate).not.toHaveBeenCalled();
    await createProvider({ runtime: idle, terminateRuntimeOnStop: true }).provider.stop();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('refuses a maxConcurrency that could never serve', () => {
    for (const maxConcurrency of [0, -1, 1.5, Number.NaN]) expect(() => createProvider({ maxConcurrency })).toThrow(RangeError);
  });
});
