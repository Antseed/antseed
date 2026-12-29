import { describe, expect, it, vi } from 'vitest';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { ServiceApiProtocol } from '../src/types/service-api.js';
import { transformRequest } from '@antseed/api-adapter';
import { servePaid } from './helpers/paid-seller.js';

const encoder = new TextEncoder();
const SERVICE = 'test-model';
const MODEL_BODY = encoder.encode(JSON.stringify({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] }));

/** A provider that answers every request with a usage report, as an upstream would. */
function provider(name: string, protocols?: ServiceApiProtocol[]): Provider {
  return {
    name,
    services: [SERVICE],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    ...(protocols ? { serviceApiProtocols: { [SERVICE]: protocols } } : {}),
    maxConcurrency: 1,
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

/** A speech service prices its request before anything else, so it gets a request it can price. */
const SPEECH_BODY = encoder.encode(JSON.stringify({ model: SERVICE, input: 'hi', voice: 'alloy' }));

/** Serves one request on a paid channel and returns the answer and what was charged. */
async function serve(target: Provider, method: string, path: string, body = MODEL_BODY) {
  const { response, code, spent } = await servePaid(target, { method, path, body });
  return { status: response.statusCode, code, spent };
}

describe('seller forwards only the endpoints of the service protocol', () => {
  const refused: Array<{ name: string; protocols?: ServiceApiProtocol[]; method: string; path: string; providerName?: string; body?: Uint8Array }> = [
    { name: 'a file upload', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/files' },
    { name: 'a fine-tuning job', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/fine_tuning/jobs' },
    { name: 'a batch', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/batches' },
    { name: 'a file deletion', protocols: ['openai-chat-completions'], method: 'DELETE', path: '/v1/files/file-1' },
    { name: 'a list of stored completions', protocols: ['openai-chat-completions'], method: 'GET', path: '/v1/chat/completions' },
    { name: 'a stored completion', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/chat/completions/chatcmpl-1' },
    { name: 'an embedding', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/embeddings' },
    { name: 'a message batch', protocols: ['anthropic-messages'], method: 'POST', path: '/v1/messages/batches' },
    { name: 'a stored response', protocols: ['openai-responses'], method: 'GET', path: '/v1/responses/resp_1' },
    { name: 'a response cancel', protocols: ['openai-responses'], method: 'POST', path: '/v1/responses/resp_1/cancel' },
    { name: 'a stored response deletion', protocols: ['openai-responses'], method: 'DELETE', path: '/v1/responses/resp_1' },
    { name: 'the input items of a stored response', protocols: ['openai-responses'], method: 'GET', path: '/v1/responses/resp_1/input_items' },
    { name: 'a retired legacy text completion', protocols: ['anthropic-messages'], method: 'POST', path: '/v1/complete' },
    { name: 'an image variation', protocols: ['openai-images'], method: 'POST', path: '/v1/images/variations' },
    { name: 'a transcription', protocols: ['openai-audio-speech'], method: 'POST', path: '/v1/audio/transcriptions', body: SPEECH_BODY },
    { name: 'a message, sent untranslated, to a chat service', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/messages' },
    { name: 'a chat completion, sent untranslated, to a messages service', protocols: ['anthropic-messages'], method: 'POST', path: '/v1/chat/completions' },
    { name: 'a response, sent untranslated, to a chat service', protocols: ['openai-chat-completions'], method: 'POST', path: '/v1/responses' },
    { name: 'a file upload to a service that names no protocol', protocols: undefined, method: 'POST', path: '/v1/files' },
    { name: 'a chat completion to an anthropic provider that names no protocol', protocols: undefined, method: 'POST', path: '/v1/chat/completions', providerName: 'anthropic' },
    { name: 'a message, sent untranslated, to an openai provider that names no protocol', protocols: undefined, method: 'POST', path: '/v1/messages', providerName: 'openai' },
    { name: 'an image request to an anthropic provider that names no protocol', protocols: undefined, method: 'POST', path: '/v1/images/generations', providerName: 'anthropic' },
  ];
  for (const { name, protocols, method, path, providerName, body } of refused) {
    it(`refuses ${name} without calling the provider or charging`, async () => {
      const target = provider(providerName ?? 'p', protocols);
      const { status, code, spent } = await serve(target, method, path, body);
      expect(status).toBe(404);
      expect(code).toBe('endpoint_not_served');
      expect(target.handleRequest).not.toHaveBeenCalled();
      expect(spent).toBe(0n);
    });
  }

  it.each<[string, ServiceApiProtocol[] | undefined, string]>([
    ['a chat completion', ['openai-chat-completions'], '/v1/chat/completions'],
    ['a chat completion with a query', ['openai-chat-completions'], '/v1/chat/completions?client=1'],
    ['a message', ['anthropic-messages'], '/v1/messages?beta=true'],
    ['a response', ['openai-responses'], '/v1/responses'],
    ['a response compaction', ['openai-responses'], '/v1/responses/compact'],
    ['a completion', ['openai-completions'], '/v1/completions'],
    ['an image generation', ['openai-images'], '/v1/images/generations'],
    ['a chat completion on a service of two protocols', ['openai-images', 'openai-chat-completions'], '/v1/chat/completions'],
    ['a chat completion to a service that names no protocol', undefined, '/v1/chat/completions'],
    ['a message to a service that names no protocol', undefined, '/v1/messages'],
  ])('serves %s', async (_name, protocols, path) => {
    const target = provider('p', protocols);
    const { status } = await serve(target, 'POST', path);
    expect(status).toBe(200);
    expect(target.handleRequest).toHaveBeenCalledTimes(1);
  });

  // Its protocol is named only by its unit billing model, which both sides bill it by; the provider name alone implies Chat Completions.
  it('serves an image service declared only in its unit billing models, and refuses chat on it', async () => {
    const imageService = (): Provider => ({
      ...provider('openai'),
      serviceUnitBillingModels: { [SERVICE]: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.000001 }] } } },
    });
    const imageBody = encoder.encode(JSON.stringify({ model: SERVICE, prompt: 'a seed', n: 1 }));
    const served = imageService();
    vi.mocked(served.handleRequest).mockImplementation(async (request) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ created: 1, data: [{ b64_json: 'aGk=' }] })),
    }));
    const { status } = await serve(served, 'POST', '/v1/images/generations', imageBody);
    expect(status).toBe(200);
    expect(served.handleRequest).toHaveBeenCalledTimes(1);

    const refused = imageService();
    const { status: chatStatus, code } = await serve(refused, 'POST', '/v1/chat/completions');
    // Billing already refuses a protocol the service is not priced in.
    expect(chatStatus).toBe(400);
    expect(code).toBe('invalid_billing_request');
    expect(refused.handleRequest).not.toHaveBeenCalled();
  });

  // The buyer translates a request to the seller's protocol before sending it: what it sends is native to the service.
  it.each<[string, ServiceApiProtocol]>([
    ['a chat service', 'openai-chat-completions'],
    ['a responses service', 'openai-responses'],
  ])('serves a message the buyer translated for %s', async (_name, protocol) => {
    const message = { requestId: 'req-1', method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: encoder.encode(JSON.stringify({ model: SERVICE, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })) };
    const translated = transformRequest(message, { from: 'anthropic-messages', to: protocol })!.request;
    const target = provider('p', [protocol]);
    const { response } = await servePaid(target, { method: translated.method, path: translated.path, body: translated.body });
    expect(response.statusCode).toBe(200);
    expect(vi.mocked(target.handleRequest).mock.calls[0]![0].path).toBe(translated.path);
  });

  it('charges a response compaction by the usage it reports', async () => {
    const target = provider('p', ['openai-responses']);
    vi.mocked(target.handleRequest).mockImplementation(async (request) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify({ id: 'x', object: 'response.compaction', output: [], usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } })),
    }));
    const { status, spent } = await serve(target, 'POST', '/v1/responses/compact');
    expect(status).toBe(200);
    expect(spent).toBe(1200n);
  });

  // No estimate reads a compaction (its output is an encrypted item), so one without usage is never served free.
  it.each([
    ['as JSON', 'application/json', JSON.stringify({ id: 'x', object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'abc' }] })],
    ['as a stream', 'text/event-stream', 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"x","output":[]}}\n\n'],
  ])('refuses a response compaction answered %s without usage, delivering nothing and charging nothing', async (_shape, contentType, answer) => {
    const target = provider('p', ['openai-responses']);
    const reply = (request: SerializedHttpRequest) => ({ requestId: request.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: encoder.encode(answer) });
    vi.mocked(target.handleRequest).mockImplementation(async (request) => reply(request));
    target.handleRequestStream = vi.fn(async (request, callbacks) => {
      const response = reply(request);
      callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: response.body, done: false });
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return response;
    });
    const delivered = vi.fn();
    target.onResponseDelivered = delivered;
    const { status, code, spent } = await serve(target, 'POST', '/v1/responses/compact');
    expect(status).toBe(502);
    expect(code).toBe('usage_missing');
    expect(spent).toBe(0n);
    // The provider's answer was withheld, so it never reached the buyer.
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![1]).toBe(false);
  });

  it('delivers a compaction larger than one chunk intact, in chunks, and charges its usage', async () => {
    const target = provider('p', ['openai-responses']);
    const answer = JSON.stringify({ id: 'x', object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'a'.repeat(300 * 1024) }], usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 } });
    vi.mocked(target.handleRequest).mockImplementation(async (request) => ({
      requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(answer),
    }));
    const { response, chunks, spent } = await servePaid(target, { path: '/v1/responses/compact', body: MODEL_BODY });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-antseed-streaming']).toBe('1');
    expect(response.body).toHaveLength(0);
    expect(chunks.length).toBeGreaterThan(1);
    // The body the buyer reassembles is the provider's, with only the seller's own cost written in.
    const delivered = JSON.parse(chunks.join('')) as { output: unknown; usage: Record<string, unknown> };
    expect(delivered.output).toEqual(JSON.parse(answer).output);
    expect(delivered.usage).toMatchObject({ input_tokens: 1000, output_tokens: 200 });
    expect(spent).toBe(1200n);
  });

  it('refuses a compaction whose answer grows past the bound, stopping the provider and charging nothing', async () => {
    const target = provider('p', ['openai-responses']);
    let signal: AbortSignal | undefined;
    target.handleRequestStream = vi.fn(async (request, callbacks) => {
      signal = callbacks.signal;
      const headers = { 'content-type': 'application/json' };
      callbacks.onResponseStart({ requestId: request.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
      const parts: Uint8Array[] = [];
      for (let n = 0; n < 4 && !callbacks.signal?.aborted; n++) {
        const data = encoder.encode('a'.repeat(1024));
        parts.push(data);
        await callbacks.onResponseChunk({ requestId: request.requestId, data, done: false });
      }
      await callbacks.onResponseChunk({ requestId: request.requestId, data: new Uint8Array(0), done: true });
      return { requestId: request.requestId, statusCode: 200, headers, body: encoder.encode(parts.map((part) => new TextDecoder().decode(part)).join('')) };
    });
    const delivered = vi.fn();
    target.onResponseDelivered = delivered;
    const { response, code, spent, needAuth } = await servePaid(target, { path: '/v1/responses/compact', body: MODEL_BODY, maxUploadBodyBytes: 2048 });
    expect(response.statusCode).toBe(502);
    expect(code).toBe('answer_too_large');
    expect(signal?.aborted).toBe(true);
    expect(spent).toBe(0n);
    expect(needAuth?.lastRequestCost ?? '0').toBe('0');
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![1]).toBe(false);
  });

  // A withheld compaction is no estimate: the operator is told it was withheld, and a later answer billed by estimate is still reported.
  it('reports a withheld compaction apart from an answer billed by estimate', async () => {
    const target = provider('p', ['openai-responses', 'openai-chat-completions']);
    vi.mocked(target.handleRequest).mockImplementation(async (request) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify(request.path === '/v1/responses/compact'
        ? { id: 'x', object: 'response.compaction', output: [{ type: 'compaction', encrypted_content: 'abc' }] }
        : { id: 'y', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'Seeds grow into plants.' }, finish_reason: 'stop' }] })),
    }));
    const emit = vi.fn((..._args: unknown[]) => false);
    const { responses, spent } = await servePaid(target, { path: '/v1/responses/compact', body: MODEL_BODY, emit, then: [{ path: '/v1/chat/completions', body: MODEL_BODY }] });
    expect(responses.map((response) => response.statusCode)).toEqual([502, 200]);
    // Only the estimated chat answer is charged.
    expect(spent).toBeGreaterThan(0n);
    const reports = emit.mock.calls.filter(([event]) => event === 'provider:compaction-withheld' || event === 'provider:usage-missing');
    expect(reports).toEqual([
      ['provider:compaction-withheld', { provider: 'p', service: SERVICE }],
      ['provider:usage-missing', { provider: 'p', service: SERVICE }],
    ]);
  });
});
