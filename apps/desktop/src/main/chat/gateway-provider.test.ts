import test from 'node:test';
import assert from 'node:assert/strict';
import { streamSimple } from '@mariozechner/pi-ai';
import { AuthStorage, compact, ModelRegistry } from '@mariozechner/pi-coding-agent';
import { cutReplyGuard } from './cut-reply-guard.js';
import { GATEWAY_PROVIDER_ID, makeGatewayModel } from './gateway-model.js';
import { registerGatewayProvider } from './gateway-provider.js';

const ENDPOINT = { mode: 'local' as const, origin: 'http://127.0.0.1:8379', apiKey: 'antseed_key' };
const STOP = 'stop before sending';
const HISTORY = [{ role: 'user' as const, content: 'hello', timestamp: 0 }];

/**
 * The bodies pi's own compaction sends. It calls the provider directly, outside
 * a chat turn, so the only place to see them is the wire: fetch is replaced and
 * answers 400, and nothing leaves.
 */
async function compactionRequestBodies(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: STOP } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    await assert.rejects(run, new RegExp(STOP));
  } finally {
    globalThis.fetch = originalFetch;
  }
  return bodies;
}

test('a compaction summary asks the seller for at most its output limit, on every protocol', async () => {
  const cases = [
    { protocol: 'openai-chat-completions', field: 'max_tokens' },
    { protocol: 'openai-responses', field: 'max_output_tokens' },
    { protocol: 'anthropic-messages', field: 'max_tokens' },
  ] as const;
  for (const { protocol, field } of cases) {
    const model = makeGatewayModel({ modelId: 'm', endpoint: ENDPOINT, protocol, supportsImages: false, maxTokens: 4_096 });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), GATEWAY_PROVIDER_ID, model.api);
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
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), GATEWAY_PROVIDER_ID, roomy.api);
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
  registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), GATEWAY_PROVIDER_ID, model.api);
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
