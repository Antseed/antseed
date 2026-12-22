import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { AntseedNode } from '../src/node.js';
import { ReplacedPrices } from '../src/billing/replaced-prices.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { PeerAnnouncer } from '../src/discovery/announcer.js';
import { BuyerPaymentManager } from '../src/payments/buyer-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { computeCostUsdc } from '../src/payments/pricing.js';
import { bytesToHex } from '../src/p2p/identity.js';
import { toPeerId } from '../src/types/peer.js';
import type { Provider, ProviderPricing } from '../src/interfaces/seller-provider.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { MessageType } from '../src/types/protocol.js';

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
  const changedAt = 100 * MINUTE;

  it('keeps the old price for channels opened before a raise and bills later ones the new price', () => {
    const provider = makeProvider({ defaults: rates(1) });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(5) }, changedAt);
    expect(prices.priceForChannel(provider, 'svc', changedAt - MINUTE).inputUsdPerMillion).toBe(1);
    expect(prices.priceForChannel(provider, 'svc', changedAt + 30 * MINUTE)).toEqual(rates(5));
  });

  it('keeps the old price for a channel whose reserve or price refresh was under way when a raise landed', () => {
    const provider = makeProvider({ defaults: rates(1) });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(5) }, changedAt);
    expect(prices.priceForChannel(provider, 'svc', changedAt + 5 * MINUTE).inputUsdPerMillion).toBe(1);
  });

  it('gives open channels a cut at once, and keeps it when the price goes back up', () => {
    const provider = makeProvider({ defaults: rates(10) });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(4) }, changedAt);
    expect(prices.priceForChannel(provider, 'svc', 0).inputUsdPerMillion).toBe(4);
    prices.replace(provider, { defaults: rates(8) }, changedAt + 60 * MINUTE);
    expect(prices.priceForChannel(provider, 'svc', 0).inputUsdPerMillion).toBe(4);
  });

  it('takes the lower of each rate, with cached input at the input rate when it has none', () => {
    const provider = makeProvider({ defaults: rates(1), services: { svc: rates(10, 2) } });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(1), services: { svc: rates(4, 8, 3) } }, changedAt);
    expect(prices.priceForChannel(provider, 'svc', 0)).toEqual(rates(4, 2, 3));
  });

  it('never makes a paid service free', () => {
    const provider = makeProvider({ defaults: rates(0, 5) });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(5, 0) }, changedAt);
    expect(prices.priceForChannel(provider, 'svc', 0)).toEqual(rates(5, 0));
  });

  it('forgets a replaced price once no open or future channel can use it', () => {
    const provider = makeProvider({ defaults: rates(1) });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: rates(5) }, changedAt);
    prices.prune(changedAt - MINUTE, changedAt + 60 * MINUTE);
    expect(prices.isEmpty).toBe(false);
    prices.prune(Infinity, changedAt + 60 * MINUTE);
    expect(prices.isEmpty).toBe(true);
  });
});

describe('billing after a price change', () => {
  function harness(options: { blocked?: boolean } = {}) {
    const provider = makeProvider({ defaults: rates(2) });
    const replacedPrices = new ReplacedPrices();
    const recordSpend = vi.fn();
    const quoted: number[] = [];
    const channel = { sessionId: 'ch', authMax: '0', reservedAt: 1 };
    const spm: any = {
      hasSession: () => true, getChannelByPeer: () => channel, recordSpend,
      getPaymentRequirements: (_id: string, _peer: string, pricing: any) => {
        quoted.push(pricing.inputUsdPerMillion);
        return { minBudgetPerRequest: '1', suggestedAmount: '1', ...pricing };
      },
      getCumulativeSpend: () => 0n, getAcceptedCumulative: () => 0n, getReserveMax: () => 100_000_000n,
      getEffectiveReserveMax: () => 100_000_000n, isChannelBlocked: () => options.blocked ?? false,
      waitForPendingAuths: async () => {}, awaitAcceptedAtLeast: async () => true, closeSessionWhenIdle: async () => {},
      beginBillableRequest: vi.fn(), endBillableRequest: vi.fn(), hasInFlightRequests: () => false, hasClosingChannel: () => false,
    };
    const handler = new SellerRequestHandler({
      identity: { peerId: 's'.repeat(40) } as any, providers: [provider], sellerPaymentManager: spm, replacedPrices,
      sessionTracker: null, channelsClient: {} as any, announcer: null, emit: () => false,
    });
    const sendNeedAuth = vi.fn();
    const { mux } = handler.handleConnection({ send: () => {}, hasRemoteCapability: () => false } as any, 'b'.repeat(40), { sendNeedAuth, sendPaymentRequired: vi.fn() } as any);
    const send = () => mux.handleFrame({
      type: MessageType.HttpRequest, messageId: 1,
      payload: encodeHttpRequest({ requestId: 'r1', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify({ model: 'svc' })) }),
    });
    return { provider, replacedPrices, recordSpend, sendNeedAuth, quoted, send };
  }

  it('bills an open channel its old price after a raise', async () => {
    const h = harness();
    h.replacedPrices.replace(h.provider, { defaults: rates(9) });
    await h.send();
    expect(h.recordSpend).toHaveBeenCalledWith('ch', 2_000_000n);
    expect(h.sendNeedAuth).toHaveBeenCalledWith(expect.objectContaining({ lastRequestCost: '2000000' }));
  });

  // A buyer checks NeedAuth against the latest announced price: billing the old one after a cut would be refused.
  it('bills an open channel the new price after a cut', async () => {
    const h = harness();
    h.replacedPrices.replace(h.provider, { defaults: rates(1) });
    await h.send();
    expect(h.recordSpend).toHaveBeenCalledWith('ch', 1_000_000n);
  });

  it('bills a request already running the price it started with', async () => {
    const h = harness();
    const answer = h.provider.handleRequest;
    h.provider.handleRequest = async (request) => {
      h.replacedPrices.replace(h.provider, { defaults: rates(1) });
      return answer(request);
    };
    await h.send();
    expect(h.recordSpend).toHaveBeenCalledWith('ch', 2_000_000n);
  });

  // The buyer opens its next channel at the price in this 402.
  it('quotes the new price when a channel opened at the old one is exhausted', async () => {
    const h = harness({ blocked: true });
    h.replacedPrices.replace(h.provider, { defaults: rates(9) });
    await h.send();
    expect(h.quoted).toEqual([9]);
    expect(h.provider.handleRequest).not.toHaveBeenCalled();
  });
});

// The buyer's side of the rule: it checks a charge against the price its channel opened at and the latest announced one.
describe('a buyer with a channel opened before a price change', () => {
  const usage = { input: 10_000, output: 1_000 };

  /** Opens a channel at `opened`, sends a request routed at `announced`, and returns whether the buyer signs all of `charged`. */
  async function signs(opened: ProviderPricing['defaults'], announced: ProviderPricing['defaults'], charged: ProviderPricing['defaults']): Promise<boolean> {
    const dir = mkdtempSync(join(tmpdir(), 'price-change-buyer-'));
    const store = new ChannelStore(dir);
    try {
      const wallet = new Wallet('0x' + bytesToHex(randomBytes(32)));
      const buyer = new BuyerPaymentManager({ peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: randomBytes(32), wallet } as any, {
        rpcUrl: 'http://127.0.0.1:8545', depositsContractAddress: '0x' + 'dd'.repeat(20), channelsContractAddress: '0x' + 'cc'.repeat(20),
        usdcAddress: '0x' + 'ee'.repeat(20), identityRegistryAddress: '0x' + 'ff'.repeat(20), chainId: 31337,
        defaultAuthDurationSecs: 3600, maxPerRequestUsdc: 1_000n, maxReserveAmountUsdc: 10_000_000n, dataDir: dir,
      }, store);
      buyer.setSigner(wallet);
      const sent: { cumulativeAmount: string }[] = [];
      const mux = { sendSpendingAuth: (auth: { cumulativeAmount: string }) => sent.push(auth) } as any;
      const seller = 'a'.repeat(40);
      const channelId = await buyer.authorizeSpending(seller, mux, 500n, opened);
      await buyer.handleAuthAck(seller, { channelId });
      (buyer as any)._currentReserveCeiling.set(seller, 10_000_000n);
      buyer.trackRequestBilling('r1', { context: { sellerPeerId: seller, provider: 'p', service: 'svc', serviceApiProtocol: 'openai-chat-completions' } as any, tokenPricing: announced });
      buyer.recordDeliveredResponse(seller, 'r1', { costUsdc: computeCostUsdc(usage.input, usage.output, opened) });
      const cost = computeCostUsdc(usage.input, usage.output, charged);
      sent.length = 0;
      await buyer.handleNeedAuth(seller, {
        channelId, requestId: 'r1', requiredCumulativeAmount: cost.toString(), currentAcceptedCumulative: '0', deposit: '10000000',
        lastRequestCost: cost.toString(), inputTokens: String(usage.input), outputTokens: String(usage.output), service: 'svc',
      }, mux);
      return sent.some((auth) => BigInt(auth.cumulativeAmount) >= cost);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([['cut', rates(10), rates(4)], ['raise', rates(4), rates(10)]])('signs the lowest price after a %s, not the higher one', async (_change, opened, announced) => {
    const provider = makeProvider({ defaults: opened });
    const prices = new ReplacedPrices();
    prices.replace(provider, { defaults: announced }, 100 * MINUTE);
    expect(await signs(opened, announced, prices.priceForChannel(provider, 'svc', 0))).toBe(true);
    expect(await signs(opened, announced, rates(10))).toBe(false);
  });
});

describe('AntseedNode.updateProviderPricing', () => {
  function announced(providers: Provider[]) {
    const wallet = new Wallet('0x' + bytesToHex(randomBytes(32)));
    const node = new AntseedNode({ role: 'seller' } as any);
    for (const provider of providers) node.registerProvider(provider);
    const announcer = new PeerAnnouncer({
      identity: { peerId: toPeerId(wallet.address.slice(2).toLowerCase()), privateKey: randomBytes(32), wallet } as any,
      dht: { announce: vi.fn() } as any, region: 'us', pricing: new Map(), reannounceIntervalMs: MINUTE, signalingPort: 0,
      providers: providers.map((p) => ({ provider: p.name, services: p.services, maxConcurrency: 1, pricing: p.pricing })),
    });
    (node as any)._announcer = announcer;
    return { node, announcer };
  }

  it('updates the shared pricing object and re-signs the metadata buyers fetch', async () => {
    const provider = makeProvider({ defaults: rates(1), services: { svc: rates(2) } });
    const shared = provider.pricing;
    const { node, announcer } = announced([provider]);
    node.updateProviderPricing(new Map([[provider, { defaults: rates(3, 4, 0.5) }]]));
    expect(provider.pricing).toBe(shared);
    expect(shared).toEqual({ defaults: rates(3, 4, 0.5) });
    await vi.waitFor(() => expect(announcer.getLatestMetadata()?.providers[0]?.defaultPricing).toEqual(rates(3, 4, 0.5)));
  });

  it('refuses prices that make upstreams sharing a name disagree, changing nothing', () => {
    const a = makeProvider({ defaults: rates(1) });
    const b = makeProvider({ defaults: rates(1) });
    const { node } = announced([a, b]);
    expect(() => node.updateProviderPricing(new Map([[a, { defaults: rates(2) }]]))).toThrow(/different pricing/);
    expect(a.pricing.defaults).toEqual(rates(1));
    node.updateProviderPricing(new Map([[a, { defaults: rates(2) }], [b, { defaults: rates(2) }]]));
    expect(b.pricing.defaults).toEqual(rates(2));
  });
});
