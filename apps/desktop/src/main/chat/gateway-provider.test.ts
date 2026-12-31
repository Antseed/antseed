import test from 'node:test';
import assert from 'node:assert/strict';
import { isContextOverflow, streamSimple, type AssistantMessage } from '@mariozechner/pi-ai';
import { createStreamingAdapter } from '@antseed/node';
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
  const guard = cutReplyGuard(4_096);
  guard.replyEnded(cut.stopReason);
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

test('a reply that filled the context window counts as too long on every protocol, one that reached its output limit does not', async (t) => {
  const encoder = new TextEncoder();
  for (const protocol of ['anthropic-messages', 'openai-chat-completions', 'openai-responses'] as const) {
    for (const reason of ['model_context_window_exceeded', 'max_tokens']) {
      const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false, maxTokens: 4_096 });
      registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
      const frames = [
        { type: 'message_start', message: { id: 'x', model: 'm', content: [], usage: { input_tokens: 100, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        // The words alone say nothing.
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half of model_context_window_exceeded' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 7 } },
        { type: 'message_stop' },
      ].map((frame) => encoder.encode(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`));
      // As the gateway translates a Messages seller's reply.
      const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: protocol, fallbackModel: 'm' });
      const sent = adapter ? [...frames, new Uint8Array(0)].flatMap((data, n) => adapter.adaptChunk({ requestId: 'x', data, done: n === frames.length })).map((part) => part.data) : frames;
      const mocked = t.mock.method(globalThis, 'fetch', async () => new Response(Buffer.concat(sent), { headers: { 'content-type': 'text/event-stream' } }));
      const reply = await streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: ENDPOINT.apiKey }).result();
      mocked.mock.restore();
      const label = `${protocol} ${reason}`;
      assert.equal(isContextOverflow(reply), reason === 'model_context_window_exceeded', label);
      assert.equal(reply.stopReason, reason === 'max_tokens' ? 'length' : 'error', label);
      if (reason === 'max_tokens') assert.equal(reply.errorMessage, undefined, label);
      assert.match(JSON.stringify(reply.content), /half of model_context_window_exceeded/, label);
      if (protocol !== 'anthropic-messages') assert.equal(reply.usage.totalTokens, 107, label);
    }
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
