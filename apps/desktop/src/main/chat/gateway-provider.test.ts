import test from 'node:test';
import assert from 'node:assert/strict';
import { streamSimple, type AssistantMessage, type AssistantMessageEventStream } from '@mariozechner/pi-ai';
import { AuthStorage, compact, ModelRegistry } from '@mariozechner/pi-coding-agent';
import { cutReplyGuard } from './cut-reply-guard.js';
import { makeGatewayModel } from './gateway-model.js';
import { endUnfinishedToolCallsAsCut, registerGatewayProvider } from './gateway-provider.js';
import { compactionRequestBodies } from './testing/compaction-requests.js';

const ENDPOINT = { mode: 'local' as const, origin: 'http://127.0.0.1:8379', apiKey: 'antseed_key' };
const HISTORY = [{ role: 'user' as const, content: 'hello', timestamp: 0 }];

test('a compaction summary asks the seller for at most its output limit, on every protocol', async () => {
  const cases = [
    { protocol: 'openai-chat-completions', field: 'max_tokens' },
    { protocol: 'openai-responses', field: 'max_output_tokens' },
    { protocol: 'anthropic-messages', field: 'max_tokens' },
  ] as const;
  for (const { protocol, field } of cases) {
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false, maxTokens: 4_096 });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    // pi asks for 0.8 × the reserve (13,107) for the history and 0.5 × (8,192) for a split turn's prefix.
    const bodies = await compactionRequestBodies(() => compact({
      firstKeptEntryId: 'entry-1',
      messagesToSummarize: HISTORY,
      turnPrefixMessages: HISTORY,
      isSplitTurn: true,
      tokensBefore: 0,
      fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
    }, model, ENDPOINT.apiKey));
    assert.equal(bodies.length, 2, protocol);
    assert.deepEqual(bodies.map((body) => body[field]), [4_096, 4_096], protocol);
  }
  // Under the limit, pi's own budget goes out as it is.
  const roomy = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, maxTokens: 32_000 });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), roomy.api);
  const [body] = await compactionRequestBodies(() => compact({
    firstKeptEntryId: 'entry-1',
    messagesToSummarize: HISTORY,
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 0,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 32_000, keepRecentTokens: 20_000 },
  }, roomy, ENDPOINT.apiKey));
  assert.equal(body?.['max_tokens'], 25_600);
});

/** A Responses stream that opens a write call and then sends `ending`. */
function responsesStream(ending: Array<Record<string, unknown>>): Response {
  const item = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '' };
  const events = [
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"path":"big.txt","content":"the first part' },
    ...ending,
  ];
  const body = events.map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function streamedReplyStopReason(response: Response): Promise<string> {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-responses', supportsImages: false, maxTokens: 4_096 });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    const reply = await streamSimple(model, { messages: HISTORY }, { apiKey: ENDPOINT.apiKey }).result();
    assert.equal(reply.content[0]?.type, 'toolCall');
    return reply.stopReason;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('a Responses reply cut in the middle of a tool call ends as cut, so the tool is not run', async () => {
  const cut = await streamedReplyStopReason(responsesStream([
    { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
  ]));
  assert.equal(cut, 'length');
  // As the buyer's adapter sends a reply it translated from a seller on another protocol: the call closed, marked
  // incomplete, then `response.incomplete`.
  const translated = await streamedReplyStopReason(responsesStream([
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"path":"big.txt","content":"the first part' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '{"path":"big.txt","content":"the first part', status: 'incomplete' } },
    { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
  ]));
  assert.equal(translated, 'length');
  const guard = cutReplyGuard(4_096);
  guard.messageEnded({ role: 'assistant', stopReason: cut });
  assert.equal(guard.toolCall()?.block, true);

  // A reply whose call is complete still runs it.
  const whole = await streamedReplyStopReason(responsesStream([
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"path":"big.txt","content":"all of it"}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '{"path":"big.txt","content":"all of it"}', status: 'completed' } },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } },
  ]));
  assert.equal(whole, 'toolUse');
});

test('a Responses stream that fails mid-reply ends the turn as an error instead of leaving it waiting', async () => {
  const partial = { role: 'assistant', content: [], stopReason: 'stop' } as unknown as AssistantMessage;
  const failing = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'start', partial };
      throw new Error('socket closed');
    },
  } as unknown as AssistantMessageEventStream;
  const reply = await endUnfinishedToolCallsAsCut(failing).result();
  assert.equal(reply.stopReason, 'error');
  assert.equal(reply.errorMessage, 'socket closed');
});

test('a seller that refuses the guessed output limit is asked again at 8,192, and the run keeps 8,192', async () => {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, maxTokens: 16_384 });
  const asked: number[] = [];
  // A seller whose model takes at most 8,192 output tokens and answers more with a 400, as OpenAI-style APIs do.
  const seller = (refusal: string) => (async (_url: unknown, init?: RequestInit) => {
    const maxTokens = Number((JSON.parse(String(init?.body)) as Record<string, unknown>)['max_tokens']);
    asked.push(maxTokens);
    if (maxTokens > 8_192) {
      return new Response(JSON.stringify({ error: { message: refusal, type: 'invalid_request_error' } }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    const chunk = (choice: Record<string, unknown>) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, ...choice }] })}\n\n`;
    return new Response(chunk({ delta: { role: 'assistant', content: 'hello' }, finish_reason: null }) + chunk({ delta: {}, finish_reason: 'stop' }) + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const originalFetch = globalThis.fetch;
  const reply = async () => {
    const message = await streamSimple(model, { messages: HISTORY }, { apiKey: ENDPOINT.apiKey }).result();
    return { stopReason: message.stopReason, text: message.content.map((block) => (block.type === 'text' ? block.text : '')).join('') };
  };
  try {
    globalThis.fetch = seller('max_tokens is too large: 16384. This model supports at most 8192 completion tokens.');
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api, { retryLimit: 8_192 });
    assert.deepEqual(await reply(), { stopReason: 'stop', text: 'hello' });
    assert.deepEqual(await reply(), { stopReason: 'stop', text: 'hello' });
    // Refused once, asked again at 8,192, and the next request of the run goes out at 8,192.
    assert.deepEqual(asked, [16_384, 8_192, 8_192]);

    // A limit the seller announced is not guessed: no retry, the refusal reaches the chat.
    asked.length = 0;
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    assert.equal((await reply()).stopReason, 'error');
    assert.deepEqual(asked, [16_384]);

    // A 400 for another reason is not a refused limit.
    asked.length = 0;
    globalThis.fetch = seller('messages: roles must alternate');
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api, { retryLimit: 8_192 });
    assert.equal((await reply()).stopReason, 'error');
    assert.deepEqual(asked, [16_384]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
