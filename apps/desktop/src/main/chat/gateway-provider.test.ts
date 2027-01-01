import test from 'node:test';
import assert from 'node:assert/strict';
import { isContextOverflow, streamSimple, type AssistantMessage } from '@mariozechner/pi-ai';
import { AuthStorage, ModelRegistry } from '@mariozechner/pi-coding-agent';
import { cutReplyGuard } from './cut-reply-guard.js';
import { makeGatewayModel } from './gateway-model.js';
import { endedBy, registerGatewayProvider } from './gateway-provider.js';
import { compaction, compactionRequestBodies } from './testing/compaction-requests.js';

const ENDPOINT = { mode: 'local' as const, origin: 'http://127.0.0.1:8379', apiKey: 'antseed_key' };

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
    const bodies = await compactionRequestBodies(compaction(model, ENDPOINT.apiKey, { split: true }));
    assert.equal(bodies.length, 2, protocol);
    assert.deepEqual(bodies.map((body) => body[field]), [4_096, 4_096], protocol);
  }
  // Under the limit, pi's own budget goes out as it is.
  const roomy = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false, maxTokens: 32_000 });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), roomy.api);
  const [body] = await compactionRequestBodies(compaction(roomy, ENDPOINT.apiKey, { split: false, reserveTokens: 32_000 }));
  assert.equal(body?.['max_tokens'], 25_600);
});

const WRITE_CALL_OPENED = [
  { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '' } },
  { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"path":"big.txt","content":"the first part' },
];
const cutResponse = (extra: Record<string, unknown> = {}) => ({ type: 'response.incomplete', response: { id: 'resp_1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 10, output_tokens: 4_096, total_tokens: 4_106 }, ...extra } });

/** The reply pi makes of a Responses seller's stream of `events`, sent in chunks of `chunkSize` bytes. */
async function responsesReply(events: Array<Record<string, unknown>>, chunkSize = 17): Promise<AssistantMessage> {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-responses', supportsImages: false, maxTokens: 4_096 });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
  const bytes = new TextEncoder().encode([{ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }, ...events]
    .map((event) => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  // Small chunks, so records split across them.
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunkSize) controller.enqueue(bytes.slice(at, at + chunkSize));
      controller.close();
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
  try {
    return await streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('a Responses reply cut in the middle of a tool call ends as cut, so the guard refuses the call', async () => {
  const cut = await responsesReply([...WRITE_CALL_OPENED, cutResponse()]);
  assert.equal(cut.content[0]?.type, 'toolCall');
  assert.equal(cut.stopReason, 'length');
  // pi compacts by the tokens the last reply reports.
  assert.equal(cut.usage.output, 4_096);
  // The event alone says the reply is incomplete, when its record leaves the status out.
  assert.equal((await responsesReply([...WRITE_CALL_OPENED, cutResponse({ status: undefined })])).stopReason, 'length');
  const guard = cutReplyGuard();
  guard.replyEnded(cut.stopReason, 4_096);
  assert.equal(guard.toolCall()?.block, true);

  // A reply whose call is complete still runs it.
  const whole = await responsesReply([
    ...WRITE_CALL_OPENED,
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"path":"big.txt","content":"all of it"}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'write', arguments: '{"path":"big.txt","content":"all of it"}', status: 'completed' } },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } },
  ]);
  assert.equal(whole.stopReason, 'toolUse');
});

test('a Responses reply a content filter stopped ends the run with that error', async () => {
  const filtered = await responsesReply([...WRITE_CALL_OPENED, cutResponse({ incomplete_details: { reason: 'content_filter' } })]);
  assert.equal(filtered.stopReason, 'error');
  assert.match(filtered.errorMessage ?? '', /content_filter/);
});

test('pi gets a reply for a summary only after the app, which is told whether its stream reached its end, on every protocol', async (t) => {
  const data = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
  const event = (value: { type: string }) => `event: ${value.type}\n${data(value)}`;
  const streams = {
    'openai-chat-completions': [[data({ id: 'x', choices: [{ index: 0, delta: { content: 'half' } }] })], [data({ id: 'x', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }), 'data: [DONE]\n\n']],
    'openai-responses': [
      [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'a', role: 'assistant', content: [] } }, { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '', annotations: [] } }, { type: 'response.output_text.delta', output_index: 0, delta: 'half' }].map(event),
      [{ type: 'response.completed', response: { id: 'x', status: 'completed' } }].map(event),
    ],
    'anthropic-messages': [
      [{ type: 'message_start', message: { id: 'x', content: [], usage: { input_tokens: 1, output_tokens: 0 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } }].map(event),
      [{ type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }, { type: 'message_stop' }].map(event),
    ],
  } as const;
  let words: readonly string[] = [];
  let ending: readonly string[] = [];
  // Once, as the app wraps it on the first reply. Both at once, as the halves of a split summary: the first to answer is the one that stops.
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const whole = String(init?.body).includes('whole');
    if (whole) await new Promise((resolve) => { setTimeout(resolve, 20); });
    return new Response([...words, ...(whole ? ending : [])].join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  for (const protocol of ['openai-chat-completions', 'openai-responses', 'anthropic-messages'] as const) {
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false, maxTokens: 4_096 });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    [words, ending] = streams[protocol];
    const replies = await Promise.all(['stops', 'whole'].map(async (content) => {
      let ended: boolean | undefined;
      const replied = async (_reply: AssistantMessage, streamEnded: () => Promise<boolean>) => { const value = await streamEnded(); await new Promise(setImmediate); ended = value; };
      const reply = await streamSimple({ ...model, replied } as typeof model, { messages: [{ role: 'user', content, timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
      return [reply.stopReason, JSON.stringify(reply.content).includes('half'), ended];
    }));
    // pi alone can't tell them apart.
    assert.deepEqual(replies, [['stop', true, false], ['stop', true, true]], protocol);
  }
});

test('what the app keeps on a model for a summary does not reach the code that sends the request', async () => {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
  let sent: object | undefined;
  let replies = 0;
  const attempt = new AbortController();
  const reply = await streamSimple({ ...endedBy(model, attempt.signal), replied: () => { replies += 1; } } as typeof model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, {
    apiKey: ENDPOINT.apiKey,
    onPayload: (_payload, forwarded) => { sent = forwarded; attempt.abort(); return undefined; },
  }).result();
  assert.deepEqual(sent, model);
  // Both still work.
  assert.equal(reply.stopReason, 'aborted');
  assert.equal(replies, 1);
});

test('pi gets the code of a refusal as too long, and every other error as it was sent', async (t) => {
  let body = '';
  let status = 400;
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } }));
  for (const protocol of ['openai-chat-completions', 'openai-responses'] as const) {
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    const refusal = async (sent: unknown) => {
      body = typeof sent === 'string' ? sent : JSON.stringify(sent);
      return streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
    };
    for (status of [413, 422, 400]) {
      const long = await refusal({ error: { code: 'context_length_exceeded', message: 'too long' } });
      assert.equal(long.errorMessage, `${status} too long (context_length_exceeded)`, protocol);
      assert.equal(isContextOverflow(long), true);
    }
    for (const [sent, shown] of [
      [{ error: { code: 'invalid_value', message: 'too long' } }, '400 too long'],
      [{ error: { message: 'prompt is too long' } }, '400 prompt is too long'],
      [{ error: { code: 'context_length_exceeded' } }, '400 {"code":"context_length_exceeded"}'],
      ['null', '400 null'],
      ['no JSON', '400 no JSON'],
    ] as const) assert.equal((await refusal(sent)).errorMessage, shown, protocol);
  }
});

test('an error the OpenAI client asks again after is not read first, as its body may never end', { timeout: 10_000 }, async (t) => {
  const reply = {
    'openai-chat-completions': [{ id: 'x', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] }],
    'openai-responses': [
      { type: 'response.output_item.added', item: { type: 'message', id: 'x', content: [] } },
      { type: 'response.output_item.done', item: { type: 'message', id: 'x', content: [{ type: 'output_text', text: 'hello' }] } },
      { type: 'response.completed', response: { status: 'completed' } },
    ],
  };
  for (const protocol of ['openai-chat-completions', 'openai-responses'] as const) {
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    // The second kind is only asked again after because its header says so.
    for (const [statuses, header] of [[[429, 503], {}], [[400, 413], { 'x-should-retry': 'true' }], [[422], { 'x-should-retry': 'true' }]] as const) {
      const answers = [
        ...statuses.map((status) => new Response(new ReadableStream(), { status, headers: { 'content-type': 'application/json', 'retry-after': '0', ...header } })),
        new Response(reply[protocol].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }),
      ];
      const fetched = t.mock.method(globalThis, 'fetch', async () => answers.shift()!);
      const { stopReason, content } = await streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
      assert.equal(stopReason, 'stop', `${protocol} ${statuses}`);
      assert.deepEqual(content.map((block) => (block.type === 'text' ? block.text : block)), ['hello'], protocol);
      assert.equal(fetched.mock.callCount(), statuses.length + 1, protocol);
      fetched.mock.restore();
    }
  }
});

test('a Chat Completions reply reaches pi as it was sent, also where a Responses one would be rewritten', async (t) => {
  const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol: 'openai-chat-completions', supportsImages: false });
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
  const chunk = { type: 'response.incomplete', id: 'x', choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: 'stop' }] };
  t.mock.method(globalThis, 'fetch', async () => new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
  const reply = await streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
  assert.equal(reply.stopReason, 'stop');
  assert.deepEqual(reply.content.map((block) => (block.type === 'text' ? block.text : block)), ['hello']);
});
