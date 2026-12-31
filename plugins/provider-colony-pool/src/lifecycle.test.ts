import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBytes, Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { signTestWorkerPayment } from '@antseed/node/worker-e2e/testing';
import { generateWorkerEncryptionKey, INTERRUPTED_WINDOW_MS, requestBindingHash, sealRequest, workerKeyHex, type WorkerEncryptionKey, type WorkerLedgerSnapshot, type WorkerLedgerStore, type WorkerPayment } from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { COLONY_POOL_PROTOCOL_VERSION, encodeBody, type ServicePrice } from './protocol.js';
import { ColonyPoolProvider } from './provider.js';
import { closedChannelNote, PoolWorker, trustedChannelVerifier, upstreamChatUrl, type ChannelVerifier, type PoolCode } from './worker.js';

const SERVICE = 'qwen3-30b-a3b';
const SELLER = '0x00000000000000000000000000000000000000aa';
const CHANNEL = `0x${'cd'.repeat(32)}`;
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Upstream {
  url: string;
  server: Server;
  bodies: Array<Record<string, unknown>>;
  /** Requests the model is working on right now, and the most at once. */
  active: number;
  peak: number;
  aborted: number;
}

/** A local model server whose answer `handler` writes. */
async function startUpstream(handler: (body: Record<string, unknown>, res: ServerResponse, req: IncomingMessage) => void | Promise<void>): Promise<Upstream> {
  const upstream: Upstream = { url: '', server: createServer(), bodies: [], active: 0, peak: 0, aborted: 0 };
  upstream.server.on('request', (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      upstream.bodies.push(body);
      upstream.active++;
      upstream.peak = Math.max(upstream.peak, upstream.active);
      res.on('close', () => {
        upstream.active--;
        if (!res.writableEnded) upstream.aborted++;
      });
      void handler(body, res, req);
    });
  });
  await new Promise<void>((resolve) => upstream.server.listen(0, '127.0.0.1', resolve));
  upstream.url = `http://127.0.0.1:${(upstream.server.address() as { port: number }).port}`;
  return upstream;
}

function answer(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ready' } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
}

/** A pool stand-in: drives one worker frame by frame. */
async function startFakePool(opts: { prices?: Record<string, ServicePrice> } = {}) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const frames: Array<Record<string, unknown>> = [];
  let socket: WebSocket | null = null;
  // Like the pool once the buyer's connection takes the whole answer, unless a test holds it back.
  const pool = { deliver: true, welcome: true, sendWelcome: () => {} };
  server.on('connection', (ws) => {
    socket = ws;
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Record<string, unknown>;
      frames.push(frame);
      if (frame['t'] === 'response-end' && pool.deliver) ws.send(JSON.stringify({ t: 'delivered', id: frame['id'] }));
      if (frame['t'] === 'hello') {
        // Priced for whatever this hello happened to offer, unless `opts.prices` names its own
        // fixed catalog: the real pool's own welcome prices its whole catalog regardless of what
        // was offered (`prices: this.opts.prices ?? {}`, pool.ts), which a test that needs a
        // worker to learn prices for something it has not yet offered needs `opts.prices` for.
        const defaultPrice = { inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.5 };
        const prices = opts.prices ?? Object.fromEntries((frame['services'] as string[]).map((service) => [service, defaultPrice]));
        pool.sendWelcome = () => ws.send(JSON.stringify({ t: 'welcome', workerId: frame['address'], accepted: frame['services'], rejected: [], workerShareBps: 9000, prices }));
        if (pool.welcome) pool.sendWelcome();
      }
    });
    ws.send(JSON.stringify({ t: 'challenge', version: COLONY_POOL_PROTOCOL_VERSION, pool: 'fake', nonce: 'ab'.repeat(32), seller: SELLER }));
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
    pool,
    frames,
    send: (frame: unknown) => socket!.send(JSON.stringify(frame)),
    errorFor: (id: string) => frames.find((f) => f['t'] === 'response-error' && f['id'] === id)?.['message'] as string | undefined,
    ended: (id: string) => frames.some((f) => f['t'] === 'response-end' && f['id'] === id),
    /** Cut the worker's connection off, as a network failure would. */
    drop: () => socket?.terminate(),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('worker lifecycle', () => {
  let fakePool: Awaited<ReturnType<typeof startFakePool>>;
  let upstream: Upstream | null = null;
  let worker: PoolWorker | null = null;
  let key: WorkerEncryptionKey;
  const buyer = Wallet.createRandom();

  function start(opts: { channelVerifier?: ChannelVerifier; channelsDomain?: { chainId: number; channelsAddress: string }; maxConcurrency?: number; upstreamIdleMs?: number; upstreamTimeoutMs?: number; channelWaitMs?: number; poolSilenceMs?: number; now?: () => number; serveFree?: boolean; servePaid?: boolean; services?: Record<string, string>; log?: (line: string) => void } = {}): PoolWorker {
    key = generateWorkerEncryptionKey();
    worker = new PoolWorker({
      poolUrl: fakePool.url,
      baseUrl: upstream!.url,
      services: { [SERVICE]: 'local' },
      privateKey: Wallet.createRandom().privateKey,
      encryptionKey: key,
      channelVerifier: async () => true, // no chain in these tests; tests that check channels pass their own
      poolCode: async (): Promise<PoolCode> => ({ kind: 'verified' }),
      ...opts,
    });
    worker.start();
    return worker;
  }

  /**
   * Send the worker a sealed request, bound to a buyer's channel unless `unbound`. An unbound one
   * goes as the pool's own check unless `check: false` (a buyer's request with no binding).
   */
  async function request(id: string, opts: { unbound?: boolean; check?: boolean; content?: string; stream?: boolean; payment?: WorkerPayment; free?: boolean } = {}): Promise<void> {
    const body = enc({ model: SERVICE, stream: opts.stream ?? false, messages: [{ role: 'user', content: opts.content ?? 'hi' }] });
    const target = { worker: worker!.address, workerKey: workerKeyHex(key.publicKey) };
    const sealed = opts.unbound
      ? await sealRequest({ body, ...target })
      : opts.free
        // Signed by the buyer and bound to the zero channel, as a buyer sends a free service.
        ? await sealRequest({ body, ...target, buyer: { address: buyer.address, signMessage: (m) => buyer.signMessage(m) } })
        : await sealRequest({ body, ...target, buyer: { address: buyer.address, channel: CHANNEL, ...(opts.payment ? { payment: opts.payment } : {}), signMessage: (m) => buyer.signMessage(m) } });
    const check = opts.check ?? opts.unbound === true;
    fakePool.send({ t: 'request', id, method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(sealed.body), ...(check ? { check: true } : {}) });
  }

  beforeEach(async () => {
    fakePool = await startFakePool();
  });

  afterEach(async () => {
    worker?.stop();
    worker = null;
    await fakePool.close();
    if (upstream) await new Promise<void>((resolve) => upstream!.server.close(() => resolve()));
    upstream?.server.closeAllConnections();
    upstream = null;
  });

  it('sends accepted once a request passes its channel check, before the model answers, and never for a refused one', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let settle: (verdict: boolean | null) => void = () => {};
    start({ channelVerifier: () => new Promise((resolve) => { settle = resolve; }) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('a1');
    await sleep(100);
    // Still checking the channel: not taken yet.
    expect(fakePool.frames.some((f) => f['t'] === 'accepted')).toBe(false);
    settle(true);
    await waitFor(() => fakePool.ended('a1'));
    const order = fakePool.frames.filter((f) => f['id'] === 'a1').map((f) => f['t']);
    expect(order.slice(0, 2)).toEqual(['accepted', 'response-start']);
    // A refused channel is never accepted.
    worker!.stop();
    start({ channelVerifier: async () => false });
    await waitFor(() => fakePool.frames.filter((f) => f['t'] === 'hello').length >= 2);
    await request('a2');
    await waitFor(() => fakePool.errorFor('a2') !== undefined);
    expect(fakePool.frames.some((f) => f['t'] === 'accepted' && f['id'] === 'a2')).toBe(false);
  });

  it('serves a request it is one of several recipients of, and refuses one that does not name it', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ channelVerifier: async () => true });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const other = generateWorkerEncryptionKey();
    const otherAddress = Wallet.createRandom().address;
    const body = enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] });
    const binding = { address: buyer.address, channel: CHANNEL, signMessage: (m: Uint8Array) => buyer.signMessage(m) };
    const both = await sealRequest({ body, recipients: [{ worker: otherAddress, key: other.publicKey }, { worker: worker!.address, key: key.publicKey }], buyer: binding });
    fakePool.send({ t: 'request', id: 'm1', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(both.body) });
    await waitFor(() => fakePool.ended('m1'));
    // Its answer is sealed under its own key and names it.
    const chunks = fakePool.frames.filter((f) => f['t'] === 'response-chunk' && f['id'] === 'm1').map((f) => Buffer.from(f['data'] as string, 'base64'));
    both.opener.openBody(Buffer.concat(chunks), 200);
    expect(both.opener.worker?.toLowerCase()).toBe(worker!.address.toLowerCase());
    const notMine = await sealRequest({ body, recipients: [{ worker: otherAddress, key: other.publicKey }], buyer: binding });
    fakePool.send({ t: 'request', id: 'm2', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(notMine.body) });
    await waitFor(() => fakePool.errorFor('m2') !== undefined);
    expect(fakePool.errorFor('m2')).toMatch(/could not be decrypted/);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('sends decrypted requests only to the configured model server, whatever target the pool names', async () => {
    // A server the pool would like the prompt sent to.
    let stolen = 0;
    const elsewhere = createServer((req, res) => { stolen++; req.resume(); answer(res); });
    await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
    const away = `127.0.0.1:${(elsewhere.address() as { port: number }).port}`;
    try {
      upstream = await startUpstream((_body, res) => answer(res));
      start();
      await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
      const body = enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] });
      const target = { worker: worker!.address, workerKey: workerKeyHex(key.publicKey) };
      const binding = { address: buyer.address, channel: CHANNEL, signMessage: (m: Uint8Array) => buyer.signMessage(m) };
      const targets: Array<[string, string]> = [
        ['POST', `http://${away}/v1/chat/completions`],
        ['POST', `//${away}/v1/chat/completions`],
        ['POST', '/../v1/chat/completions'],
        ['POST', '/v1/chat/completions/../../v1/embeddings'],
        ['POST', '/v1/chat/completions?next=elsewhere'],
        ['GET', '/v1/chat/completions'],
      ];
      for (const [i, [method, path]] of targets.entries()) {
        const sealed = await sealRequest({ body, ...target, buyer: binding });
        fakePool.send({ t: 'request', id: `t${i}`, method, path, headers: {}, body: encodeBody(sealed.body) });
        await waitFor(() => fakePool.errorFor(`t${i}`) !== undefined);
        expect(fakePool.errorFor(`t${i}`)).toBe('Unsupported route');
      }
      // A request the buyer sealed for another route doesn't open on this one.
      const embeddings = await sealRequest({ body, ...target, buyer: binding, route: { method: 'POST', path: '/v1/embeddings' } });
      fakePool.send({ t: 'request', id: 'other-route', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(embeddings.body) });
      await waitFor(() => fakePool.errorFor('other-route') !== undefined);
      expect(fakePool.errorFor('other-route')).toMatch(/could not be decrypted/);
      expect(fakePool.frames.some((f) => f['t'] === 'accepted')).toBe(false);
      expect(upstream.bodies).toHaveLength(0);

      // Nor does the model server redirect it anywhere.
      await new Promise<void>((resolve) => upstream!.server.close(() => resolve()));
      upstream.server.closeAllConnections();
      upstream = await startUpstream((_body, res) => { res.writeHead(307, { location: `http://${away}/v1/chat/completions` }); res.end(); });
      worker!.stop();
      start();
      await waitFor(() => fakePool.frames.filter((f) => f['t'] === 'hello').length >= 2);
      await request('redirected');
      await waitFor(() => fakePool.errorFor('redirected') !== undefined);
      expect(upstream.bodies).toHaveLength(1);
      expect(stolen).toBe(0);
    } finally {
      await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
    }
  });

  it('serves a request whose buyer padded the model name, which the pool routed to it trimmed', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start();
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const body = enc({ model: ` ${SERVICE} `, messages: [{ role: 'user', content: 'hi' }] });
    const sealed = await sealRequest({ body, worker: worker!.address, workerKey: workerKeyHex(key.publicKey), buyer: { address: buyer.address, channel: CHANNEL, signMessage: (m) => buyer.signMessage(m) } });
    fakePool.send({ t: 'request', id: 'padded', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(sealed.body) });
    await waitFor(() => fakePool.ended('padded') || fakePool.errorFor('padded') !== undefined);
    expect(fakePool.errorFor('padded')).toBeUndefined();
    expect(upstream.bodies).toHaveLength(1);
  });

  it('seals the model\'s HTTP status into its answer, so the pool cannot relabel an error as a success', async () => {
    upstream = await startUpstream((_body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }));
    });
    start();
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const body = enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] });
    const target = { worker: worker!.address, workerKey: workerKeyHex(key.publicKey) };
    const sealed = await sealRequest({ body, ...target, buyer: { address: buyer.address, channel: CHANNEL, signMessage: (m) => buyer.signMessage(m) } });
    fakePool.send({ t: 'request', id: 's400', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(sealed.body) });
    await waitFor(() => fakePool.ended('s400'));
    expect(fakePool.frames.find((f) => f['t'] === 'response-start' && f['id'] === 's400')?.['status']).toBe(400);
    const answer = Buffer.concat(fakePool.frames.filter((f) => f['t'] === 'response-chunk' && f['id'] === 's400').map((f) => Buffer.from(f['data'] as string, 'base64')));
    expect(() => sealed.opener.openBody(answer, 200)).toThrow();
    expect(JSON.parse(new TextDecoder().decode(sealed.opener.openBody(answer, 400))).error.message).toBe('bad request');
  });

  it('resolves the model route on the configured server only', () => {
    expect(upstreamChatUrl('http://127.0.0.1:8080').href).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(upstreamChatUrl('http://127.0.0.1:11434/v1').href).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(() => upstreamChatUrl('file:///etc/passwd')).toThrow(/http or https/);
    expect(() => upstreamChatUrl('not a url')).toThrow();
  });

  it('sends decrypted prompts over plaintext HTTP only to a model server on this machine', () => {
    for (const local of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://127.1.2.3:8080', 'http://[::1]:8080']) {
      expect(upstreamChatUrl(local).pathname).toBe('/v1/chat/completions');
    }
    expect(upstreamChatUrl('https://models.example.com').href).toBe('https://models.example.com/v1/chat/completions');
    for (const remote of ['http://models.example.com', 'http://192.168.1.20:8080', 'http://10.0.0.5:11434', 'http://127.0.0.1.example.com']) {
      expect(() => upstreamChatUrl(remote)).toThrow(/must use https/);
    }
  });

  it('serves a buyer\'s signed request once, whatever dispatch ID the pool sends it under, and never after it expires', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start();
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const body = enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] });
    const target = { worker: worker!.address, workerKey: workerKeyHex(key.publicKey) };
    const seal = (expires?: number) => sealRequest({ body, ...target, buyer: { address: buyer.address, channel: CHANNEL, expires, signMessage: (m) => buyer.signMessage(m) } });
    const send = (id: string, sealed: { body: Uint8Array }) => fakePool.send({ t: 'request', id, method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(sealed.body) });
    const once = await seal();
    send('r1', once);
    await waitFor(() => fakePool.ended('r1'));
    send('r2', once);
    await waitFor(() => fakePool.errorFor('r2') !== undefined);
    expect(fakePool.errorFor('r2')).toMatch(/already served/);
    const now = Math.floor(Date.now() / 1000);
    send('r3', await seal(now - 1));
    await waitFor(() => fakePool.errorFor('r3') !== undefined);
    expect(fakePool.errorFor('r3')).toMatch(/expired/);
    // An expiry far ahead would make the worker remember it for that long.
    send('r4', await seal(now + 24 * 60 * 60));
    await waitFor(() => fakePool.errorFor('r4') !== undefined);
    expect(fakePool.errorFor('r4')).toMatch(/too far ahead/);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('drops a request cancelled while its channel check is pending, before it reaches the model', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let settle: (verdict: boolean) => void = () => {};
    start({ channelVerifier: () => new Promise((resolve) => { settle = resolve; }) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('c1');
    await sleep(100);
    fakePool.send({ t: 'cancel', id: 'c1' });
    await waitFor(() => fakePool.errorFor('c1') !== undefined);
    expect(fakePool.errorFor('c1')).toBe('cancelled');
    settle(true);
    await sleep(100);
    expect(upstream.bodies).toHaveLength(0);
  });

  it('drops a request whose worker stops while its channel check is pending', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let settle: (verdict: boolean) => void = () => {};
    const w = start({ channelVerifier: () => new Promise((resolve) => { settle = resolve; }) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('s1');
    await sleep(100);
    w.stop();
    settle(true);
    await sleep(200);
    expect(upstream.bodies).toHaveLength(0);
  });

  it('refuses requests beyond its own concurrency, counting ones waiting on a channel check', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let settle: (verdict: boolean) => void = () => {};
    const verdict = new Promise<boolean>((resolve) => { settle = resolve; });
    start({ maxConcurrency: 1, channelVerifier: () => verdict });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('k1');
    await request('k2');
    await request('k3', { unbound: true });
    await waitFor(() => fakePool.errorFor('k2') !== undefined && fakePool.errorFor('k3') !== undefined);
    expect(fakePool.errorFor('k2')).toBe('Worker is at capacity');
    expect(fakePool.errorFor('k3')).toBe('Worker is at capacity');
    settle(true);
    await waitFor(() => fakePool.ended('k1'));
    expect(upstream.bodies).toHaveLength(1);
    // The slot is free again.
    await request('k4');
    await waitFor(() => fakePool.ended('k4'));
  });

  it('refuses a large unbound check before it reaches the model', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start();
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('big', { unbound: true, content: 'x'.repeat(64 * 1024) });
    await waitFor(() => fakePool.errorFor('big') !== undefined);
    expect(fakePool.errorFor('big')).toMatch(/limited to 8192 bytes/);
    await request('small', { unbound: true });
    await waitFor(() => fakePool.ended('small'));
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.bodies[0]!['max_tokens']).toBe(16);
  });

  it('refuses buyer requests without a channel verifier and still runs pool checks', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ channelVerifier: undefined });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    // A correctly signed binding proves a key, not a payment: never full inference unverified.
    await request('nv1');
    await waitFor(() => fakePool.errorFor('nv1') !== undefined);
    expect(fakePool.errorFor('nv1')).toMatch(/no channel verifier/);
    expect(fakePool.frames.some((f) => f['t'] === 'accepted' && f['id'] === 'nv1')).toBe(false);
    await request('nv2', { unbound: true });
    await waitFor(() => fakePool.ended('nv2'));
    expect(upstream.bodies).toHaveLength(1);
    expect(upstream.bodies[0]!['max_tokens']).toBe(16);
  });

  it('gives up on a local model that stops sending mid-stream', async () => {
    upstream = await startUpstream((_body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`);
      // …and nothing more.
    });
    start({ upstreamIdleMs: 200 });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('i1', { stream: true });
    await waitFor(() => fakePool.errorFor('i1') !== undefined);
    expect(fakePool.errorFor('i1')).toBe('Local model timed out');
    await waitFor(() => upstream!.aborted === 1);
  });

  it('reads channels only through the trusted Channels contract', async () => {
    const reads: string[] = [];
    const sessions: Record<string, { buyer: string; seller: string; status: number; deposit: bigint; closeRequestedAt: bigint }> = {
      [`0x${'01'.repeat(32)}`]: { buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n },
      [`0x${'02'.repeat(32)}`]: { buyer: buyer.address, seller: '0x00000000000000000000000000000000000000bb', status: 1, deposit: 1_000_000n, closeRequestedAt: 0n },
      [`0x${'03'.repeat(32)}`]: { buyer: '0x0000000000000000000000000000000000000000', seller: '0x0000000000000000000000000000000000000000', status: 0, deposit: 1_000_000n, closeRequestedAt: 0n },
      [`0x${'04'.repeat(32)}`]: { buyer: buyer.address, seller: SELLER, status: 2, deposit: 1_000_000n, closeRequestedAt: 0n }, // settled
      [`0x${'05'.repeat(32)}`]: { buyer: buyer.address, seller: SELLER, status: 3, deposit: 1_000_000n, closeRequestedAt: 0n }, // timed out
      // Still Active, but its buyer requested a timeout close and can withdraw the deposit after the grace period.
      [`0x${'06'.repeat(32)}`]: { buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 1_700_000_000n },
    };
    const verifier = trustedChannelVerifier(async (channel) => { reads.push(channel); return sessions[channel]!; });
    expect(await verifier(`0x${'01'.repeat(32)}`, buyer.address.toLowerCase(), SELLER)).toEqual({ deposit: 1_000_000n });
    // The pool's own seller address must be the channel's seller on the trusted contract.
    expect(await verifier(`0x${'02'.repeat(32)}`, buyer.address, SELLER)).toBe(false);
    expect(await verifier(`0x${'03'.repeat(32)}`, buyer.address, SELLER)).toBeNull();
    // A closed channel keeps its buyer and seller but is no longer active.
    expect(await verifier(`0x${'04'.repeat(32)}`, buyer.address, SELLER)).toBe('closed');
    expect(await verifier(`0x${'05'.repeat(32)}`, buyer.address, SELLER)).toBe('closed');
    expect(await verifier(`0x${'06'.repeat(32)}`, buyer.address, SELLER)).toBe('closing');
    expect(reads).toHaveLength(6);
  });

  it('reconnects when the pool goes silent without closing', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ poolSilenceMs: 300 });
    await waitFor(() => fakePool.frames.filter((f) => f['t'] === 'hello').length === 1);
    // The fake pool never pings; after the silence the worker drops the connection and joins again.
    await waitFor(() => fakePool.frames.filter((f) => f['t'] === 'hello').length >= 2, 4_000);
  });

  it('refuses a buyer request on its clear binding before decrypting it', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let lookups = 0;
    start({ channelVerifier: async () => { lookups++; return false; } });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    // A validly bound request whose ciphertext no key opens: refused on its channel, never decrypted.
    const target = { worker: worker!.address, workerKey: workerKeyHex(key.publicKey) };
    const sealed = await sealRequest({ body: enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] }), ...target });
    const outer = JSON.parse(new TextDecoder().decode(sealed.body)) as { antseed_e2e: { recipients: Array<{ worker: string }>; ct: string } & Record<string, unknown> };
    const envelope = outer.antseed_e2e;
    const ct = Buffer.from(envelope.ct, 'base64');
    ct[0] ^= 0xff;
    envelope.ct = ct.toString('base64');
    const exp = Math.floor(Date.now() / 1000) + 300;
    const hash = requestBindingHash(envelope.recipients.map((r) => r.worker), CHANNEL, exp, ct);
    Object.assign(envelope, { buyer: buyer.address, channel: CHANNEL, exp, sig: await buyer.signMessage(getBytes(hash)) });
    fakePool.send({ t: 'request', id: 'garbled', method: 'POST', path: '/v1/chat/completions', headers: {}, body: encodeBody(enc(outer)) });
    await waitFor(() => fakePool.errorFor('garbled') !== undefined);
    expect(fakePool.errorFor('garbled')).toBe('Request channel does not belong to a buyer of this pool');
    expect(lookups).toBe(1);
    expect(upstream.bodies).toHaveLength(0);
  });

  it('refuses a channel closed before its first lookup', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 2, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('closed');
    await waitFor(() => fakePool.errorFor('closed') !== undefined);
    expect(upstream.bodies).toHaveLength(0);
  });

  it('reads the channel again for every request and stops serving it once closed', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let status = 1;
    let reads = 0;
    start({ channelVerifier: trustedChannelVerifier(async () => { reads++; return { buyer: buyer.address, seller: SELLER, status, deposit: 1_000_000n, closeRequestedAt: 0n }; }) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('v1');
    await waitFor(() => fakePool.ended('v1'));
    await request('v2');
    await waitFor(() => fakePool.ended('v2'));
    expect(reads).toBe(2);
    status = 2; // the buyer closes the channel
    await request('v3');
    await waitFor(() => fakePool.errorFor('v3') !== undefined);
    expect(reads).toBe(3);
    // Closed for good: refused without another read.
    await request('v4');
    await waitFor(() => fakePool.errorFor('v4') !== undefined);
    expect(reads).toBe(3);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('serves a buyer that never pays only two answers on a channel, and serves it again once it pays', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    start({ channelsDomain: domain, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    /** The buyer's SpendingAuth attributing `amount` to this worker, signed by `signer`. */
    const pay = (amount: bigint, signer: Wallet = buyer): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer, channel: CHANNEL, worker: worker!.address, amount, domain });
    // A pool operator's own buyer: fresh signed bindings on a real channel, never a payment.
    for (const id of ['p1', 'p2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    await request('p3');
    await waitFor(() => fakePool.errorFor('p3') !== undefined);
    expect(fakePool.errorFor('p3')).toMatch(/earlier answers on this channel has not arrived/);
    // Paid by someone other than the channel's buyer: still refused, and never decrypted.
    await request('p4', { payment: await pay(18n, Wallet.createRandom()) });
    await waitFor(() => fakePool.errorFor('p4') !== undefined);
    expect(upstream.bodies).toHaveLength(2);
    // Each answer (5 in, 1 out at $1 / $4 per million) costs 9; the buyer pays for both.
    await request('p5', { payment: await pay(18n) });
    await waitFor(() => fakePool.ended('p5'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('owes an answer\'s cache hits at the cached price, as its seller bills and its buyer attributes them', async () => {
    // 1000 input tokens, 800 of them cache hits reported on their own, and 10 out.
    const usage = { prompt_tokens: 1000, completion_tokens: 10, prompt_cache_hit_tokens: 800 };
    upstream = await startUpstream((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ready' } }], usage }));
    });
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    start({ channelsDomain: domain, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain });
    for (const id of ['q1', 'q2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // The seller's bill for each: 200 fresh at $1, 800 cached at $0.50 and 10 out at $4 per million.
    const cost = 640n;
    // One unit short of paying for the first answer: both are still unpaid.
    await request('q3', { payment: await pay(cost - 1n) });
    await waitFor(() => fakePool.errorFor('q3') !== undefined);
    expect(fakePool.errorFor('q3')).toMatch(/has not arrived \(2 unpaid\)/);
    // Exactly the first answer's bill pays for it, so the buyer is one answer behind and served.
    await request('q4', { payment: await pay(cost) });
    await waitFor(() => fakePool.ended('q4'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('counts only attribution the pool can still pay, and owes again what a settlement left uncredited', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    const reads: Array<[string, string, string]> = [];
    let credit = { settled: 0n, credited: 0n };
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async (pool, channel, address) => { reads.push([pool, channel, address]); return credit; },
    });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint, cumulativeAmount = amount): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain, cumulativeAmount });
    for (const id of ['k1', 'k2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // The channel already settled to 18 without paying this worker: a payment of 18 adds nothing it can redeem.
    credit = { settled: 18n, credited: 0n };
    await request('k3', { payment: await pay(18n) });
    await waitFor(() => fakePool.errorFor('k3') !== undefined);
    expect(fakePool.errorFor('k3')).toMatch(/has not arrived/);
    // Unsettled, 18 more on the channel pays for both answers.
    credit = { settled: 18n, credited: 0n };
    await request('k4', { payment: await pay(18n, 36n) });
    await waitFor(() => fakePool.ended('k4'));
    expect(reads.at(-1)).toEqual([SELLER, CHANNEL.toLowerCase(), worker!.address]);
    // Then the pool settles past that payment and pays this worker nothing: all three answers are owed again.
    credit = { settled: 36n, credited: 0n };
    await request('k5', { payment: await pay(27n, 45n) });
    await waitFor(() => fakePool.errorFor('k5') !== undefined);
    expect(fakePool.errorFor('k5')).toMatch(/has not arrived/);
    expect(upstream.bodies).toHaveLength(3);
    // The buyer is not refused: a payment a later settlement can fund pays for them.
    await request('k6', { payment: await pay(27n, 72n) });
    await waitFor(() => fakePool.ended('k6'));
    expect(upstream.bodies).toHaveLength(4);
  });

  it('redeems attribution from value the pool holds for the channel unattributed', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let credit: { settled: bigint; credited: bigint; held?: bigint } = { settled: 0n, credited: 0n };
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => credit,
    });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint, cumulativeAmount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain, cumulativeAmount });
    for (const id of ['h1', 'h2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // Prepaid headroom settled to 1000 with no attribution; nothing held for it: a one-unit advance pays 1 of 18.
    credit = { settled: 1_000n, credited: 0n, held: 0n };
    await request('h3', { payment: await pay(18n, 1_001n) });
    await waitFor(() => fakePool.errorFor('h3') !== undefined);
    expect(fakePool.errorFor('h3')).toMatch(/has not arrived/);
    // The pool holds those 1000 units for the channel: the next settlement pays the worker's 18 from them.
    credit = { settled: 1_000n, credited: 0n, held: 1_000n };
    await request('h4', { payment: await pay(18n, 1_001n) });
    await waitFor(() => fakePool.ended('h4'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('counts no payment once the pool\'s registry names another Channels contract than the one the payment is signed for', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let credit: { settled: bigint; credited: bigint; held: bigint } | 'other-channels' = { settled: 0n, credited: 0n, held: 1_000n };
    const lines: string[] = [];
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => credit,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint, cumulativeAmount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain, cumulativeAmount });
    for (const id of ['o1', 'o2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // After a rotation the pool's figures are another deployment's: the payment pays for neither answer.
    credit = 'other-channels';
    await request('o3', { payment: await pay(18n, 18n) });
    await waitFor(() => fakePool.errorFor('o3') !== undefined);
    expect(fakePool.errorFor('o3')).toMatch(/has not arrived/);
    expect(lines.some((line) => line.includes('names another Channels contract'))).toBe(true);
    // Back on the deployment the payment is signed for, the same payment counts.
    credit = { settled: 0n, credited: 0n, held: 1_000n };
    await request('o4', { payment: await pay(18n, 18n) });
    await waitFor(() => fakePool.ended('o4'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('says so when a channel closes with less credited to this worker than its buyer signed, and refuses it from then on', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let status = 1;
    let credit = { settled: 0n, credited: 0n, held: 0n };
    const lines: string[] = [];
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => credit,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['s1', 's2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // The buyer signs headroom, then attributes both answers one unit above it.
    await request('s3', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 18n, domain, cumulativeAmount: 501n }) });
    await waitFor(() => fakePool.ended('s3'));
    // The pool settles the older headroom auth and closes at that amount: what it held goes to its remainder.
    status = 2;
    credit = { settled: 500n, credited: 0n, held: 0n };
    await request('s4');
    await waitFor(() => fakePool.errorFor('s4') !== undefined);
    await waitFor(() => lines.some((line) => line.includes('closed with 18 of the 18')));
    expect(lines.find((line) => line.includes('closed with'))).toMatch(/holds nothing more on the channel to pay it from/);
    expect(upstream.bodies).toHaveLength(3);
  });

  it('says the seller can still pay the shortfall while the pool holds proceeds in its claim window', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let status = 1;
    let credit = { settled: 0n, credited: 0n, held: 0n, heldReleaseAt: 0n };
    const lines: string[] = [];
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => credit,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('h1', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 9n, domain, cumulativeAmount: 501n }) });
    await waitFor(() => fakePool.ended('h1'));
    // The pool closed on its older headroom auth, which still holds what the newer one attributes.
    status = 2;
    const releaseAt = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
    credit = { settled: 500n, credited: 0n, held: 500n, heldReleaseAt: releaseAt };
    await request('h2');
    await waitFor(() => lines.some((line) => line.includes('closed with 9 of the 9')));
    expect(lines.find((line) => line.includes('closed with'))).toContain(`the pool's seller can still pay this worker until someone releases them to the pool's remainder recipient, which anyone may do from ${new Date(Number(releaseAt) * 1000).toISOString()}`);
  });

  it('names an unverified pool contract, and keeps serving', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const lines: string[] = [];
    const reads: string[] = [];
    const w = start({
      poolCode: async (pool: string): Promise<PoolCode> => { reads.push(pool); return { kind: 'unverified', hash: '0x' + '12'.repeat(32) }; },
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => w.poolCode !== null);
    expect(reads).toEqual([SELLER]);
    expect(w.poolCode).toEqual({ kind: 'unverified', hash: '0x' + '12'.repeat(32) });
    expect(lines.some((line) => line.includes(`unverified pool: the contract at ${SELLER}`))).toBe(true);
    await request('u1', { unbound: true });
    await waitFor(() => fakePool.ended('u1'));
  });

  it('says nothing about a verified pool contract', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const lines: string[] = [];
    const w = start({ poolCode: async (): Promise<PoolCode> => ({ kind: 'verified' }), log: (line: string) => lines.push(line) } as Parameters<typeof start>[0]);
    await waitFor(() => w.poolCode !== null);
    expect(w.poolCode).toEqual({ kind: 'verified' });
    expect(lines.some((line) => /pool contract|unverified/.test(line))).toBe(false);
  });

  it('ignores payments on a channel whose on-chain reserve is unknown, never bounding them by the buyer\'s own amount', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    // A verifier that vouches for the channel without its facts.
    start({ channelsDomain: domain, channelVerifier: async () => true });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['d1', 'd2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    const payment = await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 18n, domain });
    await request('d3', { payment });
    await waitFor(() => fakePool.errorFor('d3') !== undefined);
    expect(fakePool.errorFor('d3')).toMatch(/has not arrived/);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('serves only a few answers cut off after their output was sent, and serves the buyer again once they age out', async () => {
    let cutOff = true;
    upstream = await startUpstream((_body, res) => {
      if (!cutOff) return answer(res);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'most of an answer' } }] })}\n\n`);
    });
    let now = 1_000_000;
    start({ now: () => now, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const chunked = (id: string): boolean => fakePool.frames.some((f) => f['t'] === 'response-chunk' && f['id'] === id);
    // The buyer takes output, then cancels before the answer completes, twice.
    for (const id of ['x1', 'x2']) {
      await request(id, { stream: true });
      await waitFor(() => chunked(id));
      fakePool.send({ t: 'cancel', id });
      await waitFor(() => fakePool.errorFor(id) !== undefined);
    }
    // A third is refused before it reaches the model.
    await request('x3', { stream: true });
    await waitFor(() => fakePool.errorFor('x3') !== undefined);
    expect(fakePool.errorFor('x3')).toMatch(/cut off recently/);
    expect(upstream.bodies).toHaveLength(2);
    // Neither was owed, so once they age out the same buyer, on the same channel, is served again.
    cutOff = false;
    now += INTERRUPTED_WINDOW_MS;
    await request('x4');
    await waitFor(() => fakePool.ended('x4'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('counts nothing against a channel for paid answers cut off by the schedule\'s drain', async () => {
    let cutOff = true;
    upstream = await startUpstream((_body, res) => {
      if (!cutOff) return answer(res);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'most of an answer' } }] })}\n\n`);
    });
    start({ maxConcurrency: 2, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['d1', 'd2']) await request(id, { stream: true });
    await waitFor(() => ['d1', 'd2'].every((id) => fakePool.frames.some((f) => f['t'] === 'response-chunk' && f['id'] === id)));
    worker!.drainActiveWork();
    await waitFor(() => ['d1', 'd2'].every((id) => fakePool.errorFor(id) !== undefined));
    cutOff = false;
    await request('d3');
    await waitFor(() => fakePool.ended('d3') || fakePool.errorFor('d3') !== undefined);
    expect(fakePool.errorFor('d3')).toBeUndefined();
  });

  it('releases a request cancelled before any of its answer was sent', async () => {
    upstream = await startUpstream(() => { /* never answers */ });
    start({ channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['y1', 'y2', 'y3']) {
      await request(id);
      await waitFor(() => upstream!.active === 1);
      fakePool.send({ t: 'cancel', id });
      await waitFor(() => fakePool.errorFor(id) !== undefined);
      await waitFor(() => upstream!.active === 0);
    }
    expect(upstream.bodies).toHaveLength(3);
  });

  it('refuses a request when the pool credit read fails, and trusts the signed payment only for a pool with no contract', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let read: () => Promise<{ settled: bigint; credited: bigint } | null> = async () => { throw new Error('rpc down'); };
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: () => read(),
    });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain });
    await request('f1', { payment: await pay(18n) });
    await waitFor(() => fakePool.errorFor('f1') !== undefined);
    expect(fakePool.errorFor('f1')).toMatch(/Could not read the pool's settlement/);
    expect(upstream.bodies).toHaveLength(0);
    // A seller paying workers from its own address: nothing on-chain to check, so the signed payment counts.
    read = async () => null;
    for (const id of ['f2', 'f3']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    await request('f4', { payment: await pay(18n) });
    await waitFor(() => fakePool.ended('f4'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('serves only a few successful answers the local model reported no usage for, since none can be paid', async () => {
    upstream = await startUpstream((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ready' } }] }));
    });
    start({ channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['u1', 'u2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    await request('u3');
    await waitFor(() => fakePool.errorFor('u3') !== undefined);
    expect(fakePool.errorFor('u3')).toMatch(/recently/);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('owes nothing for error answers, even ones reporting usage, so a buyer\'s corrected request still reaches the model', async () => {
    let refuse = 2;
    upstream = await startUpstream((_body, res) => {
      if (refuse-- > 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        // The seller charges no HTTP error, whatever usage its body reports.
        res.end(JSON.stringify({ error: { message: 'bad request' }, usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }));
        return;
      }
      answer(res);
    });
    start({ channelsDomain: { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' } });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['e1', 'e2', 'e3']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    expect(upstream.bodies).toHaveLength(3);
  });

  it('refuses buyers of a pool that declares zero prices, under which no answer would ever be owed', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start();
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 };
    fakePool.send({ t: 'welcome', workerId: worker!.address, accepted: [SERVICE], rejected: [], workerShareBps: 9000, prices: { [SERVICE]: free } });
    await sleep(50);
    for (const id of ['z1', 'z2', 'z3']) {
      await request(id);
      await waitFor(() => fakePool.errorFor(id) !== undefined);
      expect(fakePool.errorFor(id)).toMatch(/declared no price/);
    }
    expect(upstream.bodies).toHaveLength(0);
  });

  it('tells the pool it refuses free requests, and still refuses one a pool sends anyway', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ serveFree: false });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    expect(fakePool.frames.find((f) => f['t'] === 'hello')!['serveFree']).toBe(false);
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 };
    fakePool.send({ t: 'welcome', workerId: worker!.address, accepted: [SERVICE], rejected: [], workerShareBps: 9000, prices: { [SERVICE]: free } });
    await sleep(50);
    await request('f1', { free: true });
    await waitFor(() => fakePool.errorFor('f1') !== undefined);
    expect(fakePool.errorFor('f1')).toMatch(/does not serve free requests/);
    expect(upstream.bodies).toHaveLength(0);
  });

  it('keeps serving an honest buyer whose answers price at zero, which its payments never grow for', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ channelsDomain: { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' } });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    // A positive price at which an answer (5 in, 1 out) rounds to 0 base units.
    const cheap = { inputUsdPerMillion: 0.001, outputUsdPerMillion: 0.001 };
    fakePool.send({ t: 'welcome', workerId: worker!.address, accepted: [SERVICE], rejected: [], workerShareBps: 9000, prices: { [SERVICE]: cheap } });
    await sleep(50);
    for (const id of ['c1', 'c2', 'c3', 'c4']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    expect(upstream.bodies).toHaveLength(4);
  });

  it('owes an answer only once the pool says its buyer took it, counting it as running until then', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    start({ channelsDomain: domain, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    fakePool.pool.deliver = false;
    for (const id of ['w1', 'w2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // Both are still on their way to the buyer: no third runs meanwhile.
    await request('w3');
    await waitFor(() => fakePool.errorFor('w3') !== undefined);
    expect(fakePool.errorFor('w3')).toMatch(/has not arrived \(0 unpaid\)/);
    // The buyer took both: now they are owed.
    fakePool.send({ t: 'delivered', id: 'w1' });
    fakePool.send({ t: 'delivered', id: 'w2' });
    await request('w4');
    await waitFor(() => fakePool.errorFor('w4') !== undefined);
    expect(fakePool.errorFor('w4')).toMatch(/has not arrived \(2 unpaid\)/);
    fakePool.pool.deliver = true;
    await request('w5', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 18n, domain }) });
    await waitFor(() => fakePool.ended('w5'));
    expect(upstream.bodies).toHaveLength(3);
  });

  it('refuses a request ID whose earlier answer still waits on its delivery decision', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    start({ channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    fakePool.pool.deliver = false;
    await request('d1');
    await waitFor(() => fakePool.ended('d1'));
    // Reused before the pool said whether the first answer reached its buyer: refused, so that word still settles the first.
    await request('d1');
    await waitFor(() => fakePool.errorFor('d1') !== undefined);
    expect(fakePool.errorFor('d1')).toMatch(/Duplicate request id/);
    expect(upstream.bodies).toHaveLength(1);
    // Decided: the ID is free again.
    fakePool.send({ t: 'delivered', id: 'd1' });
    fakePool.pool.deliver = true;
    await request('d2');
    await waitFor(() => fakePool.ended('d2'));
    expect(upstream.bodies).toHaveLength(2);
  });

  it('never owes an answer the pool cancels before the buyer took its end, so a buyer gone mid-drain is not refused for it', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let now = 1_000_000;
    start({ now: () => now, channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })) });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    // The worker sends its whole answer, the buyer's write is still pending, and the buyer disconnects: the pool cancels it.
    fakePool.pool.deliver = false;
    for (const id of ['m1', 'm2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
      fakePool.send({ t: 'cancel', id });
    }
    // Counted as cut off (the buyer may hold most of it), never as unpaid answers it would have to pay to be served again.
    await request('m3');
    await waitFor(() => fakePool.errorFor('m3') !== undefined);
    expect(fakePool.errorFor('m3')).toMatch(/cut off recently/);
    fakePool.pool.deliver = true;
    now += INTERRUPTED_WINDOW_MS;
    for (const id of ['m4', 'm5']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    expect(upstream.bodies).toHaveLength(4);
  });

  it('keeps a channel whose buyer requested a timeout close, and checks its final credit once it ends', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let session = { status: 1, closeRequestedAt: 0n };
    let reads = 0;
    let credit = { settled: 0n, credited: 0n, held: 0n };
    const lines: string[] = [];
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => { reads++; return { buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, ...session }; }),
      poolCredit: async () => credit,
      closeRecheckMs: 50,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('t1', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 9n, domain, cumulativeAmount: 501n }) });
    await waitFor(() => fakePool.ended('t1'));
    // The buyer requests a timeout close: refused from then on, but not yet ended.
    session = { status: 1, closeRequestedAt: 1n };
    await request('t2');
    await waitFor(() => fakePool.errorFor('t2') !== undefined);
    const seen = reads;
    await waitFor(() => reads > seen + 1);
    expect(lines.some((line) => line.includes('closed with'))).toBe(false);
    // The buyer withdraws after the grace period: the channel ends, and the shortfall is still reported.
    credit = { settled: 500n, credited: 0n, held: 0n };
    session = { status: 3, closeRequestedAt: 1n };
    await waitFor(() => lines.some((line) => line.includes('closed with 9 of the 9')));
    const ended = reads;
    await sleep(200);
    expect(reads).toBe(ended);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('checks the final credit of a paid channel that ends after its last request, with no request to show it', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let session = { status: 1, closeRequestedAt: 0n };
    let reads = 0;
    let credit = { settled: 0n, credited: 0n, held: 0n };
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    let now = 1_000_000;
    const lines: string[] = [];
    start({
      now: () => now,
      ledgerStore: store,
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => { reads++; return { buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, ...session }; }),
      poolCredit: async () => credit,
      closeRecheckMs: 30,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('o1', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 9n, domain, cumulativeAmount: 501n }) });
    await waitFor(() => fakePool.ended('o1'));
    expect(saved!.channels[CHANNEL]?.parties).toEqual({ buyer: buyer.address.toLowerCase(), seller: SELLER, channels: domain.channelsAddress });
    // Read once while open, then not again within the hour.
    await waitFor(() => reads >= 2);
    let seen = reads;
    await sleep(150);
    expect(reads).toBe(seen);
    // The pool closes it with an older payment that credits this worker nothing; no buyer request follows.
    session = { status: 3, closeRequestedAt: 0n };
    credit = { settled: 500n, credited: 0n, held: 0n };
    now += 60 * 60_000;
    await waitFor(() => lines.some((line) => line.includes('closed with 9 of the 9')));
    await waitFor(() => saved!.channels[CHANNEL] === undefined);
    seen = reads;
    now += 60 * 60_000;
    await sleep(150);
    expect(reads).toBe(seen);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('reconnects after a disconnect whose ledger write fails, and takes paid requests again once it saves', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let full = false;
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = {
      load: () => saved,
      save: (snapshot) => {
        if (full) throw new Error('ENOSPC: no space left on device');
        saved = snapshot;
      },
    };
    const lines: string[] = [];
    start({
      ledgerStore: store,
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, status: 1, closeRequestedAt: 0n })),
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const payment = await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 9n, domain, cumulativeAmount: 501n });
    // An answer still on its way to the buyer when the connection drops and the disk is full.
    fakePool.pool.deliver = false;
    await request('d1', { payment });
    await waitFor(() => fakePool.ended('d1'));
    full = true;
    fakePool.drop();
    await waitFor(() => fakePool.frames.filter((f) => f['t'] === 'hello').length >= 2);
    expect(lines.some((line) => line.includes('could not save the payment ledger') && line.includes('ENOSPC'))).toBe(true);
    // Paid requests are refused while the ledger can't be saved…
    fakePool.pool.deliver = true;
    await request('d2', { payment });
    await waitFor(() => fakePool.errorFor('d2') !== undefined);
    expect(fakePool.errorFor('d2')).toMatch(/ENOSPC/);
    expect(upstream.bodies).toHaveLength(1);
    // …and taken again once it saves, with the cut-off answer recorded.
    full = false;
    await request('d3', { payment });
    await waitFor(() => fakePool.ended('d3'));
    expect(upstream.bodies).toHaveLength(2);
    expect(saved!.channels[CHANNEL]!.interrupted).toHaveLength(1);
  });

  it('reads an open paid channel saved by an earlier run, and leaves one the pool fully credited alone', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const parties = { buyer: buyer.address.toLowerCase(), seller: SELLER, channels: null };
    const account = { owed: [], settledCost: '9', provisional: ['9'], checkpoints: [['501', '9']] as Array<[string, string]>, interrupted: [], closing: null, parties };
    const CREDITED = `0x${'ef'.repeat(32)}`;
    let saved: WorkerLedgerSnapshot | null = {
      channels: {
        [CHANNEL]: { ...account, paid: '9', credited: '0' },
        [CREDITED]: { ...account, paid: '9', credited: '9' },
      },
    };
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    const read: string[] = [];
    const lines: string[] = [];
    start({
      ledgerStore: store,
      channelVerifier: trustedChannelVerifier(async (channel) => {
        read.push(channel);
        return { buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, status: 3, closeRequestedAt: 0n };
      }),
      poolCredit: async () => ({ settled: 500n, credited: 4n, held: 0n }),
      closeRecheckMs: 30,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => lines.some((line) => line.includes('closed with 5 of the 9')));
    await waitFor(() => saved!.channels[CHANNEL] === undefined);
    expect(read.every((channel) => channel === CHANNEL)).toBe(true);
    expect(saved!.channels[CREDITED]).toBeDefined();
  });

  it('keeps a closing channel\'s account and baseline past the watch limit until it ends and its final credit was read', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let session = { status: 1, closeRequestedAt: 0n };
    let reads = 0;
    let credit: () => Promise<{ settled: bigint; credited: bigint; held: bigint }> = async () => ({ settled: 0n, credited: 0n, held: 0n });
    let saved: WorkerLedgerSnapshot | null = null;
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    let now = 1_000_000;
    const lines: string[] = [];
    start({
      now: () => now,
      ledgerStore: store,
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => { reads++; return { buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, ...session }; }),
      poolCredit: () => credit(),
      closeRecheckMs: 30,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    await request('k1', { payment: await signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount: 9n, domain, cumulativeAmount: 501n }) });
    await waitFor(() => fakePool.ended('k1'));
    session = { status: 1, closeRequestedAt: 1n };
    await request('k2');
    await waitFor(() => fakePool.errorFor('k2') !== undefined);
    const kept = () => saved!.channels[CHANNEL]?.closing ?? null;
    expect(kept()).toEqual({ buyer: buyer.address.toLowerCase(), seller: SELLER, channels: domain.channelsAddress, since: 1_000_000 });
    // A day later it is still closing: read once an hour from then on, and still kept.
    now += 24 * 60 * 60_000;
    let seen = reads;
    await waitFor(() => reads > seen);
    await sleep(60);
    seen = reads;
    await sleep(200);
    expect(reads).toBe(seen);
    expect(kept()).not.toBeNull();
    // It ends, but what the pool credited can't be read yet: kept for the next read.
    session = { status: 3, closeRequestedAt: 1n };
    credit = async () => { throw new Error('rpc down'); };
    now += 60 * 60_000;
    await waitFor(() => lines.some((line) => line.includes('could not read what the pool credited')));
    expect(kept()).not.toBeNull();
    expect(saved!.channels[CHANNEL]!.paid).toBe('9');
    // Read an hour later: the shortfall against the signed baseline is reported, and only then is it forgotten.
    credit = async () => ({ settled: 500n, credited: 0n, held: 0n });
    now += 60 * 60_000;
    await waitFor(() => lines.some((line) => line.includes('closed with 9 of the 9')));
    await waitFor(() => saved!.channels[CHANNEL] === undefined);
    expect(upstream.bodies).toHaveLength(1);
  });

  it('resumes reading a channel whose close was pending when the worker stopped, and checks its final credit', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let saved: WorkerLedgerSnapshot | null = {
      channels: {
        [CHANNEL]: {
          paid: '9', credited: '0', owed: [], settledCost: '9', provisional: ['9'], checkpoints: [['501', '9']], interrupted: [],
          closing: { buyer: buyer.address.toLowerCase(), seller: SELLER, channels: null, since: Date.now() },
        },
      },
    };
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    let session = { status: 1, closeRequestedAt: 1n };
    const lines: string[] = [];
    start({
      ledgerStore: store,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, ...session })),
      poolCredit: async () => ({ settled: 500n, credited: 0n, held: 0n }),
      closeRecheckMs: 30,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    await sleep(150);
    expect(saved.channels[CHANNEL]).toBeDefined();
    session = { status: 3, closeRequestedAt: 1n };
    await waitFor(() => lines.some((line) => line.includes('closed with 9 of the 9')));
    await waitFor(() => saved!.channels[CHANNEL] === undefined);
  });

  it('keeps unread a closing channel saved under another Channels contract than the one it runs with', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const closing = { buyer: buyer.address.toLowerCase(), seller: SELLER, since: Date.now() };
    const account = { paid: '9', credited: '0', owed: [], settledCost: '9', provisional: ['9'], checkpoints: [['501', '9']] as Array<[string, string]>, interrupted: [] };
    const OTHER_CHANNEL = `0x${'ef'.repeat(32)}`;
    let saved: WorkerLedgerSnapshot | null = {
      channels: {
        [CHANNEL]: { ...account, closing: { ...closing, channels: '0x4000000000000000000000000000000000000004' } },
        [OTHER_CHANNEL]: { ...account, closing: { ...closing, channels: '0x3000000000000000000000000000000000000003' } },
      },
    };
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    const read: string[] = [];
    const lines: string[] = [];
    start({
      ledgerStore: store,
      channelsDomain: { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' },
      channelVerifier: trustedChannelVerifier(async (channel) => {
        read.push(channel);
        return { buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, status: 3, closeRequestedAt: 1n };
      }),
      poolCredit: async () => ({ settled: 500n, credited: 9n, held: 0n }),
      closeRecheckMs: 30,
      log: (line: string) => lines.push(line),
    } as Parameters<typeof start>[0]);
    // The one under this worker's contract is read, checked and forgotten.
    await waitFor(() => saved!.channels[OTHER_CHANNEL] === undefined);
    await sleep(120);
    // The other is never read on a contract it isn't on, and stays, reported once.
    expect(read.every((channel) => channel === OTHER_CHANNEL)).toBe(true);
    expect(saved!.channels[CHANNEL]?.closing?.channels).toBe('0x4000000000000000000000000000000000000004');
    expect(lines.filter((line) => line.includes('closed under Channels contract 0x4000'))).toHaveLength(1);
  });

  it('rotates the bounded close reads, so a newer closing channel past the per-pass limit is read too', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const since = Date.now();
    const account = { paid: '9', credited: '0', owed: [], settledCost: '9', provisional: ['9'], checkpoints: [['501', '9']] as Array<[string, string]>, interrupted: [] };
    const channelsAddress = '0x3000000000000000000000000000000000000003';
    const channelId = (i: number): string => `0x${i.toString(16).padStart(64, '0')}`;
    const channels: WorkerLedgerSnapshot['channels'] = {};
    // 100 older closes still waiting out their grace period, and one newer that already ended.
    for (let i = 1; i <= 101; i++) {
      channels[channelId(i)] = { ...account, closing: { buyer: buyer.address.toLowerCase(), seller: SELLER, channels: channelsAddress, since: since - 1_000 + i } };
    }
    let saved: WorkerLedgerSnapshot | null = { channels };
    const store: WorkerLedgerStore = { load: () => saved, save: (snapshot) => { saved = snapshot; } };
    const newest = channelId(101);
    start({
      ledgerStore: store,
      channelsDomain: { chainId: 8453, channelsAddress },
      channelVerifier: trustedChannelVerifier(async (channel) => ({
        buyer: buyer.address, seller: SELLER, deposit: 1_000_000n, status: channel === newest ? 3 : 1, closeRequestedAt: 1n,
      })),
      poolCredit: async () => ({ settled: 500n, credited: 9n, held: 0n }),
      closeRecheckMs: 30,
    } as Parameters<typeof start>[0]);
    await waitFor(() => saved!.channels[newest] === undefined);
    expect(Object.keys(saved!.channels)).toHaveLength(100);
  });

  it('counts no credit from a pool contract that is not a genuine AntseedColonyPool, and none before its check completes', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let code: () => Promise<PoolCode> = async () => { throw new Error('rpc down'); };
    let codeReads = 0;
    // A contract reporting it credited this worker everything the buyer signed, and holds plenty more.
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => ({ settled: 1_000_000n, credited: 1_000_000n, held: 1_000_000n }),
      poolCode: () => { codeReads++; return code(); },
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint, cumulativeAmount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain, cumulativeAmount });
    // Its code could not be read: refused, retryably.
    await request('g1', { payment: await pay(9n, 1_000_001n) });
    await waitFor(() => fakePool.errorFor('g1') !== undefined);
    expect(fakePool.errorFor('g1')).toMatch(/Could not check the pool's contract/);
    // Another contract's code: served, but its credit pays for nothing, so only the unpaid allowance runs.
    code = async () => ({ kind: 'unverified', hash: '0x' + '12'.repeat(32) });
    const before = codeReads;
    for (const [id, amount] of [['g2', 0n], ['g3', 9n]] as const) {
      await request(id, { payment: await pay(amount, 1_000_000n + amount + 1n) });
      await waitFor(() => fakePool.ended(id));
    }
    expect(codeReads).toBe(before + 1);
    await request('g4', { payment: await pay(18n, 1_000_020n) });
    await waitFor(() => fakePool.errorFor('g4') !== undefined);
    expect(fakePool.errorFor('g4')).toMatch(/has not arrived \(2 unpaid\)/);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('classifies an unverified pool before reading its credit, so a contract without the getters still gets the unpaid allowance', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let creditReads = 0;
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      // A deployed contract that has no workerCredit getter: every read fails.
      poolCredit: async () => { creditReads++; throw new Error('execution reverted'); },
      poolCode: async (): Promise<PoolCode> => ({ kind: 'unverified', hash: '0x' + '12'.repeat(32) }),
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    for (const id of ['u1', 'u2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    await request('u3');
    await waitFor(() => fakePool.errorFor('u3') !== undefined);
    expect(fakePool.errorFor('u3')).toMatch(/has not arrived \(2 unpaid\)/);
    expect(creditReads).toBe(0);
    expect(upstream.bodies).toHaveLength(2);
  });

  it('counts what the pool credited from a newer auth when a request carries an older payment or none', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    const domain = { chainId: 8453, channelsAddress: '0x3000000000000000000000000000000000000003' };
    let credit = { settled: 0n, credited: 0n, held: 0n };
    start({
      channelsDomain: domain,
      channelVerifier: trustedChannelVerifier(async () => ({ buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n })),
      poolCredit: async () => credit,
    } as Parameters<typeof start>[0]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    const pay = (amount: bigint, cumulativeAmount: bigint): Promise<WorkerPayment> =>
      signTestWorkerPayment({ signer: buyer, channel: CHANNEL, worker: worker!.address, amount, domain, cumulativeAmount });
    // Two answers (9 each) served before any payment reached this worker.
    for (const id of ['n1', 'n2']) {
      await request(id);
      await waitFor(() => fakePool.ended(id));
    }
    // The pool settled a newer auth paying both: a request carrying no payment is served.
    credit = { settled: 40n, credited: 18n, held: 0n };
    await request('n3');
    await waitFor(() => fakePool.ended('n3'));
    await request('n4');
    await waitFor(() => fakePool.ended('n4'));
    // Two more unpaid; the pool credits them from a newer auth, and the request carries an older one.
    credit = { settled: 60n, credited: 36n, held: 0n };
    await request('n5', { payment: await pay(18n, 36n) });
    await waitFor(() => fakePool.ended('n5'));
    expect(upstream.bodies).toHaveLength(5);
  });

  it('shares one read between requests that arrive while it runs', async () => {
    upstream = await startUpstream((_body, res) => answer(res));
    let reads = 0;
    start({
      maxConcurrency: 3,
      channelVerifier: trustedChannelVerifier(async () => {
        reads++;
        await sleep(100);
        return { buyer: buyer.address, seller: SELLER, status: 1, deposit: 1_000_000n, closeRequestedAt: 0n };
      }),
    });
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    // Two: as many as a buyer may run ahead of paying on one channel.
    await Promise.all([request('s1'), request('s2')]);
    await waitFor(() => ['s1', 's2'].every((id) => fakePool.ended(id)));
    expect(reads).toBe(1);
  });

  it.each([
    ['ram-only', { servePaid: false }, false, 'offering free qwen3-30b-a3b,'],
    ['paused', {}, true, 'offering qwen3-30b-a3b once unpaused,'],
  ])('says what a %s worker will offer on joining, not that it serves nothing', async (_kind, opts, paused, said) => {
    await fakePool.close();
    fakePool = await startFakePool({ prices: { [SERVICE]: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 } } });
    upstream = await startUpstream((_body, res) => answer(res));
    const lines: string[] = [];
    const joining = start({ ...opts, log: (line) => lines.push(line) });
    if (paused) joining.setPaused(true);
    await waitFor(() => lines.some((line) => line.includes('joined pool')));
    expect(lines.find((line) => line.includes('joined pool'))).toContain(said);
  });

  it('says what a worker unpaused before its welcome offers, not that it serves nothing', async () => {
    fakePool.pool.welcome = false;
    upstream = await startUpstream((_body, res) => answer(res));
    const lines: string[] = [];
    const joining = start({ log: (line) => lines.push(line) });
    joining.setPaused(true);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello'));
    joining.setPaused(false);
    fakePool.pool.sendWelcome();
    await waitFor(() => lines.some((line) => line.includes('joined pool')));
    expect(lines.find((line) => line.includes('joined pool'))).toContain(`offering ${SERVICE},`);
  });

  it('a ram-only worker offers only its free services, even to a pool that does not understand servePaid and would route paid work anyway', async () => {
    // startFakePool's `welcome` accepts whatever the hello offers, regardless of servePaid, same
    // as an old pool that predates the field would: never filtering paid services out server-side.
    // A worker fixed only by the real pool.ts's own filtering would still be caught out here, so
    // this proves the worker's self-filtering, independent of any cooperation from the pool.
    const freeService = 'free-model';
    const paidService = 'other-model';
    upstream = await startUpstream((_body, res) => answer(res)); // never actually reached; start() needs a baseUrl
    await fakePool.close();
    fakePool = await startFakePool({ prices: {
      [freeService]: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 },
      [paidService]: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 },
    } });
    start({ servePaid: false, services: { [freeService]: 'local', [paidService]: 'local' } });
    const hello = await waitFor(() => fakePool.frames.some((f) => f['t'] === 'hello')).then(() => fakePool.frames.find((f) => f['t'] === 'hello')!);
    // Pricing is still unknown at hello time: nothing is offered yet, not even the free service.
    expect(hello['services']).toEqual([]);
    await waitFor(() => fakePool.frames.some((f) => f['t'] === 'services' && (f['services'] as string[]).length > 0));
    const offered = fakePool.frames.filter((f) => f['t'] === 'services').flatMap((f) => f['services'] as string[]);
    expect(offered).toContain(freeService); // offered once its price is known to be zero
    expect(offered).not.toContain(paidService); // never offered: self-filtered before the pool ever sees it
  });
});

describe('pool deadlines and capacity', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let upstream: Upstream;
  const workers: PoolWorker[] = [];
  const buyer = Wallet.createRandom();
  /** Buyers' requests are signed and bound to their channel, or the worker refuses them. */
  const binding = { address: buyer.address, channel: CHANNEL, signMessage: (m: Uint8Array) => buyer.signMessage(m) };

  async function setup(handler: Parameters<typeof startUpstream>[0], opts: { responseIdleTimeoutMs?: number; verifyOnJoin?: boolean; heartbeatIntervalMs?: number } = {}): Promise<string> {
    upstream = await startUpstream(handler);
    pool = new ColonyPool({
      poolId: 'test-pool', seller: SELLER, catalog: [SERVICE, 'other-model'], prices: { [SERVICE]: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 }, 'other-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } }, workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1',
      verifyOnJoin: opts.verifyOnJoin ?? false,
      ...(opts.responseIdleTimeoutMs ? { responseIdleTimeoutMs: opts.responseIdleTimeoutMs } : {}),
      ...(opts.heartbeatIntervalMs ? { heartbeatIntervalMs: opts.heartbeatIntervalMs } : {}),
    });
    provider = new ColonyPoolProvider({ pool, ledger, pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } }, workerShareBps: 9000, maxConcurrency: 64 });
    return `ws://127.0.0.1:${await pool.start()}`;
  }

  function startWorker(poolUrl: string, services: Record<string, string>, maxConcurrency = 1, extra: { poolSilenceMs?: number; log?: (line: string) => void } = {}): PoolWorker {
    const worker = new PoolWorker({
      poolUrl, baseUrl: upstream.url, services, privateKey: Wallet.createRandom().privateKey, encryptionKey: generateWorkerEncryptionKey(), maxConcurrency,
      channelVerifier: async () => true, // no chain in these tests
      ...extra,
    });
    workers.push(worker);
    worker.start();
    return worker;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'colony-pool-lifecycle-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
  });

  afterEach(async () => {
    for (const worker of workers.splice(0)) worker.stop();
    await pool.stop();
    upstream.server.closeAllConnections();
    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('cancels a started response that goes silent and frees the worker\'s slot', async () => {
    const poolUrl = await setup((_body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`);
    }, { responseIdleTimeoutMs: 300 });
    startWorker(poolUrl, { [SERVICE]: 'local' });
    await waitFor(() => provider.services.includes(SERVICE));
    const certificate = (JSON.parse(new TextDecoder().decode((await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: '/_antseed/provider/colony-pool/assign', headers: {}, body: enc({ model: SERVICE }),
    })).body)) as { workers: Array<{ worker: string; key: string }> }).workers[0]!;
    const sealed = await sealRequest({ body: enc({ model: SERVICE, stream: true, messages: [{ role: 'user', content: 'hi' }] }), worker: certificate.worker, workerKey: certificate.key, buyer: binding });
    let started = false;
    const result = provider.handleRequestStream(
      { requestId: 'silent', method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body },
      { onResponseStart: () => { started = true; }, onResponseChunk: () => {} },
    );
    await expect(result).rejects.toThrow(/sent nothing for 300ms/);
    expect(started).toBe(true);
    expect(pool.capacity().current).toBe(0);
    // The pool cancelled it, so the worker let go of the model too.
    await waitFor(() => upstream.aborted === 1);
  });

  it('runs join checks one at a time within the worker\'s capacity', async () => {
    const poolUrl = await setup(async (_body, res) => {
      await sleep(150);
      answer(res);
    }, { verifyOnJoin: true });
    startWorker(poolUrl, { [SERVICE]: 'local', 'other-model': 'local' }, 1);
    await waitFor(() => provider.services.length === 2);
    expect(upstream.bodies).toHaveLength(2);
    expect(upstream.peak).toBe(1);
  });

  it('fails a join check whose answer is too large', async () => {
    const poolUrl = await setup((_body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'x'.repeat(2 * 1024 * 1024) } }] }));
    }, { verifyOnJoin: true });
    startWorker(poolUrl, { [SERVICE]: 'local' });
    await waitFor(() => upstream.bodies.length === 1);
    await sleep(500);
    expect(provider.services).toEqual([]);
  });

  async function assign(): Promise<{ worker: string; key: string }> {
    return (JSON.parse(new TextDecoder().decode((await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: '/_antseed/provider/colony-pool/assign', headers: {}, body: enc({ model: SERVICE }),
    })).body)) as { workers: Array<{ worker: string; key: string }> }).workers[0]!;
  }

  it('keeps two buyers\' requests apart when they use the same request ID', async () => {
    const poolUrl = await setup(async (body, res) => {
      await sleep(150);
      res.writeHead(200, { 'content-type': 'application/json' });
      const content = (body['messages'] as Array<{ content: string }>)[0]!.content;
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `echo ${content}` } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    });
    startWorker(poolUrl, { [SERVICE]: 'local' }, 2);
    await waitFor(() => provider.services.includes(SERVICE));
    const target = await assign();
    const send = async (content: string) => {
      const sealed = await sealRequest({ body: enc({ model: SERVICE, messages: [{ role: 'user', content }] }), worker: target.worker, workerKey: target.key, buyer: binding });
      // Each buyer connection numbers its own requests, so both say req-1.
      const response = await provider.handleRequest({ requestId: 'req-1', method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body });
      const answer = JSON.parse(new TextDecoder().decode(sealed.opener.openBody(response.body, 200))) as { choices: Array<{ message: { content: string } }> };
      return { status: response.statusCode, content: answer.choices[0]!.message.content };
    };
    const [a, b] = await Promise.all([send('first'), send('second')]);
    // Each buyer gets its own answer, sealed to its own key.
    expect(a).toEqual({ status: 200, content: 'echo first' });
    expect(b).toEqual({ status: 200, content: 'echo second' });
    expect(upstream.bodies).toHaveLength(2);
    expect(pool.capacity().current).toBe(0);
  });

  it('keeps pinging a worker while a slow buyer pauses its reads, so the worker stays through the stall', async () => {
    const poolUrl = await setup(async (_body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hel' } }] })}\n\n`);
      // Still generating when the worker would give up on a silent pool.
      await sleep(800);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`);
    }, { heartbeatIntervalMs: 100 });
    const lines: string[] = [];
    startWorker(poolUrl, { [SERVICE]: 'local' }, 1, { poolSilenceMs: 400, log: (line) => lines.push(line) });
    await waitFor(() => provider.services.includes(SERVICE));
    const certificate = (JSON.parse(new TextDecoder().decode((await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: '/_antseed/provider/colony-pool/assign', headers: {}, body: enc({ model: SERVICE }),
    })).body)) as { workers: Array<{ worker: string; key: string }> }).workers[0]!;
    const sealed = await sealRequest({ body: enc({ model: SERVICE, stream: true, messages: [{ role: 'user', content: 'hi' }] }), worker: certificate.worker, workerKey: certificate.key, buyer: binding });
    let chunks = 0;
    // The buyer's connection takes the first chunk, then stays behind for longer than the worker's silence limit.
    const response = await provider.handleRequestStream(
      { requestId: 'stalled', method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body },
      { onResponseStart: () => {}, onResponseChunk: (chunk) => { if (!chunk.done && chunks++ === 0) return sleep(1_200).then(() => {}); } },
    );
    expect(response.statusCode).toBe(200);
    expect(upstream.aborted).toBe(0);
    expect(lines.some((line) => line.includes('reconnecting'))).toBe(false);
  });

  it('disconnects a worker that stops answering pings without closing', async () => {
    const poolUrl = await setup((_body, res) => answer(res), { heartbeatIntervalMs: 100 });
    const worker = startWorker(poolUrl, { [SERVICE]: 'local' });
    await waitFor(() => provider.services.includes(SERVICE));
    // The worker's machine goes to sleep: its socket stays open but reads nothing, so pings go unanswered.
    const socket = (worker as unknown as { ws: { _socket: { pause(): void } } }).ws._socket;
    socket.pause();
    await waitFor(() => !provider.services.includes(SERVICE), 3_000);
  });
});

describe('closedChannelNote', () => {
  const now = 1_800_000_000_000;
  it('is null when nothing is short', () => {
    expect(closedChannelNote(CHANNEL, 10n, { credited: 10n, held: 5n, heldReleaseAt: 0n }, now)).toBeNull();
  });
  it('says nothing is left to pay it from when the channel holds nothing', () => {
    expect(closedChannelNote(CHANNEL, 10n, { credited: 4n, held: 0n }, now)).toMatch(/closed with 6 of the 10 .*holds nothing more on the channel/);
  });
  it('says the seller can pay from the hold until it is released, the release time only making it releasable', () => {
    const later = BigInt(now / 1000 + 86_400);
    expect(closedChannelNote(CHANNEL, 10n, { credited: 4n, held: 5n, heldReleaseAt: later }, now))
      .toMatch(/can still pay this worker until someone releases them .*which anyone may do from 2027-01-16T08:00:00\.000Z/);
    // Past the release time, nothing moved yet: the seller can still pay it.
    expect(closedChannelNote(CHANNEL, 10n, { credited: 4n, held: 5n, heldReleaseAt: BigInt(now / 1000) }, now))
      .toMatch(/can still pay this worker until someone releases them .*which anyone may do now/);
    // A channel that ended without the pool's close: no release started yet.
    expect(closedChannelNote(CHANNEL, 10n, { credited: 4n, held: 5n, heldReleaseAt: 0n }, now)).toMatch(/a first release call allows after a 7-day wait/);
  });
});
