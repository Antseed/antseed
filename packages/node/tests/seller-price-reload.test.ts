import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { ReplacedPrices } from '../src/billing/replaced-prices.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { WORKER_E2E_CAPABILITY } from '../src/colony-pool/worker-crypto.js';
import type { PeerAnnouncer } from '../src/discovery/announcer.js';
import type { Provider, ProviderPricing } from '../src/interfaces/seller-provider.js';
import { ConnectionManager } from '../src/p2p/connection-manager.js';
import { bytesToHex } from '../src/p2p/identity.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ConnectionState } from '../src/types/connection.js';
import { toPeerId } from '../src/types/peer.js';
import { MessageType } from '../src/types/protocol.js';
import { VerificationMux } from '../src/verification/verification-mux.js';
import { decodeFrame } from '@antseed/protocol/framing';

// No UPnP on the test machine's router.
vi.mock('../src/p2p/nat-traversal.js', () => ({
  NatTraversal: class {
    async mapPorts() { return { success: false, mappings: [] }; }
    async cleanup() {}
  },
}));

const MINUTE = 60_000;
const rates = (input: number, output = input, cached?: number) => ({
  inputUsdPerMillion: input, outputUsdPerMillion: output, ...(cached !== undefined ? { cachedInputUsdPerMillion: cached } : {}),
});

function makeProvider(pricing: ProviderPricing, name = 'p'): Provider {
  return {
    name,
    services: ['svc'],
    pricing,
    maxConcurrency: 1,
    handleRequest: vi.fn(async (req) => ({
      requestId: req.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: 1_000_000, completion_tokens: 0 } })),
    })),
    getCapacity: () => ({ current: 0, max: 1 }),
  };
}

describe('ReplacedPrices', () => {
  it('keeps each replaced price valid for 10 minutes, whole', () => {
    const provider = makeProvider({ defaults: rates(1), services: { svc: rates(10, 2) } });
    const prices = new ReplacedPrices();
    prices.replace(new Map([[provider.pricing, { defaults: rates(1), services: { svc: rates(4, 8) } }]]), 0);
    const undo = prices.replace(new Map([[provider.pricing, { defaults: rates(7) }]]), 5 * MINUTE);
    expect(provider.pricing).toEqual({ defaults: rates(7) });
    expect(prices.validFor(provider.pricing, 'svc', 10 * MINUTE - 1)).toEqual([rates(10, 2), rates(4, 8)]);
    expect(prices.validFor(provider.pricing, 'svc', 10 * MINUTE)).toEqual([rates(4, 8)]);
    expect(prices.validFor(provider.pricing, 'svc', 15 * MINUTE)).toEqual([]);
    expect(prices.validFor({ defaults: rates(1) }, 'svc', 0)).toEqual([]);
    undo();
    expect(provider.pricing).toEqual({ defaults: rates(1), services: { svc: rates(4, 8) } });
    expect(prices.validFor(provider.pricing, 'svc', 5 * MINUTE)).toEqual([rates(10, 2)]);
  });
});

describe('billing after a price change', () => {
  function harness(options: { blocked?: boolean; session?: boolean; reserveMax?: bigint; body?: Record<string, unknown> } = {}) {
    const provider = makeProvider({ defaults: rates(2) });
    const replacedPrices = new ReplacedPrices();
    const recordSpend = vi.fn();
    const quoted: number[] = [];
    const channel = { sessionId: 'ch', authMax: '0' };
    const spm: any = {
      hasSession: () => options.session ?? true, getChannelByPeer: () => channel, recordSpend,
      getPaymentRequirements: (_id: string, _peer: string, pricing: any) => {
        quoted.push(pricing.inputUsdPerMillion);
        return { minBudgetPerRequest: '1', suggestedAmount: '1', ...pricing };
      },
      getCumulativeSpend: () => 0n, getAcceptedCumulative: () => 0n, getReserveMax: () => options.reserveMax ?? 100_000_000n,
      getEffectiveReserveMax: () => options.reserveMax ?? 100_000_000n, refreshReserveMaxFromChain: async () => options.reserveMax ?? 100_000_000n,
      isTopUpRunning: () => false, isTopUpPendingFor: () => false, isChannelBlocked: () => options.blocked ?? false,
      waitForPendingAuths: async () => {}, awaitAcceptedAtLeast: async () => true, closeSessionWhenIdle: async () => {},
      beginBillableRequest: vi.fn(), endBillableRequest: vi.fn(), hasInFlightRequests: () => false, hasClosingChannel: () => false,
    };
    const handler = new SellerRequestHandler({
      identity: { peerId: 's'.repeat(40) } as any, providers: [provider], sellerPaymentManager: spm, replacedPrices,
      sessionTracker: null, channelsClient: {} as any, reserveEstimateOverdraftUsdc: 0n, announcer: null, emit: () => false,
    });
    const sendNeedAuth = vi.fn();
    const { mux } = handler.handleConnection({ send: () => {}, hasRemoteCapability: () => false } as any, 'b'.repeat(40), { sendNeedAuth, sendPaymentRequired: vi.fn() } as any);
    const send = () => mux.handleFrame({
      type: MessageType.HttpRequest, messageId: 1,
      payload: encodeHttpRequest({ requestId: 'r1', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'svc', ...(options.body ?? { max_tokens: 100_000 }) })) }),
    });
    const held = () => (handler as unknown as { _inFlightEstimates: Map<string, bigint> })._inFlightEstimates.get('ch');
    return { provider, replacedPrices, recordSpend, sendNeedAuth, quoted, send, held };
  }

  it('bills a raise 10 minutes after the change', async () => {
    const h = harness();
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(9) }]]));
    await h.send();
    expect(h.recordSpend).toHaveBeenLastCalledWith('ch', 2_000_000n, expect.anything());
    expect(h.sendNeedAuth).toHaveBeenLastCalledWith(expect.objectContaining({ lastRequestCost: '2000000' }));
    vi.useFakeTimers({ now: Date.now() + 10 * MINUTE, toFake: ['Date'] });
    try { await h.send(); } finally { vi.useRealTimers(); }
    expect(h.recordSpend).toHaveBeenLastCalledWith('ch', 9_000_000n, expect.anything());
  });

  it('bills a cut at once', async () => {
    const h = harness();
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(1) }]]));
    await h.send();
    expect(h.recordSpend).toHaveBeenCalledWith('ch', 1_000_000n, expect.anything());
  });

  it('checks the reserve against the cost it will bill', async () => {
    const h = harness({ reserveMax: 300_000n });
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(9) }]]));
    await h.send();
    expect(h.provider.handleRequest).toHaveBeenCalled();
  });

  it.each([
    ['a raise', rates(0, 2), rates(0, 9), 2n * 8_192n],
    ['a cut', rates(0, 9), rates(0, 2), 2n * 8_192n],
    ['a switch from output to input', rates(0, 5), rates(50_000, 0), 5n * 8_192n],
  ])('holds a request without an output limit at one whole valid price after %s', async (_case, before, after, expected) => {
    const h = harness({ body: { messages: [{ role: 'user', content: 'hi' }] } });
    h.provider.pricing.defaults = before;
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: after }]]));
    const answer = h.provider.handleRequest;
    const holds: (bigint | undefined)[] = [];
    h.provider.handleRequest = async (request) => {
      holds.push(h.held());
      return answer(request);
    };
    await h.send();
    expect(holds).toEqual([expected]);
  });

  it('bills a request already running the price it started with', async () => {
    const h = harness();
    const answer = h.provider.handleRequest;
    h.provider.handleRequest = async (request) => {
      h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(1) }]]));
      return answer(request);
    };
    await h.send();
    expect(h.recordSpend).toHaveBeenCalledWith('ch', 2_000_000n, expect.anything());
  });

  it.each([['has no channel', { session: false }], ['has an exhausted one', { blocked: true }]])('quotes the new price to a buyer that %s', async (_case, options) => {
    const h = harness(options);
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(9) }]]));
    await h.send();
    expect(h.quoted).toEqual([9]);
    expect(h.provider.handleRequest).not.toHaveBeenCalled();
  });
});

describe('a real buyer and seller across a price change', () => {
  const dirs: string[] = [];
  const stores: ChannelStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function identity(): any {
    const privateKey = randomBytes(32);
    const wallet = new Wallet('0x' + bytesToHex(privateKey));
    return { wallet, privateKey, peerId: toPeerId(wallet.address.slice(2).toLowerCase()) };
  }

  /** The buyer's request handler, negotiator and payment manager against the seller's, with a mocked chain. */
  function connect(opened: ProviderPricing['defaults'], usage: { input: number; output: number }) {
    const dir = mkdtempSync(join(tmpdir(), 'price-change-'));
    dirs.push(dir);
    const buyerId = identity();
    const sellerId = identity();
    const buyerStore = new ChannelStore(join(dir, 'buyer'));
    const sellerStore = new ChannelStore(join(dir, 'seller'));
    stores.push(buyerStore, sellerStore);
    const common = { rpcUrl: 'http://127.0.0.1:1', chainId: 31337, channelsContractAddress: '0x' + 'cc'.repeat(20) };
    const bpm = new BuyerPaymentManager(buyerId, {
      ...common, depositsContractAddress: '0x' + 'dd'.repeat(20), usdcAddress: '0x' + 'ee'.repeat(20), identityRegistryAddress: '0x' + 'ff'.repeat(20),
      defaultAuthDurationSecs: 3600, maxPerRequestUsdc: 300_000n, maxReserveAmountUsdc: 1_000_000n, dataDir: join(dir, 'buyer'),
    }, buyerStore);
    const spm = new SellerPaymentManager(sellerId, { ...common, dataDir: join(dir, 'seller'), minBudgetPerRequest: '10000' }, sellerStore);
    vi.spyOn(spm.channelsClient, 'reserve').mockResolvedValue('0xreserve');
    vi.spyOn(spm.channelsClient, 'resolveReadAddress').mockResolvedValue({ address: common.channelsContractAddress, resolved: true });
    const deposits = { getBuyerBalance: async () => ({ available: 10_000_000n, reserved: 0n, lastActivityAt: 0n }) } as any;
    const negotiator = new BuyerPaymentNegotiator(buyerId, bpm, deposits, spm.channelsClient, buyerStore, {}, { emit: () => true });

    const provider = makeProvider({ defaults: opened });
    provider.handleRequest = async (req) => ({
      requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ usage: { prompt_tokens: usage.input, completion_tokens: usage.output } })),
    });
    const replacedPrices = new ReplacedPrices();
    const sides: Record<'buyer' | 'seller', { payment: PaymentMux; proxy: ProxyMux }> = {} as any;
    const connection = (to: 'buyer' | 'seller'): any => ({
      state: ConnectionState.Open, on() {}, off() {}, hasRemoteCapability: () => false,
      send(data: Uint8Array) {
        const frame = decodeFrame(data)!.message;
        setImmediate(() => {
          if (PaymentMux.isPaymentMessage(frame.type)) void sides[to].payment.handleFrame(frame);
          else if (!VerificationMux.isVerificationMessage(frame.type)) void sides[to].proxy.handleFrame(frame);
        });
      },
    });
    const toSeller = connection('seller');
    const toBuyer = connection('buyer');
    sides.buyer = { payment: negotiator.getOrCreatePaymentMux(sellerId.peerId, toSeller), proxy: new ProxyMux(toSeller) };
    const sellerPayment = new PaymentMux(toBuyer);
    sellerPayment.onSpendingAuth((payload) => { void spm.handleSpendingAuth(buyerId.peerId, payload, sellerPayment); });
    const refused = vi.fn();
    const handleNeedAuth = bpm.handleNeedAuth.bind(bpm);
    vi.spyOn(bpm, 'handleNeedAuth').mockImplementation(async (...args) => {
      const signed = await handleNeedAuth(...args);
      if (signed === false) refused();
      return signed;
    });
    const seller = new SellerRequestHandler({
      identity: sellerId, providers: [provider], sellerPaymentManager: spm, replacedPrices,
      sessionTracker: null, channelsClient: spm.channelsClient, announcer: null, emit: () => false,
    });
    sides.seller = { payment: sellerPayment, proxy: seller.handleConnection(toBuyer, buyerId.peerId, sellerPayment, new VerificationMux(toBuyer)).mux };
    const buyer = new BuyerRequestHandler({ requestTimeoutMs: 10_000 }, {
      localPeerId: buyerId.peerId, negotiator, verificationStorage: null, verificationSampler: null,
      getConnection: async () => toSeller, getMux: () => sides.buyer.proxy, getVerificationMux: () => new VerificationMux(toSeller), registerPaymentMux: () => {},
    });
    let sent = 0;
    /** Sends a request routed at `announced`, the price the buyer last read, and returns what the seller billed for it once the buyer signed for it. */
    const pays = async (announced: ProviderPricing['defaults']): Promise<number> => {
      const total = () => spm.getCumulativeSpend(bpm.getActiveSession(sellerId.peerId)?.sessionId ?? '');
      const before = total();
      const response = await buyer.sendRequest({ peerId: sellerId.peerId, providers: ['p'], providerPricing: { p: { defaults: announced, services: { svc: announced } } } } as any, {
        requestId: `r${++sent}`, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'svc', messages: [{ role: 'user', content: 'hi' }] })),
      });
      expect(response.statusCode).toBe(200);
      await vi.waitFor(() => {
        expect(total()).toBeGreaterThan(before);
        expect(bpm.getCumulativeAmount(sellerId.peerId)).toBe(total());
      });
      return Number(total() - before);
    };
    return { provider, replacedPrices, pays, refused };
  }

  const tokens = { input: 10_000, output: 100 };
  it.each([
    ['a raise the buyer has not read', rates(2, 0), [[rates(10, 0), 0]], rates(2, 0), 20_000],
    ['a raise the buyer has read', rates(2, 0), [[rates(10, 0), 0]], rates(10, 0), 20_000],
    ['a raise 10 minutes later', rates(2, 0), [[rates(10, 0), 10]], rates(10, 0), 100_000],
    ['a cut the buyer has not read', rates(10, 0), [[rates(2, 0), 0]], rates(10, 0), 20_000],
    ['a cut the buyer has read', rates(10, 0), [[rates(2, 0), 0]], rates(2, 0), 20_000],
    ['a switch from output to input the buyer has not read', rates(0, 5), [[rates(5, 0), 0]], rates(0, 5), 500],
    ['a switch from output to input the buyer has read', rates(0, 5), [[rates(5, 0), 0]], rates(5, 0), 500],
    ['two raises, the first price still valid', rates(2, 0), [[rates(6, 0), 9], [rates(10, 0), 1]], rates(10, 0), 20_000],
    ['two raises, only the second price still valid', rates(2, 0), [[rates(6, 0), 11], [rates(10, 0), 1]], rates(6, 0), 60_000],
    ['a cut taken back', rates(10, 0), [[rates(2, 0), 5], [rates(10, 0), 1]], rates(2, 0), 20_000],
  ] as const)('signs what the seller bills after %s', async (_case, opened, edits, announced, expected) => {
    const h = connect(opened, tokens);
    await h.pays(opened);
    for (const [next, minutesAgo] of edits) h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: next }]]), Date.now() - minutesAgo * MINUTE);
    expect(await h.pays(announced)).toBe(expected);
    expect(h.refused).not.toHaveBeenCalled();
  });

  it('bills a new channel like an open one', async () => {
    const h = connect(rates(2, 0), tokens);
    h.replacedPrices.replace(new Map([[h.provider.pricing, { defaults: rates(10, 0) }]]));
    expect(await h.pays(rates(10, 0))).toBe(20_000);
  });
});

describe('AntseedNode.updateProviderPricing', () => {
  const started: { node: AntseedNode; dir: string }[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    for (const { node, dir } of started.splice(0)) {
      await node.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function sellerOf(providers: Provider[]) {
    const node = new AntseedNode({ role: 'seller' } as any);
    for (const provider of providers) node.registerProvider(provider);
    return node;
  }

  async function startSeller(providers: Provider[]) {
    // A real TCP listener, without the native WebRTC module.
    const manager = new ConnectionManager();
    vi.spyOn(ConnectionManager, 'init').mockResolvedValueOnce(manager);
    const dir = mkdtempSync(join(tmpdir(), 'price-reload-'));
    const node = new AntseedNode({ role: 'seller', dataDir: dir, bootstrapNodes: [], noOfficialBootstrap: true, dhtPort: 0, signalingPort: 0 });
    started.push({ node, dir });
    for (const provider of providers) node.registerProvider(provider);
    await node.start();
    const { _announcer: announcer, _replacedPrices: replacedPrices } = node as unknown as { _announcer: PeerAnnouncer; _replacedPrices: ReplacedPrices };
    await announcer.refreshMetadata();
    return { node, announcer, replacedPrices };
  }

  it('updates the shared pricing object and the listing a started seller serves', async () => {
    const provider = makeProvider({ defaults: rates(1), services: { svc: rates(2) } });
    const shared = provider.pricing;
    const { node, announcer } = await startSeller([provider]);
    node.updateProviderPricing(new Map([[provider, { defaults: rates(3, 4, 0.5) }]]));
    expect(provider.pricing).toBe(shared);
    expect(shared).toEqual({ defaults: rates(3, 4, 0.5) });
    const listed = announcer.getLatestMetadata()!.providers[0]!;
    expect(listed.defaultPricing).toEqual(rates(3, 4, 0.5));
    expect(listed.servicePricing).toBeUndefined();
  });

  it('keeps billing and listing the old prices when the new listing is too large to sign', async () => {
    const names = Array.from({ length: 512 }, (_, i) => `${i}-`.padEnd(64, 'x'));
    const providers = ['a', 'b'].map((name) => ({ ...makeProvider({ defaults: rates(1) }, name), services: names }));
    const { node, announcer, replacedPrices } = await startSeller(providers);
    const listing = announcer.getLatestMetadata();
    expect(listing?.providers).toHaveLength(2);
    const raised = { defaults: rates(1), services: Object.fromEntries(names.map((name) => [name, rates(9)])) };
    expect(() => node.updateProviderPricing(new Map(providers.map((provider) => [provider, raised])))).toThrow(/Invalid metadata snapshot/);
    expect(announcer.getLatestMetadata()).toBe(listing);
    vi.useFakeTimers({ now: Date.now() + 11 * MINUTE, toFake: ['Date'] });
    announcer.refreshMetadataNow();
    for (const [index, provider] of providers.entries()) {
      expect(provider.pricing).toEqual({ defaults: rates(1) });
      expect(replacedPrices.validFor(provider.pricing, names[0]!, listing!.timestamp)).toEqual([]);
      expect(announcer.getLatestMetadata()!.providers[index]!.defaultPricing).toEqual(rates(1));
    }
  });

  it('keeps the old price valid for every provider that shares a pricing object', () => {
    const pricing = { defaults: rates(2) };
    const [a, b] = [makeProvider(pricing, 'a'), makeProvider(pricing, 'b')];
    const node = sellerOf([a, b]);
    const { validFor } = (node as any)._replacedPrices as ReplacedPrices;
    node.updateProviderPricing(new Map([[a, { defaults: rates(9) }], [b, { defaults: rates(9) }]]));
    for (const provider of [a, b]) expect(validFor.call((node as any)._replacedPrices, provider.pricing, 'svc')).toEqual([rates(2)]);
  });

  it('checks every provider that shares a pricing object', () => {
    const pricing = { defaults: rates(2), services: { svc: rates(2) } };
    const [a, b] = [makeProvider(pricing, 'a'), { ...makeProvider(pricing, 'b'), services: ['other'] }];
    expect(() => sellerOf([a, b]).updateProviderPricing(new Map([[a, { defaults: rates(0), services: { svc: rates(3) } }]]))).toThrow(/"other" changes between free and paid/);
    expect(pricing).toEqual({ defaults: rates(2), services: { svc: rates(2) } });
  });

  it('keeps its own copy of the prices it is given', () => {
    const provider = makeProvider({ defaults: rates(10) });
    const next = { defaults: rates(2) };
    sellerOf([provider]).updateProviderPricing(new Map([[provider, next]]));
    next.defaults.inputUsdPerMillion = 9;
    expect(provider.pricing.defaults).toEqual(rates(2));
  });

  it('refuses a token price that changes between free and paid on a service also billed by other units', () => {
    const imageModel = { version: 1, components: [{ unit: 'output_images', priceUsd: 0.01 }] };
    for (const [from, to] of [[0, 2], [2, 0]] as const) {
      const provider = { ...makeProvider({ defaults: rates(from) }), serviceUnitBillingModels: { svc: { 'openai-images': imageModel } } } as unknown as Provider;
      expect(() => sellerOf([provider]).updateProviderPricing(new Map([[provider, { defaults: rates(to) }]]))).toThrow(/changes between free and paid/);
    }
  });

  it.each([
    ['a negative rate', rates(-1), /finite and not negative/],
    ['a rate that is no number', rates(1, NaN), /finite and not negative/],
    ['a rate too large to announce', rates(1e39), /finite and not negative/],
    ['a negative cached-input rate', rates(1, 1, -1), /finite and not negative/],
    ['a paid service made free', rates(0), /changes between free and paid/],
  ])('refuses %s, changing no provider', (_case, next, message) => {
    const good = makeProvider({ defaults: rates(1) }, 'good');
    const bad = makeProvider({ defaults: rates(1) }, 'bad');
    const node = sellerOf([good, bad]);
    expect(() => node.updateProviderPricing(new Map([[good, { defaults: rates(2) }], [bad, { defaults: next }]]))).toThrow(message);
    expect(() => node.updateProviderPricing(new Map([[good, { defaults: rates(2) }], [bad, { defaults: rates(1), services: { svc: next } }]]))).toThrow(message);
    expect(good.pricing).toEqual({ defaults: rates(1) });
    expect(bad.pricing).toEqual({ defaults: rates(1) });
  });

  it('refuses a free service made paid, a Colony pool and an unknown provider', () => {
    const free = makeProvider({ defaults: rates(0) });
    const pool = { ...makeProvider({ defaults: rates(1) }, 'pool'), peerCapabilities: [WORKER_E2E_CAPABILITY] };
    const node = sellerOf([free, pool]);
    expect(() => node.updateProviderPricing(new Map([[free, { defaults: rates(1) }]]))).toThrow(/changes between free and paid/);
    expect(() => node.updateProviderPricing(new Map([[pool, { defaults: rates(2) }]]))).toThrow(/Colony pool/);
    expect(() => node.updateProviderPricing(new Map([[makeProvider({ defaults: rates(1) }), { defaults: rates(2) }]]))).toThrow(/not registered/);
  });

  it('refuses prices that make upstreams sharing a name disagree, changing nothing', () => {
    const a = makeProvider({ defaults: rates(1) });
    const b = makeProvider({ defaults: rates(1) });
    const node = sellerOf([a, b]);
    expect(() => node.updateProviderPricing(new Map([[a, { defaults: rates(2) }]]))).toThrow(/different pricing/);
    expect(a.pricing.defaults).toEqual(rates(1));
    node.updateProviderPricing(new Map([[a, { defaults: rates(2) }], [b, { defaults: rates(2) }]]));
    expect(b.pricing.defaults).toEqual(rates(2));
  });
});
