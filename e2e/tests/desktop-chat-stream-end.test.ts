import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { streamSimple } from '@mariozechner/pi-ai';
import { AuthStorage, ModelRegistry } from '@mariozechner/pi-coding-agent';
import { AntseedRequestError, type PeerInfo, type RequestStreamCallbacks, type SerializedHttpRequest } from '@antseed/node';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayAccounting } from '../../apps/cli/src/gateway/accounting.js';
import { GatewayServer } from '../../apps/cli/src/gateway/server.js';
import { GatewayStore } from '../../apps/cli/src/gateway/store.js';
import { BuyerProxy } from '../../apps/cli/src/proxy/buyer-proxy.js';
import { makeGatewayModel } from '../../apps/desktop/src/main/chat/gateway-model.js';
import { registerGatewayProvider } from '../../apps/desktop/src/main/chat/gateway-provider.js';
import { trackChatRun } from '../../apps/desktop/src/main/chat/served-peer.js';

const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'open-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** One whole answer in each protocol the desktop chat speaks. */
const ANSWERS = {
  'openai-chat-completions': chunk({ role: 'assistant', content: 'whole answer' }) + chunk({}, 'stop') + 'data: [DONE]\n\n',
  'openai-responses': event('response.created', { response: { id: 'r1', status: 'in_progress', output: [] } })
    + event('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] } })
    + event('response.content_part.added', { output_index: 0, item_id: 'm1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    + event('response.output_text.delta', { output_index: 0, item_id: 'm1', content_index: 0, delta: 'whole answer' })
    + event('response.output_item.done', { output_index: 0, item: { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'whole answer', annotations: [] }] } })
    + event('response.completed', { response: { id: 'r1', status: 'completed', output: [] } }),
  'anthropic-messages': event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'open-model', content: [], usage: { input_tokens: 5, output_tokens: 1 } } })
    + event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'whole answer' } })
    + event('content_block_stop', { index: 0 })
    + event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })
    + event('message_stop', {}),
} as const;

/** From the seller's stream, through the buyer proxy and the gateway, to what the desktop chat makes of it. */
describe('Desktop chat: how a streamed answer ended', () => {
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function chat(protocol: keyof typeof ANSWERS, heldOpen: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'antseed-desktop-chat-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const peer = {
      peerId: 'b'.repeat(40), lastSeen: Date.now(), providers: ['openai'],
      providerServiceApiProtocols: { openai: { services: { 'open-model': [protocol] } } },
    } as unknown as PeerInfo;
    const proxy = new BuyerProxy({
      port: 0,
      dataDir: join(dir, 'buyer'),
      node: {
        router: { allowsPeerForPolicy: () => true, onResult: () => {} },
        sendRequestStream: async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
          const head = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array() };
          const body = Buffer.from(ANSWERS[protocol]);
          callbacks.onResponseStart?.(head, { streaming: true });
          callbacks.onResponseChunk?.({ requestId: sent.requestId, data: body, done: false });
          // What the buyer reports once its idle timeout is over.
          if (heldOpen) throw new AntseedRequestError('Request timed out', 'request-timeout', 'unknown');
          callbacks.onResponseChunk?.({ requestId: sent.requestId, data: new Uint8Array(), done: true });
          return { ...head, body };
        },
      } as never,
    });
    (proxy as any)._getPeers = async () => [peer];
    (proxy as any)._cacheLastUpdatedAtMs = Date.now();
    const buyer: Server = createServer((req, res) => { void (proxy as any)._handleRequest(req, res); });
    await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => { buyer.closeAllConnections(); buyer.close(() => resolve()); }));

    const store = new GatewayStore(dir);
    cleanups.push(() => store.close());
    const accounting = new GatewayAccounting(store, { holdUsdc: 1_000, settleGraceMs: 10 });
    cleanups.push(() => accounting.dispose());
    const gateway = new GatewayServer({
      store,
      accounting,
      buyerPort: (buyer.address() as AddressInfo).port,
      identityAddress: async () => null,
      spendFeedState: () => 'reporting' as const,
      refreshSpendFeed: async () => {},
    });
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());
    const { secret } = store.createKey({
      label: 'k', expiresAt: null,
      limits: { total: null, daily: null, weekly: null, monthly: null },
    });

    const model = makeGatewayModel({ modelId: 'open-model', endpoint: { mode: 'local', origin: `http://127.0.0.1:${port}`, apiKey: secret } as never, protocol, supportsImages: false });
    registerGatewayProvider(ModelRegistry.inMemory(AuthStorage.inMemory()), model.api);
    const run = trackChatRun(() => {}, () => streamSimple(model, { messages: [{ role: 'user', content: 'hello', timestamp: 0 }] }, { apiKey: secret }).result());
    const reply = await run.result;
    return { reply, reachedEnd: await run.lastStreamEnded() };
  }

  for (const protocol of Object.keys(ANSWERS) as Array<keyof typeof ANSWERS>) {
    it(`${protocol}: a whole answer finished`, async () => {
      const { reply, reachedEnd } = await chat(protocol, false);
      expect(reply.errorMessage).toBeUndefined();
      expect(reply.stopReason).toBe('stop');
      expect(JSON.stringify(reply.content)).toContain('whole answer');
      expect(reachedEnd).toBe(true);
    });

    it(`${protocol}: an answer whose stream was held open until the idle timeout did not`, async () => {
      const { reply, reachedEnd } = await chat(protocol, true);
      expect(reply.stopReason).toBe('error');
      expect(reply.errorMessage).toContain('The seller did not finish the answer');
      // pi repeats a request by itself on an error that names a timeout; this answer may be charged for already.
      expect(reply.errorMessage).not.toMatch(/timed? out|timeout/i);
      expect(JSON.stringify(reply.content)).toContain('whole answer');
      expect(reachedEnd).toBe(false);
    });
  }
});
