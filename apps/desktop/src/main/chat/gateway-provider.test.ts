import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthStorage, compact, ModelRegistry } from '@mariozechner/pi-coding-agent';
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
