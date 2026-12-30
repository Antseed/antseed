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
import { keccak256 } from 'ethers';
import { makeChannelsDomain, signSpendingAuth } from '@antseed/protocol/signatures';
import { decodeNeedAuth } from '@antseed/protocol/payment-codec';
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
import { FrameDecoder } from '../../src/p2p/message-protocol.js';
import { ProxyMux } from '../../src/proxy/proxy-mux.js';
import { VerificationMux } from '../../src/verification/verification-mux.js';
import { BuyerRequestHandler, type RequestExecutionOptions, type RequestStreamCallbacks } from '../../src/buyer-request-handler.js';
import { SellerRequestHandler } from '../../src/seller-request-handler.js';
import { ResourceOwnershipStore } from '../../src/resources/resource-ownership-store.js';
import { connectionPair, wireFrames } from './framed-connection.js';
import type { PeerInfo } from '../../src/types/peer.js';
import { identityFromPrivateKeyHex, type Identity } from '../../src/p2p/identity.js';
import type { Provider } from '../../src/interfaces/seller-provider.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../../src/types/http.js';
import { MessageType, type CloseChannelResultPayload, type NeedAuthPayload, type SpendingAuthPayload } from '../../src/types/protocol.js';
import { fakeChannelChain, type ChainChannel, type CloseCall } from './fake-channel-chain.js';
import { CHAIN_CONFIGS } from '../../src/payments/chain-config.js';

// The local chain's deployed AntseedChannels: no seller facade, so the seller needs no probe.
const LOCAL_CHAIN = CHAIN_CONFIGS['base-local'];

export type { ChainChannel, CloseCall };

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
  /** The AntseedWorkers contract both sides are configured with (inference receipts). Default: none. */
  workersContractAddress?: string;
  /** Configures only the seller with `workersContractAddress`: the buyer then ignores receipts. */
  buyerIgnoresReceipts?: boolean;
  /** Capabilities the buyer declared on the connection, as the seller sees them. Default: none. */
  buyerCapabilities?: string[];
  /** Deliver frames coalesced into byte-stream chunks, as TCP can. Default: false. */
  coalesceFrames?: boolean;
  /** Optional stubbed block timestamp getter for `fakeChannelChain`. */
  getLatestBlockTimestamp?: () => number;
  /** A seller from before the catch-up prompt that follows a landed top-up. */
  olderSeller?: boolean;
}

export interface BuyerSellerStack {
  /** Channels the fake chain holds, by channel id. */
  chain: Map<string, ChainChannel>;
  /** Every SpendingAuth the buyer sent. */
  sentAuths: SpendingAuthPayload[];
  /** Every outgoing NeedAuth frame emitted by the seller on the wire. */
  sentNeedAuths: NeedAuthPayload[];
  /** Exact arguments passed to every `channelsClient.close()` call, in order. */
  closeCalls: CloseCall[];
  /** The seller's `close()` spy on the fake chain. */
  chainClose: ReturnType<typeof vi.fn>;
  /** Spy for `channelsClient.getLatestBlockTimestamp()` across restarts. */
  getLatestBlockTimestamp: ReturnType<typeof vi.fn>;
  /** Current stubbed chain timestamp (Unix seconds). */
  readonly chainTimestampSecs: number;
  buyer: BuyerPaymentManager;
  seller: SellerPaymentManager;
  sellerStore: ChannelStore;
  buyerAddress: string;
  sellerAddress: string;
  /** The channel the buyer holds with the seller now. */
  channelId(): string;
  /** Replace the buyer manager, negotiator and handler on the same identity and store, as after a restart. */
  restartBuyer(): BuyerPaymentManager;
  /** Replace the seller manager and handler on the same identity and store, as after a restart. */
  restartSeller(): SellerPaymentManager;
  /** The buyer signs a SpendingAuth of the live channel over `metadata` and sends it, outside its payment manager. */
  signAndSend(cumulativeAmount: bigint, metadata: string, mutateSig?: (sig: string) => string): Promise<void>;
  /** The seller's `reserve()` on the fake chain: one call per channel opened. */
  reserve: ReturnType<typeof vi.fn>;
  /** The seller's `topUp()` on the fake chain. */
  topUp: ReturnType<typeof vi.fn>;
  chat(requestId: string, service?: string): SerializedHttpRequest;
  send(
    request: SerializedHttpRequest,
    options?: RequestExecutionOptions,
    callbacks?: RequestStreamCallbacks,
  ): ReturnType<BuyerRequestHandler['sendRequest']>;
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
  buyerPeerId: string;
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
  const buyerStore = new ChannelStore(join(directory, 'buyer'));
  const sellerStore = new ChannelStore(join(directory, 'seller'));
  const ownership = new ResourceOwnershipStore(join(directory, 'metering.db'));

  vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockResolvedValue({ available: 50_000_000n, reserved: 0n, lastActivityAt: 0n });

  const common = { rpcUrl: 'http://127.0.0.1:1', chainId: LOCAL_CHAIN.evmChainId, channelsContractAddress: LOCAL_CHAIN.channelsContractAddress };
  const workers = options.workersContractAddress ? { workersContractAddress: options.workersContractAddress } : {};
  const buyerConfig = {
    ...common,
    ...(options.buyerIgnoresReceipts ? {} : workers),
    depositsContractAddress: '0x' + 'dd'.repeat(20),
    usdcAddress: '0x' + 'ee'.repeat(20),
    identityRegistryAddress: '0x' + 'ff'.repeat(20),
    defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: options.maxPerRequestUsdc,
    maxReserveAmountUsdc: options.maxReserveAmountUsdc,
    dataDir: join(directory, 'buyer'),
  };
  let buyer = new BuyerPaymentManager(buyerIdentity, buyerConfig, buyerStore);
  buyer.setSigner(buyerIdentity.wallet);
  let sellerPayment!: PaymentMux;
  const sellerPaymentMux = options.olderSeller ? undefined : () => sellerPayment;
  const sellerConfig = { ...common, ...workers, dataDir: join(directory, 'seller'), minBudgetPerRequest: '10000' };
  let seller = new SellerPaymentManager(sellerIdentity, sellerConfig, sellerStore, sellerPaymentMux);

  const fakeChain = fakeChannelChain(seller.channelsClient, {
    buyerAddress: buyerIdentity.wallet.address,
    sellerAddress: sellerIdentity.wallet.address,
    firstSignCap: FIRST_SIGN_CAP,
    ...(options.getLatestBlockTimestamp ? { getLatestBlockTimestamp: options.getLatestBlockTimestamp } : {}),
  });
  const { chain, reserve, topUp, close: chainClose, closeCalls, getLatestBlockTimestamp } = fakeChain;
  if (options.depositUsdc !== undefined) {
    // An open channel holds its deposit; a closed one has paid out what it settled.
    const deposit = options.depositUsdc;
    vi.spyOn(DepositsClient.prototype, 'getBuyerBalance').mockImplementation(async () => {
      let reserved = 0n;
      let paid = 0n;
      for (const channel of chain.values()) {
        if (channel.status === 1) reserved += channel.deposit;
        else paid += channel.settled;
      }
      return { available: deposit - paid - reserved, reserved, lastActivityAt: 0n };
    });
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

  const buyerCapabilities = options.buyerCapabilities ?? [];
  const sentAuths: SpendingAuthPayload[] = [];
  const sentNeedAuths: NeedAuthPayload[] = [];
  let buyerSide!: ReturnType<typeof connectionPair>['buyerSide'];
  let sellerSide!: ReturnType<typeof connectionPair>['sellerSide'];
  let negotiator!: BuyerPaymentNegotiator;
  let buyerPayment!: PaymentMux;
  let buyerHandler!: BuyerRequestHandler;

  const wireAll = () => {
    const pair = connectionPair(options.coalesceFrames);
    buyerSide = pair.buyerSide;
    sellerSide = pair.sellerSide;
    (sellerSide as { hasRemoteCapability: (capability: string) => boolean }).hasRemoteCapability = (capability) => buyerCapabilities.includes(capability);
    const outgoingDecoder = new FrameDecoder();
    const rawSellerSend = sellerSide.send.bind(sellerSide);
    sellerSide.send = (data: Uint8Array) => {
      for (const frame of outgoingDecoder.feed(data)) {
        if (frame.type === MessageType.NeedAuth) {
          sentNeedAuths.push(decodeNeedAuth(frame.payload));
        }
      }
      rawSellerSend(data);
    };

    sellerPayment = new PaymentMux(sellerSide);
    const sellerVerification = new VerificationMux(sellerSide);
    const currentSeller = seller;
    const currentSellerPayment = sellerPayment;
    currentSellerPayment.onSpendingAuth((payload) => { void currentSeller.handleSpendingAuth(buyerIdentity.peerId, payload, currentSellerPayment); });
    currentSellerPayment.onCloseChannelRequest((payload) => {
      void currentSeller.handleCloseChannelRequest(buyerIdentity.peerId, payload, currentSellerPayment).then((result) => currentSellerPayment.sendCloseChannelResult(result));
    });
    const sellerHandler = new SellerRequestHandler({
      identity: sellerIdentity, providers: [provider], sellerPaymentManager: currentSeller, sessionTracker: null,
      channelsClient: currentSeller.channelsClient, announcer: null, emit: () => false, resourceOwnershipStore: ownership,
    });
    const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, buyerIdentity.peerId, currentSellerPayment, sellerVerification);
    if (options.sellerAnswers) {
      const sendAnswer = sellerProxy.sendProxyResponse.bind(sellerProxy);
      sellerProxy.sendProxyResponse = (response) => sendAnswer(options.sellerAnswers!(response));
    }
    wireFrames(sellerSide, { proxy: sellerProxy, payment: currentSellerPayment, verification: sellerVerification });

    negotiator = new BuyerPaymentNegotiator(buyerIdentity, buyer, new DepositsClient({
      rpcUrl: common.rpcUrl, contractAddress: '0x' + 'dd'.repeat(20), usdcAddress: '0x' + 'ee'.repeat(20), evmChainId: common.chainId,
    }), currentSeller.channelsClient, buyerStore, {}, { emit: vi.fn() });
    buyerPayment = negotiator.getOrCreatePaymentMux(sellerIdentity.peerId, buyerSide);
    const originalSend = buyerPayment.sendSpendingAuth.bind(buyerPayment);
    buyerPayment.sendSpendingAuth = (payload: SpendingAuthPayload) => { sentAuths.push(payload); originalSend(payload); };
    const buyerProxy = new ProxyMux(buyerSide);
    const buyerVerification = new VerificationMux(buyerSide);
    wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });
    buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 120_000 }, {
      localPeerId: buyerIdentity.peerId,
      negotiator,
      verificationStorage: null,
      verificationSampler: null,
      getConnection: async () => buyerSide,
      getMux: () => buyerProxy,
      getVerificationMux: () => buyerVerification,
      registerPaymentMux: () => {},
    });
  };
  wireAll();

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

  return {
    chain, sentAuths, sentNeedAuths, closeCalls, chainClose, getLatestBlockTimestamp, reserve, topUp, chat, sellerStore,
    get chainTimestampSecs() { return fakeChain.blockTimestampSecs; },
    get buyer() { return buyer; },
    get seller() { return seller; },
    buyerAddress: buyerIdentity.wallet.address,
    sellerAddress: sellerIdentity.wallet.address,
    channelId: () => buyer.getActiveSession(sellerIdentity.peerId)!.sessionId,
    restartBuyer: () => {
      negotiator.cleanup();
      buyer = new BuyerPaymentManager(buyerIdentity, buyerConfig, buyerStore);
      buyer.setSigner(buyerIdentity.wallet);
      wireAll();
      return buyer;
    },
    restartSeller: () => {
      negotiator.cleanup();
      seller = new SellerPaymentManager(sellerIdentity, sellerConfig, sellerStore, sellerPaymentMux);
      fakeChain.attach(seller.channelsClient);
      wireAll();
      return seller;
    },
    signAndSend: async (cumulativeAmount, metadata, mutateSig) => {
      const channelId = buyer.getActiveSession(sellerIdentity.peerId)!.sessionId;
      const metadataHash = keccak256(metadata);
      const rawSig = await signSpendingAuth(
        buyerIdentity.wallet, makeChannelsDomain(common.chainId, common.channelsContractAddress), { channelId, cumulativeAmount, metadataHash },
      );
      const spendingAuthSig = mutateSig ? mutateSig(rawSig) : rawSig;
      buyerPayment.sendSpendingAuth({ channelId, cumulativeAmount: cumulativeAmount.toString(), metadataHash, metadata, spendingAuthSig });
    },
    send: (request, requestOptions, callbacks) => buyerHandler.sendRequest(peer, request, callbacks, requestOptions),
    settle: async () => {
      for (let round = 0; round < 4; round += 1) {
        await negotiator.drainPendingNeedAuth();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    signedByChannel,
    sellerBilled: () => seller.getCumulativeSpend(buyer.getActiveSession(sellerIdentity.peerId)!.sessionId),
    buyerVerified: () => buyer.getVerifiedCost(sellerIdentity.peerId),
    buyerPeerId: buyerIdentity.peerId,
    close: (closeOptions) => negotiator.requestChannelClose(sellerIdentity.peerId, buyerSide, closeOptions),
    totalSigned: () => [...signedByChannel().values()].reduce((a, b) => a + b, 0n),
    cleanup: () => {
      negotiator.cleanup();
      buyerStore.close(); sellerStore.close(); ownership.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
