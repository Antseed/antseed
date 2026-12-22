import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import OpenAI from 'openai';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AntseedNode } from '@antseed/node';
import type { PeerInfo } from '@antseed/node';
import { createLocalBootstrap } from './helpers/local-bootstrap.js';
import { MockOpenAIChatProvider, MockOpenAIChatStreamProvider } from './helpers/mock-openai-provider.js';

async function waitForPeers(
  node: AntseedNode,
  expectedCount: number,
  timeoutMs = 15_000,
  intervalMs = 500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const peers = await node.discoverPeers();
    if (peers.length >= expectedCount) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Expected ${expectedCount} peer(s) within ${timeoutMs}ms`);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to acquire free port')));
        return;
      }
      const { port } = address;
      server.close((err) => err ? reject(err) : resolve(port));
    });
  });
}

describe('OpenAI SDK integration: Responses API over buyer proxy', () => {
  let tempHomeDir: string | null = null;
  let bootstrap: Awaited<ReturnType<typeof createLocalBootstrap>> | null = null;
  let sellerNode: AntseedNode | null = null;
  let buyerNode: AntseedNode | null = null;
  let sellerDataDir: string | null = null;
  let buyerDataDir: string | null = null;
  let proxy: { start(): Promise<void>; stop(): Promise<void> } | null = null;

  beforeAll(async () => {
    tempHomeDir = await mkdtemp(join(tmpdir(), 'antseed-home-'));
    process.env['HOME'] = tempHomeDir;
    process.env['USERPROFILE'] = tempHomeDir;
  });

  afterEach(async () => {
    try { if (proxy) { await proxy.stop(); proxy = null; } } catch {}
    try { if (buyerNode) { await buyerNode.stop(); buyerNode = null; } } catch {}
    try { if (sellerNode) { await sellerNode.stop(); sellerNode = null; } } catch {}
    try { if (bootstrap) { await bootstrap.stop(); bootstrap = null; } } catch {}
    try { if (sellerDataDir) { await rm(sellerDataDir, { recursive: true, force: true }); sellerDataDir = null; } } catch {}
    try { if (buyerDataDir) { await rm(buyerDataDir, { recursive: true, force: true }); buyerDataDir = null; } } catch {}
  });

  async function setupProxyNetwork(provider = new MockOpenAIChatProvider()): Promise<{
    provider: MockOpenAIChatProvider;
    port: number;
    discoveredSeller: PeerInfo;
  }> {
    bootstrap = await createLocalBootstrap();

    sellerDataDir = await mkdtemp(join(tmpdir(), 'antseed-seller-'));
    sellerNode = new AntseedNode({
      role: 'seller',
      dataDir: sellerDataDir,
      dhtPort: 0,
      signalingPort: 0,
      bootstrapNodes: bootstrap.bootstrapConfig,
      allowPrivateIPs: true,
      noOfficialBootstrap: true,
    });
    sellerNode.registerProvider(provider);
    await sellerNode.start();

    buyerDataDir = await mkdtemp(join(tmpdir(), 'antseed-buyer-'));
    buyerNode = new AntseedNode({
      role: 'buyer',
      dataDir: buyerDataDir,
      dhtPort: 0,
      bootstrapNodes: bootstrap.bootstrapConfig,
      allowPrivateIPs: true,
      noOfficialBootstrap: true,
    });
    await buyerNode.start();

    await waitForPeers(buyerNode, 1);
    const peers = await buyerNode.discoverPeers();
    const discoveredSeller = peers.find((peer) => peer.peerId === sellerNode!.peerId);
    expect(discoveredSeller).toBeDefined();

    const port = await getFreePort();
    const { BuyerProxy } = await import('../../apps/cli/src/proxy/buyer-proxy.js');
    proxy = new BuyerProxy({
      node: buyerNode,
      port,
      dataDir: buyerDataDir!,
      backgroundRefreshIntervalMs: 60_000,
      peerCacheTtlMs: 1_000,
    });
    await proxy.start();

    return { provider, port, discoveredSeller: discoveredSeller! };
  }

  it('supports non-streaming responses.create through the proxy', async () => {
    const { provider, port, discoveredSeller } = await setupProxyNetwork();
    const client = new OpenAI({
      apiKey: 'sk-test',
      baseURL: `http://127.0.0.1:${port}/v1`,
      // Auto peer selection is disabled. Every request must identify a peer
      // via `x-antseed-pin-peer` or the buyer.state.json session pin.
      defaultHeaders: { 'x-antseed-pin-peer': discoveredSeller.peerId },
    });

    const response = await client.responses.create({
      model: 'gpt-4.1',
      instructions: 'be concise',
      input: 'Say hello',
    });

    expect(response.object).toBe('response');
    expect(response.status).toBe('completed');
    expect(response.model).toBe('gpt-4.1');
    expect(response.output_text).toBe('Hello from OpenAI mock!');
    expect(provider.requestCount).toBe(1);
    expect(provider.lastRequest?.path).toBe('/v1/chat/completions');

    const upstreamBody = JSON.parse(new TextDecoder().decode(provider.lastRequest!.body)) as Record<string, unknown>;
    expect(upstreamBody.stream).toBe(false);
    expect(upstreamBody.messages).toEqual([
      { role: 'system', content: 'be concise' },
      { role: 'user', content: 'Say hello' },
    ]);

    // The SDK names no session; the buyer derives one from the opening and
    // keeps it as the conversation grows, also when the first turn comes back
    // as a message with a text part and its keys in another order.
    const sessionId = provider.lastRequest!.headers['session_id'];
    expect(sessionId).toMatch(/^synthetic-[0-9a-f]{32}$/);
    await client.responses.create({
      model: 'gpt-4.1',
      instructions: 'be concise',
      input: [
        { content: [{ type: 'input_text', text: 'Say hello' }], role: 'user' },
        { role: 'assistant', content: response.output_text },
        { role: 'user', content: 'Say it again' },
      ],
    });
    expect(provider.requestCount).toBe(2);
    expect(provider.lastRequest!.headers['session_id']).toBe(sessionId);
  });

  it('supports streaming responses.create through the proxy', async () => {
    const { provider, port, discoveredSeller } = await setupProxyNetwork();
    const client = new OpenAI({
      apiKey: 'sk-test',
      baseURL: `http://127.0.0.1:${port}/v1`,
      defaultHeaders: { 'x-antseed-pin-peer': discoveredSeller.peerId },
    });

    const stream = client.responses.stream({
      model: 'gpt-4.1',
      instructions: 'stream please',
      input: 'Say hello',
    });

    // Copy synchronously before the SDK mutates item.content on content_part.added.
    const openedMessages: unknown[] = [];
    stream.on('response.output_item.added', (event) => {
      if (event.item.type === 'message') openedMessages.push(structuredClone(event.item.content));
    });

    const eventTypes: string[] = [];
    for await (const event of stream) {
      eventTypes.push(event.type);
    }
    const finalResponse = await stream.finalResponse();

    expect(finalResponse.output_text).toBe('Hello from OpenAI stream mock!');
    expect(openedMessages).toEqual([[]]);
    expect(eventTypes).toContain('response.created');
    expect(eventTypes).toContain('response.output_item.added');
    expect(eventTypes).toContain('response.content_part.added');
    expect(eventTypes).toContain('response.output_text.done');
    expect(eventTypes).toContain('response.completed');
    expect(provider.requestCount).toBe(1);

    const upstreamBody = JSON.parse(new TextDecoder().decode(provider.lastRequest!.body)) as Record<string, unknown>;
    expect(upstreamBody.stream).toBe(true);
    expect(upstreamBody.stream_options).toEqual({ include_usage: true });
  });

  it('rebuilds text and a tool call from a seller that streams chat completions', async () => {
    const { provider, port, discoveredSeller } = await setupProxyNetwork(new MockOpenAIChatStreamProvider());
    const client = new OpenAI({
      apiKey: 'sk-test',
      baseURL: `http://127.0.0.1:${port}/v1`,
      defaultHeaders: { 'x-antseed-pin-peer': discoveredSeller.peerId },
    });

    const stream = client.responses.stream({ model: 'gpt-4.1', input: 'Say hello' });
    const openedMessages: unknown[] = [];
    const addedParts: Array<{ outputIndex: number; contentIndex: number }> = [];
    // Copy synchronously before the SDK mutates item.content on content_part.added.
    stream.on('response.output_item.added', (event) => {
      if (event.item.type === 'message') openedMessages.push(structuredClone(event.item.content));
    });
    stream.on('response.content_part.added', (event) => {
      addedParts.push({ outputIndex: event.output_index, contentIndex: event.content_index });
    });
    const finalResponse = await stream.finalResponse();

    expect(openedMessages).toEqual([[]]);
    expect(addedParts).toEqual([{ outputIndex: 0, contentIndex: 0 }]);
    expect(finalResponse.output_text).toBe('Hello world');
    expect(finalResponse.output).toMatchObject([
      { type: 'message', content: [{ type: 'output_text', text: 'Hello world' }] },
      { type: 'function_call', call_id: 'call_1', name: 'write', arguments: '{"path":"a.txt"}' },
    ]);
    expect(provider.requestCount).toBe(1);
    expect(provider.lastRequest?.path).toBe('/v1/chat/completions');
  });
});
