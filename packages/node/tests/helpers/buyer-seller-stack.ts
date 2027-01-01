/**
 * The real buyer stack (BuyerRequestHandler, BuyerPaymentNegotiator,
 * BuyerPaymentManager, ChannelStore) talks to the real seller stack
 * (SellerRequestHandler, SellerPaymentManager) over an in-memory framed
 * connection. Only the chain is faked (as in video-reserve-flow.test.ts).
 *
 * What the buyer sees (its peer view) and what the seller bills (its provider
 * pricing) are set separately, so an announcement and a bill can differ.
 */
import { vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuyerPaymentManager } from '../../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../../src/payments/seller-payment-manager.js';
import { ChannelStore } from '../../src/payments/channel-store.js';
import { DepositsClient } from '../../src/payments/evm/deposits-client.js';
import { PaymentMux } from '../../src/p2p/payment-mux.js';
import { ProxyMux } from '../../src/proxy/proxy-mux.js';
import { VerificationMux } from '../../src/verification/verification-mux.js';
import { BuyerRequestHandler, type RequestExecutionOptions } from '../../src/buyer-request-handler.js';
import { SellerRequestHandler } from '../../src/seller-request-handler.js';
import { ResourceOwnershipStore } from '../../src/resources/resource-ownership-store.js';
import { connectionPair, wireFrames } from './framed-connection.js';
import type { PeerInfo } from '../../src/types/peer.js';
import { identityFromPrivateKeyHex, type Identity } from '../../src/p2p/identity.js';
import type { Provider } from '../../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../../src/types/http.js';
import type { CloseChannelResultPayload, SpendingAuthPayload } from '../../src/types/protocol.js';
import { fakeChannelChain, type ChainChannel } from './fake-channel-chain.js';
import { CHAIN_CONFIGS } from '../../src/payments/chain-config.js';

// The local chain's deployed AntseedChannels: no seller facade, so the seller needs no probe.
const LOCAL_CHAIN = CHAIN_CONFIGS['base-local'];

export type { ChainChannel };

const FIRST_SIGN_CAP = 1_000_000n;

function identity(): Identity {
  return identityFromPrivateKeyHex(randomBytes(32).toString('hex'));
}

export interface Usage { promptTokens: number; cachedTokens: number; completionTokens: number }

export interface BuyerSellerStackOptions {
  /** What the seller bills by (its provider's pricing). */
  sellerPricing: Provider['pricing'];
  /** What the buyer's peer view announces (fields merged into the PeerInfo). */
  announced: Partial<PeerInfo>;
  /** Usage the seller's upstream reports for every chat. */
  usage: Usage;
  maxPerRequestUsdc: bigint;
  maxReserveAmountUsdc: bigint;
  /** Services the seller offers besides `chat-model`. */
  extraServices?: string[];
  /** Replaces parts of the seller's provider, such as how it answers. */
  provider?: Partial<Provider>;
  /** Changes what the seller sends as an answer, as a seller's own code could. */
  sellerAnswers?: (response: SerializedHttpResponse) => SerializedHttpResponse;
  /** The buyer's deposit: what its channels on the fake chain may hold in all. Default: $50, never used up. */
  depositUsdc?: bigint;
  /** A seller from before the catch-up prompt that follows a landed top-up. */
  olderSeller?: boolean;
}

export interface BuyerSellerStack {
  /** Channels the fake chain holds, by channel id. */
  chain: Map<string, ChainChannel>;
  /** Every SpendingAuth the buyer sent. */
  sentAuths: SpendingAuthPayload[];
  /** The seller's `reserve()` on the fake chain: one call per channel opened. */
  reserve: ReturnType<typeof vi.fn>;
  /** The seller's `topUp()` on the fake chain. */
  topUp: ReturnType<typeof vi.fn>;
  chat(requestId: string, service?: string): SerializedHttpRequest;
  send(request: SerializedHttpRequest, options?: RequestExecutionOptions): ReturnType<BuyerRequestHandler['sendRequest']>;
  /** Lets the seller's NeedAuth prompts and the buyer's answers finish. */
  settle(): Promise<void>;
  /** Highest cumulative the buyer signed, per channel. */
  signedByChannel(): Map<string, bigint>;
  /** Sum over channels of the highest signed cumulative. */
  totalSigned(): bigint;
  /** What the seller has billed on the live channel. */
  sellerBilled(): bigint;
  /** What the buyer counts as owed to the seller on the live channel. */
  buyerVerified(): bigint;
  /** The buyer's payment manager. */
  readonly buyer: BuyerPaymentManager;
  /** The buyer's store of channels. */
  readonly buyerStore: ChannelStore;
  /** What the buyer's payments to the seller go through. */
  readonly payment: PaymentMux;
  /** Stands between the buyer and the wire for each SpendingAuth it sends, when set. */
  onSpendingAuth: ((payload: SpendingAuthPayload, send: () => void) => void) | null;
  /** Stands between the seller's answer and the wire, when set; what `send` is given goes out in its place. */
  onAnswer: ((response: SerializedHttpResponse, send: (instead?: SerializedHttpResponse) => void) => void) | null;
  /** Adds to the buyer's deposit (see `depositUsdc`). */
  addDeposit(amount: bigint): void;
  /** The buyer's process ends and starts again on the same data. */
  restartBuyer(): void;
  /** The buyer checks its stored channels against the chain, as it does at start and every few minutes. */
  reconcile(): Promise<unknown>;
  /** The seller's payment manager. */
  seller: SellerPaymentManager;
  buyerPeerId: string;
  sellerPeerId: string;
  /** The buyer asks the seller to close the live channel, signing first for what it still owes. */
  close(options?: { timeoutMs?: number }): Promise<CloseChannelResultPayload>;
  cleanup(): void;
}

export function setupBuyerSellerStack(options: BuyerSellerStackOptions): BuyerSellerStack {
  const directory = mkdtempSync(join(tmpdir(), 'antseed-buyer-seller-'));
  const service = 'chat-model';
  const providerName = 'venice';
  const buyerIdentity = identity();
  const sellerIdentity = identity();
  let buyerStore = new ChannelStore(join(directory, 'buyer'));
  const sellerStore = new ChannelStore(join(directory, 'seller'));
  const ownership = new ResourceOwnershipStore(join(directory, 'metering.db'));

  vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockResolvedValue({ available: 50_000_000n, reserved: 0n, lastActivityAt: 0n });

  const common = { rpcUrl: 'http://127.0.0.1:1', chainId: LOCAL_CHAIN.evmChainId, channelsContractAddress: LOCAL_CHAIN.channelsContractAddress };
  const startManager = (): BuyerPaymentManager => new BuyerPaymentManager(buyerIdentity, {
    ...common,
    depositsContractAddress: '0x' + 'dd'.repeat(20),
    usdcAddress: '0x' + 'ee'.repeat(20),
    identityRegistryAddress: '0x' + 'ff'.repeat(20),
    defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: options.maxPerRequestUsdc,
    maxReserveAmountUsdc: options.maxReserveAmountUsdc,
    dataDir: join(directory, 'buyer'),
  }, buyerStore);
  let buyer = startManager();
  const seller = new SellerPaymentManager(sellerIdentity, { ...common, dataDir: join(directory, 'seller'), minBudgetPerRequest: '10000' }, sellerStore, options.olderSeller ? undefined : () => sellerPayment);

  let deposit = options.depositUsdc ?? 0n;
  /** An open channel holds its deposit; a closed one has paid out what it settled. */
  const deposits = (): { available: bigint; reserved: bigint } => {
    let reserved = 0n;
    let paid = 0n;
    for (const channel of chain.values()) {
      if (channel.status === 1) reserved += channel.deposit;
      else paid += channel.settled;
    }
    return { available: deposit - paid - reserved, reserved };
  };
  const { chain, reserve, topUp } = fakeChannelChain(seller.channelsClient, {
    buyerAddress: buyerIdentity.wallet.address,
    sellerAddress: sellerIdentity.wallet.address,
    firstSignCap: FIRST_SIGN_CAP,
    ...(options.depositUsdc !== undefined ? { availableUsdc: () => deposits().available } : {}),
  });
  if (options.depositUsdc !== undefined) {
    vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockImplementation(async () => ({ ...deposits(), lastActivityAt: 0n }));
  }

  const { usage } = options;
  const provider: Provider = {
    name: providerName,
    services: [service, ...(options.extraServices ?? [])],
    pricing: options.sellerPricing,
    serviceApiProtocols: Object.fromEntries([service, ...(options.extraServices ?? [])].map((s) => [s, ['openai-chat-completions']])),
    maxConcurrency: 8,
    getCapacity: () => ({ current: 0, max: 8 }),
    handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        id: 'chat', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens,
          prompt_tokens_details: { cached_tokens: usage.cachedTokens },
        },
      })),
    })),
    ...options.provider,
  };

  const { buyerSide, sellerSide } = connectionPair();
  const sellerPayment = new PaymentMux(sellerSide);
  const sellerVerification = new VerificationMux(sellerSide);
  sellerPayment.onSpendingAuth((payload) => { void seller.handleSpendingAuth(buyerIdentity.peerId, payload, sellerPayment); });
  sellerPayment.onCloseChannelRequest((payload) => {
    void seller.handleCloseChannelRequest(buyerIdentity.peerId, payload, sellerPayment).then((result) => sellerPayment.sendCloseChannelResult(result));
  });
  const sellerHandler = new SellerRequestHandler({
    identity: sellerIdentity, providers: [provider], sellerPaymentManager: seller, sessionTracker: null,
    channelsClient: seller.channelsClient, announcer: null, emit: () => false, resourceOwnershipStore: ownership,
  });
  const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, buyerIdentity.peerId, sellerPayment, sellerVerification);
  const { sellerAnswers = (response) => response } = options;
  const sendAnswer = sellerProxy.sendProxyResponse.bind(sellerProxy);
  sellerProxy.sendProxyResponse = (response) => {
    const answer = sellerAnswers(response);
    if (stack.onAnswer) stack.onAnswer(answer, (instead = answer) => sendAnswer(instead));
    else sendAnswer(answer);
  };
  wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

  const startNegotiator = (): BuyerPaymentNegotiator => new BuyerPaymentNegotiator(buyerIdentity, buyer, new DepositsClient({
    rpcUrl: common.rpcUrl, contractAddress: '0x' + 'dd'.repeat(20), usdcAddress: '0x' + 'ee'.repeat(20), evmChainId: 31337,
  }), seller.channelsClient, buyerStore, {}, { emit: vi.fn() });
  const sentAuths: SpendingAuthPayload[] = [];
  const startPayment = (): PaymentMux => {
    const payment = negotiator.getOrCreatePaymentMux(sellerIdentity.peerId, buyerSide);
    const originalSend = payment.sendSpendingAuth.bind(payment);
    payment.sendSpendingAuth = (payload: SpendingAuthPayload) => {
      const send = (): void => { sentAuths.push(payload); originalSend(payload); };
      if (stack.onSpendingAuth) stack.onSpendingAuth(payload, send);
      else send();
    };
    return payment;
  };
  let negotiator = startNegotiator();
  const buyerProxy = new ProxyMux(buyerSide);
  const buyerVerification = new VerificationMux(buyerSide);
  const buyerMuxes = { proxy: buyerProxy, payment: startPayment(), verification: buyerVerification };
  wireFrames(buyerSide, buyerMuxes);
  const startHandler = (): BuyerRequestHandler => new BuyerRequestHandler({ requestTimeoutMs: 120_000 }, {
    localPeerId: buyerIdentity.peerId,
    negotiator,
    verificationStorage: null,
    verificationSampler: null,
    getConnection: async () => buyerSide,
    getMux: () => buyerProxy,
    getVerificationMux: () => buyerVerification,
    registerPaymentMux: () => {},
  });
  let buyerHandler = startHandler();

  const peer: PeerInfo = {
    peerId: sellerIdentity.peerId,
    lastSeen: Date.now(),
    providers: [providerName],
    providerServiceApiProtocols: { [providerName]: { services: { [service]: ['openai-chat-completions'] } } },
    ...options.announced,
  };

  const chat = (requestId: string, svc = service): SerializedHttpRequest => ({
    requestId,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json', 'x-antseed-service': svc, 'x-antseed-provider': providerName },
    body: Buffer.from(JSON.stringify({ model: svc, messages: [{ role: 'user', content: 'hi' }], max_tokens: usage.completionTokens })),
  });

  const signedByChannel = () => {
    const out = new Map<string, bigint>();
    for (const auth of sentAuths) {
      const amount = BigInt(auth.cumulativeAmount);
      const prev = out.get(auth.channelId) ?? 0n;
      if (amount > prev) out.set(auth.channelId, amount);
      else if (!out.has(auth.channelId)) out.set(auth.channelId, prev);
    }
    return out;
  };

  const stack: BuyerSellerStack = {
    chain, sentAuths, reserve, topUp, chat,
    onSpendingAuth: null,
    onAnswer: null,
    addDeposit: (amount) => { deposit += amount; },
    restartBuyer: () => {
      negotiator.cleanup();
      buyerStore.close();
      buyerStore = new ChannelStore(join(directory, 'buyer'));
      buyer = startManager();
      negotiator = startNegotiator();
      buyerMuxes.payment = startPayment();
      buyerHandler = startHandler();
    },
    send: (request, requestOptions) => buyerHandler.sendRequest(peer, request, undefined, requestOptions),
    settle: async () => {
      for (let round = 0; round < 4; round += 1) {
        await negotiator.drainPendingNeedAuth();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    reconcile: () => negotiator.reconcileChannelsWithChain(),
    signedByChannel,
    sellerBilled: () => seller.getCumulativeSpend(buyer.getActiveSession(sellerIdentity.peerId)!.sessionId),
    buyerVerified: () => buyer.getVerifiedCost(sellerIdentity.peerId),
    get buyer() { return buyer; },
    get buyerStore() { return buyerStore; },
    get payment() { return buyerMuxes.payment; },
    seller,
    buyerPeerId: buyerIdentity.peerId,
    sellerPeerId: sellerIdentity.peerId,
    close: (closeOptions) => negotiator.requestChannelClose(sellerIdentity.peerId, buyerSide, closeOptions),
    totalSigned: () => [...signedByChannel().values()].reduce((a, b) => a + b, 0n),
    cleanup: () => {
      negotiator.cleanup();
      buyerStore.close(); sellerStore.close(); ownership.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
  return stack;
}
