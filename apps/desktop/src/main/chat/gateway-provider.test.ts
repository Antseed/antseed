import test from 'node:test';
import assert from 'node:assert/strict';
import { streamSimple, type Api, type AssistantMessage, type AssistantMessageEventStream, type Model, type SimpleStreamOptions } from '@mariozechner/pi-ai';
import { AuthStorage, compact, ModelRegistry } from '@mariozechner/pi-coding-agent';
import { cutReplyGuard } from './cut-reply-guard.js';
import { makeGatewayModel } from './gateway-model.js';
import { endUnfinishedToolCallsAsCut, outputLimit, registerGatewayProvider } from './gateway-provider.js';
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

const WRITE_CALL_OPENED = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '' } },
  { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"path":"big.txt","content":"the first part' },
];
const CUT = { type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 10, output_tokens: 4_096, total_tokens: 4_106 } } };

/** A Responses stream of `events` after `response.created`. */
function responsesStream(events: Array<Record<string, unknown>>): Response {
  const body = [{ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }, ...events]
    .map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function streamedReply(response: Response): Promise<AssistantMessage> {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-responses', supportsImages: false, maxTokens: 4_096 });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  try {
    return await streamSimple(model, { messages: HISTORY }, { apiKey: ENDPOINT.apiKey }).result();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('a Responses reply cut in the middle of a tool call ends as cut, so the tool is not run', async () => {
  const cut = await streamedReply(responsesStream([...WRITE_CALL_OPENED, CUT]));
  assert.equal(cut.content[0]?.type, 'toolCall');
  assert.equal(cut.stopReason, 'length');
  // As the buyer's adapter sends a reply it translated from a seller on another protocol: the call closed, marked
  // incomplete, then `response.incomplete`.
  const translated = await streamedReply(responsesStream([
    ...WRITE_CALL_OPENED,
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"path":"big.txt","content":"the first part' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '{"path":"big.txt","content":"the first part', status: 'incomplete' } },
    CUT,
  ]));
  assert.equal(translated.stopReason, 'length');
  // A stream that breaks off in the middle of the call, with no end event.
  assert.equal((await streamedReply(responsesStream(WRITE_CALL_OPENED))).stopReason, 'length');
  const guard = cutReplyGuard(() => 4_096);
  guard.messageEnded({ role: 'assistant', stopReason: cut.stopReason });
  assert.equal(guard.toolCall()?.block, true);

  // A reply whose call is complete still runs it.
  const whole = await streamedReply(responsesStream([
    ...WRITE_CALL_OPENED,
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"path":"big.txt","content":"all of it"}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '{"path":"big.txt","content":"all of it"}', status: 'completed' } },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } },
  ]));
  assert.equal(whole.stopReason, 'toolUse');
});

test('a Responses text reply cut at its output limit ends as cut and keeps its usage', async () => {
  const reply = await streamedReply(responsesStream([
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, item_id: 'msg_1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'A long answer' },
    { type: 'response.output_text.done', output_index: 0, item_id: 'msg_1', content_index: 0, text: 'A long answer' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'A long answer', annotations: [] }] } },
    CUT,
  ]));
  assert.equal(reply.stopReason, 'length');
  // pi compacts by the tokens the last reply reports, so a near-full chat still compacts.
  assert.deepEqual([reply.usage.input, reply.usage.output], [10, 4_096]);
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

/** A seller whose model takes at most 8,192 output tokens and answers more with `status` and `refusal`, as OpenAI-style and Anthropic APIs do. */
function tightSeller(asked: number[], { status = 400, refusal = 'max_tokens is too large: 16384. This model supports at most 8192 completion tokens.' } = {}): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const maxTokens = Number((JSON.parse(String(init?.body)) as Record<string, unknown>)['max_tokens']);
    asked.push(maxTokens);
    if (maxTokens > 8_192) {
      return new Response(JSON.stringify({ type: 'error', error: { message: refusal, type: 'invalid_request_error' } }), { status, headers: { 'content-type': 'application/json' } });
    }
    if (String(_url).endsWith('/v1/messages')) {
      const event = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      return new Response(
        event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })
        + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hello' } })
        + event('content_block_stop', { index: 0 })
        + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })
        + event('message_stop', {}),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    const chunk = (choice: Record<string, unknown>) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, ...choice }] })}\n\n`;
    return new Response(chunk({ delta: { role: 'assistant', content: 'hello' }, finish_reason: null }) + chunk({ delta: {}, finish_reason: 'stop' }) + 'data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
}

async function reply(model: Model<Api>, options: SimpleStreamOptions = {}): Promise<{ stopReason: string; text: string }> {
  const message = await streamSimple(model, { messages: HISTORY }, { apiKey: ENDPOINT.apiKey, ...options }).result();
  return { stopReason: message.stopReason, text: message.content.map((block) => (block.type === 'text' ? block.text : '')).join('') };
}

const guessedModel = (protocol: 'openai-chat-completions' | 'anthropic-messages' = 'openai-chat-completions', modelId = 'm') =>
  makeGatewayModel({ modelId, endpoint: ENDPOINT, protocol, supportsImages: false, reasoning: true, maxTokens: 16_384, fallbackMaxTokens: 8_192 });

test('a seller that refuses the guessed output limit is asked again at 8,192, and the run keeps 8,192', async () => {
  const originalFetch = globalThis.fetch;
  const asked: number[] = [];
  try {
    globalThis.fetch = tightSeller(asked);
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), 'openai-completions');
    const model = guessedModel();
    assert.deepEqual(await reply(model), { stopReason: 'stop', text: 'hello' });
    assert.deepEqual(await reply(model), { stopReason: 'stop', text: 'hello' });
    // Refused once, asked again at 8,192, and the next request of the run goes out at 8,192.
    assert.deepEqual(asked, [16_384, 8_192, 8_192]);
    assert.equal(outputLimit(model), 8_192);

    // A limit the seller announced is not guessed: no retry, the refusal reaches the chat.
    asked.length = 0;
    const announced = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, maxTokens: 16_384 });
    assert.equal((await reply(announced)).stopReason, 'error');
    assert.deepEqual(asked, [16_384]);

    // A 422 that names tokens is a refused limit too; a 400 for another reason is not.
    asked.length = 0;
    globalThis.fetch = tightSeller(asked, { status: 422, refusal: 'max_tokens must be at most 8192 tokens' });
    assert.equal((await reply(guessedModel())).stopReason, 'stop');
    assert.deepEqual(asked, [16_384, 8_192]);
    asked.length = 0;
    globalThis.fetch = tightSeller(asked, { refusal: 'messages: roles must alternate' });
    assert.equal((await reply(guessedModel())).stopReason, 'error');
    assert.deepEqual(asked, [16_384]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chats side by side on one protocol keep their own output limits', async () => {
  const originalFetch = globalThis.fetch;
  const asked: number[] = [];
  try {
    globalThis.fetch = tightSeller(asked);
    // pi keeps one provider per protocol for the whole process: each chat registers it again when it starts.
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), 'openai-completions');
    const guessed = guessedModel();
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), 'openai-completions');
    const announced = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, maxTokens: 12_000 });
    // The first chat keeps its fallback after the second registered, and taking it lowers only that chat.
    assert.equal((await reply(guessed)).stopReason, 'stop');
    assert.equal((await reply(announced)).stopReason, 'error');
    assert.deepEqual(asked, [16_384, 8_192, 12_000]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('over Anthropic Messages with thinking, the retry goes out at 8,192', async () => {
  const originalFetch = globalThis.fetch;
  const asked: number[] = [];
  try {
    globalThis.fetch = tightSeller(asked, { refusal: 'max_tokens: 16384 > 8192, which is the maximum allowed number of output tokens' });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), 'anthropic-messages');
    // pi adds the thinking budget to a request's limit, up to the model's own.
    const model = guessedModel('anthropic-messages', 'claude-3-7-sonnet-20250219');
    assert.deepEqual(await reply(model, { reasoning: 'high' }), { stopReason: 'stop', text: 'hello' });
    assert.deepEqual(asked, [16_384, 8_192]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
