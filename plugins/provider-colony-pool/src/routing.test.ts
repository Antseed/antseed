import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { ANTSEED_STREAMING_RESPONSE_HEADER, ProxyMux, type SerializedHttpRequest } from '@antseed/node';
import { decodeFrame } from '@antseed/protocol/framing';
import {
  WORKER_ASSIGN_PATH,
  WORKER_UNAVAILABLE_STATUS,
  generateWorkerEncryptionKey,
  sealRequest,
  workerKeyCertificateMessage,
  workerKeyHex,
} from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { encodeBody, parsePoolFrame, workerAuthMessage } from './protocol.js';
import { ColonyPoolProvider } from './provider.js';
import { BENCH_BASE_MS, BENCH_MAX_MS, benchMs, newRank, parseWorkerPriority, rankScores, recordOutcome } from './ranking.js';

import { TEST_TRUST, testEvidence, testSpark, challengingBuyer } from './proven.testing.js';
const SERVICE = 'qwen3-30b-a3b';
const SELLER = '0x00000000000000000000000000000000000000aa';
const CHANNEL = `0x${'cd'.repeat(32)}`;
/** Every buyer request is signed and bound to a channel: workers refuse one that is not. */
const BUYER = Wallet.createRandom();
const binding = { address: BUYER.address, channel: CHANNEL, signMessage: (m: Uint8Array) => BUYER.signMessage(m) };
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(20);
  }
}

describe('worker ranking', () => {
  it('benches for 30 s, doubling with each failure in a row up to 10 minutes', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(benchMs)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, BENCH_MAX_MS, BENCH_MAX_MS]);
    const rank = newRank();
    recordOutcome(rank, { ok: false, bench: true, at: 1_000 });
    expect(rank.benchedUntil).toBe(1_000 + BENCH_BASE_MS);
    // A request that was already running when it was benched fails too: the bench doesn't grow.
    recordOutcome(rank, { ok: false, bench: true, at: 2_000 });
    expect(rank.failures).toBe(1);
    // Failing again after the bench doubles it; a success clears it.
    recordOutcome(rank, { ok: false, bench: true, at: 40_000 });
    expect(rank.benchedUntil).toBe(40_000 + 2 * BENCH_BASE_MS);
    recordOutcome(rank, { ok: true, at: 200_000 });
    expect(rank).toMatchObject({ failures: 0, benchedUntil: 0 });
    recordOutcome(rank, { ok: false, bench: true, at: 300_000 });
    expect(rank.benchedUntil).toBe(300_000 + BENCH_BASE_MS);
  });

  it('counts a failure that is not the worker\'s fault against it without benching', () => {
    const rank = recordOutcome(newRank(), { ok: false, at: 1_000 });
    expect(rank.benchedUntil).toBe(0);
    expect(rank.reliability).toBeCloseTo(0.8);
  });

  it('prefers reliable and fast workers, spreads load, and treats a new worker as average', () => {
    const [reliable, flaky] = rankScores([
      { reliability: 1, tokensPerSecond: 100, priority: 1, load: 0 },
      { reliability: 0.5, tokensPerSecond: 100, priority: 1, load: 0 },
    ]);
    expect(reliable).toBeGreaterThan(flaky!);
    const [fast, slow] = rankScores([
      { reliability: 1, tokensPerSecond: 300, priority: 1, load: 0 },
      { reliability: 1, tokensPerSecond: 100, priority: 1, load: 0 },
    ]);
    expect(fast).toBeGreaterThan(slow!);
    const [idle, busy] = rankScores([
      { reliability: 1, tokensPerSecond: 100, priority: 1, load: 0 },
      { reliability: 1, tokensPerSecond: 100, priority: 1, load: 0.5 },
    ]);
    expect(idle).toBeGreaterThan(busy!);
    const scores = rankScores([
      { reliability: 0.9, tokensPerSecond: 200, priority: 1, load: 0 },
      { reliability: 0.5, tokensPerSecond: 100, priority: 1, load: 0 },
      { reliability: null, tokensPerSecond: 0, priority: 1, load: 0 },
    ]);
    // Average reliability (0.7) × average speed (0.75).
    expect(scores[2]).toBeCloseTo(0.7 * 0.75);
    const [preferred, plain] = rankScores([
      { reliability: 0.6, tokensPerSecond: 100, priority: 2, load: 0 },
      { reliability: 1, tokensPerSecond: 100, priority: 1, load: 0 },
    ]);
    expect(preferred).toBeGreaterThan(plain!);
  });

  it('parses operator priorities and rejects malformed ones', () => {
    const a = Wallet.createRandom().address;
    expect(parseWorkerPriority(`${a}=2, ${Wallet.createRandom().address}=0`).get(a.toLowerCase())).toBe(2);
    expect(parseWorkerPriority(undefined).size).toBe(0);
    expect(() => parseWorkerPriority('0x12=1')).toThrow(/address=weight/);
    expect(() => parseWorkerPriority(`${a}=-1`)).toThrow(/address=weight/);
  });

  it('refuses a blank weight instead of reading it as 0, which would stop routing to the worker', () => {
    const a = Wallet.createRandom().address;
    expect(() => parseWorkerPriority(`${a}=`)).toThrow(/address=weight/);
    expect(() => parseWorkerPriority(`${a}=  `)).toThrow(/address=weight/);
    expect(() => parseWorkerPriority(a)).toThrow(/address=weight/);
    expect(parseWorkerPriority(`${a}=0`).get(a.toLowerCase())).toBe(0);
  });
});

type Behavior =
  | 'answer' | 'hang' | 'accept-then-hang' | 'refuse' | 'accept-then-fail'
  | { acceptThenAnswerAfterMs: number }
  /** Takes the request and answers it in full with this HTTP status. */
  | { answerStatus: number }
  /** Answers in full (or as SSE, with `stream`) under these response headers. */
  | { answerHeaders: Record<string, string>; stream?: boolean }
  /** Streams `chunks` SSE events `gapMs` apart. */
  | { streamChunks: number; gapMs: number }
  /** Starts an SSE answer at once, and finishes it when `release` resolves. */
  | { streamUntil: Promise<void> };

/** A worker on the wire, scripted per request. */
class ScriptedWorker {
  readonly wallet = Wallet.createRandom();
  readonly key = generateWorkerEncryptionKey();
  readonly requests: string[] = [];
  /** Connections that reached `welcome`. */
  connections = 0;
  /** Close codes the pool closed this worker's connections with. */
  readonly closeCodes: number[] = [];
  /** The pool's delivery words and connection closes, in the order they arrived (`delivered:<id>`, `cancel:<id>`, `close:<code>`). */
  readonly events: string[] = [];
  private ws: WebSocket | null = null;
  /** Challenges the pool has sent it. */
  challenges = 0;
  /** Answers a challenge only once this resolves. */
  proofHeld: Promise<void> | null = null;

  /** `lifetimeS` is how long its key certificate lasts; like the real workers, it reconnects at once after a 4006 (renew). */
  constructor(private readonly poolUrl: string, public behavior: Behavior, private readonly slots = 4, public lifetimeS = 24 * 3600) {}

  get address(): string {
    return this.wallet.address.toLowerCase();
  }

  connect(): Promise<void> {
    const ws = new WebSocket(this.poolUrl);
    this.ws = ws;
    const keyHex = workerKeyHex(this.key.publicKey);
    return new Promise((resolve) => {
      ws.on('message', async (data) => {
        const frame = parsePoolFrame(data.toString());
        if (frame?.t === 'challenge') {
          const expires = Math.floor(Date.now() / 1000) + this.lifetimeS;
          ws.send(JSON.stringify({
            t: 'hello',
            address: this.wallet.address,
            signature: await this.wallet.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
            services: [SERVICE],
            maxConcurrency: this.slots,
            serveFree: true,
            encryption: { key: keyHex, expires, certificate: await this.wallet.signMessage(workerKeyCertificateMessage(frame.seller, keyHex, expires)) },
            proof: testSpark.claim,
          }));
        } else if (frame?.t === 'prove') {
          this.challenges++;
          await this.proofHeld;
          ws.send(JSON.stringify({ t: 'proof', id: frame.id, evidence: testEvidence(frame.challenge, this.key) }));
        } else if (frame?.t === 'welcome') {
          this.connections++;
          resolve();
        } else if (frame?.t === 'request') {
          this.requests.push(frame.id);
          void this.serve(frame.id);
        } else if (frame?.t === 'delivered' || frame?.t === 'cancel') {
          this.events.push(`${frame.t}:${frame.id}`);
        }
      });
      ws.on('close', (code) => {
        this.closeCodes.push(code);
        this.events.push(`close:${code}`);
        if (code === 4006 && this.ws === ws) void this.connect();
      });
    });
  }

  private async serve(id: string): Promise<void> {
    const send = (frame: unknown) => this.ws?.readyState === WebSocket.OPEN && this.ws.send(JSON.stringify(frame));
    const answer = () => {
      send({ t: 'response-start', id, status: 200, headers: { 'content-type': 'application/json' } });
      send({ t: 'response-chunk', id, data: encodeBody(enc({ answer: this.address })) });
      send({ t: 'response-end', id });
    };
    const behavior = this.behavior;
    if (behavior === 'hang') return;
    if (behavior === 'answer') return answer();
    // A refusal (bad channel, binding, capacity) comes before `accepted`; a model failure after it.
    if (behavior === 'refuse') return send({ t: 'response-error', id, message: 'Request channel does not belong to a buyer of this pool' });
    send({ t: 'accepted', id });
    if (typeof behavior === 'object' && 'streamChunks' in behavior) {
      send({ t: 'response-start', id, status: 200, headers: { 'content-type': 'text/event-stream' } });
      for (let i = 0; i < behavior.streamChunks; i++) {
        await sleep(behavior.gapMs);
        send({ t: 'response-chunk', id, data: encodeBody(new TextEncoder().encode(`data: {"seq":${i}}\n\n`)) });
      }
      send({ t: 'response-end', id });
      return;
    }
    if (typeof behavior === 'object' && 'streamUntil' in behavior) {
      send({ t: 'response-start', id, status: 200, headers: { 'content-type': 'text/event-stream' } });
      send({ t: 'response-chunk', id, data: encodeBody(new TextEncoder().encode('data: {"seq":0}\n\n')) });
      await behavior.streamUntil;
      send({ t: 'response-chunk', id, data: encodeBody(new TextEncoder().encode('data: {"seq":1}\n\n')) });
      send({ t: 'response-end', id });
      return;
    }
    if (behavior === 'accept-then-hang') return;
    if (behavior === 'accept-then-fail') return send({ t: 'response-error', id, message: 'Local model timed out' });
    if ('answerHeaders' in behavior) {
      send({ t: 'response-start', id, status: 200, headers: behavior.answerHeaders });
      send({ t: 'response-chunk', id, data: encodeBody(behavior.stream ? new TextEncoder().encode('data: {"seq":0}\n\n') : enc({ answer: this.address })) });
      send({ t: 'response-end', id });
      return;
    }
    if ('answerStatus' in behavior) {
      send({ t: 'response-start', id, status: behavior.answerStatus, headers: { 'content-type': 'application/json' } });
      send({ t: 'response-chunk', id, data: encodeBody(enc({ error: { message: `status ${behavior.answerStatus}` } })) });
      send({ t: 'response-end', id });
      return;
    }
    await sleep(behavior.acceptThenAnswerAfterMs);
    answer();
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      const ws = this.ws;
      this.ws = null;
      if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close();
    });
  }
}

describe('routing, failover and ranking in the pool', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let poolUrl: string;
  const workers: ScriptedWorker[] = [];

  async function setup(opts: { firstByteTimeoutMs?: number; acceptTimeoutMs?: number; workerPriority?: Map<string, number>; busyWaitMs?: number; maxWaiting?: number; maxConcurrency?: number; heartbeatIntervalMs?: number } = {}): Promise<void> {
    pool = new ColonyPool({
      ...TEST_TRUST,
      poolId: 'test-pool', seller: SELLER, catalog: [SERVICE], prices: { [SERVICE]: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } }, workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1',
      verifyOnJoin: false,
      firstByteTimeoutMs: opts.firstByteTimeoutMs ?? 300,
      ...(opts.acceptTimeoutMs ? { acceptTimeoutMs: opts.acceptTimeoutMs } : {}),
      ...(opts.busyWaitMs !== undefined ? { busyWaitMs: opts.busyWaitMs } : {}),
      ...(opts.maxWaiting !== undefined ? { maxWaiting: opts.maxWaiting } : {}),
      ...(opts.workerPriority ? { workerPriority: opts.workerPriority } : {}),
      ...(opts.maxConcurrency !== undefined ? { maxConcurrency: opts.maxConcurrency } : {}),
      ...(opts.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: opts.heartbeatIntervalMs } : {}),
    });
    provider = new ColonyPoolProvider({ pool, ledger, pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } }, workerShareBps: 9000, maxConcurrency: opts.maxConcurrency ?? 64 });
    poolUrl = `ws://127.0.0.1:${await pool.start()}`;
  }

  async function connect(behavior: Behavior, wallet?: Wallet, slots?: number, lifetimeS?: number): Promise<ScriptedWorker> {
    const worker = new ScriptedWorker(poolUrl, behavior, slots, lifetimeS);
    if (wallet) Object.defineProperty(worker, 'wallet', { value: wallet });
    workers.push(worker);
    await worker.connect();
    return worker;
  }

  async function assign(): Promise<{ worker: string; key: string; status: number }> {
    const response = await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
    });
    return response.statusCode === 200 ? { ...(JSON.parse(dec(response.body)) as { workers: Array<{ worker: string; key: string }> }).workers[0]!, status: 200 } : { worker: '', key: '', status: response.statusCode };
  }

  /** A request sealed to `worker`, as a buyer would send it. */
  async function requestFor(worker: ScriptedWorker, requestId = 'req-1'): Promise<SerializedHttpRequest> {
    const sealed = await sealRequest({ body: enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] }), worker: worker.address, workerKey: workerKeyHex(worker.key.publicKey), buyer: binding });
    return { requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body };
  }

  /** One request sealed for several workers, in the order given. */
  async function requestForAll(recipients: ScriptedWorker[], requestId = 'req-1'): Promise<SerializedHttpRequest> {
    const sealed = await sealRequest({
      body: enc({ model: SERVICE, messages: [{ role: 'user', content: 'hi' }] }),
      recipients: recipients.map((w) => ({ worker: w.address, key: workerKeyHex(w.key.publicKey) })),
      buyer: binding,
    });
    return { requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body };
  }

  const summary = (worker: ScriptedWorker) => pool.workerSummaries().find((w) => w.address === worker.address)!;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'colony-pool-routing-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
  });

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.close();
    await pool.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers worker_unavailable when a worker never answers, benches it, and assigns the next buyer elsewhere', async () => {
    await setup();
    const hung = await connect('hang');
    const healthy = await connect('answer');
    const response = await provider.handleRequest(await requestFor(hung));
    // Nothing reached the buyer, so it takes another worker instead of failing.
    expect(response.statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect(JSON.parse(dec(response.body)).error.code).toBe('worker_unavailable');
    expect(summary(hung).benchedUntil).toBeGreaterThan(Date.now());
    for (let i = 0; i < 4; i++) expect((await assign()).worker.toLowerCase()).toBe(healthy.address);
    // A buyer still holding the benched worker's assignment is turned away before it waits again.
    const again = await provider.handleRequest(await requestFor(hung, 'req-2'));
    expect(again.statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect(dec(again.body)).toMatch(/benched/);
    expect(hung.requests).toHaveLength(1);
    expect((await provider.handleRequest(await requestFor(healthy))).statusCode).toBe(200);
    expect(summary(healthy).reliability).toBe(1);
  });

  it('relays only a worker\'s content type, so its headers never change how an answer is framed', async () => {
    await setup();
    // A buffered answer claiming to be a stream start, with transport headers of its own.
    const spoofed = { 'Content-Type': 'application/json', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1', 'content-length': '3', 'transfer-encoding': 'chunked', 'x-antseed-provider': 'other' };
    const buffered = await connect({ answerHeaders: spoofed });
    const response = await provider.handleRequest(await requestFor(buffered));
    expect(response.statusCode).toBe(200);
    expect(response.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(dec(response.body))).toEqual({ answer: buffered.address });
    // A streamed answer carries the marker because the provider streams it, not because the worker said so.
    buffered.behavior = { answerHeaders: { ...spoofed, 'Content-Type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '0' }, stream: true };
    let started: Record<string, string> = {};
    await provider.handleRequestStream(await requestFor(buffered, 'req-2'), { onResponseStart: (start) => { started = start.headers; }, onResponseChunk: () => {} });
    expect(started).toEqual({ 'content-type': 'text/event-stream', [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' });
  });

  it('gives a worker a short deadline to pick a request up, and the full one to answer', async () => {
    await setup({ firstByteTimeoutMs: 2_000, acceptTimeoutMs: 200 });
    const silent = await connect('hang');
    const started = Date.now();
    expect((await provider.handleRequest(await requestFor(silent))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect(Date.now() - started).toBeLessThan(1_500);
    // Accepted, then a slow (non-streamed) answer within the first-byte deadline: fine.
    const slow = await connect({ acceptThenAnswerAfterMs: 600 });
    expect((await provider.handleRequest(await requestFor(slow))).statusCode).toBe(200);
    expect(summary(slow).benchedUntil).toBeNull();
  });

  it('benches a worker that accepts a request and then never answers it', async () => {
    await setup({ firstByteTimeoutMs: 300, acceptTimeoutMs: 100 });
    const stuck = await connect('accept-then-hang');
    expect((await provider.handleRequest(await requestFor(stuck))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect(summary(stuck).benchedUntil).toBeGreaterThan(Date.now());
  });

  it('counts a worker\'s own failure against it, but never a refusal the buyer caused', async () => {
    await setup();
    const refusing = await connect('refuse');
    for (let i = 0; i < 5; i++) {
      expect((await provider.handleRequest(await requestFor(refusing, `bad-${i}`))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    }
    // Five requests it refused before taking them: its rank and history are untouched.
    expect(summary(refusing)).toMatchObject({ reliability: null, benchedUntil: null });
    expect(ledger.loadRank(refusing.address)?.reliability ?? null).toBeNull();

    const failing = await connect('accept-then-fail');
    expect((await provider.handleRequest(await requestFor(failing))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    // It took the request and its model failed: that is its fault, so it drops and is benched.
    expect(summary(failing).reliability).toBeLessThan(1);
    expect(summary(failing).benchedUntil).toBeGreaterThan(Date.now());
    expect(ledger.loadRank(failing.address)?.reliability).toBeLessThan(1);
    const history = new (await import('better-sqlite3')).default(join(dir, 'ledger.db'), { readonly: true });
    try {
      expect(history.prepare('SELECT worker, ok, reason FROM dispatches').all()).toEqual([{ worker: failing.address, ok: 0, reason: 'worker-error' }]);
    } finally {
      history.close();
    }
  });

  it('counts a completed 500 or 429 answer as the worker\'s failure, and a 400 as no one\'s', async () => {
    await setup();
    for (const status of [500, 429]) {
      const worker = await connect({ answerStatus: status });
      expect((await provider.handleRequest(await requestFor(worker, `s-${status}`))).statusCode).toBe(status);
      expect(summary(worker).reliability).toBeLessThan(1);
      expect(summary(worker).benchedUntil).toBeGreaterThan(Date.now());
      await worker.close();
    }
    const strict = await connect({ answerStatus: 400 });
    expect((await provider.handleRequest(await requestFor(strict, 's-400'))).statusCode).toBe(400);
    expect(summary(strict)).toMatchObject({ reliability: null, benchedUntil: null });
    const history = new (await import('better-sqlite3')).default(join(dir, 'ledger.db'), { readonly: true });
    try {
      expect(history.prepare('SELECT ok, reason FROM dispatches').all()).toEqual([{ ok: 0, reason: 'http-500' }, { ok: 0, reason: 'http-429' }]);
    } finally {
      history.close();
    }
  });

  it('queues requests for a busy one-slot worker instead of refusing them, and still assigns it', async () => {
    await setup({ firstByteTimeoutMs: 2_000 });
    const mac = await connect({ acceptThenAnswerAfterMs: 100 }, undefined, 1);
    const requests = await Promise.all([1, 2, 3, 4].map((i) => requestFor(mac, `q${i}`)));
    const running = Promise.all(requests.map((r) => provider.handleRequest(r)));
    await waitFor(() => pool.capacity().current === 1);
    expect((await assign()).worker.toLowerCase()).toBe(mac.address);
    expect((await running).map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    expect(mac.requests).toHaveLength(4);
    expect(summary(mac)).toMatchObject({ reliability: 1, benchedUntil: null });
  });

  it('answers 503 worker_busy, never worker_unavailable, when the wait runs out or too many wait', async () => {
    await setup({ firstByteTimeoutMs: 2_000, busyWaitMs: 150, maxWaiting: 1 });
    const mac = await connect({ acceptThenAnswerAfterMs: 600 }, undefined, 1);
    const requests = await Promise.all([1, 2, 3].map((i) => requestFor(mac, `b${i}`)));
    const [served, waited, refused] = await Promise.all(requests.map((r) => provider.handleRequest(r)));
    expect(served!.statusCode).toBe(200);
    for (const busy of [waited!, refused!]) {
      expect(busy.statusCode).toBe(503);
      expect(busy.headers['retry-after']).toBe('2');
      expect(JSON.parse(dec(busy.body)).error.code).toBe('worker_busy');
    }
    expect(mac.requests).toHaveLength(1);
    expect(summary(mac)).toMatchObject({ reliability: 1, benchedUntil: null });
  });

  it('tells a waiting request its worker left, and drops one whose buyer left', async () => {
    await setup({ firstByteTimeoutMs: 2_000 });
    const mac = await connect({ acceptThenAnswerAfterMs: 300 }, undefined, 1);
    const first = provider.handleRequest(await requestFor(mac, 'w1'));
    const gone = new AbortController();
    const aborted = provider.handleRequestStream(await requestFor(mac, 'w2'), { onResponseStart: () => {}, onResponseChunk: () => {}, signal: gone.signal });
    gone.abort();
    await aborted;
    expect((await first).statusCode).toBe(200);
    expect(mac.requests).toHaveLength(1);
    mac.behavior = 'accept-then-hang';
    const hung = provider.handleRequest(await requestFor(mac, 'w3'));
    const waiting = provider.handleRequest(await requestFor(mac, 'w4'));
    await waitFor(() => mac.requests.length === 2);
    await mac.close();
    expect((await hung).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect((await waiting).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
  });

  it('runs no more buyer requests at once than the pool-wide cap, however many workers are free', async () => {
    await setup({ firstByteTimeoutMs: 2_000, busyWaitMs: 2_000, maxConcurrency: 1 });
    const a = await connect({ acceptThenAnswerAfterMs: 300 });
    const b = await connect({ acceptThenAnswerAfterMs: 300 });
    const first = provider.handleRequest(await requestFor(a, 'cap-1'));
    const second = provider.handleRequest(await requestFor(b, 'cap-2'));
    await waitFor(() => a.requests.length === 1);
    await sleep(150);
    // b is idle, but the pool is at its cap: the second request waits for the first.
    expect(b.requests).toHaveLength(0);
    expect(pool.capacity().current).toBe(1);
    expect((await first).statusCode).toBe(200);
    expect((await second).statusCode).toBe(200);
    expect(b.requests).toHaveLength(1);
    expect(pool.capacity().current).toBe(0);
  });

  it('records a heartbeat for its open connections while workers are connected', async () => {
    const heartbeat = vi.spyOn(ledger, 'heartbeat');
    await setup({ heartbeatIntervalMs: 50 });
    await sleep(120);
    // No worker: nothing to keep open.
    expect(heartbeat).not.toHaveBeenCalled();
    await connect('answer');
    await waitFor(() => heartbeat.mock.calls.length > 0);
  });

  it('frees a running request\'s slot and tells its worker to stop when the buyer leaves', async () => {
    await setup({ firstByteTimeoutMs: 2_000 });
    const mac = await connect('accept-then-hang', undefined, 1);
    const gone = new AbortController();
    const running = provider.handleRequestStream(await requestFor(mac, 'r1'), { onResponseStart: () => {}, onResponseChunk: () => {}, signal: gone.signal });
    await waitFor(() => mac.requests.length === 1);
    gone.abort();
    await running;
    await waitFor(() => mac.events.includes(`cancel:${mac.requests[0]}`));
    expect(pool.capacity().current).toBe(0);
    // The buyer left: not the worker's failure.
    expect(summary(mac)).toMatchObject({ reliability: null, benchedUntil: null });
  });

  it('frees a slot for the next request and tells the worker to stop when the buyer cancels over the seller connection', async () => {
    await setup({ firstByteTimeoutMs: 2_000, busyWaitMs: 5_000 });
    const mac = await connect('accept-then-hang', undefined, 1);
    // A buyer's and a seller's mux over one connection; the seller hands the pool each request's own signal.
    const sellerMux: ProxyMux = new ProxyMux({ send: (data: Uint8Array) => void buyerMux.handleFrame(decodeFrame(data)!.message) } as never);
    const buyerMux: ProxyMux = new ProxyMux({ send: (data: Uint8Array) => void sellerMux.handleFrame(decodeFrame(data)!.message) } as never);
    sellerMux.onProxyRequest(async (req) => {
      await provider.handleRequestStream(req, { onResponseStart: () => {}, onResponseChunk: () => {}, signal: sellerMux.requestSignal(req.requestId) });
    });
    buyerMux.sendProxyRequest(await requestFor(mac, 'c1'), () => {}, () => {}, { cancelRemotely: true });
    await waitFor(() => mac.requests.length === 1);
    buyerMux.sendProxyRequest(await requestFor(mac, 'c2'), () => {}, () => {}, { cancelRemotely: true });
    await sleep(100);
    // The one slot is taken: the second request waits.
    expect(mac.requests).toHaveLength(1);
    buyerMux.cancelProxyRequest('c1');
    await waitFor(() => mac.events.includes(`cancel:${mac.requests[0]}`));
    await waitFor(() => mac.requests.length === 2);
    // The buyer left: not the worker's failure.
    expect(summary(mac)).toMatchObject({ reliability: null, benchedUntil: null });
    buyerMux.cancelProxyRequest('c2');
    await waitFor(() => mac.events.includes(`cancel:${mac.requests[1]}`));
    expect(pool.capacity().current).toBe(0);
  });

  it('keeps the decode speed it routes by in the ledger, across reconnects', async () => {
    await setup();
    const wallet = Wallet.createRandom();
    const fast = await connect('answer', wallet);
    pool.recordThroughput(fast.address, 100, 1_000);
    pool.recordThroughput(fast.address, 50, 1_000);
    // Too short to say anything: a few tokens, or an answer that arrived in one burst.
    pool.recordThroughput(fast.address, 3, 1);
    pool.recordThroughput(fast.address, 400, 5);
    // The same smoothing the pool routes by: 100 × 0.8 + 50 × 0.2.
    expect(summary(fast).tokensPerSecond).toBeCloseTo(90);
    expect(ledger.loadRank(fast.address)?.tokensPerSecond).toBeCloseTo(90);
    await fast.close();
    await waitFor(() => pool.workerSummaries().length === 0);
    const back = await connect('answer', wallet);
    expect(summary(back).tokensPerSecond).toBeCloseTo(90);
  });

  it('measures decode speed only on streamed answers, so a buffered one cannot read as instant', async () => {
    await setup({ firstByteTimeoutMs: 5_000 });
    // Generates for 400 ms, then sends the whole answer in one burst (as both workers do without `stream`).
    const buffered = await connect({ acceptThenAnswerAfterMs: 400 });
    // Streams the same 100 tokens over about 200 ms: 500 tok/s.
    const streaming = await connect({ streamChunks: 4, gapMs: 50 });
    const charge = async (worker: ScriptedWorker) => {
      const request = await requestFor(worker);
      expect((await provider.handleRequest(request)).statusCode).toBe(200);
      provider.onRequestCharged({ requestId: 'req-1', request, service: SERVICE, costUsdc: 1000n, inputTokens: 10, outputTokens: 100, freshInputTokens: 10, cachedInputTokens: 0 });
      provider.onResponseDelivered(request, true);
    };
    await charge(buffered);
    await charge(streaming);
    // Before, the buffered answer's ~1 ms delivery read as ~100,000 tok/s and won every assignment.
    expect(summary(buffered).tokensPerSecond).toBe(0);
    expect(summary(streaming).tokensPerSecond).toBeGreaterThan(100);
    expect(summary(streaming).tokensPerSecond).toBeLessThan(1_000);
    expect(ledger.loadRank(buffered.address)?.tokensPerSecond ?? 0).toBe(0);
  });

  it('never routes to a worker the operator weights 0, and favors one weighted higher', async () => {
    const excluded = Wallet.createRandom();
    const favored = Wallet.createRandom();
    await setup({ workerPriority: new Map([[excluded.address.toLowerCase(), 0], [favored.address.toLowerCase(), 3]]) });
    const off = await connect('answer', excluded);
    await sleep(50);
    // Its service isn't offered while only the excluded worker serves it.
    expect(provider.services).toEqual([]);
    expect((await assign()).status).toBe(503);
    expect((await provider.handleRequest(await requestFor(off))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    const plain = await connect('answer');
    const preferred = await connect('answer', favored);
    await waitFor(() => provider.services.includes(SERVICE));
    const first = await assign();
    expect(first.worker.toLowerCase()).toBe(preferred.address);
    expect([off.address]).not.toContain(first.worker.toLowerCase());
    expect(summary(off).priority).toBe(0);
    expect(summary(plain).priority).toBe(1);
  });

  it('keeps a worker\'s rank across reconnects and pool restarts', async () => {
    await setup();
    const wallet = Wallet.createRandom();
    const flaky = await connect('hang', wallet);
    expect((await provider.handleRequest(await requestFor(flaky))).statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    const benchedUntil = summary(flaky).benchedUntil!;
    expect(benchedUntil).toBeGreaterThan(Date.now());
    await flaky.close();
    await waitFor(() => pool.workerSummaries().length === 0);
    const back = await connect('answer', wallet);
    expect(summary(back).benchedUntil).toBe(benchedUntil);
    expect(summary(back).reliability).toBeLessThan(1);
    await back.close();
    await pool.stop();

    await setup();
    const restarted = await connect('answer', wallet);
    expect(summary(restarted).benchedUntil).toBe(benchedUntil);
    expect((await assign()).status).toBe(503);
  });

  it('credits each buyer\'s request when buyers reuse a request ID, on one worker or two', async () => {
    await setup();
    const a = await connect('answer');
    const b = await connect('answer');
    const requests = [await requestFor(a, 'req-1'), await requestFor(a, 'req-1'), await requestFor(b, 'req-1')];
    const responses = await Promise.all(requests.map((request) => provider.handleRequest(request)));
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    for (const request of requests) {
      provider.onRequestCharged({ requestId: 'req-1', request, service: SERVICE, costUsdc: 1000n, inputTokens: 10, outputTokens: 5, freshInputTokens: 10, cachedInputTokens: 0 });
      provider.onResponseDelivered(request, true);
    }
    // 1000 − 4% (the default protocol fee) = 960, then 90% = 864 per request.
    expect(ledger.stats(a.address)).toMatchObject({ requestsTotal: 2, earnedTotal: String(2 * 864) });
    expect(ledger.stats(b.address)).toMatchObject({ requestsTotal: 1, earnedTotal: '864' });
    // Charging the same request again credits nothing more.
    provider.onRequestCharged({ requestId: 'req-1', request: requests[0]!, service: SERVICE, costUsdc: 1000n, inputTokens: 10, outputTokens: 5, freshInputTokens: 10, cachedInputTokens: 0 });
    expect(ledger.stats(a.address).requestsTotal).toBe(2);
  });

  it('records a worker\'s earning only once its answer is both charged and delivered, in either order', async () => {
    await setup();
    const worker = await connect('answer');
    const charge = (request: SerializedHttpRequest) => provider.onRequestCharged({
      requestId: request.requestId, request, service: SERVICE, costUsdc: 1000n, inputTokens: 10, outputTokens: 5, freshInputTokens: 10, cachedInputTokens: 0,
    });
    const served = async (id: string) => {
      const request = await requestFor(worker, id);
      expect((await provider.handleRequest(request)).statusCode).toBe(200);
      return request;
    };

    // Charged first, then delivered.
    const first = await served('req-a');
    charge(first);
    expect(ledger.stats(worker.address).requestsTotal).toBe(0);
    provider.onResponseDelivered(first, true);
    // 1000 − 4% (the default protocol fee) = 960, then 90% = 864.
    expect(ledger.stats(worker.address)).toMatchObject({ requestsTotal: 1, earnedTotal: '864' });

    // Delivered first, then charged.
    const second = await served('req-b');
    provider.onResponseDelivered(second, true);
    expect(ledger.stats(worker.address).requestsTotal).toBe(1);
    charge(second);
    expect(ledger.stats(worker.address)).toMatchObject({ requestsTotal: 2, earnedTotal: String(2 * 864) });

    // The end never reached the buyer: no earning, whether the charge comes before or after.
    const cutBefore = await served('req-c');
    charge(cutBefore);
    provider.onResponseDelivered(cutBefore, false);
    const cutAfter = await served('req-d');
    provider.onResponseDelivered(cutAfter, false);
    charge(cutAfter);
    expect(ledger.stats(worker.address)).toMatchObject({ requestsTotal: 2, earnedTotal: String(2 * 864) });
  });

  it('assigns the top-ranked workers a buyer asks for, best first', async () => {
    const favored = Wallet.createRandom();
    await setup({ workerPriority: new Map([[favored.address.toLowerCase(), 3]]) });
    const a = await connect('answer');
    const b = await connect('answer', favored);
    const c = await connect('answer');
    const response = await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE, recipients: 2 })),
    });
    const { workers: assigned } = JSON.parse(dec(response.body)) as { workers: Array<{ worker: string }> };
    expect(assigned).toHaveLength(2);
    expect(assigned[0]!.worker.toLowerCase()).toBe(b.address);
    expect([a.address, c.address]).toContain(assigned[1]!.worker.toLowerCase());
    // Never more than three, and never the same worker twice.
    const many = await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE, recipients: 9 })),
    });
    const all = (JSON.parse(dec(many.body)) as { workers: Array<{ worker: string }> }).workers.map((w) => w.worker.toLowerCase());
    expect(new Set(all).size).toBe(3);
  });

  it('leaves out workers outside the buyer\'s policy before cutting the ranked list', async () => {
    const favored = [Wallet.createRandom(), Wallet.createRandom(), Wallet.createRandom()];
    await setup({ workerPriority: new Map(favored.map((w) => [w.address.toLowerCase(), 3])) });
    for (const wallet of favored) await connect('answer', wallet);
    // Ranked fourth: outside any three-worker shortlist, but the only one this buyer allows.
    const eligible = await connect('answer');
    const ask = (body: object) => provider.handleControlRequest({ requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer(body)) });
    const unfiltered = JSON.parse(dec((await ask({ model: SERVICE, recipients: 3 })).body)) as { workers: Array<{ worker: string }> };
    expect(unfiltered.workers.map((w) => w.worker.toLowerCase())).not.toContain(eligible.address);
    const response = await ask({ model: SERVICE, recipients: 3, policy: { workers: [eligible.wallet.address] } });
    expect(response.statusCode).toBe(200);
    expect((JSON.parse(dec(response.body)) as { workers: Array<{ worker: string }> }).workers.map((w) => w.worker.toLowerCase())).toEqual([eligible.address]);
    expect((await ask({ model: SERVICE, recipients: 3, policy: { workers: ['not-an-address'] } })).statusCode).toBe(400);
  });

  it('fails over to the next recipient without the buyer, and never to a worker outside the set', async () => {
    await setup({ firstByteTimeoutMs: 2_000, acceptTimeoutMs: 150 });
    const hung = await connect('hang');
    const healthy = await connect('answer');
    const outsider = await connect('answer');
    // The hung worker ranks first (equal scores keep the buyer's order), so the pool tries it first.
    const response = await provider.handleRequest(await requestForAll([hung, healthy]));
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(dec(response.body))).toEqual({ answer: healthy.address });
    expect(hung.requests).toHaveLength(1);
    expect(healthy.requests).toHaveLength(1);
    expect(outsider.requests).toHaveLength(0);
    expect(summary(hung).benchedUntil).toBeGreaterThan(Date.now());
    // Now benched, the hung worker is skipped outright: the request goes straight to the healthy one.
    expect((await provider.handleRequest(await requestForAll([hung, healthy], 'req-2'))).statusCode).toBe(200);
    expect(hung.requests).toHaveLength(1);
    expect(healthy.requests).toHaveLength(2);
  });

  it('tries recipients in rank order, not the order the buyer sent', async () => {
    const favored = Wallet.createRandom();
    await setup({ workerPriority: new Map([[favored.address.toLowerCase(), 3]]) });
    const plain = await connect('answer');
    const preferred = await connect('answer', favored);
    const response = await provider.handleRequest(await requestForAll([plain, preferred]));
    expect(JSON.parse(dec(response.body))).toEqual({ answer: preferred.address });
    expect(plain.requests).toHaveLength(0);
  });

  it('answers worker_unavailable once every recipient fails, leaving other workers alone', async () => {
    await setup({ firstByteTimeoutMs: 2_000, acceptTimeoutMs: 100 });
    const first = await connect('hang');
    const second = await connect('accept-then-hang');
    const outsider = await connect('answer');
    const response = await provider.handleRequest(await requestForAll([first, second]));
    expect(response.statusCode).toBe(WORKER_UNAVAILABLE_STATUS);
    expect(JSON.parse(dec(response.body)).error.code).toBe('worker_unavailable');
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(outsider.requests).toHaveLength(0);
    // Each failed attempt counts against its own worker's rank.
    expect(summary(first).reliability).toBeLessThan(1);
    expect(summary(second).reliability).toBeLessThan(1);
    expect(summary(outsider).reliability ?? 1).toBe(1);
    expect(summary(outsider).benchedUntil).toBeNull();
  });

  it('serves one buyer\'s concurrent requests on every free recipient, not only the first', async () => {
    // A wait would turn into 503 worker_busy almost at once.
    await setup({ firstByteTimeoutMs: 2_000, busyWaitMs: 50 });
    const a = await connect({ acceptThenAnswerAfterMs: 300 }, undefined, 1);
    const b = await connect({ acceptThenAnswerAfterMs: 300 }, undefined, 1);
    const requests = await Promise.all(['c1', 'c2'].map((id) => requestForAll([a, b], id)));
    const responses = await Promise.all(requests.map((request) => provider.handleRequest(request)));
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(a.requests).toHaveLength(1);
    expect(b.requests).toHaveLength(1);
  });

  it('hands a one-worker request back unsent when its worker is busy and another is free, if the buyer can take it back', async () => {
    await setup({ firstByteTimeoutMs: 5_000, busyWaitMs: 2_000 });
    const busy = await connect({ acceptThenAnswerAfterMs: 400 }, undefined, 1);
    const free = await connect('answer', undefined, 1);
    // Fill the busy worker's only slot.
    const running = provider.handleRequest(await requestFor(busy, 'running'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const canReassign = { ...(await requestFor(busy, 'handed-back')), headers: { 'x-antseed-colony-reassign': '1' } };
    const started = Date.now();
    const handedBack = await provider.handleRequest(canReassign);
    expect(handedBack.statusCode).toBe(421);
    expect(JSON.parse(dec(handedBack.body)).error.code).toBe('worker_reassign');
    expect(Date.now() - started, 'answered at once, not after the busy wait').toBeLessThan(500);
    // Neither worker received it.
    expect(busy.requests).toHaveLength(1);
    expect(free.requests).toHaveLength(0);

    // A buyer that can't take it back still waits for the slot, as before.
    const waits = await provider.handleRequest(await requestFor(busy, 'waits'));
    expect(waits.statusCode).toBe(200);
    expect(busy.requests).toHaveLength(2);
    expect((await running).statusCode).toBe(200);
  });

  it('answers 413 for a request too large for one worker frame, before any worker sees it, and blames no one', async () => {
    await setup();
    const worker = await connect('answer');
    const prompt = 'x'.repeat(13 * 1024 * 1024);
    const sealed = await sealRequest({ body: enc({ model: SERVICE, messages: [{ role: 'user', content: prompt }] }), worker: worker.address, workerKey: workerKeyHex(worker.key.publicKey), buyer: binding });

    const response = await provider.handleRequest({ requestId: 'huge', method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body });

    expect(response.statusCode).toBe(413);
    expect(JSON.parse(dec(response.body)).error.code).toBe('request_too_large');
    expect(worker.requests).toHaveLength(0);
    expect(summary(worker)).toMatchObject({ reliability: null, benchedUntil: null });
    // The worker is still connected and serves the next request.
    expect((await provider.handleRequest(await requestFor(worker, 'next'))).statusCode).toBe(200);
  });

  it('assigns the next buyer other workers first, so buyers holding several workers still spread out', async () => {
    await setup();
    const all = [await connect('answer'), await connect('answer'), await connect('answer'), await connect('answer')];
    const assignTop = async (): Promise<string[]> => {
      const response = await provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE, recipients: 3 })),
      });
      return (JSON.parse(dec(response.body)) as { workers: Array<{ worker: string }> }).workers.map((w) => w.worker.toLowerCase());
    };
    const first = await assignTop();
    const second = await assignTop();
    expect(first).toHaveLength(3);
    // The one worker the first buyer did not get is the second buyer's first.
    const left = all.map((w) => w.address).find((address) => !first.includes(address));
    expect(second[0]).toBe(left);
  });

  it('tells the worker whether an answer reached the buyer only once the seller says so, and that it did not when the seller never does', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    try {
      await setup();
      const worker = await connect('answer');
      const taken = await requestFor(worker, 'taken');
      const dropped = await requestFor(worker, 'dropped');
      const silent = await requestFor(worker, 'silent');
      for (const request of [taken, dropped, silent]) expect((await provider.handleRequest(request)).statusCode).toBe(200);
      await sleep(100);
      // The buyer's connection took each answer from the pool, but nothing is owed before the seller sends its end on.
      expect(worker.events).toEqual([]);
      provider.onResponseDelivered(taken, true);
      provider.onResponseDelivered(dropped, false);
      const [takenId, droppedId, silentId] = worker.requests;
      await waitFor(() => worker.events.length === 2);
      expect(worker.events).toEqual([`delivered:${takenId}`, `cancel:${droppedId}`]);
      // The seller never said: after two minutes the worker hears it did not reach the buyer.
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await waitFor(() => worker.events.length === 3);
      expect(worker.events[2]).toBe(`cancel:${silentId}`);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('key certificate renewal', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const renewIn = (worker: ScriptedWorker, seconds: number) => {
      // The pool starts renewing an hour before expiry.
      worker.lifetimeS = 3600 + seconds;
    };

    it('finishes a running stream before reconnecting the worker, sends new requests elsewhere, and counts nothing against it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
      await setup({ firstByteTimeoutMs: 5_000 });
      let release!: () => void;
      const streamUntil = new Promise<void>((resolve) => { release = resolve; });
      const renewing = new ScriptedWorker(poolUrl, { streamUntil }, 4, 3600 + 40);
      workers.push(renewing);
      await renewing.connect();
      // Its next connections get a long-lived certificate.
      renewIn(renewing, 24 * 3600);
      const other = await connect('answer');

      const chunks: string[] = [];
      const long = await requestFor(renewing, 'long');
      const streaming = provider.handleRequestStream(long, {
        onResponseStart: () => {},
        onResponseChunk: (chunk) => { chunks.push(dec(chunk.data)); },
      });
      await waitFor(() => chunks.length === 1);

      // The renewal comes due mid-stream: the worker keeps its connection and its stream.
      await vi.advanceTimersByTimeAsync(41_000);
      expect(renewing.connections).toBe(1);
      expect(renewing.closeCodes).toEqual([]);

      // A new request it shares with another worker goes to that one.
      renewing.behavior = 'answer';
      const shared = await provider.handleRequest(await requestForAll([renewing, other], 'shared'));
      expect(JSON.parse(dec(shared.body))).toEqual({ answer: other.address });
      // One only it can read waits for it to come back.
      const waiting = provider.handleRequest(await requestFor(renewing, 'waiting'));
      await sleep(50);
      expect(renewing.requests).toEqual([expect.any(String)]);

      release();
      const response = await streaming;
      expect(response.statusCode).toBe(200);
      expect(dec(response.body)).toContain('"seq":1');
      // The connection stays open until the seller says whether the answer's end reached the buyer.
      await sleep(100);
      expect(renewing.closeCodes).toEqual([]);
      provider.onResponseDelivered(long, true);
      // Then the pool tells the worker the answer is owed, before it reconnects it,
      // and the waiting request goes to the new connection under the same key.
      const answered = await waiting;
      expect(answered.statusCode).toBe(200);
      expect(JSON.parse(dec(answered.body))).toEqual({ answer: renewing.address });
      expect(renewing.closeCodes).toEqual([4006]);
      expect(renewing.events.slice(0, 2)).toEqual([`delivered:${renewing.requests[0]}`, 'close:4006']);
      expect(renewing.connections).toBe(2);
      expect(summary(renewing)).toMatchObject({ reliability: 1, benchedUntil: null });
      const history = new (await import('better-sqlite3')).default(join(dir, 'ledger.db'), { readonly: true });
      try {
        expect(history.prepare('SELECT ok, reason FROM dispatches WHERE worker = ?').all(renewing.address)).toEqual([{ ok: 1, reason: null }, { ok: 1, reason: null }]);
      } finally {
        history.close();
      }
    });

    it('keeps a request waiting for a renewing worker whose proof outlasts the time it was given to reconnect', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
      await setup({ firstByteTimeoutMs: 5_000, busyWaitMs: 120_000 });
      const renewing = new ScriptedWorker(poolUrl, 'answer', 4, 3600 + 40);
      workers.push(renewing);
      await renewing.connect();
      renewIn(renewing, 24 * 3600);
      // Back with a fresh certificate, it takes a while to prove its machine again.
      let release!: () => void;
      renewing.proofHeld = new Promise<void>((resolve) => { release = resolve; });
      await vi.advanceTimersByTimeAsync(41_000);
      await waitFor(() => renewing.closeCodes.length === 1);
      expect(renewing.closeCodes).toEqual([4006]);
      // The reconnect is real network I/O, which advancing the clock doesn't wait for: the pool has it
      // only once it challenges the new connection (the first challenge was the first join's).
      await waitFor(() => renewing.challenges === 2);
      // Past the 30 s a renewing worker has to reconnect: it did, and is still proving itself. A request
      // sealed for it waits for that, and is not told the worker is gone.
      await vi.advanceTimersByTimeAsync(35_000);
      const waiting = provider.handleRequest(await requestFor(renewing, 'waiting'));
      await sleep(50);
      release();
      const answered = await waiting;
      expect(answered.statusCode).toBe(200);
      expect(JSON.parse(dec(answered.body))).toEqual({ answer: renewing.address });
    });

    it('reconnects the worker anyway once it has drained for too long, sending a request it had not started to the next recipient without counting it', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
      await setup({ firstByteTimeoutMs: 60 * 60_000 });
      const stuck = new ScriptedWorker(poolUrl, 'accept-then-hang', 4, 3600 + 40);
      workers.push(stuck);
      await stuck.connect();
      renewIn(stuck, 24 * 3600);
      const healthy = await connect('answer');

      // Ranked first (equal scores keep the buyer's order), it takes the request and never starts answering.
      const pending = provider.handleRequest(await requestForAll([stuck, healthy], 'stuck'));
      await waitFor(() => stuck.requests.length === 1);
      await vi.advanceTimersByTimeAsync(41_000);
      expect(stuck.closeCodes).toEqual([]);
      // At most 10 minutes of draining, then the pool reconnects it. In steps, so the workers can
      // answer the pool's challenges meanwhile.
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(30_000);
        await sleep(20);
      }
      const response = await pending;
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(dec(response.body))).toEqual({ answer: healthy.address });
      await waitFor(() => stuck.connections === 2);
      expect(stuck.closeCodes).toEqual([4006]);
      expect(summary(stuck)).toMatchObject({ reliability: null, benchedUntil: null });
      expect(ledger.loadRank(stuck.address)?.reliability ?? null).toBeNull();
    });
  });
});
