import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { BuyerIdentityContext } from '../src/buyer-identity-context.js';
import { AntseedNode, type NodeConfig } from '../src/node.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import type { ChannelInfo, ChannelsClient } from '../src/payments/evm/channels-client.js';
import type { Identity } from '../src/p2p/identity.js';
import { ConnectionManager } from '../src/p2p/connection-manager.js';
import { DHTNode } from '../src/discovery/dht-node.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { toPeerId } from '../src/types/peer.js';

const buyerAddress = '0x' + '11'.repeat(20);

function makeChannel(sessionId: string, overrides: Partial<StoredChannel> = {}): StoredChannel {
  return {
    sessionId,
    peerId: '22'.repeat(20),
    role: CHANNEL_ROLE.BUYER,
    channelKind: CHANNEL_KIND.PAID,
    sellerEvmAddr: '0x' + '22'.repeat(20),
    buyerEvmAddr: buyerAddress,
    nonce: 0,
    authMax: '850000',
    deadline: 2_000_000_000,
    previousSessionId: '',
    previousConsumption: '0',
    tokensDelivered: '0',
    requestCount: 0,
    reservedAt: 1,
    settledAt: null,
    settledAmount: null,
    status: CHANNEL_STATUS.ACTIVE,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe('buyer payment channel summaries', () => {
  let dataDir: string;
  let store: ChannelStore;
  let node: AntseedNode;
  const getReserveCeiling = vi.fn(() => 1_000_000n);
  // The live session with the seller is 'chat'.
  const getActiveSession = vi.fn(() => ({ sessionId: 'chat' }));

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'antseed-buyer-channels-'));
    store = new ChannelStore(dataDir);
    node = new AntseedNode({ role: 'buyer' });
    getReserveCeiling.mockClear();
    Object.assign(node, {
      _identity: { wallet: { address: buyerAddress } },
      _channelStore: store,
      _buyerPaymentManager: { getReserveCeiling, getActiveSession },
    });
    for (const channel of [
      makeChannel('chat'),
      makeChannel('video', { channelKind: CHANNEL_KIND.ONE_OFF, confirmedReserveAmount: '4200000' }),
      makeChannel('pending-video', { channelKind: CHANNEL_KIND.ONE_OFF, reserveAuthPending: true, reserveMaxAmount: '4200000' }),
      makeChannel('settled-video', { channelKind: CHANNEL_KIND.ONE_OFF, status: CHANNEL_STATUS.SETTLED, confirmedReserveAmount: '4200000' }),
      makeChannel('free', { channelKind: CHANNEL_KIND.FREE }),
      makeChannel('other-buyer', { buyerEvmAddr: '0x' + '33'.repeat(20) }),
      makeChannel('seller', { role: CHANNEL_ROLE.SELLER }),
    ]) store.upsertChannel(channel);
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('includes video channels in active listings and history with their own reserves', () => {
    const active = node.getActiveBuyerChannels();
    expect(active.map((channel) => channel.channelId).sort()).toEqual(['chat', 'pending-video', 'video']);
    expect(active.find((channel) => channel.channelId === 'chat')?.reserveCeiling).toBe('1000000');
    expect(active.find((channel) => channel.channelId === 'video')?.reserveCeiling).toBe('4200000');
    expect(active.find((channel) => channel.channelId === 'pending-video')?.reserveCeiling).toBeNull();
    const history = node.getAllBuyerChannels();
    expect(history.map((channel) => channel.channelId).sort()).toEqual(['chat', 'pending-video', 'settled-video', 'video']);
    expect(history.find((channel) => channel.channelId === 'video')?.reserveCeiling).toBe('4200000');
    expect(history.find((channel) => channel.channelId === 'settled-video')?.reserveCeiling).toBeNull();
    expect(getReserveCeiling).toHaveBeenCalledTimes(2);
  });

  it('retains confirmed video reserves when the payment manager is offline', () => {
    Object.assign(node, { _buyerPaymentManager: null });
    for (const channels of [node.getActiveBuyerChannels(), node.getAllBuyerChannels()]) {
      expect(channels.find((channel) => channel.channelId === 'video')?.reserveCeiling).toBe('4200000');
      expect(channels.find((channel) => channel.channelId === 'chat')?.reserveCeiling).toBeNull();
    }
  });

  it('marks only the live session live and gives older active rows no reserve', () => {
    store.upsertChannel(makeChannel('older-chat', { reservedAt: 0 }));
    const active = node.getActiveBuyerChannels();
    expect(active.find((channel) => channel.channelId === 'chat')).toMatchObject({ live: true, channelKind: CHANNEL_KIND.PAID, reserveCeiling: '1000000' });
    expect(active.find((channel) => channel.channelId === 'older-chat')).toMatchObject({ live: false, reserveCeiling: null });
    expect(active.find((channel) => channel.channelId === 'video')).toMatchObject({ live: false, channelKind: CHANNEL_KIND.ONE_OFF });
    expect(node.getAllBuyerChannels().find((channel) => channel.channelId === 'settled-video')?.live).toBe(false);
  });
});

function buyerIdentity(): Identity {
  const wallet = new Wallet('0x' + randomBytes(32).toString('hex'));
  return { wallet, peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: Buffer.from(wallet.privateKey.slice(2), 'hex') };
}

describe('buyer channel counts after a reconcile with the chain', () => {
  let dataDir: string;
  let store: ChannelStore;

  function buyerAccount(identity: Identity, chain: ChannelsClient) {
    const paymentManager = new BuyerPaymentManager(identity, {
      rpcUrl: 'http://127.0.0.1:1',
      chainId: 31337,
      channelsContractAddress: '0x' + 'cc'.repeat(20),
      depositsContractAddress: '0x' + 'dd'.repeat(20),
      usdcAddress: '0x' + 'ee'.repeat(20),
      identityRegistryAddress: '0x' + 'ff'.repeat(20),
      defaultAuthDurationSecs: 3600,
      maxPerRequestUsdc: 100_000n,
      maxReserveAmountUsdc: 1_000_000n,
      dataDir,
    }, store);
    const negotiator = new BuyerPaymentNegotiator(identity, paymentManager, null, chain, store, {}, { emit: () => true });
    return { address: identity.wallet.address, paymentManager, negotiator };
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'antseed-buyer-reconcile-node-'));
    store = new ChannelStore(dataDir);
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('stops counting channels the chain shows closed, for every buyer identity', async () => {
    const main = buyerIdentity();
    const alt = buyerIdentity();
    const closedOnChain = new Map<string, ChannelInfo>();
    const closeOnChain = (channel: StoredChannel, status: 2 | 3): StoredChannel => {
      closedOnChain.set(channel.sessionId, {
        buyer: channel.buyerEvmAddr,
        seller: channel.sellerEvmAddr,
        deposit: 1_000_000n,
        settled: 400_000n,
        metadataHash: '0x' + '00'.repeat(32),
        deadline: 0n,
        settledAt: 0n,
        closeRequestedAt: 0n,
        status,
      });
      return channel;
    };
    for (const channel of [
      closeOnChain(makeChannel('0x' + 'a1'.repeat(32), { buyerEvmAddr: main.wallet.address }), 2),
      closeOnChain(makeChannel('0x' + 'a2'.repeat(32), { buyerEvmAddr: main.wallet.address, channelKind: CHANNEL_KIND.ONE_OFF, peerId: '33'.repeat(20) }), 2),
      closeOnChain(makeChannel('0x' + 'b1'.repeat(32), { buyerEvmAddr: alt.wallet.address }), 3),
    ]) store.upsertChannel(channel);
    const chain = { getSession: vi.fn(async (id: string) => closedOnChain.get(id)!) } as unknown as ChannelsClient;
    const mainAccount = buyerAccount(main, chain);
    const node = new AntseedNode({ role: 'buyer' });
    Object.assign(node, {
      _identity: main,
      _channelStore: store,
      _buyerPaymentManager: mainAccount.paymentManager,
      _buyerNegotiator: mainAccount.negotiator,
      _buyerIdentities: new Map([['alt', { name: 'alt', ...buyerAccount(alt, chain) }]]),
    });
    expect([node.getBuyerUsageTotals().activeChannels, node.getBuyerUsageTotals('alt').activeChannels]).toEqual([1, 1]);
    expect(node.getActiveBuyerChannels()).toHaveLength(2);

    await node.reconcileBuyerChannels();

    expect(node.getBuyerUsageTotals().activeChannels).toBe(0);
    expect(node.getBuyerUsageTotals('alt').activeChannels).toBe(0);
    expect(node.getActiveBuyerChannels()).toEqual([]);
    expect(node.getActiveBuyerChannels('alt')).toEqual([]);
  });

  it('stops only after a reconcile pass in flight has written its retirements', async () => {
    const main = buyerIdentity();
    const channel = makeChannel('0x' + 'c1'.repeat(32), { buyerEvmAddr: main.wallet.address });
    store.upsertChannel(channel);
    const order: string[] = [];
    let releaseRead!: () => void;
    const readReleased = new Promise<void>((resolve) => { releaseRead = resolve; });
    // Past stop()'s 500 ms NeedAuth grace, so only a drain can make stop wait for the pass.
    setTimeout(releaseRead, 800).unref();
    const chain = {
      getSession: vi.fn(async () => {
        await readReleased;
        return {
          buyer: main.wallet.address,
          seller: channel.sellerEvmAddr,
          deposit: 1_000_000n,
          settled: 400_000n,
          metadataHash: '0x' + '00'.repeat(32),
          deadline: 0n,
          settledAt: 0n,
          closeRequestedAt: 0n,
          status: 2,
        } as ChannelInfo;
      }),
    } as unknown as ChannelsClient;
    const account = buyerAccount(main, chain);
    const retire = store.updateChannelStatus.bind(store);
    vi.spyOn(store, 'updateChannelStatus').mockImplementation((...args) => {
      order.push('retired');
      retire(...args);
    });
    vi.spyOn(account.negotiator, 'cleanup').mockImplementation(() => {
      order.push('cleanup');
      releaseRead();
    });
    const close = store.close.bind(store);
    vi.spyOn(store, 'close').mockImplementation(() => {
      order.push('store closed');
      close();
    });
    const node = new AntseedNode({ role: 'buyer' });
    Object.assign(node, {
      _started: true,
      _identity: main,
      _channelStore: store,
      _buyerPaymentManager: account.paymentManager,
      _buyerNegotiator: account.negotiator,
    });

    const pass = node.reconcileBuyerChannels();
    await node.stop();
    await pass;

    expect(order).toEqual(['retired', 'cleanup', 'store closed']);
  });

  it('starts no reconcile pass when an RPC probe reports ready after stop() has drained', async () => {
    const main = buyerIdentity();
    store.upsertChannel(makeChannel('0x' + 'd1'.repeat(32), { buyerEvmAddr: main.wallet.address }));
    const chain = { getSession: vi.fn() } as unknown as ChannelsClient;
    const account = buyerAccount(main, chain);
    const pass = vi.spyOn(account.negotiator, 'reconcileChannelsWithChain');
    const node = new AntseedNode({ role: 'buyer' });
    Object.assign(node, {
      _started: true,
      _identity: main,
      _channelStore: store,
      _buyerPaymentManager: account.paymentManager,
      _buyerNegotiator: account.negotiator,
      // The probe outstanding at stop() succeeds while the DHT shuts down and
      // fires the RPC-ready trigger the buyer registered.
      _dht: { stop: async () => { void node.reconcileBuyerChannels(); await new Promise((r) => setTimeout(r, 10)); } },
    });

    await node.stop();

    expect({ passes: pass.mock.calls.length, reads: vi.mocked(chain.getSession).mock.calls.length }).toEqual({ passes: 0, reads: 0 });
  });
});

describe('the buyer channel reconcile pass a node runs on its own', () => {
  let dataDir: string;
  let node: AntseedNode | null = null;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'antseed-buyer-auto-reconcile-'));
  });

  afterEach(async () => {
    await node?.stop();
    node = null;
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function startPayingBuyer(config: Partial<NodeConfig>): Promise<{ passes: () => number }> {
    const pass = vi.spyOn(BuyerPaymentNegotiator.prototype, 'reconcileChannelsWithChain');
    node = new AntseedNode({
      role: 'buyer',
      dataDir,
      bootstrapNodes: [],
      noOfficialBootstrap: true,
      payments: {
        enabled: true,
        rpcUrl: 'http://127.0.0.1:1',
        depositsAddress: '0x' + 'dd'.repeat(20),
        channelsAddress: '0x' + 'cc'.repeat(20),
        usdcAddress: '0x' + 'ee'.repeat(20),
      },
      ...config,
    });
    await node.start();
    return { passes: () => pass.mock.calls.length };
  }

  it('runs one at buyer start and when a buyer identity is added, by default', async () => {
    const { passes } = await startPayingBuyer({});
    const atStart = passes();
    await node!.addBuyerIdentity('alt', buyerIdentity());

    expect({ atStart: atStart > 0, afterAdd: passes() > atStart }).toEqual({ atStart: true, afterAdd: true });
  });

  it('starts none with autoReconcileBuyerChannels off, at start or when a buyer identity is added', async () => {
    const { passes } = await startPayingBuyer({ autoReconcileBuyerChannels: false });
    await node!.addBuyerIdentity('alt', buyerIdentity());

    expect(passes()).toBe(0);
  });

  it('adds one buyer identity of a wallet, or of a name, when two are added at once', async () => {
    await startPayingBuyer({});
    const [same, other] = [buyerIdentity(), buyerIdentity()];
    const names = (): string[] => node!.buyerIdentities().slice(1).map((entry) => entry.name);

    const oneWallet = await Promise.allSettled([node!.addBuyerIdentity('first', same), node!.addBuyerIdentity('second', same)]);
    expect(oneWallet.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);
    expect(names()).toEqual(['first']);
    const oneName = await Promise.allSettled([node!.addBuyerIdentity('third', other), node!.addBuyerIdentity('third', buyerIdentity())]);
    expect(oneName.map((outcome) => outcome.status)).toEqual(['fulfilled', 'rejected']);

    // One that failed, or was removed, can be added again.
    await node!.removeBuyerIdentity('first');
    vi.spyOn(BuyerIdentityContext, 'create').mockRejectedValueOnce(new Error('no port'));
    await expect(node!.addBuyerIdentity('second', same)).rejects.toThrow('no port');
    await node!.addBuyerIdentity('second', same);
    expect(names()).toEqual(['third', 'second']);
  });

  it('adds one buyer identity of a name however far along the first one is when the second is added', async () => {
    await startPayingBuyer({ autoReconcileBuyerChannels: false });
    vi.spyOn(ConnectionManager, 'init').mockImplementation(async () => ({ on() {}, setLocalIdentity() {}, closeAll() {} }) as never);
    for (let turns = 0; turns < 10; turns += 1) {
      const wallets = [buyerIdentity(), buyerIdentity()] as const;
      const name = `alt${turns}`;
      const first = node!.addBuyerIdentity(name, wallets[0]);
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      const outcomes = await Promise.allSettled([first, node!.addBuyerIdentity(name, wallets[1])]);
      expect([turns, ...outcomes.map((outcome) => outcome.status)]).toEqual([turns, 'fulfilled', 'rejected']);
      expect(node!.buyerIdentities().at(-1)?.address).toBe(wallets[0].wallet.address);
    }
  });

  it('starts one buyer with a total budget per data directory, whose identities can be removed and added again', async () => {
    const { payments } = await startPayingBuyer({}).then(() => node!['_config']);
    const capped = { payments: { ...payments, maxTotalBudgetUsdc: '500000' } };
    const uncapped = node!;
    await expect(startPayingBuyer(capped)).rejects.toThrow('maxTotalBudgetUsdc');
    await uncapped.stop();

    await startPayingBuyer(capped);
    const running = node!;
    const identity = buyerIdentity();
    await running.addBuyerIdentity('alt', identity);
    await running.removeBuyerIdentity('alt');
    await running.addBuyerIdentity('alt', identity);
    await expect(startPayingBuyer({})).rejects.toThrow('maxTotalBudgetUsdc');
    await running.stop();
    await startPayingBuyer({});
  }, 60_000);

  it('keeps no buyer identity that is added while it stops', async () => {
    await startPayingBuyer({});
    const create = BuyerIdentityContext.create.bind(BuyerIdentityContext);
    let stopping: Promise<void> | undefined;
    const created = vi.spyOn(BuyerIdentityContext, 'create').mockImplementationOnce(async (options) => {
      stopping = node!.stop();
      return create(options);
    });
    await expect(node!.addBuyerIdentity('early', buyerIdentity())).rejects.toThrow('started buyer node');
    await expect(node!.addBuyerIdentity('late', buyerIdentity())).rejects.toThrow('started buyer node');
    await stopping;
    expect(created).toHaveBeenCalledTimes(1);
    expect([node!.hasBuyerIdentity('early'), node!.hasBuyerIdentity('late')]).toEqual([false, false]);
  });

  it('gives its data directory back when a listener for its start throws', async () => {
    const { payments } = await startPayingBuyer({}).then(() => node!['_config']);
    await node!.stop();
    const capped = { ...node!['_config'], payments: { ...payments, maxTotalBudgetUsdc: '500000' } };
    const failing = new AntseedNode(capped);
    failing.on('started', () => { throw new Error('listener failed'); });
    try {
      await expect(failing.start()).rejects.toThrow('listener failed');
      await startPayingBuyer(capped);
    } finally {
      await failing.stop();
    }
  });

  it('keeps its data directory while its channel store cannot close, and gives it back when it is stopped again', async () => {
    const { payments } = await startPayingBuyer({}).then(() => node!['_config']);
    await node!.stop();
    const capped = { payments: { ...payments, maxTotalBudgetUsdc: '500000' } };
    await startPayingBuyer(capped);
    const stopped = node!;
    const rows = stopped['_channelStore']!['_db'].prepare('SELECT 1 UNION ALL SELECT 2').iterate();
    rows.next();
    await stopped.stop();
    rows.return!();
    try {
      await expect(startPayingBuyer(capped)).rejects.toThrow('maxTotalBudgetUsdc');
    } finally {
      await stopped.stop();
    }
    await startPayingBuyer(capped);
  });

  it.each(['buyer', 'seller'] as const)('lets a %s that is still starting finish before it closes what that uses, when it is stopped', async (role) => {
    let reached = (): void => {};
    let goOn = (): void => {};
    const starting = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { goOn = resolve; });
    const pause = async (): Promise<void> => { reached(); await released; };
    if (role === 'buyer') vi.spyOn(DHTNode.prototype, 'start').mockImplementationOnce(pause);
    else vi.spyOn(SellerPaymentManager.prototype, 'validateHydratedChannels').mockImplementationOnce(pause as never);
    const start = startPayingBuyer({ role, natTraversal: false, dhtPort: 0, signalingPort: 0 }).then(() => 'started', (err: Error) => err.message);
    await starting;
    const store = node!['_channelStore']!;
    const close = vi.spyOn(store, 'close');
    const stopped = node!.stop();
    try {
      await expect(node!.start()).rejects.toThrow('already started');
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      expect(close).not.toHaveBeenCalled();
      expect(store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, buyerAddress)).toEqual([]);
    } finally {
      // Also when one of these fails, or the clean-up after the test waits for the start for good.
      goOn();
      await start;
      await stopped.catch(() => {});
    }
    expect(await start).toBe('Node stopped while it was starting');
    await stopped;
    expect(close).toHaveBeenCalledOnce();
    expect([node!['_started'], node!['_channelStore'], node!['_buyerPaymentManager']?.['_closed'] ?? true]).toEqual([false, null, true]);
    if (role === 'buyer') {
      // It can start again.
      await node!.start();
      expect(node!['_channelStore']).not.toBeNull();
    }
  }, 30_000);

  it('stops when a listener for its start asks it to', async () => {
    let stopping: Promise<void> | undefined;
    const started = vi.spyOn(AntseedNode.prototype, 'emit').mockImplementation(function (this: AntseedNode, event) {
      if (event === 'started') stopping = this.stop();
      return true;
    });
    await startPayingBuyer({});
    started.mockRestore();
    await stopping;
    expect([node!['_started'], node!['_channelStore']]).toEqual([false, null]);
  });

  it('refuses the removed team filter rather than encrypt without it', () => {
    expect(() => new AntseedNode({ role: 'buyer', colonyPoolAllowedTeamIds: ['EXPECTEDTEAM'] } as never)).toThrow(/colonyPoolAllowedTeamIds was removed/);
  });

  it('refuses the removed Mac-only filter rather than encrypt to other machines', () => {
    expect(() => new AntseedNode({ role: 'buyer', requireAppleVerifiedBoundMacs: true } as never)).toThrow(/requireAppleVerifiedBoundMacs was removed/);
  });

  it('applies the node\'s colony pool trust policy to every buyer identity', async () => {
    const reference = { chips: ['ab'.repeat(32)], bootPcrs: {}, files: [], dataPaths: [] };
    await startPayingBuyer({ colonyPoolSealedSparks: [reference] });
    await node!.addBuyerIdentity('alt', buyerIdentity());
    type Internals = { _buyerHandler: { _deps: { workerE2E: { trust: object } } }; _buyerIdentities: Map<string, { _handler: { _deps: { workerE2E: { trust: object } } } }> };
    const internals = node as unknown as Internals;
    const policy = { sealedSparks: [reference] };
    expect(internals._buyerHandler._deps.workerE2E.trust).toEqual(policy);
    expect(internals._buyerIdentities.get('alt')!._handler._deps.workerE2E.trust).toEqual(policy);
  });
});
