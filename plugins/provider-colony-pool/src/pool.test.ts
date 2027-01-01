import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { PROVIDER_BUSY_HEADER, type SerializedHttpRequest, type SerializedHttpResponseChunk } from '@antseed/node';
import {
  WORKER_ASSIGN_PATH,
  WORKER_UNAVAILABLE_STATUS as WORKER_UNAVAILABLE,
  beginWorkerProof,
  generateWorkerEncryptionKey,
  sealRequest,
  verifyWorkerKeyCertificate,
  workerKeyCertificateMessage,
  workerKeyHex,
  type WorkerEncryptionKey,
  type WorkerKeyCertificate,
  type WorkerLedgerSnapshot,
  type WorkerLedgerStore,
} from '@antseed/node/worker-e2e';
import { createTestSealedSpark } from '@antseed/node/worker-e2e/testing';
import { encodeHttpResponse } from '@antseed/node';
// The buyer transport a buffered answer crosses: one ProxyMux frame in one secure-channel frame.
import { encodeFrame } from '../../../packages/node/src/p2p/message-protocol.js';
import { MessageType } from '../../../packages/node/src/types/protocol.js';
import { FrameEncryptor } from '../../../packages/node/src/p2p/secure-channel.js';
import { ComputeWindowScheduler, parseComputeWindows } from './engine/compute-windows.js';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { MAX_AGENT_BYTES, parsePoolFrame, workerAuthMessage } from './protocol.js';
import { ColonyPoolProvider, MAX_BUFFERED_RESPONSE_BYTES, workerEarningUsdc } from './provider.js';
import { TEST_TRUST, testEvidence, testSigning, testSpark, upstreamWorker, challengingBuyer } from './proven.testing.js';
import { PoolWorker, queryWorkerStats, type ChannelVerifier } from './worker.js';

const SERVICE = 'qwen3-30b-a3b';
const LOCAL_MODEL = 'mlx-community/Qwen3-30B-A3B-4bit';
const SELLER = '0x00000000000000000000000000000000000000aa';
const CHANNEL = `0x${'cd'.repeat(32)}`;
const PROMPT = 'my private prompt';
const ANSWER = 'my private answer';
/** What the fake upstream answers a non-streamed request with; a test may make it large. */
let jsonAnswer = ANSWER;
/** What it answers the pool's join check with. */
let checkAnswer = 'Ready.';
/** Stream a tool call instead of text. */
let toolDelta = false;
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface FakeUpstream {
  url: string;
  server: Server;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
}

/** A stand-in for mlx_lm.server: JSON completions, or SSE when stream=true. */
async function startUpstream(): Promise<FakeUpstream> {
  const requests: FakeUpstream['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      requests.push({ path: req.url ?? '', body });
      const usage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 };
      if (body['stream'] === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (toolDelta) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Lyon"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER.slice(0, 5) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER.slice(5) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      const check = JSON.stringify(body['messages']).includes('Reply with the single word: ready');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: check ? checkAnswer : jsonAnswer } }], usage }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, server, requests };
}

function plainRequest(requestId: string, stream: boolean, model = SERVICE): SerializedHttpRequest {
  return {
    requestId,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: enc({ model, stream, messages: [{ role: 'user', content: PROMPT }] }),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('colony pool', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let upstream: FakeUpstream;
  let poolUrl: string;
  const workers: PoolWorker[] = [];
  const buyer = Wallet.createRandom();

  const logs: string[] = [];
  async function setup(opts: { verifyOnJoin?: boolean; allowedWorkers?: Set<string>; models?: Map<string, string>; free?: boolean; trust?: Partial<typeof TEST_TRUST>; proofIntervalMs?: number; proofTimeoutMs?: number } = {}): Promise<void> {
    // A free pool prices SERVICE at zero, as COLONY_POOL_ALLOW_FREE lets it.
    const price = opts.free ? { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } : { inputUsdPerMillion: 1, outputUsdPerMillion: 4 };
    pool = new ColonyPool({
      ...(opts.trust ?? TEST_TRUST),
      poolId: 'test-pool',
      seller: SELLER,
      catalog: [SERVICE, 'other-model'],
      prices: { [SERVICE]: price, 'other-model': { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
      workerShareBps: 9000,
      ledger,
      port: 0,
      host: '127.0.0.1',
      verifyOnJoin: opts.verifyOnJoin ?? true,
      ...(opts.allowedWorkers ? { allowedWorkers: opts.allowedWorkers } : {}),
      ...(opts.models ? { models: opts.models } : {}),
      log: (line) => logs.push(line),
      ...(opts.proofIntervalMs ? { proofIntervalMs: opts.proofIntervalMs } : {}),
      ...(opts.proofTimeoutMs ? { proofTimeoutMs: opts.proofTimeoutMs } : {}),
    });
    provider = new ColonyPoolProvider({
      pool,
      ledger,
      pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 }, services: { [SERVICE]: price } },
      workerShareBps: 9000,
      maxConcurrency: 64,
    });
    const port = await pool.start();
    poolUrl = `ws://127.0.0.1:${port}`;
  }

  function startWorker(opts: { key?: string; encryptionKey?: WorkerEncryptionKey; channelVerifier?: ChannelVerifier; channelWaitMs?: number; models?: Record<string, string>; paused?: boolean; ledgerStore?: WorkerLedgerStore; checksPerHour?: number; serveFree?: boolean; servePaid?: boolean; freePerHour?: number; services?: Record<string, string>; maxConcurrency?: number; refreshSchedule?: () => void } = {}): ReturnType<typeof upstreamWorker> {
    const worker = upstreamWorker({
      poolUrl,
      baseUrl: upstream.url,
      services: opts.services ?? { [SERVICE]: LOCAL_MODEL },
      privateKey: opts.key ?? Wallet.createRandom().privateKey,
      encryptionKey: opts.encryptionKey ?? generateWorkerEncryptionKey(),
      maxConcurrency: opts.maxConcurrency ?? 2,
      // Workers refuse buyer requests they can't verify; these tests don't run a chain.
      channelVerifier: opts.channelVerifier ?? (async () => true),
      ...(opts.channelWaitMs !== undefined ? { channelWaitMs: opts.channelWaitMs } : {}),
      ...(opts.models ? { models: opts.models } : {}),
      ...(opts.ledgerStore ? { ledgerStore: opts.ledgerStore } : {}),
      ...(opts.checksPerHour !== undefined ? { checksPerHour: opts.checksPerHour } : {}),
      ...(opts.serveFree !== undefined ? { serveFree: opts.serveFree } : {}),
      ...(opts.servePaid !== undefined ? { servePaid: opts.servePaid } : {}),
      ...(opts.freePerHour !== undefined ? { freePerHour: opts.freePerHour } : {}),
      ...(opts.refreshSchedule ? { refreshSchedule: opts.refreshSchedule } : {}),
    });
    workers.push(worker);
    if (opts.paused) worker.setPaused(true);
    worker.start();
    return worker;
  }

  async function assign(): Promise<WorkerKeyCertificate> {
    const response = await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
    });
    expect(response.statusCode).toBe(200);
    return (JSON.parse(dec(response.body)) as { workers: WorkerKeyCertificate[] }).workers[0]!;
  }

  /** What the buyer's node does: assign, check the certificate, seal with a channel binding. */
  async function buyerSeal(requestId: string, stream: boolean, signer = buyer, channel = CHANNEL) {
    const certificate = await assign();
    expect(verifyWorkerKeyCertificate(certificate, SELLER)).toBe(true);
    const sealed = await sealRequest({
      body: plainRequest(requestId, stream).body,
      worker: certificate.worker,
      workerKey: certificate.key,
      buyer: { address: signer.address, channel, signMessage: (m) => signer.signMessage(m) },
    });
    return { certificate, sealed, request: { ...plainRequest(requestId, stream), body: sealed.body } };
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'colony-pool-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
    upstream = await startUpstream();
  });

  afterEach(async () => {
    vi.useRealTimers();
    logs.length = 0;
    jsonAnswer = ANSWER;
    checkAnswer = 'Ready.';
    toolDelta = false;
    for (const worker of workers.splice(0)) worker.stop();
    await pool.stop();
    await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('advertises end-to-end encryption and announces a service only after the sealed join check', async () => {
    await setup();
    expect(provider.peerCapabilities).toContain('colony-pool-e2e.v2');
    // What tells a buyer this pool relays its challenge: one without it is asked nothing.
    expect(provider.peerCapabilities).toContain('colony-pool-proof.v1');
    let changes = 0;
    provider.setServicesChangedListener(() => { changes++; });
    expect(provider.services).toEqual([]);

    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    expect(changes).toBe(1);
    // The check reached the worker's local model, capped as a check and with thinking off.
    expect(upstream.requests[0]).toMatchObject({
      path: '/v1/chat/completions',
      body: { model: LOCAL_MODEL, max_tokens: 16 },
    });
  });

  it('still checks a service offered again while an earlier answer holds the only slot', async () => {
    await setup();
    const worker = startWorker({ maxConcurrency: 1 });
    await waitFor(() => provider.services.includes(SERVICE));
    let release = (): void => {};
    let held = false;
    const [answer] = upstream.server.listeners('request') as Array<(req: unknown, res: unknown) => void>;
    upstream.server.removeAllListeners('request');
    upstream.server.on('request', (req, res) => {
      if (held) return answer!(req, res);
      held = true;
      release = () => answer!(req, res);
    });
    const { request } = await buyerSeal('long-answer', false);
    const pending = provider.handleRequest(request);
    await waitFor(() => held);

    worker.setPaused(true);
    await waitFor(() => !provider.services.includes(SERVICE));
    worker.setPaused(false);
    await sleep(100); // the check is now waiting for the slot
    // Past the time one check may take, while the earlier answer is still going.
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 10 * 60_000);
    try {
      await sleep(1_500);
    } finally {
      clock.mockRestore();
    }
    release();
    await pending;
    await waitFor(() => provider.services.includes(SERVICE));
  });

  it('does not route a service whose join check answers something other than "ready"', async () => {
    await setup();
    checkAnswer = 'I am a different model and say hello';
    startWorker();
    await waitFor(() => logs.some((line) => line.includes(`failed the check for ${SERVICE}`)));
    expect(provider.services).toEqual([]);
  });

  it('routes a pinned service only from workers reporting its model', async () => {
    const pinned = 'mlx-community/Qwen3-30B-A3B-4bit@0123456789abcdef';
    await setup({ verifyOnJoin: false, models: new Map([[SERVICE, pinned]]) });
    const unpinned = startWorker();
    const wrong = startWorker({ models: { [SERVICE]: 'mlx-community/Qwen3-30B-A3B-4bit@fedcba9876543210' } });
    await waitFor(() => pool.workerSummaries().length === 2);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(provider.services).toEqual([]);
    expect(logs.some((line) => line.includes(unpinned.address.toLowerCase()) && line.includes('an unnamed model'))).toBe(true);
    expect(logs.some((line) => line.includes(wrong.address.toLowerCase()) && line.includes(`not ${pinned}`))).toBe(true);
    const right = startWorker({ models: { [SERVICE]: pinned } });
    await waitFor(() => provider.services.includes(SERVICE));
    expect((await assign()).worker).toBe(right.address.toLowerCase());
  });

  it('tells each joining worker the model every pinned service runs, so one without a model can pick', async () => {
    const pinned = `mlx-community/Qwen3-30B-A3B-4bit@${'a'.repeat(40)}#${'b'.repeat(64)}`;
    await setup({ verifyOnJoin: false, models: new Map([[SERVICE, pinned]]) });
    const worker = startWorker({ paused: true });
    const welcomeOf = () => (worker as unknown as { welcome: { models?: Record<string, string> } | null }).welcome;
    await waitFor(() => welcomeOf() !== null);
    const welcome = welcomeOf()!;
    expect(welcome.models).toEqual({ [SERVICE]: pinned });
  });

  it('names its pins as none when it pins nothing, so an app can tell it from an earlier pool', async () => {
    await setup({ verifyOnJoin: false });
    const worker = startWorker({ paused: true });
    const welcomeOf = () => (worker as unknown as { welcome: { models?: Record<string, string> } | null }).welcome;
    await waitFor(() => welcomeOf() !== null);
    const welcome = welcomeOf()!;
    expect(welcome.models).toEqual({});
  });

  it('sends buyers only the fields of a proof claim that its type reads', async () => {
    await setup({ verifyOnJoin: false });
    const worker = startWorker();
    worker.service.identity = async () => ({ ...testSpark.identity, padding: 'x'.repeat(100_000) });
    await waitFor(() => provider.services.includes(SERVICE));
    const { proof } = (await assign()) as unknown as { proof: { identity: Record<string, string> } };
    expect(proof.identity).toEqual(testSpark.identity);
  });

  it('passes tool calls through unchanged: tools, tool messages and streamed tool-call deltas', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
    const messages = [
      { role: 'user', content: 'Weather in Paris?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"temp":21}' },
    ];
    const certificate = await assign();
    const body = enc({ model: SERVICE, stream: true, messages, tools, tool_choice: 'auto' });
    const sealed = await sealRequest({
      body, worker: certificate.worker, workerKey: certificate.key,
      buyer: { address: buyer.address, channel: CHANNEL, signMessage: (m) => buyer.signMessage(m) },
    });
    toolDelta = true;
    const response = await provider.handleRequest({ ...plainRequest('tools', true), body: sealed.body });
    expect(response.statusCode).toBe(200);
    expect(upstream.requests.at(-1)!.body).toMatchObject({ messages, tools, tool_choice: 'auto' });
    const plain = dec(sealed.opener.pushStream(response.body, 200));
    expect(plain).toContain('"tool_calls":[{"index":0,"id":"call_2"');
    expect(sealed.opener.verified).toBe(true);
  });

  it('streams an encrypted request end to end; the pool never sees the prompt or the answer', async () => {
    await setup();
    const key = Wallet.createRandom().privateKey;
    const worker = startWorker({ key });
    await waitFor(() => provider.services.includes(SERVICE));
    const { certificate, sealed, request } = await buyerSeal('req-1', true);
    expect(certificate.worker.toLowerCase()).toBe(worker.address.toLowerCase());
    expect(dec(request.body)).not.toContain(PROMPT);

    const wire: SerializedHttpResponseChunk[] = [];
    let startHeaders: Record<string, string> = {};
    const streaming = provider.handleRequestStream(request, {
      onResponseStart: (start) => { startHeaders = start.headers; },
      onResponseChunk: (chunk) => { wire.push(chunk); },
    });
    // A stats query under the serving worker's own key leaves its connection, and the request on it, alone.
    await expect(queryWorkerStats(poolUrl, key)).resolves.toMatchObject({ requestsTotal: 0 });
    const response = await streaming;

    expect(response.statusCode).toBe(200);
    expect(startHeaders['x-antseed-streaming']).toBe('1');
    const seenByPool = dec(response.body);
    expect(seenByPool).not.toContain(ANSWER.slice(0, 5));
    // The seller can still meter from the clear usage line.
    expect(seenByPool).toContain('"usage":{"prompt_tokens":1000');
    // The worker's model got the decrypted prompt, with usage forced on.
    expect(JSON.stringify(upstream.requests.at(-1)!.body)).toContain(PROMPT);
    expect(upstream.requests.at(-1)!.body).toMatchObject({ model: LOCAL_MODEL, stream_options: { include_usage: true } });

    const plain = dec(sealed.opener.pushStream(response.body, 200));
    expect(plain).toContain(ANSWER.slice(0, 5));
    expect(plain).toContain('[DONE]');
    expect(sealed.opener.verified).toBe(true);

    provider.onRequestCharged({
      requestId: 'req-1', request, service: SERVICE, costUsdc: 3000n,
      inputTokens: 1000, outputTokens: 500, freshInputTokens: 1000, cachedInputTokens: 0,
    });
    provider.onResponseDelivered(request, true);
    // 3000 − 4% protocol fee (the default) = 2880, then the worker's 90% = 2592.
    expect(ledger.stats(worker.address).earnedTotal).toBe('2592');
    await expect(queryWorkerStats(poolUrl, key)).resolves.toMatchObject({ earnedTotal: '2592', requestsTotal: 1 });
    const next = await buyerSeal('req-2', false);
    expect((await provider.handleRequest(next.request)).statusCode).toBe(200);
  });

  it('credits workers the share the pool contract pays now, once it changes', async () => {
    await setup();
    const worker = startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    provider.setWorkerShareBps(7500); // a 25% operator fee read from the contract
    const { request } = await buyerSeal('req-share', false);
    await provider.handleRequest(request);
    provider.onRequestCharged({
      requestId: 'req-share', request, service: SERVICE, costUsdc: 3000n,
      inputTokens: 1000, outputTokens: 500, freshInputTokens: 1000, cachedInputTokens: 0,
    });
    provider.onResponseDelivered(request, true);
    // 3000 − 4% protocol fee (the default) = 2880, then the worker's 75% = 2160.
    expect(ledger.stats(worker.address).earnedTotal).toBe('2160');
  });

  it('credits workers after the protocol fee the Channels contract takes now, once it changes', async () => {
    await setup();
    const worker = startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    provider.setProtocolFeeBps(1000); // a 10% protocol fee read from the Channels contract
    const { request } = await buyerSeal('req-fee', false);
    await provider.handleRequest(request);
    provider.onRequestCharged({
      requestId: 'req-fee', request, service: SERVICE, costUsdc: 3000n,
      inputTokens: 1000, outputTokens: 500, freshInputTokens: 1000, cachedInputTokens: 0,
    });
    provider.onResponseDelivered(request, true);
    // 3000 − 10% protocol fee = 2700, then the worker's 90% = 2430.
    expect(ledger.stats(worker.address).earnedTotal).toBe('2430');
    expect(() => provider.setProtocolFeeBps(10_001)).toThrow(/whole number from 0 to 10000/);
  });

  it('estimates a worker\'s share as the contracts do, flooring each fee before subtracting it', () => {
    // 49 units: a 2% protocol fee floors to 0, then a 10% operator fee floors to 4, leaving 45.
    expect(workerEarningUsdc(49n, 200n, 9_000n)).toBe(45n);
    expect(workerEarningUsdc(3_000n, 200n, 9_000n)).toBe(2_646n);
    expect(workerEarningUsdc(1n, 200n, 9_000n)).toBe(1n);
    expect(workerEarningUsdc(0n, 200n, 9_000n)).toBe(0n);
    expect(workerEarningUsdc(101n, 200n, 7_500n)).toBe(75n);
    // Base mainnet's 4%: 3000 − 120 = 2880, then 90% = 2592.
    expect(workerEarningUsdc(3_000n, 400n, 9_000n)).toBe(2_592n);
  });

  it('serves a non-streamed encrypted request', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const { sealed, request } = await buyerSeal('req-2', false);
    const response = await provider.handleRequest(request);
    expect(response.statusCode).toBe(200);
    expect(dec(response.body)).not.toContain(ANSWER);
    expect(JSON.parse(dec(sealed.opener.openBody(response.body, 200))).choices[0].message.content).toBe(ANSWER);
  });

  it('splits a large non-streamed answer across frames instead of dropping the worker', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    jsonAnswer = 'x'.repeat(10 * 1024 * 1024); // sealed and base64-encoded, past one 16 MiB frame
    try {
      const { sealed, request } = await buyerSeal('req-large', false);
      const response = await provider.handleRequest(request);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(dec(sealed.opener.openBody(response.body, 200))).choices[0].message.content).toBe(jsonAnswer);
    } finally {
      jsonAnswer = ANSWER;
    }
    const { sealed, request } = await buyerSeal('req-after', false);
    const after = await provider.handleRequest(request);
    expect(JSON.parse(dec(sealed.opener.openBody(after.body, 200))).choices[0].message.content).toBe(ANSWER);
  });

  it('refuses plaintext buyer requests', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const response = await provider.handleRequest(plainRequest('plain-1', false));
    expect(response.statusCode).toBe(428);
    expect(JSON.parse(dec(response.body)).error.code).toBe('e2e_required');
  });

  it('answers 400 to a body that names no model, whatever it holds', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const bodies = [new TextEncoder().encode('not json {'), new TextEncoder().encode('null'), enc([SERVICE]), enc({ model: '  ' }), enc({ antseed_e2e: { recipients: [] } })];
    for (const body of bodies) {
      const response = await provider.handleRequest({ ...plainRequest('plain-2', false), body });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(dec(response.body)).error.message).toBe('Request body must name a model');
    }
  });

  it('seals the seller health probe itself and returns the plaintext result', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const response = await provider.handleHealthProbe({ ...plainRequest('health-abc', false), body: enc({ model: SERVICE, max_tokens: 1, messages: [] }) });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(dec(response.body)).choices[0].message.content).toBe(ANSWER);
  });

  it('never takes a buyer\'s plaintext request down the health-probe path, whatever its request ID', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const requests = upstream.requests.length;
    const response = await provider.handleRequest({ ...plainRequest('health-abc', false), body: enc({ model: SERVICE, max_tokens: 1, messages: [] }) });
    expect(response.statusCode).toBe(428);
    expect(JSON.parse(dec(response.body)).error.code).toBe('e2e_required');
    expect(upstream.requests).toHaveLength(requests);
  });

  it('refuses a buffered answer too large to reach the buyer in one frame, before reporting success', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    jsonAnswer = 'x'.repeat(MAX_BUFFERED_RESPONSE_BYTES); // sealed, past what one buyer frame carries
    const huge = await buyerSeal('req-huge', false);
    const refused = await provider.handleRequest(huge.request);
    expect(refused.statusCode).toBe(502);
    expect(JSON.parse(dec(refused.body)).error.code).toBe('response_too_large');
    jsonAnswer = ANSWER;
    // The worker serves the next request.
    const { sealed, request } = await buyerSeal('req-after-huge', false);
    const after = await provider.handleRequest(request);
    expect(JSON.parse(dec(sealed.opener.openBody(after.body, 200))).choices[0].message.content).toBe(ANSWER);
    // The largest answer it lets through still fits the buyer's frame, as the seller sends it.
    const largest = encodeFrame({
      type: MessageType.HttpResponse,
      messageId: 1,
      payload: encodeHttpResponse({ ...after, body: new Uint8Array(MAX_BUFFERED_RESPONSE_BYTES) }),
    });
    expect(() => new FrameEncryptor(Buffer.alloc(32)).encrypt(largest)).not.toThrow();
  });

  it('reads no more of a worker\'s answer while the buyer\'s connection is behind', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const { request } = await buyerSeal('req-slow', true);
    let release: () => void = () => {};
    const behind = new Promise<void>((resolve) => { release = resolve; });
    let chunks = 0;
    let ended = false;
    const streaming = provider.handleRequestStream(request, {
      onResponseStart: () => {},
      // The first chunk leaves the buyer's connection behind until released.
      onResponseChunk: (chunk) => { if (!chunk.done && chunks++ === 0) return behind; },
    }).then((response) => { ended = true; return response; });
    await waitFor(() => chunks >= 1);
    await sleep(300);
    // The worker sent its whole answer long ago, but the pool has read only the first chunk.
    expect(chunks).toBe(1);
    expect(ended).toBe(false);
    release();
    const response = await streaming;
    expect(response.statusCode).toBe(200);
    expect(chunks).toBeGreaterThan(1);
  });

  it('tells the worker an answer is owed only once the seller sent its end to the buyer, and cut off when the buyer leaves first', async () => {
    await setup();
    let saved: WorkerLedgerSnapshot | null = null;
    startWorker({ ledgerStore: { load: () => null, save: (snapshot) => { saved = structuredClone(snapshot); } } });
    await waitFor(() => provider.services.includes(SERVICE));
    const account = (channel = CHANNEL) => saved?.channels[channel.toLowerCase()];
    // Each case on a channel of its own: a channel gets only a few cut-off answers.
    const channels = ['01', '02', '03'].map((byte) => `0x${byte.repeat(32)}`);
    // The worker sends its whole answer, the buyer's write stays pending, and the buyer disconnects.
    const { request } = await buyerSeal('req-gone', true);
    const gone = new AbortController();
    let chunks = 0;
    const streaming = provider.handleRequestStream(request, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { if (!chunk.done && chunks++ === 0) return new Promise<void>(() => {}); },
      signal: gone.signal,
    }).catch((err: unknown) => err);
    await waitFor(() => chunks >= 1);
    await sleep(300);
    expect(account()?.owed ?? []).toEqual([]);
    gone.abort();
    await streaming;
    await waitFor(() => (account()?.interrupted ?? []).length === 1);
    expect(account()!.owed).toEqual([]);

    // The pool takes the whole answer, end included, but the buyer leaves before the seller writes that end.
    for (const [i, stream] of [true, false].entries()) {
      const channel = channels[i]!;
      const cut = await buyerSeal(`req-cut-${stream}`, stream, buyer, channel);
      const answered = await provider.handleRequestStream(cut.request, { onResponseStart: () => {}, onResponseChunk: () => {} });
      expect(answered.statusCode).toBe(200);
      await sleep(200);
      // Not owed yet: the seller has not said the end reached the buyer.
      expect(account(channel)?.owed ?? []).toEqual([]);
      provider.onResponseDelivered(cut.request, false);
      await waitFor(() => (account(channel)?.interrupted ?? []).length === 1);
      expect(account(channel)!.owed).toEqual([]);
    }

    // One whose end the seller sent on is owed; a second word about it changes nothing.
    const next = await buyerSeal('req-taken', true, buyer, channels[2]);
    expect((await provider.handleRequestStream(next.request, { onResponseStart: () => {}, onResponseChunk: () => {} })).statusCode).toBe(200);
    provider.onResponseDelivered(next.request, true);
    provider.onResponseDelivered(next.request, false);
    await waitFor(() => (account(channels[2])?.owed ?? []).length === 1);
    expect(account(channels[2])!.interrupted).toEqual([]);
  });

  it('keeps answering other buyers on a worker while one buyer\'s connection is behind', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const slow = await buyerSeal('req-behind', true);
    let release: () => void = () => {};
    const behind = new Promise<void>((resolve) => { release = resolve; });
    let slowChunks = 0;
    let slowEnded = false;
    const slowStream = provider.handleRequestStream(slow.request, {
      onResponseStart: () => {},
      onResponseChunk: (chunk) => { if (!chunk.done && slowChunks++ === 0) return behind; },
    }).then((response) => { slowEnded = true; return response; });
    await waitFor(() => slowChunks >= 1);
    // A second buyer's request on the same worker (it takes two at once) is answered in full meanwhile.
    const fast = await buyerSeal('req-meanwhile', false);
    const answered = await Promise.race([provider.handleRequest(fast.request), sleep(3_000).then(() => null)]);
    expect(answered?.statusCode).toBe(200);
    expect(JSON.parse(dec(fast.sealed.opener.openBody(answered!.body, 200))).choices[0].message.content).toBe(ANSWER);
    // The slow buyer's answer still waits for it, not read ahead of it.
    expect(slowChunks).toBe(1);
    expect(slowEnded).toBe(false);
    release();
    const response = await slowStream;
    expect(response.statusCode).toBe(200);
    expect(slowChunks).toBeGreaterThan(1);
  });

  it('answers a health probe it has no free worker for as busy, not failing, while workers serve buyers', async () => {
    await setup();
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const releases: Array<() => void> = [];
    const streams: Array<Promise<unknown>> = [];
    // Both of the worker's slots hold an answer its buyer has yet to take.
    for (const id of ['busy-1', 'busy-2']) {
      const { request } = await buyerSeal(id, true);
      const behind = new Promise<void>((resolve) => { releases.push(resolve); });
      let chunks = 0;
      streams.push(provider.handleRequestStream(request, { onResponseStart: () => {}, onResponseChunk: (chunk) => { if (!chunk.done && chunks++ === 0) return behind; } }));
    }
    await waitFor(() => pool.capacity().current === 2);
    const probe = { ...plainRequest('health-busy', false), body: enc({ model: SERVICE, max_tokens: 1, messages: [] }) };
    const busy = await provider.handleHealthProbe(probe);
    expect(busy.statusCode).toBe(503);
    expect(busy.headers[PROVIDER_BUSY_HEADER]).toBe('1');
    // No worker at all is not busy.
    const none = await provider.handleHealthProbe({ ...probe, body: enc({ model: 'other-model', max_tokens: 1, messages: [] }) });
    expect(none.statusCode).toBe(503);
    expect(none.headers[PROVIDER_BUSY_HEADER]).toBeUndefined();
    for (const release of releases) release();
    await Promise.all(streams);
    expect((await provider.handleHealthProbe(probe)).statusCode).toBe(200);
  });

  it('answers 421 worker_unavailable when the assigned worker has left, and 503 when none can be assigned', async () => {
    await setup();
    const worker = startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const { request } = await buyerSeal('req-3', false);
    worker.stop();
    await waitFor(() => provider.services.length === 0);
    const response = await provider.handleRequest(request);
    expect(response.statusCode).toBe(421);
    expect(JSON.parse(dec(response.body)).error.code).toBe('worker_unavailable');
    const assignResponse = await provider.handleControlRequest({
      requestId: 'a', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
    });
    expect(assignResponse.statusCode).toBe(503);
  });

  it('keeps buyer traffic out of the check allowance: a buyer request without a channel binding is refused, not run as a check', async () => {
    await setup({ verifyOnJoin: false });
    // One check an hour: a buyer request taking it would leave the pool's health probe none.
    startWorker({ checksPerHour: 1 });
    await waitFor(() => provider.services.includes(SERVICE));
    const certificate = await assign();
    const unbound = async (id: string) => ({
      ...plainRequest(id, false),
      body: (await sealRequest({
        body: enc({ model: SERVICE, max_tokens: 4000, messages: [{ role: 'user', content: 'write a novel' }] }),
        worker: certificate.worker,
        workerKey: certificate.key,
      })).body,
    });
    const requests = upstream.requests.length;
    // The seller's provider refuses it before any worker sees it.
    const refused = await provider.handleRequest(await unbound('unbound'));
    expect(refused.statusCode).toBe(428);
    expect(JSON.parse(dec(refused.body)).error.code).toBe('channel_binding_required');
    // And a worker refuses one that reaches it anyway, since only the pool's own frames are checks.
    for (const id of ['forwarded-1', 'forwarded-2']) {
      const forwarded = await unbound(id);
      const failed = await new Promise<Error>((resolve) => {
        pool.dispatch([certificate.worker], SERVICE, forwarded, { onStart: () => {}, onChunk: () => {}, onEnd: () => {}, onError: resolve });
      });
      expect(failed.message).toMatch(/bound to a payment channel/);
    }
    expect(upstream.requests).toHaveLength(requests);
    // The pool's own probe still has the allowance, capped as a check.
    const probe = await provider.handleHealthProbe({ ...plainRequest('health-1', false), body: enc({ model: SERVICE, max_tokens: 4000, messages: [] }) });
    expect(probe.statusCode).toBe(200);
    expect(upstream.requests.at(-1)!.body['max_tokens']).toBe(16);
  });

  describe('free pools', () => {
    const ZERO_CHANNEL = `0x${'00'.repeat(32)}`;
    /** What a buyer node sends a free service: signed, bound to the zero channel, with no payment. */
    async function freeRequest(id: string, body: Record<string, unknown> = { model: SERVICE, max_tokens: 4000, messages: [{ role: 'user', content: PROMPT }] }) {
      const certificate = await assign();
      const sealed = await sealRequest({
        body: enc(body),
        worker: certificate.worker,
        workerKey: certificate.key,
        buyer: { address: buyer.address, signMessage: (m) => buyer.signMessage(m) },
      });
      return { certificate, sealed, request: { ...plainRequest(id, false), body: sealed.body } };
    }
    function dispatchError(worker: string, request: SerializedHttpRequest): Promise<Error> {
      return new Promise<Error>((resolve) => {
        pool.dispatch([worker], SERVICE, request, { onStart: () => {}, onChunk: () => {}, onEnd: () => {}, onError: resolve });
      });
    }

    it('serves a buyer-signed zero-channel request in full, with no channel lookup and nothing owed or earned', async () => {
      await setup({ verifyOnJoin: false, free: true });
      let lookups = 0;
      let saved: WorkerLedgerSnapshot | null = null;
      const worker = startWorker({
        checksPerHour: 0,
        channelVerifier: async () => { lookups++; return true; },
        ledgerStore: { load: () => null, save: (snapshot) => { saved = structuredClone(snapshot); } },
      });
      await waitFor(() => provider.services.includes(SERVICE));
      const { sealed, request } = await freeRequest('free-1');
      expect(JSON.parse(dec(request.body)).antseed_e2e.channel).toBe(ZERO_CHANNEL);
      const response = await provider.handleRequest(request);
      expect(response.statusCode).toBe(200);
      expect(dec(sealed.opener.openBody(response.body, response.statusCode))).toContain(ANSWER);
      // Not a check: the buyer's budget reaches the model, with no check allowance left at all.
      expect(upstream.requests.at(-1)!.body['max_tokens']).toBe(4000);
      expect(lookups).toBe(0);
      provider.onResponseDelivered(request, true);
      // The worker's payment ledger never sees the shared zero channel, and the pool credits nothing.
      expect(saved === null || !JSON.stringify(saved).includes(ZERO_CHANNEL.slice(2))).toBe(true);
      expect(ledger.stats(worker.address).earnedTotal).toBe('0');
    });

    it('refuses work once the clock is past its compute window, before the window\'s own timer fires', async () => {
      await setup({ verifyOnJoin: false, free: true });
      let now = new Date(2024, 0, 1, 9, 30);
      let scheduler: ComputeWindowScheduler | undefined;
      const worker = startWorker({ refreshSchedule: () => scheduler?.evaluateNow() });
      scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon 09:00-10:00'), setPaused: (paused) => worker.setPaused(paused), now: () => now });
      scheduler.start();
      await waitFor(() => provider.services.includes(SERVICE));
      const { certificate, request } = await freeRequest('after-hours');
      now = new Date(2024, 0, 1, 11, 0);
      expect((await dispatchError(certificate.worker.toLowerCase(), request)).message).toMatch(/Not serving/);
      expect(upstream.requests).toHaveLength(0);
      scheduler.stop();
    });

    it('refuses a replayed free request, and a free one the hourly cap leaves no room for', async () => {
      await setup({ verifyOnJoin: false, free: true });
      startWorker({ freePerHour: 1 });
      await waitFor(() => provider.services.includes(SERVICE));
      const { certificate, request } = await freeRequest('free-once');
      expect((await provider.handleRequest(request)).statusCode).toBe(200);
      const served = upstream.requests.length;
      // The pool resends the same signed request under a new dispatch: refused before it is decrypted.
      expect((await dispatchError(certificate.worker, request)).message).toMatch(/already served/);
      // A new request finds the hour's one free slot taken.
      const next = await freeRequest('free-next');
      expect((await dispatchError(next.certificate.worker, next.request)).message).toMatch(/Free request limit/);
      expect(upstream.requests).toHaveLength(served);
    });

    it('never checks, announces or assigns a free service to a worker that refuses free requests, and still routes it paid ones', async () => {
      await setup({ free: true });
      const worker = startWorker({ serveFree: false, services: { [SERVICE]: LOCAL_MODEL, 'other-model': LOCAL_MODEL } });
      await waitFor(() => provider.services.includes('other-model'));
      // Only the paid service got a join check, and only it is announced.
      expect(upstream.requests).toHaveLength(1);
      expect(provider.services).not.toContain(SERVICE);
      expect(pool.workerSummaries()).toMatchObject([{ address: worker.address.toLowerCase(), services: ['other-model'] }]);
      expect(logs.some((line) => line.includes('does not serve free requests'))).toBe(true);
      const refused = await provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
      });
      expect(refused.statusCode).not.toBe(200);
      const paid = await provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: 'other-model' })),
      });
      expect(paid.statusCode).toBe(200);
      expect((JSON.parse(dec(paid.body)) as { workers: WorkerKeyCertificate[] }).workers[0]!.worker.toLowerCase()).toBe(worker.address.toLowerCase());
      // A dispatch for the free service never reaches it.
      const handlers = { onStart: () => {}, onChunk: () => {}, onEnd: () => {}, onError: () => {} };
      expect(() => pool.dispatch([worker.address.toLowerCase()], SERVICE, plainRequest('free-refused', false), handlers)).toThrow(/not serving/);
      expect(upstream.requests).toHaveLength(1);
    });

    it('never checks, announces or assigns a paid service to a ram-only worker, and still routes it free ones', async () => {
      await setup({ free: true });
      const worker = startWorker({ servePaid: false, services: { [SERVICE]: LOCAL_MODEL, 'other-model': LOCAL_MODEL } });
      // SERVICE is priced at zero in this setup (free: true); other-model is not, so it's the paid one here.
      await waitFor(() => provider.services.includes(SERVICE));
      expect(upstream.requests).toHaveLength(1); // only the free service got a join check
      expect(provider.services).not.toContain('other-model');
      expect(pool.workerSummaries()).toMatchObject([{ address: worker.address.toLowerCase(), services: [SERVICE] }]);
      // The worker itself now filters out paid services before ever offering them (once it knows
      // the pool's prices), so the pool's own "does not serve paid requests" rejection, which only
      // fires for something actually offered, never has a reason to: the defense moved earlier.
      expect(logs.some((line) => line.includes('does not serve paid requests'))).toBe(false);
      const free = await provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
      });
      expect(free.statusCode).toBe(200);
      expect((JSON.parse(dec(free.body)) as { workers: WorkerKeyCertificate[] }).workers[0]!.worker.toLowerCase()).toBe(worker.address.toLowerCase());
      const refused = await provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: 'other-model' })),
      });
      expect(refused.statusCode).not.toBe(200);
    });

    it('refuses a bound (paid) request locally when servePaid is false, even dispatched directly bypassing pool-side routing', async () => {
      await setup({ free: true });
      const worker = startWorker({ servePaid: false, channelVerifier: async () => true });
      await waitFor(() => provider.services.includes(SERVICE));
      const { request } = await buyerSeal('paid-refused', false);
      const failed = await new Promise<Error>((resolve) => {
        pool.dispatch([worker.address.toLowerCase()], SERVICE, request, { onStart: () => {}, onChunk: () => {}, onEnd: () => {}, onError: resolve });
      });
      expect(failed.message).toMatch(/does not serve paid requests/);
    });

    it('PoolWorker defaults to accepting paid requests when servePaid is left unset, same as it always did', async () => {
      // PoolWorker always serializes servePaid on the wire (computed from `!== false`, so true
      // when its own option is left unset) — this exercises that default, not a hello that
      // actually omits the field; the next test connects directly to do that.
      await setup({ free: true });
      startWorker({ services: { 'other-model': LOCAL_MODEL } });
      await waitFor(() => provider.services.includes('other-model'));
      expect(pool.workerSummaries()).toMatchObject([{ services: ['other-model'] }]);
    });

    it('a hello that omits servePaid entirely (a worker older than the field) is still welcomed for a paid service, the same way one with servePaid:true would be', async () => {
      // Unlike the test above, this connects directly and omits the field entirely, the way a
      // worker that predates it would, rather than exercising PoolWorker's own default.
      await setup({ free: true });
      const signer = Wallet.createRandom();
      const key = workerKeyHex(generateWorkerEncryptionKey().publicKey);
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const ws = new WebSocket(poolUrl);
      const welcome = await new Promise<{ accepted: string[]; rejected: string[] }>((resolve) => {
        ws.on('message', async (data) => {
          const frame = parsePoolFrame(data.toString());
          if (frame?.t === 'prove') ws.send(JSON.stringify({ t: 'proof', id: frame.id, evidence: testSpark.prove(frame.challenge, { serviceKey: Buffer.from(key, 'hex') }) }));
          if (frame?.t === 'challenge') {
            ws.send(JSON.stringify({
              t: 'hello',
              address: signer.address,
              signature: await signer.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
              services: ['other-model'],
              maxConcurrency: 1,
              serveFree: true,
              // servePaid intentionally omitted.
              encryption: { key, expires, certificate: await signer.signMessage(workerKeyCertificateMessage(SELLER, key, expires)) },
              proof: testSpark.claim,
            }));
          } else if (frame?.t === 'welcome') {
            resolve(frame);
          }
        });
      });
      expect(welcome.accepted).toContain('other-model');
      expect(welcome.rejected).not.toContain('other-model');
      ws.close();
    });

    it('serves zero-channel requests only for a model the pool prices at zero', async () => {
      await setup({ verifyOnJoin: false });
      startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const { certificate, request } = await freeRequest('not-free');
      const requests = upstream.requests.length;
      // The seller's provider refuses it for a paid service…
      const refused = await provider.handleRequest(request);
      expect(refused.statusCode).toBe(428);
      expect(JSON.parse(dec(refused.body)).error.code).toBe('channel_binding_required');
      // …and a worker refuses one a pool sends anyway, since its welcome price is not zero.
      expect((await dispatchError(certificate.worker, request)).message).toMatch(/prices qwen3-30b-a3b above zero/);
      expect(upstream.requests).toHaveLength(requests);
    });

    it('refuses a free service bound to a payment channel, and an unsigned zero-channel request', async () => {
      await setup({ verifyOnJoin: false, free: true });
      startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const { request } = await buyerSeal('free-with-channel', false);
      const refused = await provider.handleRequest(request);
      expect(refused.statusCode).toBe(428);
      expect(JSON.parse(dec(refused.body)).error.message).toMatch(/bound to no payment channel/);
      // A zero-channel binding whose signature does not recover to its buyer is no binding: a worker refuses it.
      const { certificate, request: signed } = await freeRequest('forged');
      const outer = JSON.parse(dec(signed.body));
      outer.antseed_e2e.buyer = Wallet.createRandom().address;
      const forged = { ...signed, body: enc(outer) };
      const requests = upstream.requests.length;
      expect((await dispatchError(certificate.worker, forged)).message).toMatch(/signed by the buyer/);
      expect(upstream.requests).toHaveLength(requests);
    });
  });

  it('refuses a channel the chain shows belongs to someone else, from the first request on', async () => {
    await setup({ verifyOnJoin: false });
    let lookups = 0;
    startWorker({ channelVerifier: async () => { lookups++; return false; } });
    await waitFor(() => provider.services.includes(SERVICE));
    for (const id of ['c1', 'c2']) {
      const refused = await provider.handleRequest((await buyerSeal(id, false)).request);
      expect(refused.statusCode).toBe(WORKER_UNAVAILABLE);
      expect(dec(refused.body)).toContain('does not belong');
    }
    expect(lookups).toBe(1);
    expect(upstream.requests.filter((r) => r.body['max_tokens'] !== 16)).toHaveLength(0);
  });

  it('serves a verified channel only to its buyer, reading it for each of its requests', async () => {
    await setup({ verifyOnJoin: false });
    const lookups: string[] = [];
    startWorker({ channelVerifier: async (_channel, from) => { lookups.push(from); return from === buyer.address.toLowerCase(); } });
    await waitFor(() => provider.services.includes(SERVICE));
    expect((await provider.handleRequest((await buyerSeal('v1', false)).request)).statusCode).toBe(200);
    expect((await provider.handleRequest((await buyerSeal('v2', false)).request)).statusCode).toBe(200);
    // Another signer naming the same channel (the pool itself, say) is refused without a read.
    const refused = await provider.handleRequest((await buyerSeal('v3', false, Wallet.createRandom())).request);
    expect(refused.statusCode).toBe(WORKER_UNAVAILABLE);
    expect(dec(refused.body)).toContain('does not belong');
    expect(lookups).toEqual([buyer.address.toLowerCase(), buyer.address.toLowerCase()]);
  });

  it('serves buyers after resuming when it joined paused, so its welcome offered no services', async () => {
    await setup({ verifyOnJoin: false });
    const worker = startWorker({ paused: true });
    await waitFor(() => pool.workerSummaries().length === 1);
    expect(provider.services).not.toContain(SERVICE);
    worker.setPaused(false);
    await waitFor(() => provider.services.includes(SERVICE));
    // The welcome carried every catalog price, so the resumed worker can check this buyer pays.
    expect((await provider.handleRequest((await buyerSeal('r1', false)).request)).statusCode).toBe(200);
  });

  it('does not let another signer\'s refused check refuse the channel\'s buyer', async () => {
    await setup({ verifyOnJoin: false });
    const lookups: string[] = [];
    startWorker({ channelVerifier: async (_channel, from) => { lookups.push(from); return from === buyer.address.toLowerCase(); } });
    await waitFor(() => provider.services.includes(SERVICE));
    const intruder = Wallet.createRandom();
    expect((await provider.handleRequest((await buyerSeal('i1', false, intruder)).request)).statusCode).toBe(WORKER_UNAVAILABLE);
    expect((await provider.handleRequest((await buyerSeal('i2', false, intruder)).request)).statusCode).toBe(WORKER_UNAVAILABLE);
    expect((await provider.handleRequest((await buyerSeal('i3', false)).request)).statusCode).toBe(200);
    expect(lookups).toEqual([intruder.address.toLowerCase(), buyer.address.toLowerCase()]);
  });

  it('never serves full requests on a channel that is not on-chain', async () => {
    await setup({ verifyOnJoin: false });
    let lookups = 0;
    startWorker({ channelVerifier: async () => { lookups++; return null; }, channelWaitMs: 50 });
    await waitFor(() => provider.services.includes(SERVICE));
    const before = upstream.requests.length;
    for (const id of ['p1', 'p2', 'p3']) {
      const refused = await provider.handleRequest((await buyerSeal(id, false)).request);
      expect(refused.statusCode).toBe(WORKER_UNAVAILABLE);
      expect(dec(refused.body)).toContain('not on-chain');
    }
    // Each request looked again (it may have appeared since), and none reached the model.
    expect(lookups).toBe(3);
    expect(upstream.requests.length).toBe(before);
  });

  it('waits for a fresh reserve to show on-chain, sharing one lookup between requests', async () => {
    await setup({ verifyOnJoin: false });
    let lookups = 0;
    startWorker({ channelVerifier: async () => (++lookups < 2 ? null : true), channelWaitMs: 3_000 });
    await waitFor(() => provider.services.includes(SERVICE));
    const [a, b] = await Promise.all([buyerSeal('f1', false), buyerSeal('f2', false)]);
    const responses = await Promise.all([provider.handleRequest(a.request), provider.handleRequest(b.request)]);
    expect(responses.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(lookups).toBe(2);
  });

  it('gives up on a lookup that hangs', async () => {
    await setup({ verifyOnJoin: false });
    startWorker({ channelVerifier: () => new Promise(() => {}), channelWaitMs: 100 });
    await waitFor(() => provider.services.includes(SERVICE));
    const refused = await provider.handleRequest((await buyerSeal('h1', false)).request);
    expect(dec(refused.body)).toContain('not on-chain');
  });

  it('does not reconnect once stopped during the reconnect backoff', async () => {
    await setup();
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    let connections = 0;
    server.on('connection', (socket) => { connections++; socket.terminate(); });
    const worker = upstreamWorker({
      poolUrl: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
      baseUrl: 'http://127.0.0.1:1',
      services: { [SERVICE]: LOCAL_MODEL },
      privateKey: Wallet.createRandom().privateKey,
      log: () => {},
    });
    worker.start();
    await waitFor(() => connections === 1);
    // The pool dropped it; it is now waiting 1 s to reconnect.
    await new Promise((resolve) => setTimeout(resolve, 100));
    worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(connections).toBe(1);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('withdraws services while the owner pauses the worker', async () => {
    await setup();
    const worker = startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    worker.setPaused(true);
    await waitFor(() => provider.services.length === 0);
    worker.setPaused(false);
    await waitFor(() => provider.services.includes(SERVICE));
  });

  it('keeps a worker out of rotation when it fails the join check', async () => {
    await setup();
    upstream.server.removeAllListeners('request');
    upstream.server.on('request', (_req, res) => { res.writeHead(500).end('broken'); });
    startWorker();
    await waitFor(() => pool.workerSummaries().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.services).toEqual([]);
  });

  it('rejects a hello whose signature does not match, or whose key is certified for another seller', async () => {
    await setup();
    const attempt = async (signer: Wallet, claimed: string, certSeller: string): Promise<number> => {
      const ws = new WebSocket(poolUrl);
      const key = workerKeyHex(generateWorkerEncryptionKey().publicKey);
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
      ws.on('message', async (data) => {
        const frame = parsePoolFrame(data.toString());
        if (frame?.t === 'prove') ws.send(JSON.stringify({ t: 'proof', id: frame.id, evidence: testSpark.prove(frame.challenge, { serviceKey: Buffer.from(key, 'hex') }) }));
        if (frame?.t !== 'challenge') return;
        ws.send(JSON.stringify({
          t: 'hello',
          address: claimed,
          signature: await signer.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
          services: [SERVICE],
          maxConcurrency: 1,
          serveFree: true,
          encryption: { key, expires, certificate: await signer.signMessage(workerKeyCertificateMessage(certSeller, key, expires)) },
          proof: testSpark.claim,
        }));
      });
      return closed;
    };
    const impostor = Wallet.createRandom();
    expect(await attempt(impostor, Wallet.createRandom().address, SELLER)).toBe(4003);
    expect(await attempt(impostor, impostor.address, Wallet.createRandom().address)).toBe(4003);
    expect(pool.workerSummaries()).toEqual([]);
  });

  it('rejects an oversized agent name before writing anything, and writes no rank for an unknown wallet\'s join', async () => {
    await setup({ verifyOnJoin: false });
    const hello = async (signer: Wallet, agent: string): Promise<number | null> => {
      const ws = new WebSocket(poolUrl);
      const key = workerKeyHex(generateWorkerEncryptionKey().publicKey);
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const closed = new Promise<number | null>((resolve) => {
        ws.on('close', (code) => resolve(code));
        ws.on('message', (data) => { if (parsePoolFrame(data.toString())?.t === 'welcome') { ws.close(); resolve(null); } });
      });
      ws.on('message', async (data) => {
        const frame = parsePoolFrame(data.toString());
        if (frame?.t === 'prove') ws.send(JSON.stringify({ t: 'proof', id: frame.id, evidence: testSpark.prove(frame.challenge, { serviceKey: Buffer.from(key, 'hex') }) }));
        if (frame?.t !== 'challenge') return;
        ws.send(JSON.stringify({
          t: 'hello',
          address: signer.address,
          signature: await signer.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
          services: [SERVICE],
          maxConcurrency: 1,
          serveFree: true,
          encryption: { key, expires, certificate: await signer.signMessage(workerKeyCertificateMessage(SELLER, key, expires)) },
          proof: testSpark.claim,
          agent,
        }));
      });
      return closed;
    };
    const rows = (table: string): number => (new Database(join(dir, 'ledger.db'), { readonly: true }).prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(await hello(Wallet.createRandom(), 'x'.repeat(MAX_AGENT_BYTES + 1))).toBe(4003);
    // Counted in bytes, not characters.
    expect(await hello(Wallet.createRandom(), 'é'.repeat(MAX_AGENT_BYTES / 2 + 1))).toBe(4003);
    expect(rows('connections')).toBe(0);
    expect(await hello(Wallet.createRandom(), 'a'.repeat(MAX_AGENT_BYTES))).toBeNull();
    expect(rows('connections')).toBe(1);
    expect(rows('worker_rank')).toBe(0);
  });

  it('only lets allow-listed workers join', async () => {
    const allowed = Wallet.createRandom();
    await setup({ verifyOnJoin: false, allowedWorkers: new Set([allowed.address.toLowerCase()]) });
    startWorker();
    startWorker({ key: allowed.privateKey });
    await waitFor(() => provider.services.includes(SERVICE));
    expect(pool.workerSummaries().map((w) => w.address)).toEqual([allowed.address.toLowerCase()]);
  });

  it('spreads assignments across workers', async () => {
    await setup({ verifyOnJoin: false });
    startWorker();
    startWorker();
    await waitFor(() => pool.workerSummaries().length === 2);
    const requests = await Promise.all([1, 2, 3, 4].map((n) => buyerSeal(`s${n}`, false)));
    const responses = await Promise.all(requests.map((r) => provider.handleRequest(r.request)));
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    expect(pool.capacity()).toEqual({ current: 0, max: 4 });
  });

  it('stops assigning a worker whose certificate is about to expire, and reconnects it to renew', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    // Hours pass in one step below: the pool's own challenges are left out of it.
    await setup({ verifyOnJoin: false, proofIntervalMs: 2 ** 31 - 1 });
    startWorker();
    await waitFor(() => provider.services.includes(SERVICE));
    const first = await assign();

    // An hour before expiry the pool closes the connection; the worker reconnects with a fresh certificate.
    await vi.advanceTimersByTimeAsync((first.expires - Math.floor(Date.now() / 1000) - 3600) * 1000 + 1000);
    let renewed = first;
    for (let i = 0; i < 100 && renewed.expires === first.expires; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const response = await provider.handleControlRequest({
        requestId: 'renew', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
      });
      if (response.statusCode === 200) renewed = (JSON.parse(dec(response.body)) as { workers: WorkerKeyCertificate[] }).workers[0]!;
    }
    expect(renewed.worker).toBe(first.worker);
    expect(renewed.expires).toBeGreaterThan(first.expires);

    // A certificate buyers would stop using within 5 minutes is never handed out.
    vi.setSystemTime((renewed.expires - 200) * 1000);
    const response = await provider.handleControlRequest({
      requestId: 'late', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })),
    });
    expect(response.statusCode).toBe(503);
  });

  describe('the proof a worker joins with', () => {
    type Fault = 'no-claim' | 'self-report' | 'other-machine' | 'other-key' | 'replayed' | 'silent';

    /** Joins a bare worker that falls short by `fault`; resolves with the close code and the pool's error. */
    async function join(fault?: Fault): Promise<{ code: number | null; error: string }> {
      const signer = Wallet.createRandom();
      const sealed = generateWorkerEncryptionKey();
      const key = workerKeyHex(sealed.publicKey);
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const ws = new WebSocket(poolUrl);
      let error = '';
      return new Promise((resolve) => {
        ws.on('close', (code) => resolve({ code, error }));
        ws.on('message', async (data) => {
          const frame = parsePoolFrame(data.toString());
          if (frame?.t === 'challenge') {
            const proof = fault === 'no-claim' ? undefined
              : fault === 'self-report' ? { type: 'mac-self-report', identity: { sip: 'true' } }
                : fault === 'other-machine' ? createTestSealedSpark().claim : testSpark.claim;
            ws.send(JSON.stringify({
              t: 'hello',
              address: signer.address,
              signature: await signer.signMessage(workerAuthMessage(frame.pool, frame.nonce)),
              services: [SERVICE],
              maxConcurrency: 1,
              serveFree: true,
              encryption: { key, expires, certificate: await signer.signMessage(workerKeyCertificateMessage(SELLER, key, expires)) },
              ...(proof ? { proof } : {}),
              // What the Mac app sends: a report of its own hardening, which counts for nothing.
              attestation: { sip: true, hardenedRuntime: true },
            }));
          } else if (frame?.t === 'prove') {
            if (fault === 'silent') return;
            const challenge = fault === 'replayed' ? { ...frame.challenge, nonce: '00'.repeat(32) } : frame.challenge;
            const evidence = fault === 'other-key' ? testSpark.prove(challenge) : testEvidence(challenge, sealed);
            ws.send(JSON.stringify({ t: 'proof', id: frame.id, evidence }));
          } else if (frame?.t === 'error') {
            error = frame.message;
          } else if (frame?.t === 'welcome') {
            ws.close();
            resolve({ code: null, error });
          }
        });
      });
    }

    it('admits a worker that proves its key is held by a referenced machine', async () => {
      await setup({ verifyOnJoin: false });
      expect((await join()).code).toBeNull();
    });

    it.each<[string, Fault, RegExp]>([
      ['claims no proof', 'no-claim', /claims no proof/],
      ['only reports its own hardening', 'self-report', /unknown proof type/],
      ['is a machine no reference names', 'other-machine', /not one a reference names/],
      ['proves another key than the one it certified', 'other-key', /another key/],
      ['answers another challenge', 'replayed', /another nonce/],
      ['never answers the challenge', 'silent', /in time/],
    ])('refuses the join of a worker that %s', async (_name, fault, reason) => {
      await setup({ verifyOnJoin: false, proofTimeoutMs: 100 });
      const result = await join(fault);
      expect(result.code).toBe(4003);
      expect(result.error).toMatch(reason);
      expect(pool.workerSummaries()).toEqual([]);
      expect(provider.services).toEqual([]);
    });

    it('refuses every worker without a reference of its own', async () => {
      await setup({ verifyOnJoin: false, trust: {} });
      expect((await join()).error).toMatch(/no reference for a sealed DGX Spark/);
      expect(pool.workerSummaries()).toEqual([]);
    });

    it('disconnects a worker that no longer proves its machine', async () => {
      await setup({ verifyOnJoin: false, proofIntervalMs: 50, proofTimeoutMs: 100 });
      const server = startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      // Its next answers have no evidence behind them.
      server.service.encryptionKey = generateWorkerEncryptionKey();
      await waitFor(() => logs.some((line) => line.includes('no longer proves its machine')));
      await waitFor(() => provider.services.length === 0);
    });

    it('relays a buyer\'s challenge to the worker and returns its evidence unread', async () => {
      await setup({ verifyOnJoin: false });
      const worker = startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const made = beginWorkerProof(testSpark.claim, { worker: worker.address, key: workerKeyHex(worker.service.encryptionKey.publicKey), pool: SELLER, expires: 0, certificate: '0x' }, TEST_TRUST);
      const ask = (prove: unknown) => provider.handleControlRequest({
        requestId: 'prove', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model: SERVICE, prove }),
      });
      const response = await ask({ worker: worker.address, challenge: made.challenge });
      expect(response.statusCode).toBe(200);
      expect(made.verify((JSON.parse(dec(response.body)) as { evidence: unknown }).evidence).receiptKey).toBe(testSigning.publicKey.toString('hex'));
      expect((await ask({ worker: Wallet.createRandom().address, challenge: made.challenge })).statusCode).toBe(503);
      expect((await ask({ worker: 'nobody', challenge: made.challenge })).statusCode).toBe(400);
    });

    it('assigns a sealed Spark only to a buyer whose references name its TPM chip', async () => {
      await setup({ verifyOnJoin: false });
      const worker = startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const assign = (policy: unknown) => provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE, policy })),
      });
      // A buyer with a reference for another machine would refuse this one: it must not take a place in its shortlist.
      expect((await assign({ chips: ['ab'.repeat(32)] })).statusCode).toBe(503);
      const named = await assign({ chips: ['ab'.repeat(32), ...testSpark.reference.chips] });
      expect((JSON.parse(dec(named.body)) as { workers: Array<{ worker: string }> }).workers.map((w) => w.worker.toLowerCase())).toEqual([worker.address.toLowerCase()]);
      // A buyer of an earlier release that requires an Apple-verified Mac is not sent a Spark it cannot check.
      expect((await assign({ appleVerifiedBoundMacs: true })).statusCode).toBe(503);
      expect((await assign({ chips: ['not-a-chip'] })).statusCode).toBe(400);
    });

    it('sends a sealed Spark only to a buyer that says it can challenge one', async () => {
      await setup({ verifyOnJoin: false });
      startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const assign = (body: Record<string, unknown>) => provider.handleControlRequest({
        requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model: SERVICE, ...body }),
      });
      // A buyer of an earlier release sends no policy, or one that names no proof type. It would encrypt
      // to whatever it is sent without challenging it, so it is sent no Spark.
      expect((await assign({})).statusCode).toBe(503);
      expect((await assign({ policy: { workers: [workers[0]!.address] } })).statusCode).toBe(503);
      expect((await assign({ policy: { proofs: ['sealed-spark'] } })).statusCode).toBe(200);
    });

    it('passes on only a challenge of the expected shape, so a buyer cannot flood a worker through it', async () => {
      await setup({ verifyOnJoin: false });
      const worker = startWorker();
      await waitFor(() => provider.services.includes(SERVICE));
      const made = beginWorkerProof(testSpark.claim, { worker: worker.address, key: workerKeyHex(worker.service.encryptionKey.publicKey), pool: SELLER, expires: 0, certificate: '0x' }, TEST_TRUST);
      const ask = (challenge: unknown) => provider.handleControlRequest({
        requestId: 'prove', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model: SERVICE, prove: { worker: worker.address, challenge } }),
      });
      for (const malformed of [
        { ...made.challenge, ['x'.repeat(1_000_000)]: '1' },  // a field under a name of any size
        { ...made.challenge, extra: 'field' },
        { ...made.challenge, nonce: 'f'.repeat(65) },
        { ...made.challenge, credential: 'A'.repeat(5000) },
        { ...made.challenge, credential: 'not base64!' },
        { credential: made.challenge['credential'] },
      ]) {
        expect((await ask(malformed)).statusCode).toBe(400);
      }
      // The worker never saw them, is still connected, and answers a well-formed one.
      expect(provider.services).toContain(SERVICE);
      expect((await ask(made.challenge)).statusCode).toBe(200);
    });
  });
});
