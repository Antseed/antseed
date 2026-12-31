import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { beginWorkerProof, WORKER_ASSIGN_PATH, workerKeyHex, type WorkerAssignment } from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { ColonyPool, type ColonyPoolOptions } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { fakeMdm, TEST_TRUST, TEST_UDID, TestMac, type TestMacOptions } from './proven.testing.js';

const SERVICE = 'qwen3.5-2b';
const SELLER = '0x00000000000000000000000000000000000000aa';
const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('Macs in a pool: Apple\'s attestation and the app\'s hardening, both mandatory', () => {
  let dir: string;
  let ledger: WorkerLedger;
  let pool: ColonyPool;
  let provider: ColonyPoolProvider;
  let poolUrl: string;
  const macs: TestMac[] = [];
  const bindings = new Map<string, string>();
  const logs: string[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'colony-macs-'));
    ledger = new WorkerLedger(join(dir, 'ledger.db'));
  });

  afterEach(async () => {
    for (const mac of macs.splice(0)) mac.stop();
    await pool.stop();
    ledger.close();
    bindings.clear();
    logs.length = 0;
    rmSync(dir, { recursive: true, force: true });
  });

  async function setup(options: Partial<ColonyPoolOptions> = {}): Promise<void> {
    pool = new ColonyPool({
      ...TEST_TRUST, poolId: 'test', seller: SELLER, catalog: [SERVICE], workerShareBps: 9000, ledger, port: 0, host: '127.0.0.1',
      deviceAttestor: fakeMdm(), deviceBindings: bindings, proofTimeoutMs: 500, log: (line) => logs.push(line), ...options,
    });
    provider = new ColonyPoolProvider({ pool, ledger, pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } }, workerShareBps: 9000, maxConcurrency: 8 });
    poolUrl = `ws://127.0.0.1:${await pool.start()}`;
  }

  /** A Mac the operator bound to its worker address, unless `bind` is false. */
  function mac(options: Partial<TestMacOptions> = {}, bind = true): TestMac {
    const worker = new TestMac({ poolUrl, services: [SERVICE], ...options });
    if (bind) bindings.set(TEST_UDID, worker.address);
    macs.push(worker);
    worker.start();
    return worker;
  }

  const ask = (body: Record<string, unknown>) => provider.handleControlRequest({
    requestId: 'r', method: 'POST', path: WORKER_ASSIGN_PATH, headers: {}, body: enc({ model: SERVICE, ...body }),
  });

  it('admits a hardened Mac Apple attests, and relays a buyer\'s challenge with Apple\'s attestation beside the answer', async () => {
    await setup();
    const worker = mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    expect(pool.workerSummaries()).toMatchObject([{ proof: 'apple-mda' }]);
    const assignment = (JSON.parse(dec((await ask({})).body)) as { workers: WorkerAssignment[] }).workers[0]!;
    const made = beginWorkerProof(assignment.proof, assignment, TEST_TRUST);
    const response = await ask({ prove: { worker: worker.address, challenge: made.challenge } });
    expect(made.verify((JSON.parse(dec(response.body)) as { evidence: unknown }).evidence)).not.toHaveProperty('receiptKey');
  });

  it.each<[string, Partial<TestMacOptions>, Partial<ColonyPoolOptions>, RegExp]>([
    ['only reports its own hardening, with no MDM to ask Apple', {}, { deviceAttestor: undefined }, /no MDM/],
    ['reports no Mac', { report: { udid: null, serial: null } }, {}, /no Mac to attest/],
    ['reports a debuggable app or engine', { report: { debuggerDenied: false } }, {}, /not hardened/],
    ['reports a key any app can use', { report: { keyAppBound: false } }, {}, /not hardened/],
    ['is an unsigned build', { report: { teamId: null } }, {}, /not hardened/],
    ['signs its report with a key it did not certify', { forged: true }, {}, /signature/],
    ['never answers the challenge', { silent: true }, {}, /in time/],
    ['certified no attestation key', { unkeyed: true }, {}, /claims no proof/],
    ['is on a Mac Apple says has SIP off', {}, { deviceAttestor: fakeMdm({ sip: false }) }, /SIP/],
    ['is on a Mac Apple says has reduced Secure Boot', {}, { deviceAttestor: fakeMdm({ secureBoot: 'Reduced Security' }) }, /Secure Boot/],
    ['names a Mac Apple attests under another serial', {}, { deviceAttestor: fakeMdm({ serialNumber: 'SOMEONEELSE1' }) }, /another Mac/],
  ])('refuses the join of a Mac that %s', async (_name, options, poolOptions, reason) => {
    await setup(poolOptions);
    const worker = mac(options);
    await vi.waitFor(() => expect(worker.closeCode).toBe(4003));
    expect(worker.error).toMatch(reason);
    expect(worker.welcomed).toBe(false);
    expect(pool.workerSummaries()).toEqual([]);
  });

  it('refuses a Mac the operator did not bind to the worker, without asking Apple', async () => {
    const mdm = fakeMdm();
    await setup({ deviceAttestor: mdm });
    bindings.set(TEST_UDID, `0x${'99'.repeat(20)}`);
    const worker = mac({}, false);
    await vi.waitFor(() => expect(worker.error).toMatch(/not bound to it/));
    expect(mdm.asked).toEqual([]);
  });

  it('disconnects a Mac that stops being hardened', async () => {
    await setup({ proofIntervalMs: 50 });
    const worker = mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    worker.report = { sip: false };
    await vi.waitFor(() => expect(worker.closeCode).toBe(4004));
    await vi.waitFor(() => expect(provider.services).toEqual([]));
  });

  it('routes a service pinned with a files digest only from a Mac attesting that checkpoint', async () => {
    const model = 'mlx-community/Qwen3.5-2B@0123456789abcdef';
    await setup({ models: new Map([[SERVICE, `${model}#${'ab'.repeat(32)}`]]), verifyOnJoin: false });
    const other = mac({ models: { [SERVICE]: model }, report: { models: { [SERVICE]: { model, sha256: 'cd'.repeat(32), engine: 'ee'.repeat(32) } } } });
    await vi.waitFor(() => expect(other.welcomed).toBe(true));
    expect(provider.services).toEqual([]);
    mac({ models: { [SERVICE]: model }, report: { models: { [SERVICE]: { model, sha256: 'ab'.repeat(32), engine: 'ee'.repeat(32) } } } });
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
  });

  it('certifies the key buyers seal to', async () => {
    await setup();
    const worker = mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    const assignment = (JSON.parse(dec((await ask({})).body)) as { workers: WorkerAssignment[] }).workers[0]!;
    expect(assignment.key).toBe(workerKeyHex(worker.encryptionKey.publicKey));
  });
});
