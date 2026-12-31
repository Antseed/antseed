import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SerializedHttpRequest, SerializedHttpResponseChunk } from '@antseed/node';
import {
  generateWorkerEncryptionKey,
  openRequest,
  sealRequest,
  WORKER_ASSIGN_PATH,
  workerKeyHex,
  type WorkerEncryptionKey,
  type WorkerKeyCertificate,
} from '@antseed/node/worker-e2e';
import { decodeBody, encodeBody } from './protocol.js';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { sealedService } from './sealed-service.js';
import { PoolWorker } from './worker.js';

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
  /** How many of the next pool checks find the connection dropped, as in a brief restart. */
  dropChecks = 0;
  /** How the next pool checks are answered in full but wrongly: this status, saying this. */
  badChecks: Array<{ status: number; content: string }> = [];
  /** Checks answered that way. */
  badChecksSeen = 0;
  /** A model whose checks are accepted and never answered. */
  stallModel: string | null = null;
  stalled = 0;
  private held: { socket: Socket; answer: () => void } | null = null;
  dropStalled(): void { this.held!.socket.destroy(); }
  answerStalled(): void { this.stallModel = null; this.held!.answer(); }
  /** Ends answers after their status, with no data. */
  empty = false;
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
    if (request['op'] === 'key') {
      line({ serviceKey: publicHex, serving: this.serving });
    } else if (request['key'] !== publicHex) {
      line({ error: 'key_changed' });
    } else if (!this.serving) {
      line({ error: 'RuntimeError' });
    } else if (request['check'] && this.dropChecks > 0) {
      this.dropChecks--;
      socket.destroy();
      return;
    } else if (request['check'] && this.badChecks.length > 0) {
      const { status, content } = this.badChecks.shift()!;
      this.badChecksSeen++;
      const opened = openRequest(decodeBody(request['body'] as string), request['worker'] as string, this.key);
      line({ accepted: true });
      line({ status, contentType: 'application/json' });
      line({ data: encodeBody(opened.sealer.sealBody(enc({ choices: [{ message: { role: 'assistant', content } }] }), status)) });
      line({ end: true });
    } else if (this.empty) {
      line({ accepted: true });
      line({ status: 200, contentType: 'application/json' });
      line({ end: true });
    } else {
      const opened = openRequest(decodeBody(request['body'] as string), request['worker'] as string, this.key);
      const body = JSON.parse(dec(opened.body)) as Record<string, unknown>;
      this.opened.push({ check: request['check'] as boolean, body });
      if (request['check'] && body['model'] === this.stallModel) {
        this.stalled++;
        line({ accepted: true });
        this.held = { socket, answer: () => {
          line({ status: 200, contentType: 'application/json' });
          line({ data: encodeBody(opened.sealer.sealBody(enc({ choices: [{ message: { role: 'assistant', content: 'Ready.' } }] }), 200)) });
          line({ end: true });
          socket.end();
        } };
        return;
      }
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
  let startWorker: (checksPerHour?: number, services?: Record<string, string>) => void;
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
      poolId: 'test-pool', seller: SELLER, catalog: [SERVICE, 'paid-model', 'other-model'], prices: { [SERVICE]: free, 'paid-model': paid, 'other-model': free },
      workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1', verifyOnJoin: true, checkRetryMs: 100, maxCheckRetryMs: 400,
    });
    provider = new ColonyPoolProvider({
      pool, ledger, pricing: { defaults: paid, services: { [SERVICE]: free } }, workerShareBps: 9000, maxConcurrency: 8,
    });
    const poolUrl = `ws://127.0.0.1:${await pool.start()}`;
    startWorker = (checksPerHour, services = { [SERVICE]: SERVICE, 'paid-model': 'paid-model' }) => {
      worker = new PoolWorker({
        poolUrl: poolUrl,
        sealedService: sealedService(address),
        services,
        privateKey: Wallet.createRandom().privateKey,
        // Would be accepted if the worker asked: it must not serve paid requests at all.
        channelVerifier: async () => true,
        ...(checksPerHour === undefined ? {} : { checksPerHour }),
        log: (line) => lines.push(line),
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
      requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model }),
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

  it('never offers a paid service', async () => {
    expect(provider.services).not.toContain('paid-model');
    expect(await assign('paid-model')).toBeUndefined();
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

  it('gets checked again after the service dropped its join check', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    service.dropChecks = 1;
    startWorker();
    // No buyer request prompts it: the pool routes none to a worker that failed its check.
    await expect.poll(() => provider.services, { timeout: 10_000 }).toContain(SERVICE);
    expect(service.dropChecks).toBe(0);
  }, 20_000);

  /** Replaces the worker with one that joins while the service answers checks as set up. */
  async function rejoin(checksPerHour?: number): Promise<void> {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    startWorker(checksPerHour);
  }

  it.each([
    ['a sealed 503', { status: 503, content: 'Ready.' }],
    ['an answer that does not say ready', { status: 200, content: 'Loading.' }],
  ])('is checked again after its join check got %s', async (_, bad) => {
    service.badChecks = [bad, bad];
    await rejoin();
    await expect.poll(() => provider.services, WAIT).toContain(SERVICE);
    expect(service.badChecksSeen).toBe(2);
  });

  it('is checked again once its hourly check quota has a free slot', async () => {
    service.dropChecks = 1;
    await rejoin(1);
    await vi.waitFor(() => expect(service.dropChecks).toBe(0), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 2_600));
    expect(provider.services).not.toContain(SERVICE);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 3_600_000);
    try {
      await expect.poll(() => provider.services, WAIT).toContain(SERVICE);
    } finally {
      clock.mockRestore();
    }
  }, 20_000);

  it('backs off between checks that keep failing, and stops once the worker is gone', async () => {
    service.badChecks = Array.from({ length: 100 }, () => ({ status: 200, content: 'Loading.' }));
    await rejoin();
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    // The join check, then retries after 100, 200, 400 and 400 ms at the most.
    expect(service.badChecksSeen).toBeGreaterThanOrEqual(3);
    expect(service.badChecksSeen).toBeLessThanOrEqual(6);
    worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const seen = service.badChecksSeen;
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(service.badChecksSeen).toBe(seen);
  });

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

  it('gives a buyer the slot a retried check holds, and lets a slow check pass later', async () => {
    worker.stop();
    await vi.waitFor(() => expect(provider.services).not.toContain(SERVICE), WAIT);
    service.stallModel = 'other-model';
    startWorker(undefined, { [SERVICE]: SERVICE, 'other-model': 'other-model' });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE), WAIT);
    // The join check is stalled; drop it so that what holds the only slot next is a retry.
    await vi.waitFor(() => expect(service.stalled).toBe(1), WAIT);
    service.dropStalled();
    await vi.waitFor(() => expect(service.stalled).toBe(2), WAIT);
    const { sealed, request } = await freeRequest('free-during-retry');
    const response = await provider.handleRequest(request);
    expect(dec(sealed.opener.openBody(response.body, response.statusCode))).toContain(ANSWER);
    // The slow model answers now, however long it takes: the check is not cut short.
    await vi.waitFor(() => expect(service.stalled).toBeGreaterThanOrEqual(3), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    service.answerStalled();
    await expect.poll(() => provider.services, WAIT).toContain('other-model');
  }, 15_000);

  it('fails a request whose answer ends with no data', async () => {
    const { request } = await freeRequest('free-empty');
    service.empty = true;
    await expect(provider.handleRequest(request)).rejects.toThrow(/sent no answer/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(provider.services).toContain(SERVICE);
  });
});

describe('sealed service configuration', () => {
  it('refuses a model mapping, which the sealed service would never see', () => {
    const base = { poolUrl: 'ws://127.0.0.1:1', privateKey: Wallet.createRandom().privateKey, sealedService: sealedService('127.0.0.1:1') };
    expect(() => new PoolWorker({ ...base, services: { s: 'other-model' } })).toThrow(/service=localModel/);
  });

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

  it('takes a sealed service or a key of its own, never both', () => {
    const base = { poolUrl: 'ws://127.0.0.1:1', services: { s: 's' }, privateKey: Wallet.createRandom().privateKey };
    expect(() => new PoolWorker({ ...base, sealedService: sealedService('127.0.0.1:1'), encryptionKey: generateWorkerEncryptionKey() })).toThrow(/not both/);
    expect(() => new PoolWorker({ ...base, baseUrl: 'http://127.0.0.1:1' })).toThrow(/not both or neither/);
    expect(() => sealedService('127.0.0.1')).toThrow(/host:port/);
  });
});

describe('a sealed service reply over the line limit', () => {
  // The client's limit is 16 Mi characters a line.
  const oversized = JSON.stringify({ serviceKey: `04${'ab'.repeat(64)}`, serving: true, padding: 'x'.repeat(16 * 1024 * 1024) });

  it.each([
    ['in one write with its newline', (socket: Socket) => { socket.end(`${oversized}\n`); }],
    ['before its newline', (socket: Socket) => { socket.write(oversized); setTimeout(() => socket.end('\n'), 200); }],
  ])('is refused when it arrives %s', async (_, reply) => {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => reply(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await expect(sealedService(`127.0.0.1:${(server.address() as AddressInfo).port}`).key()).rejects.toThrow(/oversized/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 20_000);
});
