import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
      line({ serviceKey: publicHex, serving: true });
    } else if (request['key'] !== publicHex) {
      line({ error: 'key_changed' });
    } else {
      const opened = openRequest(Buffer.from(request['body'] as string, 'base64'), request['worker'] as string, this.key);
      const body = JSON.parse(dec(opened.body)) as Record<string, unknown>;
      this.opened.push({ check: request['check'] as boolean, body });
      line({ accepted: true });
      if (body['stream'] === true) {
        line({ status: 200, contentType: 'text/event-stream' });
        const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`;
        line({ data: Buffer.from(opened.sealer.pushStream(Buffer.from(sse), 200)).toString('base64') });
        line({ data: Buffer.from(opened.sealer.finishStream(200)).toString('base64') });
      } else {
        line({ status: 200, contentType: 'application/json' });
        // The pool's join check expects to be told "ready".
        const content = request['check'] ? 'Ready.' : ANSWER;
        const answer = enc({ choices: [{ message: { role: 'assistant', content } }], usage });
        line({ data: Buffer.from(opened.sealer.sealBody(answer, 200)).toString('base64') });
      }
      line({ end: true });
    }
    socket.end();
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('worker in front of a sealed service', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let service: FakeSealedService;
  let worker: PoolWorker;
  const buyer = Wallet.createRandom();
  const lines: string[] = [];

  beforeEach(async () => {
    lines.length = 0;
    dir = mkdtempSync(join(tmpdir(), 'colony-sealed-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
    service = new FakeSealedService();
    const address = await service.start();
    const free = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
    const paid = { inputUsdPerMillion: 1, outputUsdPerMillion: 4 };
    pool = new ColonyPool({
      poolId: 'test-pool', seller: SELLER, catalog: [SERVICE, 'paid-model'], prices: { [SERVICE]: free, 'paid-model': paid },
      workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1', verifyOnJoin: true,
    });
    provider = new ColonyPoolProvider({
      pool, ledger, pricing: { defaults: paid, services: { [SERVICE]: free } }, workerShareBps: 9000, maxConcurrency: 8,
    });
    worker = new PoolWorker({
      poolUrl: `ws://127.0.0.1:${await pool.start()}`,
      sealedService: sealedService(address),
      services: { [SERVICE]: SERVICE, 'paid-model': SERVICE },
      privateKey: Wallet.createRandom().privateKey,
      // Would be accepted if the worker asked: it must not serve paid requests at all.
      channelVerifier: async () => true,
      log: (line) => lines.push(line),
    });
    worker.start();
    await waitFor(() => provider.services.includes(SERVICE));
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
    await waitFor(() => lines.some((line) => line.includes('has a new key')));
    // The pool's join check after the rejoin is sealed to the key the worker certified then, which only the
    // rebooted service's new private key opens. (Buyers wait out the bench for the failed request.)
    await expect.poll(() => service.opened.filter((request) => request.check).length, { timeout: 10_000 }).toBe(2);
  }, 20_000);

  it('takes a sealed service or a key of its own, never both', () => {
    const base = { poolUrl: 'ws://127.0.0.1:1', services: { s: 's' }, privateKey: Wallet.createRandom().privateKey };
    expect(() => new PoolWorker({ ...base, sealedService: sealedService('127.0.0.1:1'), encryptionKey: generateWorkerEncryptionKey() })).toThrow(/not both/);
    expect(() => new PoolWorker({ ...base, baseUrl: 'http://127.0.0.1:1' })).toThrow(/not both or neither/);
    expect(() => sealedService('127.0.0.1')).toThrow(/host:port/);
  });
});
