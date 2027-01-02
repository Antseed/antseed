import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import { Wallet } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpendingAuthPayload } from '@antseed/protocol/messages';
import type { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { CHANNEL_STATUS, ChannelStore, type BuyerChannelStore } from '../src/payments/channel-store.js';
import { toPeerId } from '../src/types/peer.js';

const CAP = 500_000n;
const SELLER_A = 'aa'.repeat(20);
const SELLER_B = 'bb'.repeat(20);
const REFUSED = { code: 'buyer-reserve-misconfigured', message: expect.stringContaining('maxTotalBudgetUsdc') };

/** A buyer process: prints how it started, then opens a channel for each `<seller> <reserve>` it reads. */
const BUYER_PROCESS = `
  import { createInterface } from 'node:readline';
  import { Wallet } from 'ethers';
  const [stores, managers, dir, key, cap] = process.argv.slice(1);
  const { ChannelStore } = await import(stores);
  const { BuyerPaymentManager } = await import(managers);
  const print = (line) => process.stdout.write(line.replaceAll('\\n', ' ') + '\\n');
  const wallet = new Wallet(key);
  const sent = [];
  let manager;
  try {
    manager = new BuyerPaymentManager({ peerId: wallet.address.slice(2).toLowerCase(), wallet }, {
      rpcUrl: 'http://127.0.0.1:1', depositsContractAddress: '0x' + 'dd'.repeat(20), channelsContractAddress: '0x' + 'cc'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20), identityRegistryAddress: '0x' + 'ff'.repeat(20), chainId: 31337, defaultAuthDurationSecs: 900,
      maxPerRequestUsdc: 1_000_000n, maxReserveAmountUsdc: 300_000n, dataDir: dir, ...(cap ? { maxTotalBudgetUsdc: BigInt(cap) } : {}),
    }, new ChannelStore(dir));
  } catch (err) {
    print('refused: ' + err.message);
    process.exit(1);
  }
  manager.getBalance = async () => ({ available: 100_000_000n, reserved: 0n });
  print('started');
  for await (const line of createInterface({ input: process.stdin })) {
    const [seller, reserve] = line.split(' ');
    await manager.authorizeSpending(seller, { sendSpendingAuth: (auth) => sent.push(auth) }, 10_000n, BigInt(reserve))
      .then(() => print('sent ' + sent.at(-1).reserveMaxAmount), (err) => print('refused: ' + err.code));
  }
`;

describe('one buyer per data directory while maxTotalBudgetUsdc is set', () => {
  let dir: string;
  let stores: ChannelStore[];
  let children: ChildProcess[];
  const wallet = Wallet.createRandom();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buyer-data-dir-lock-'));
    stores = [];
    children = [];
  });

  afterEach(() => {
    for (const child of children) child.kill('SIGKILL');
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function openStore(path = dir): ChannelStore {
    const store = new ChannelStore(path);
    stores.push(store);
    return store;
  }

  function startBuyer(store: BuyerChannelStore, cap: bigint | undefined, buyer: { address: string } = wallet): BuyerPaymentManager {
    const manager = new BuyerPaymentManager({ peerId: toPeerId(buyer.address.slice(2).toLowerCase()), wallet: buyer } as never, {
      rpcUrl: 'http://127.0.0.1:1',
      depositsContractAddress: `0x${'dd'.repeat(20)}`,
      channelsContractAddress: `0x${'cc'.repeat(20)}`,
      usdcAddress: `0x${'ee'.repeat(20)}`,
      identityRegistryAddress: `0x${'ff'.repeat(20)}`,
      chainId: 31337,
      defaultAuthDurationSecs: 900,
      maxPerRequestUsdc: 1_000_000n,
      maxReserveAmountUsdc: 300_000n,
      ...(cap === undefined ? {} : { maxTotalBudgetUsdc: cap }),
      dataDir: dir,
    } satisfies BuyerPaymentConfig, store);
    vi.spyOn(manager, 'getBalance').mockResolvedValue({ available: 100_000_000n, reserved: 0n });
    return manager;
  }

  /** Starts a buyer in a process of its own: how that went, and a way to have it open a channel. */
  async function startProcess(cap: string): Promise<{ started: string; open: (seller: string, reserve: bigint) => Promise<string>; kill: () => Promise<void> }> {
    const source = (path: string): string => new URL(`../src/payments/${path}`, import.meta.url).href;
    const child = spawn(process.execPath, [
      '--no-warnings', '--import', 'tsx', '--input-type=module', '-e', BUYER_PROCESS,
      source('channel-store.ts'), source('buyer-payment-manager.ts'), dir, wallet.privateKey, cap,
    ], { cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'inherit'] });
    children.push(child);
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    const read = async (): Promise<string> => String((await lines.next()).value);
    return {
      started: await read(),
      open: (seller, reserve) => {
        child.stdin!.write(`${seller} ${reserve}\n`);
        return read();
      },
      kill: async () => {
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      },
    };
  }

  it('refuses a second process, and lets the next one go on with the same budget after the first is killed', async () => {
    const first = await startProcess(CAP.toString());
    expect(first.started).toBe('started');
    expect(await first.open(SELLER_A, 300_000n)).toBe('sent 300000');

    for (const cap of [CAP.toString(), '']) {
      const { started } = await startProcess(cap);
      expect(started).toContain('maxTotalBudgetUsdc');
      expect(started).toContain(dir);
    }
    expect(await first.open(SELLER_B, 200_001n)).toBe('refused: buyer-budget-too-low');

    await first.kill();
    const next = await startProcess(CAP.toString());
    expect(next.started).toBe('started');
    expect(await next.open(SELLER_B, 200_001n)).toBe('refused: buyer-budget-too-low');
    expect(await next.open(SELLER_B, 200_000n)).toBe('sent 200000');

    await next.kill();
    expect((await startProcess('')).started).toBe('started');
  }, 60_000);

  it('leaves the channel store open to commands that read it or record how a channel ended', async () => {
    const buyer = await startProcess(CAP.toString());
    expect(await buyer.open(SELLER_A, 300_000n)).toBe('sent 300000');

    const store = openStore();
    const [channel] = store.getBuyerPaymentChannels(wallet.address);
    expect(channel).toMatchObject({ reserveMaxAmount: '300000', status: CHANNEL_STATUS.ACTIVE });
    store.updateChannelStatus(channel!.sessionId, CHANNEL_STATUS.SETTLED, '1');
    // The running buyer still writes too.
    expect(await buyer.open(SELLER_B, 200_000n)).toBe('sent 200000');
    expect(store.getBuyerPaymentChannels(wallet.address)).toHaveLength(2);
  }, 60_000);

  it.each([
    { first: CAP, second: CAP },
    { first: CAP, second: undefined },
    { first: undefined, second: CAP },
  ])('refuses a buyer with cap $second beside one with cap $first, until its store closes', ({ first, second }) => {
    const store = openStore();
    startBuyer(store, first);
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    try {
      for (const other of [openStore(), openStore(link)]) {
        expect(() => startBuyer(other, second, Wallet.createRandom())).toThrow(expect.objectContaining(REFUSED));
      }
    } finally {
      rmSync(link);
    }
    store.close();
    startBuyer(openStore(), second);
  });

  it('excludes only buyers that take the lock: one of an older version, which opens sessions.db alone, can sign past the cap', async () => {
    const mux = { sendSpendingAuth: () => {} } as unknown as PaymentMux;
    const capped = startBuyer(openStore(), CAP);
    await capped.authorizeSpending(SELLER_A, mux, 10_000n, 300_000n);
    for (const cap of [CAP, undefined]) {
      expect(() => startBuyer(openStore(), cap)).toThrow(expect.objectContaining(REFUSED));
    }
    const older = Object.create(openStore(), { lockForBuyer: { value: undefined } }) as BuyerChannelStore;
    await startBuyer(older, undefined).authorizeSpending(SELLER_B, mux, 10_000n, 300_000n);
    // 600,000 of 500,000 reserved. What it stored counts from here on.
    expect(older.getBuyerPaymentChannels!(wallet.address)).toHaveLength(2);
    expect(await capped.reserveBudgetLeft()).toBe(0n);
  });

  it('lets buyers without the cap share a data directory, and refuses one with it until the last has stopped', () => {
    const [a, b] = [openStore(), openStore()];
    startBuyer(a, undefined);
    startBuyer(b, undefined);
    a.close();
    expect(() => startBuyer(openStore(), CAP)).toThrow(expect.objectContaining(REFUSED));
    b.close();
    startBuyer(openStore(), CAP);
  });

  it('takes the directory alone for a buyer that gets the cap on a store it used without', () => {
    const [store, other] = [openStore(), openStore()];
    startBuyer(store, undefined).close();
    startBuyer(other, undefined);
    expect(() => startBuyer(store, CAP)).toThrow(expect.objectContaining(REFUSED));
    // Refused, it still shares the directory.
    other.close();
    expect(() => startBuyer(openStore(), CAP)).toThrow(expect.objectContaining(REFUSED));
    const uncapped = startBuyer(store, undefined);
    expect(() => startBuyer(store, CAP, Wallet.createRandom())).toThrow(expect.objectContaining(REFUSED));
    uncapped.close();
    startBuyer(store, CAP);
    expect(() => startBuyer(openStore(), undefined)).toThrow(expect.objectContaining(REFUSED));
  });

  it('takes the directory alone on the lock file it has open, also when that cannot be opened again', () => {
    const store = openStore();
    startBuyer(store, undefined).close();
    chmodSync(join(dir, 'buyer.lock'), 0);
    try {
      startBuyer(store, CAP);
    } finally {
      chmodSync(join(dir, 'buyer.lock'), 0o600);
    }
    expect(() => startBuyer(openStore(), undefined)).toThrow(expect.objectContaining(REFUSED));
  });

  it('says why it could not take the directory alone, also when it cannot share it again', () => {
    const [store, other] = [openStore(), openStore()];
    startBuyer(store, undefined).close();
    startBuyer(other, undefined);
    const exec = Database.prototype.exec;
    const failing = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('BEGIN;')) throw Object.assign(new Error('taken meanwhile'), { code: 'SQLITE_IOERR' });
      return exec.call(this, sql);
    });
    try {
      expect(() => startBuyer(store, CAP)).toThrow(expect.objectContaining(REFUSED));
    } finally {
      failing.mockRestore();
    }
    // It holds nothing now, and can start over.
    other.close();
    startBuyer(openStore(), CAP).close();
    stores.pop()!.close();
    startBuyer(store, CAP);
  });

  it('keeps the directory while its store cannot close, as a payment it was signing can still be stored', async () => {
    const buyer = Wallet.createRandom();
    const sent: SpendingAuthPayload[] = [];
    const mux = { sendSpendingAuth: (auth: SpendingAuthPayload) => { sent.push(auth); } } as unknown as PaymentMux;
    const store = openStore();
    const manager = startBuyer(store, CAP, buyer);
    const sign = buyer.signTypedData.bind(buyer);
    let finish = (): void => {};
    const signing = new Promise<void>((started) => {
      vi.spyOn(buyer, 'signTypedData').mockImplementationOnce(async (...args) => {
        started();
        await new Promise<void>((resolve) => { finish = resolve; });
        return sign(...args);
      });
    });
    const opening = manager.authorizeSpending(SELLER_A, mux, 10_000n, 300_000n);
    await signing;
    manager.close();
    const rows = store['_db'].prepare('SELECT 1 UNION ALL SELECT 2').iterate();
    rows.next();
    expect(() => store.close()).toThrow('busy');
    rows.return!();
    for (const cap of [CAP, undefined]) {
      expect(() => startBuyer(openStore(), cap, buyer)).toThrow(expect.objectContaining(REFUSED));
    }
    finish();
    await opening;
    expect(sent.map((auth) => auth.reserveMaxAmount)).toEqual(['300000']);

    store.close();
    expect(await startBuyer(openStore(), CAP, buyer).reserveBudgetLeft()).toBe(200_000n);
  });

  describe.each([
    { name: 'the SQLite store', of: (store: ChannelStore): BuyerChannelStore => store },
    // One without a lock of its own, as another environment may supply.
    { name: 'a custom store', of: (store: ChannelStore): BuyerChannelStore => Object.create(store, { lockForBuyer: { value: undefined } }) as BuyerChannelStore },
  ])('on one instance of $name', ({ of }) => {
    let store: BuyerChannelStore;
    beforeEach(() => { store = of(openStore()); });

    it('takes several wallets, and one manager of each until it is closed', () => {
      const manager = startBuyer(store, CAP);
      startBuyer(store, CAP, Wallet.createRandom());
      for (const cap of [CAP, undefined]) {
        expect(() => startBuyer(store, cap)).toThrow(expect.objectContaining(REFUSED));
      }
      manager.close();
      const next = startBuyer(store, undefined);
      expect(() => startBuyer(store, CAP)).toThrow(expect.objectContaining(REFUSED));
      next.close();
      startBuyer(store, CAP);
    });

    it.each([CAP, undefined])('waits for what a closed manager with cap %s is still signing, and has it sign nothing more', async (cap) => {
      const buyer = Wallet.createRandom();
      const sent: unknown[] = [];
      const mux = { sendSpendingAuth: (auth: unknown) => { sent.push(auth); } } as unknown as PaymentMux;
      const manager = startBuyer(store, cap, buyer);
      const sign = buyer.signTypedData.bind(buyer);
      let finish = (): void => {};
      const signing = new Promise<void>((started) => {
        vi.spyOn(buyer, 'signTypedData').mockImplementationOnce(async (...args) => {
          started();
          await new Promise<void>((resolve) => { finish = resolve; });
          return sign(...args);
        });
      });
      const opening = manager.authorizeSpending(SELLER_A, mux, 10_000n, 300_000n);
      await signing;
      manager.close();
      expect(() => startBuyer(store, CAP, buyer)).toThrow(expect.objectContaining(REFUSED));
      await expect(manager.authorizeSpending(SELLER_B, mux, 10_000n, 100_000n)).rejects.toMatchObject({ code: 'buyer-session-state' });
      finish();
      await opening;
      expect(sent).toHaveLength(1);

      await expect(manager.authorizeSpending(SELLER_B, mux, 10_000n, 100_000n)).rejects.toMatchObject({ code: 'buyer-session-state' });
      expect(await startBuyer(store, CAP, buyer).reserveBudgetLeft()).toBe(200_000n);
      expect(sent).toHaveLength(1);
    });

    it('is free again after a manager that could not start', () => {
      const read = vi.spyOn(store, 'getActiveChannelsByBuyer').mockImplementationOnce(() => { throw new Error('disk error'); });
      expect(() => startBuyer(store, CAP)).toThrow('disk error');
      read.mockRestore();
      startBuyer(store, CAP);
    });
  });
});
