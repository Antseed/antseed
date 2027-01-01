import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealRequest, WORKER_ASSIGN_PATH, type WorkerKeyCertificate, type WorkerLedgerSnapshot } from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { ColonyPool } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { TEST_TRUST, upstreamWorker, type UpstreamSealedService, challengingBuyer } from './proven.testing.js';

const SERVICE = 'qwen3-30b-a3b';
const SELLER = '0x00000000000000000000000000000000000000aa';
const CHANNEL = `0x${'cd'.repeat(32)}`;
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const USAGE = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 };
/** 1000 input at $1 and 500 output at $4 per million, in USDC base units. */
const COST = '3000';

const rewrite = (change: (text: string) => string) => (bytes: Uint8Array) => new TextEncoder().encode(change(dec(bytes)));

/** Each way a receipt can fail to say what a paid answer used. */
const FAULTS: Array<[string, (service: UpstreamSealedService) => void]> = [
  ['has no receipt', (service) => { service.receiptKey = null; }],
  ['has a receipt another key signed', (service) => { service.receiptKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey; }],
  ['has a receipt for another request', (service) => { service.signFor = { request: '00'.repeat(32) }; }],
  ['has a receipt for another channel', (service) => { service.signFor = { channel: `0x${'ee'.repeat(32)}` }; }],
  ['has a receipt whose counts were changed', (service) => { service.tamper = rewrite((text) => text.replace(/"outputTokens":500/, '"outputTokens":5000')); }],
  ['has a receipt moved from another answer', (service) => {
    let first: string | undefined;
    const field = /"antseed_usage_receipt":\{[^}]*\}/;
    service.tamper = rewrite((text) => {
      first ??= text.match(field)?.[0];
      return text.replace(field, first ?? '');
    });
  }],
];

describe('a worker is owed only what its sealed service signed for', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let upstream: Server;
  let worker: ReturnType<typeof upstreamWorker>;
  let saved: WorkerLedgerSnapshot | null;
  /** What the upstream answers: its text, and its usage report if it makes one. */
  let answer: { content: string; usage: typeof USAGE | undefined };
  const buyer = Wallet.createRandom();

  beforeEach(async () => {
    saved = null;
    answer = { content: 'answer', usage: USAGE };
    dir = mkdtempSync(join(tmpdir(), 'colony-receipts-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
    upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer.content } }], usage: answer.usage }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 4 };
    pool = new ColonyPool({ ...TEST_TRUST, poolId: 'test', seller: SELLER, catalog: [SERVICE], prices: { [SERVICE]: price }, workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1' });
    provider = new ColonyPoolProvider({ pool, ledger, pricing: { defaults: price }, workerShareBps: 9000, maxConcurrency: 8 });
    worker = upstreamWorker({
      poolUrl: `ws://127.0.0.1:${await pool.start()}`,
      baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      services: { [SERVICE]: 'local' },
      privateKey: Wallet.createRandom().privateKey,
      channelVerifier: async () => true,
      ledgerStore: { load: () => null, save: (snapshot) => { saved = structuredClone(snapshot); } },
    });
    worker.start();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
  });

  afterEach(async () => {
    worker.stop();
    await pool.stop();
    await new Promise((resolve) => upstream.close(resolve));
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One paid request, served and delivered. */
  async function ask(requestId: string, status = 200): Promise<void> {
    const assigned = await provider.handleControlRequest({ requestId: 'assign', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc(challengingBuyer({ model: SERVICE })) });
    const certificate = (JSON.parse(dec(assigned.body)) as { workers: WorkerKeyCertificate[] }).workers[0]!;
    const sealed = await sealRequest({
      body: enc({ model: SERVICE, messages: [{ role: 'user', content: requestId }] }), worker: certificate.worker, workerKey: certificate.key,
      buyer: { address: buyer.address, channel: CHANNEL, signMessage: (m) => buyer.signMessage(m) },
    });
    const request = { requestId, method: 'POST', path: '/v1/chat/completions', headers: {}, body: sealed.body };
    expect((await provider.handleRequest(request)).statusCode).toBe(status);
    provider.onResponseDelivered(request, true);
  }

  const account = () => saved?.channels[CHANNEL];

  it('owes the cost of the counts a receipt that holds reports', async () => {
    await ask('r1');
    await vi.waitFor(() => expect(account()?.owed.map(String)).toEqual([COST]));
    expect(account()!.interrupted).toEqual([]);
  });

  it('passes on an answer with no usage under a receipt of zero counts, owed nothing and counted', async () => {
    answer.usage = undefined;
    await ask('r1');
    await vi.waitFor(() => expect(account()?.interrupted).toHaveLength(1));
    expect(account()!.owed).toEqual([]);
  });

  it('does not count a buffered answer the pool discards as one cut off', async () => {
    answer.content = 'x'.repeat(15 * 1024 * 1024);
    await ask('r1', 502);
    await ask('r2', 502);
    answer.content = 'answer';
    await ask('r3');
    await vi.waitFor(() => expect(account()?.owed.map(String)).toEqual([COST]));
    expect(account()!.interrupted).toEqual([]);
  }, 30_000);

  it.each(FAULTS)('owes nothing, and counts the answer against the channel, when it %s', async (name, break_) => {
    // The moved receipt needs a genuine one first to move.
    const before = name.includes('moved') ? 1 : 0;
    break_(worker.service);
    if (before) await ask('r0');
    await ask('r1');
    await vi.waitFor(() => expect(account()?.interrupted).toHaveLength(1));
    expect(account()!.owed).toHaveLength(before);
  });
});
