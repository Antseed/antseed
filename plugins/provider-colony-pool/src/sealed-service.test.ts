import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SerializedHttpRequest, SerializedHttpResponseChunk } from '@antseed/node';
import {
  beginWorkerProof,
  generateWorkerEncryptionKey,
  openRequest,
  sealRequest,
  WORKER_ASSIGN_PATH,
  workerKeyHex,
  type WorkerEncryptionKey,
  type WorkerAssignment,
  type WorkerKeyCertificate,
} from '@antseed/node/worker-e2e';
import { decodeBody, encodeBody, MAX_BUFFERED_RESPONSE_BYTES } from './protocol.js';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { SEALED_SERVICE_PROTOCOL, sealedService, type SealedService } from './sealed-service.js';
import { ComputeWindowScheduler, parseComputeWindows } from './engine/compute-windows.js';
import { TEST_TRUST, testEvidence, testSigning, testSpark, challengingBuyer } from './proven.testing.js';
import { PoolWorker, type PoolWorkerOptions } from './worker.js';

const SERVICE = 'deepseek-v4.1-flash';
const SELLER = '0x00000000000000000000000000000000000000aa';
const PROMPT = 'my private prompt';
const ANSWER = 'my private answer';
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 };

/** A stand-in for the sealed service: it alone holds the decryption key, and seals a fixed answer. */
class FakeSealedService {
  key: WorkerEncryptionKey = generateWorkerEncryptionKey();
  serving = true;
  /** A line it answers the next buyer request with, instead of serving it. */
  failure: string | null = null;
  /** How many of the next pool checks it takes and never answers. */
  stallChecks = 0;
  /** A model whose next pool check it takes and never answers. */
  stallModelOnce: string | null = null;
  /** Takes connections and answers nothing, as a hung service or tunnel does. */
  hung = false;
  /** Ends answers after their status, with no data. */
  empty = false;
  /** Challenges it answered: the pool's and buyers'. */
  challenges = 0;
  /** The protocol version it speaks. */
  protocol = SEALED_SERVICE_PROTOCOL;
  /** What it opened: the worker's `check` flag and the buyer's body. */
  readonly opened: Array<{ check: boolean; body: Record<string, unknown> }> = [];
  private readonly server: Server = createServer((socket) => this.accept(socket));

  private accept(socket: Socket): void {
    let buffered = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('data', (chunk: string) => {
      buffered += chunk;
      if (buffered.endsWith('\n')) this.answer(socket, JSON.parse(buffered) as Record<string, unknown>);
    });
  }

  private answer(socket: Socket, request: Record<string, unknown>): void {
    const line = (reply: unknown) => socket.write(`${JSON.stringify(reply)}\n`);
    const publicHex = workerKeyHex(this.key.publicKey);
    if (this.hung) return;
    // As the real service does: a request of another protocol version is refused by name.
    if (request['v'] !== this.protocol) {
      line({ error: 'unsupported_version', v: this.protocol });
    } else if (request['op'] === 'identity') {
      line({ ...testSpark.identity });
    } else if (request['op'] === 'attest') {
      this.challenges++;
      line(testEvidence({ nonce: request['nonce'] as string, credential: request['credential'] as string }, this.key));
    } else if (request['op'] === 'key') {
      line({ serviceKey: publicHex, signingKey: testSigning.publicKey.toString('hex'), serving: this.serving });
    } else if (request['key'] !== publicHex) {
      line({ error: 'key_changed' });
    } else if (!this.serving) {
      line({ error: 'RuntimeError' });
    } else if (!request['check'] && this.failure !== null) {
      socket.write(`${this.failure}\n`);
    } else if (request['check'] && this.stallChecks > 0) {
      this.stallChecks--;
      return;
    } else if (request['check'] && this.stallModelOnce !== null && (JSON.parse(dec(openRequest(decodeBody(request['body'] as string), request['worker'] as string, this.key).body)) as { model: string }).model === this.stallModelOnce) {
      this.stallModelOnce = null;
      return;
    } else if (this.empty) {
      line({ accepted: true });
      line({ status: 200, contentType: 'application/json' });
      line({ end: true });
    } else {
      const opened = openRequest(decodeBody(request['body'] as string), request['worker'] as string, this.key);
      const body = JSON.parse(dec(opened.body)) as Record<string, unknown>;
      this.opened.push({ check: request['check'] as boolean, body });
      line({ accepted: true });
      if (body['stream'] === true) {
        line({ status: 200, contentType: 'text/event-stream' });
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`;
        line({ data: encodeBody(opened.sealer.pushStream(Buffer.from(sse), 200)) });
        line({ data: encodeBody(opened.sealer.finishStream(200)) });
      } else {
        line({ status: 200, contentType: 'application/json' });
        // The pool's join check expects to be told "ready".
        const content = request['check'] ? 'Ready.' : ANSWER;
        const answer = enc({ choices: [{ message: { role: 'assistant', content } }], usage });
        line({ data: encodeBody(opened.sealer.sealBody(answer, 200)) });
      }
      line({ end: true });
    }
    socket.end();
  }

  async start(port = 0): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    return `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const WAIT = { timeout: 5_000, interval: 20 };

describe('worker in front of a sealed service', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let service: FakeSealedService;
  let worker: PoolWorker;
  let startWorker: (services?: string[], opts?: Partial<PoolWorkerOptions>) => void;
  let address: string;
  const buyer = Wallet.createRandom();
  const lines: string[] = [];

  beforeEach(async () => {
    lines.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'colony-sealed-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
    service = new FakeSealedService();
    address = await service.start();
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 4 };
    pool = new ColonyPool({
      ...TEST_TRUST,
      poolId: 'test-pool', seller: SELLER, catalog: [SERVICE, 'paid-model', 'other-model'], prices: { [SERVICE]: free, 'paid-model': paid, 'other-model': free },
      workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1', verifyOnJoin: true, acceptTimeoutMs: 300,
    });
    provider = new ColonyPoolProvider({
      pool, ledger, pricing: { defaults: paid, services: { [SERVICE]: free } }, workerShareBps: 9000, maxConcurrency: 8,
    });
    const poolUrl = `ws://127.0.0.1:${await pool.start()}`;
    startWorker = (services = [SERVICE], opts = {}) => {
      worker = new PoolWorker({
        poolUrl,
        sealedService: sealedService(address),
        services,
        privateKey: Wallet.createRandom().privateKey,
        channelVerifier: async () => true,
        log: (line) => lines.push(line),
        ...opts,
      });
      worker.start();
    };
    startWorker();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
  });

  afterEach(async () => {
    worker.stop();
    await pool.stop();
    await service.stop();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function assign(model = SERVICE): Promise<WorkerKeyCertificate | undefined> {
    const response = await provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model })),
    });
    return (JSON.parse(dec(response.body)) as { workers?: WorkerKeyCertificate[] }).workers?.[0];
  }

  async function freeRequest(id: string, stream = false) {
    const certificate = (await assign())!;
    const sealed = await sealRequest({
      body: enc({ model: SERVICE, stream, max_tokens: 4000, messages: [{ role: 'user', content: PROMPT }] }),
      worker: certificate.worker, workerKey: certificate.key,
      buyer: { address: buyer.address, signMessage: (m) => buyer.signMessage(m) },
    });
    const request: SerializedHttpRequest = {
      requestId: id, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: sealed.body,
    };
    return { certificate, sealed, request };
  }

  it('certifies the service key and relays a free answer it cannot read', async () => {
    // The join check went to the service, marked as a check.
    expect(service.opened[0]?.check).toBe(true);
    const { certificate, sealed, request } = await freeRequest('free-1');
    expect(certificate.key).toBe(workerKeyHex(service.key.publicKey));
    const response = await provider.handleRequest(request);
    expect(dec(response.body)).not.toContain(ANSWER);
    expect(dec(sealed.opener.openBody(response.body, response.statusCode))).toContain(ANSWER);
    expect(service.opened.at(-1)).toMatchObject({ check: false, body: { max_tokens: 4000, messages: [{ content: PROMPT }] } });
    expect(ledger.stats(worker.address).earnedTotal).toBe('0');
    expect(lines.join('\n')).not.toContain(PROMPT);
  });

  it('relays a stream', async () => {
    const { sealed, request } = await freeRequest('free-stream', true);
    const chunks: Uint8Array[] = [];
    await provider.handleRequestStream!(request, {
      onResponseStart: (start) => { chunks.push(start.body); },
      onResponseChunk: (chunk: SerializedHttpResponseChunk) => { chunks.push(chunk.data); },
    });
    const sealedStream = Buffer.concat(chunks);
    expect(dec(sealedStream)).not.toContain(ANSWER);
    expect(dec(sealed.opener.pushStream(sealedStream, 200))).toContain(ANSWER);
    expect(sealed.opener.verified).toBe(true);
  });

  it('names the version of the service\'s protocol, and says so when the service speaks another', async () => {
    // Every request so far was answered: the service refuses one that does not name its version.
    await expect(sealedService(address).key()).resolves.toMatchObject({ serving: true });
    service.protocol = SEALED_SERVICE_PROTOCOL + 1;
    await expect(sealedService(address).key()).rejects.toThrow(`speaks protocol ${SEALED_SERVICE_PROTOCOL + 1}, this worker ${SEALED_SERVICE_PROTOCOL}`);
  });

  it('offers paid services too: the receipt the service signs says what an answer is owed', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    startWorker([SERVICE, 'paid-model']);
    await vi.waitFor(() => expect(provider.services).toContain('paid-model'), WAIT);
    expect(await assign('paid-model')).toBeDefined();
  });

  it('offers no paid service once told to serve free requests only', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    startWorker([SERVICE, 'paid-model'], { servePaid: false });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    expect(provider.services).not.toContain('paid-model');
  });

  it('rejoins with the new key once the service rebooted', async () => {
    const stale = await freeRequest('stale');
    service.key = generateWorkerEncryptionKey();
    const refused = await provider.handleRequest(stale.request);
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    await vi.waitFor(() => expect(lines.some((line) => line.includes('has a new key'))).toBe(true), WAIT);
    // The pool's join check after the rejoin is sealed to the key the worker certified then, which only the
    // rebooted service's new private key opens. (Buyers wait out the bench for the failed request.)
    await expect.poll(() => service.opened.filter((request) => request.check).length, { timeout: 10_000 }).toBe(2);
  }, 20_000);

  it('rejoins only once a rebooted service can serve', async () => {
    const stale = await freeRequest('stale-loading');
    service.key = generateWorkerEncryptionKey();
    service.serving = false;
    await provider.handleRequest(stale.request);
    await vi.waitFor(() => expect(lines.some((line) => line.includes('is not serving yet'))).toBe(true), WAIT);
    service.serving = true;
    // The pool checks a worker once, on joining: joined too early, it would never be checked again.
    await expect.poll(() => service.opened.filter((request) => request.check).length, { timeout: 10_000 }).toBe(2);
  }, 20_000);

  it.each([
    ['stops listening', async () => { await service.stop(); }, async () => { await service.start(Number(address.split(':')[1])); }],
    ['stops serving', async () => { service.serving = false; }, async () => { service.serving = true; }],
  ])('leaves the pool while a service it joined with %s, and comes back', async (_, fail, recover) => {
    const { request } = await freeRequest('free-outage');
    await fail();
    await expect(provider.handleRequest(request).then((r) => r.statusCode >= 400, () => true)).resolves.toBe(true);
    await expect.poll(() => provider.services, WAIT).not.toContain(SERVICE);
    await recover();
    await expect.poll(() => provider.services, { timeout: 10_000 }).toContain(SERVICE);
  }, 20_000);

  it.each([
    ['an error naming the prompt', JSON.stringify({ error: `engine failed on: ${PROMPT}` })],
    ['a line that is not JSON', `${PROMPT} is not JSON`],
  ])('sends the pool a fixed message for %s', async (_, failure) => {
    const { request } = await freeRequest('free-failure');
    service.failure = failure;
    const error = await provider.handleRequest(request).then((response) => dec(response.body), (err: Error) => err.message);
    expect(error).toContain('The sealed service failed the request');
    expect(error).not.toContain('private');
  });

  it('rejoins, backing off, when the pool gives up on a join check', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    service.stallChecks = 2;
    startWorker([SERVICE]);
    // No buyer request prompts it: the pool routes none to a worker whose check it cancelled.
    await expect.poll(() => provider.services, { timeout: 15_000 }).toContain(SERVICE);
    expect(lines.filter((line) => line.includes('did not answer a pool check')).map((line) => line.split(' in ')[1])).toEqual(['1s', '2s']);
  }, 30_000);

  it('stays in the pool when a later health probe is cancelled', async () => {
    service.stallChecks = 1;
    await expect(pool.probe(SERVICE, enc({ model: SERVICE, messages: [] }), 'probe-slow')).rejects.toThrow(/did not take the request/);
    // Past the first rejoin's delay.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(lines.filter((line) => line.includes('disconnected'))).toEqual([]);
    expect(provider.services).toContain(SERVICE);
  });

  it('rejoins for a later service whose check stalls after another passed', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    service.stallModelOnce = 'other-model';
    startWorker([SERVICE, 'other-model']);
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    await expect.poll(() => provider.services, { timeout: 10_000 }).toContain('other-model');
    expect(provider.services).toContain(SERVICE);
  }, 20_000);

  it('leaves the pool when a cancelled buyer request finds the service hung', async () => {
    const { request } = await freeRequest('free-hung');
    service.hung = true;
    await expect(provider.handleRequest(request).then((r) => r.statusCode >= 400, () => true)).resolves.toBe(true);
    // The service gets 10 seconds to say what it is.
    await expect.poll(() => provider.services, { timeout: 15_000, interval: 100 }).not.toContain(SERVICE);
    expect(lines.some((line) => line.includes('is unreachable'))).toBe(true);
  }, 30_000);

  it('fails a request whose answer ends with no data', async () => {
    const { request } = await freeRequest('free-empty');
    service.empty = true;
    await expect(provider.handleRequest(request)).rejects.toThrow(/sealed service failed the request/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.services).toContain(SERVICE);
  });
  /** The error a worker answers a request the pool sends it directly with. */
  function dispatchError(workerAddress: string, request: SerializedHttpRequest): Promise<Error> {
    return new Promise<Error>((resolve) => {
      pool.dispatch([workerAddress], SERVICE, request, { onStart: () => {}, onChunk: () => {}, onEnd: () => {}, onError: resolve });
    });
  }

  it('relays the pool\'s and a buyer\'s challenges to the service', async () => {
    expect(service.challenges).toBe(1);
    const certificate = (await assign()) as WorkerKeyCertificate & { proof: unknown };
    const made = beginWorkerProof(certificate.proof, certificate as WorkerAssignment, TEST_TRUST);
    const response = await provider.handleControlRequest({
      requestId: 'prove', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {},
      body: enc({ model: SERVICE, prove: { worker: certificate.worker, challenge: made.challenge } }),
    });
    expect(made.verify((JSON.parse(dec(response.body)) as { evidence: unknown }).evidence).receiptKey).toBe(testSigning.publicKey.toString('hex'));
    expect(service.challenges).toBe(2);
  });

  it('refuses an unsigned request that is not one of the pool\'s checks', async () => {
    const certificate = (await assign())!;
    const sealed = await sealRequest({ body: enc({ model: SERVICE, messages: [] }), worker: certificate.worker, workerKey: certificate.key });
    const request = { requestId: 'unsigned', method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body };
    expect((await dispatchError(certificate.worker, request)).message).toMatch(/signed by the buyer/);
    expect(service.opened.filter((opened) => !opened.check)).toHaveLength(0);
  });

  it('serves a signed request once, and no more an hour than it is told to', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    startWorker([SERVICE], { freePerHour: 1 });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    const { certificate, request } = await freeRequest('once');
    expect((await provider.handleRequest(request)).statusCode).toBe(200);
    expect((await dispatchError(certificate.worker, request)).message).toMatch(/already served/);
    const next = await freeRequest('next');
    expect((await dispatchError(next.certificate.worker, next.request)).message).toMatch(/Free request limit/);
  });

  it('pings a worker that is still proving itself, so a slow proof is not taken for a vanished pool', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    (pool as unknown as { opts: { heartbeatIntervalMs?: number } }).opts.heartbeatIntervalMs = 50;
    const client = sealedService(address);
    const slow = { ...client, attest: async (challenge: { nonce: string; credential: string }) => { await new Promise((resolve) => setTimeout(resolve, 900)); return client.attest(challenge); } };
    const lines: string[] = [];
    startWorker([SERVICE], { sealedService: slow, poolSilenceMs: 300, log: (line) => lines.push(line) });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    expect(lines.filter((line) => line.includes('the pool sent nothing'))).toEqual([]);
  });

  it('offers a buyer only workers whose proof type it says it can verify', async () => {
    const ask = async (proofs: unknown) => provider.handleControlRequest({
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model: SERVICE, policy: { proofs } }),
    });
    expect((await ask(['apple-mda'])).statusCode).toBe(503);
    expect((await ask(['apple-mda', 'sealed-spark'])).statusCode).toBe(200);
    expect((await ask('apple-mda')).statusCode).toBe(400);
  });

  it('starts no pool check once paused', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    let paused = false;
    startWorker([SERVICE], { refreshSchedule: () => { if (paused) worker.setPaused(true); } });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    const before = service.opened.length;
    // The window closes after the pool picked the worker, before the check reaches it.
    paused = true;
    await expect(pool.probe(SERVICE, enc({ model: SERVICE, messages: [] }), 'late-check')).rejects.toThrow(/Not serving/);
    expect(service.opened).toHaveLength(before);
  });

  it('refuses work once the clock is past its compute window, before the window\'s own timer fires', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    let now = new Date(2024, 0, 1, 9, 30);
    let scheduler: ComputeWindowScheduler | undefined;
    startWorker([SERVICE], { refreshSchedule: () => scheduler?.evaluateNow() });
    scheduler = new ComputeWindowScheduler({ windows: parseComputeWindows('mon 09:00-10:00'), setPaused: (paused) => worker.setPaused(paused), now: () => now });
    scheduler.start();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    const { certificate, request } = await freeRequest('after-hours');
    now = new Date(2024, 0, 1, 11, 0);
    expect((await dispatchError(certificate.worker.toLowerCase(), request)).message).toMatch(/Not serving/);
    scheduler.stop();
  });
});

describe('sealed service configuration', () => {
  it('takes a sealed service only on this machine', () => {
    for (const address of ['spark.example:8898', '10.0.0.2:8898', '0.0.0.0:8898', '127.999.0.1:8898', '[2001:db8::1]:8898']) {
      expect(() => sealedService(address), address).toThrow(/on this machine/);
    }
    for (const address of ['127.0.0.1:8898', 'localhost:8898', '[::1]:8898']) expect(() => sealedService(address), address).not.toThrow();
  });

  it('connects to localhost without asking the resolver where it is', async () => {
    const service = new FakeSealedService();
    const port = (await service.start()).split(':')[1];
    const lookup = vi.spyOn(dns, 'lookup');
    try {
      await sealedService(`localhost:${port}`).key();
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      await service.stop();
    }
  });

  it('needs a port', () => {
    expect(() => sealedService('127.0.0.1')).toThrow(/host:port/);
  });
});

/** Runs `run` against a service on this machine that answers its first request with `reply`. */
async function withReplyServer(reply: (socket: Socket) => void, run: (client: SealedService) => Promise<void>): Promise<void> {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => reply(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(sealedService(`127.0.0.1:${(server.address() as AddressInfo).port}`));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('a sealed service reply over the line limit', () => {
  // Past the client's limit: a whole buffered answer in base64, and a little for the JSON around it.
  const oversized = JSON.stringify({ serviceKey: `04${'ab'.repeat(64)}`, serving: true, padding: 'x'.repeat(Math.ceil(MAX_BUFFERED_RESPONSE_BYTES / 3) * 4 + 2048) });

  it.each([
    ['in one write with its newline', (socket: Socket) => { socket.end(`${oversized}\n`); }],
    ['before its newline', (socket: Socket) => { socket.write(oversized); setTimeout(() => socket.end('\n'), 200); }],
  ])('is refused when it arrives %s', async (_, reply) => {
    await withReplyServer(reply, async (client) => {
      await expect(client.key()).rejects.toThrow(/oversized/);
    });
  }, 20_000);
});

describe('a sealed service reply near the line limit', () => {
  it('takes the largest buffered answer the pool passes on, in one line', async () => {
    const answer = new Uint8Array(MAX_BUFFERED_RESPONSE_BYTES);
    const reply = (socket: Socket): void => {
      socket.end([{ status: 200, contentType: 'application/json' }, { data: encodeBody(answer) }, { end: true }]
        .map((line) => `${JSON.stringify(line)}\n`).join(''));
    };
    await withReplyServer(reply, async (client) => {
      let received = 0;
      const request = { worker: 'w', key: 'k', check: false, body: new Uint8Array() };
      for await (const event of client.serve(request, new AbortController().signal)) {
        if (event.type === 'data') received += event.data.length;
      }
      expect(received).toBe(answer.length);
    });
  }, 20_000);
});
