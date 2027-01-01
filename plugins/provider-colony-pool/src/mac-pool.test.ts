import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  beginWorkerProof, DEVICE_ATTESTATION_MAX_AGE_S, verifyDeviceAttestation, verifyWorkerAttestation, WORKER_ASSIGN_PATH, workerKeyHex,
  type DeviceAttestation, type WorkerAssignment, type WorkerAttestation,
} from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { MacDevice } from './mac-devices.js';
import { ColonyPool, type ColonyPoolOptions } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { fakeMdm, testAppleCa, TEST_SERIAL, TEST_TRUST, TEST_UDID, TestMac, type TestMacOptions } from './proven.testing.js';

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
    // A Mac app from before the proof gate shows this message: it says what its owner has to do.
    if (!options.unkeyed) expect(worker.error).toContain('update the Antseed app');
    expect(worker.welcomed).toBe(false);
    expect(pool.workerSummaries()).toEqual([]);
  });

  it('keeps a buyer of an earlier release working: its policy is honored, and the Mac\'s verified evidence comes with the assignment', async () => {
    await setup();
    mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    // What such a buyer sends when it requires an Apple-verified Mac of an allowed team.
    const response = await ask({ policy: { appleVerifiedBoundMacs: true, teamIds: ['H3M5BXXQR2'] } });
    expect(response.statusCode).toBe(200);
    const assignment = (JSON.parse(dec(response.body)) as { workers: Array<WorkerAssignment & { attestation: WorkerAttestation; deviceAttestation: DeviceAttestation }> }).workers[0]!;
    // And how it checks the answer: it cannot challenge, so it verifies what the pool forwards.
    expect(verifyWorkerAttestation(assignment.attestation, assignment, { maxAgeS: 900 })).toMatchObject({ valid: true, hardened: true });
    expect(verifyDeviceAttestation(assignment.deviceAttestation, {
      worker: assignment.worker, key: assignment.key, attestationKey: assignment.attestationKey ?? '',
      serialNumber: assignment.attestation.serial ?? '', maxAgeS: DEVICE_ATTESTATION_MAX_AGE_S, roots: TEST_TRUST.deviceAttestationRoots,
    })).toMatchObject({ valid: true });
    // A team it does not allow is not assigned at all.
    expect((await ask({ policy: { teamIds: ['OTHERTEAM1'] } })).statusCode).toBe(503);
    expect((await ask({ policy: { appleVerifiedBoundMacs: 'yes' } })).statusCode).toBe(400);
  });

  it('asks Apple about a Mac once a proof round, so a slow MDM cannot outlast the app\'s second answer', async () => {
    // Old enough that a newer attestation can exist: every round asks the MDM again.
    const asked: string[] = [];
    let reachable = true;
    const deviceAttestor = {
      async attest(udid: string, nonce: Uint8Array): Promise<string[]> {
        asked.push(udid);
        if (!reachable) throw new Error('the MDM did not answer');
        return testAppleCa.issue({ serialNumber: TEST_SERIAL, udid, nonce, notBefore: new Date(Date.now() - 7.5 * 24 * 3600_000) });
      },
    };
    await setup({ deviceAttestor, deviceAttestationIntervalMs: 1, proofIntervalMs: 1_200 });
    mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    expect(asked).toHaveLength(1);
    reachable = false;
    // The next round: the MDM fails, the attestation held still stands, and it was asked once.
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1), { timeout: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(asked).toHaveLength(2);
    expect(provider.services).toContain(SERVICE);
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

  it('takes the services a Mac offers while it is still proving itself', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const mdm = fakeMdm();
    await setup({ verifyOnJoin: false, proofTimeoutMs: 5_000, deviceAttestor: { attest: async (udid, nonce) => { await held; return mdm.attest(udid, nonce); } } });
    const worker = mac({ services: [] });
    await vi.waitFor(() => expect(worker.helloSent).toBe(true));
    worker.offer([SERVICE]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    answer();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
  });

  it('tells a Mac the pinned models before it joins, so one it refuses can still pick', async () => {
    const pin = `mlx-community/Qwen3.5-2B@0123456789abcdef`;
    await setup({ models: new Map([[SERVICE, pin]]) });
    const worker = mac({ report: { debuggerDenied: false } });
    await vi.waitFor(() => expect(worker.closeCode).toBe(4003));
    expect(worker.pins).toEqual({ [SERVICE]: pin });
  });

  it('keeps the newer connection of a worker when an older one finishes proving itself after it', async () => {
    const mdm = fakeMdm();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    await setup({
      proofTimeoutMs: 2_000,
      deviceAttestor: { attest: async (udid, nonce) => { if (++asked === 1) await held; return mdm.attest(udid, nonce); } },
    });
    const older = mac();
    await vi.waitFor(() => expect(asked).toBe(1));
    const newer = mac({ wallet: older.wallet });
    await vi.waitFor(() => expect(newer.welcomed).toBe(true));
    release();
    await vi.waitFor(() => expect(older.closeCode).toBe(4002));
    expect(older.welcomed).toBe(false);
    expect(newer.closeCode).toBeNull();
  });

  it('forgets a worker whose stale join ends after its newer connection has left', async () => {
    const mdm = fakeMdm();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = 0;
    await setup({
      proofTimeoutMs: 2_000,
      deviceAttestor: { attest: async (udid, nonce) => { if (++asked === 1) await held; return mdm.attest(udid, nonce); } },
    });
    const joins = (pool as unknown as { joinOrders: Map<string, unknown> }).joinOrders;
    const older = mac();
    await vi.waitFor(() => expect(asked).toBe(1));
    const newer = mac({ wallet: older.wallet });
    await vi.waitFor(() => expect(newer.welcomed).toBe(true));
    newer.stop();
    await vi.waitFor(() => expect(pool.workerSummaries()).toEqual([]));
    release();
    await vi.waitFor(() => expect(older.closeCode).toBe(4002));
    expect(joins.size).toBe(0);
  });

  it('certifies the key buyers seal to', async () => {
    await setup();
    const worker = mac();
    await vi.waitFor(() => expect(provider.services).toContain(SERVICE));
    const assignment = (JSON.parse(dec((await ask({})).body)) as { workers: WorkerAssignment[] }).workers[0]!;
    expect(assignment.key).toBe(workerKeyHex(worker.encryptionKey.publicKey));
  });
});

describe('Apple\'s attestation kept for a connection', () => {
  const certificate = { worker: `0x${'22'.repeat(20)}`, key: `04${'ab'.repeat(64)}`, attestationKey: `04${'cd'.repeat(64)}`, pool: SELLER, expires: 0, certificate: '0x' };
  const report = { udid: TEST_UDID, serial: TEST_SERIAL } as unknown as WorkerAttestation;
  /** Old enough that Apple can issue a new one, so the next call asks again. */
  const reissuable = () => new Date(Date.now() - 7.5 * 24 * 3600_000);

  function device(answers: Array<{ sip?: boolean } | 'unreachable'>): MacDevice {
    const attestor = {
      async attest(udid: string, nonce: Uint8Array): Promise<string[]> {
        const next = answers.shift()!;
        if (next === 'unreachable') throw new Error('the MDM did not answer');
        return testAppleCa.issue({ serialNumber: TEST_SERIAL, udid, nonce, notBefore: reissuable(), ...next });
      },
    };
    return new MacDevice({ attestor, bindings: new Map([[TEST_UDID, certificate.worker]]), roots: [testAppleCa.rootPem], retryMs: 0, log: () => {} });
  }

  it('leaves an MDM that did not answer alone for a while, instead of asking at every proof round', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const answers: Array<{ sip?: boolean } | 'unreachable'> = [{}, 'unreachable', 'unreachable'];
      const attestor = {
        async attest(udid: string, nonce: Uint8Array): Promise<string[]> {
          const next = answers.shift()!;
          if (next === 'unreachable') throw new Error('the MDM did not answer');
          return testAppleCa.issue({ serialNumber: TEST_SERIAL, udid, nonce, notBefore: reissuable(), ...next });
        },
      };
      const held = new MacDevice({ attestor, bindings: new Map([[TEST_UDID, certificate.worker]]), roots: [testAppleCa.rootPem], retryMs: 60_000, log: () => {} });
      const first = await held.attest(certificate, report);
      vi.setSystemTime(Date.now() + 61_000);  // due: asked, and it does not answer
      await expect(held.attest(certificate, report)).resolves.toBe(first);
      expect(answers).toHaveLength(1);
      vi.setSystemTime(Date.now() + 5_000);  // the next proof round: not asked again yet
      await expect(held.attest(certificate, report)).resolves.toBe(first);
      expect(answers).toHaveLength(1);
      vi.setSystemTime(Date.now() + 60_000);  // later it is
      await expect(held.attest(certificate, report)).resolves.toBe(first);
      expect(answers).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the next one before the one held expires, though Apple can have issued none since', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let asked = 0;
      // Issued long enough ago to expire in an hour: by Apple's weekly reissue it would be asked for a day from now.
      const notBefore = new Date(Date.now() - (DEVICE_ATTESTATION_MAX_AGE_S - 3600) * 1000);
      const attestor = {
        async attest(udid: string, nonce: Uint8Array): Promise<string[]> {
          asked++;
          return testAppleCa.issue({ serialNumber: TEST_SERIAL, udid, nonce, notBefore });
        },
      };
      const held = new MacDevice({ attestor, bindings: new Map([[TEST_UDID, certificate.worker]]), roots: [testAppleCa.rootPem], log: () => {} });
      await held.attest(certificate, report);
      vi.setSystemTime(Date.now() + 30 * 60_000);
      await held.attest(certificate, report);
      expect(asked).toBe(1);
      vi.setSystemTime(Date.now() + 16 * 60_000);
      await held.attest(certificate, report);
      expect(asked).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the one it holds while the MDM does not answer', async () => {
    const held = device([{}, 'unreachable']);
    const first = await held.attest(certificate, report);
    await expect(held.attest(certificate, report)).resolves.toBe(first);
  });

  it('drops the one it holds once Apple reports a state it does not allow', async () => {
    const held = device([{}, { sip: false }, 'unreachable']);
    await held.attest(certificate, report);
    await expect(held.attest(certificate, report)).rejects.toThrow(/SIP/);
    expect(held.current).toBeNull();
    await expect(held.attest(certificate, report)).rejects.toThrow(/did not answer/);
  });
});
