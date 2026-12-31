/**
 * A seller that charges for an image the buyer refused, as one from before image sizes were checked does: the real
 * buyer stack against the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';
import { CHANNEL_STATUS } from '../src/payments/channel-store.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const SERVICE = 'image-model';
const RESERVE = 500_000n;
const DEPOSIT = 2n * RESERVE;
/** What each image costs: $0.10, and 50 input tokens at $1 and 100 output tokens at $2 per million. */
const COST = 100_250n;

const stacks: BuyerSellerStack[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
});

function png(width: number, height: number): string {
  const file = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(file);
  file.writeUInt32BE(width, 16);
  file.writeUInt32BE(height, 20);
  return file.toString('base64');
}

const answerWith = (width: number, height: number): Buffer => Buffer.from(JSON.stringify({
  data: [{ b64_json: png(width, height) }], usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 },
}));

const image = (requestId: string): SerializedHttpRequest => ({
  requestId,
  method: 'POST',
  path: '/v1/images/generations',
  headers: { 'content-type': 'application/json', 'x-antseed-service': SERVICE, 'x-antseed-provider': 'venice' },
  body: Buffer.from(JSON.stringify({ model: SERVICE, prompt: 'x', size: '1536x1024' })),
});

/** The seller bills every image; those of the requests named in `wrong` reach the buyer in another size. */
function setup(wrong: string[], outside: bigint): BuyerSellerStack {
  const protocols = { [SERVICE]: ['openai-images'] } as never;
  const unitBilling = { [SERVICE]: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.1 }] } } } as never;
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: {
      providerPricing: { venice: { defaults: PRICE, services: { [SERVICE]: PRICE } } },
      providerServiceApiProtocols: { venice: { services: protocols } },
      providerServiceUnitBillingModels: { venice: { services: unitBilling } },
    },
    usage: { promptTokens: 50, cachedTokens: 0, completionTokens: 100 },
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: RESERVE,
    // The first channel locks one reserve.
    depositUsdc: RESERVE + outside,
    provider: {
      services: [SERVICE],
      serviceApiProtocols: protocols,
      serviceUnitBillingModels: unitBilling,
      handleRequest: vi.fn(async (request: SerializedHttpRequest) => ({
        requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: answerWith(1536, 1024),
      })),
    },
    sellerAnswers: (response: SerializedHttpResponse) => (
      wrong.includes(response.requestId) && response.statusCode === 200 ? { ...response, body: answerWith(1280, 720) } : response
    ),
  });
  // It waits for the charge to be signed before it declines a close: no need to here.
  vi.spyOn(stack.seller, 'awaitAcceptedAtLeast').mockResolvedValue(undefined as never);
  stacks.push(stack);
  return stack;
}

describe('a channel whose seller charges for a refused image', () => {
  const next = async (stack: BuyerSellerStack, requestId: string): Promise<number> => {
    const { statusCode } = await stack.send(image(requestId));
    await stack.settle();
    return statusCode;
  };
  const onChain = (stack: BuyerSellerStack) => [...stack.chain.values()];

  it.each([['none', 0n], ['enough', DEPOSIT]])('is replaced on the next request, the charge unsigned, with %s of the deposits outside it', async (_name, outside) => {
    const stack = setup(['wrong'], outside);
    expect(await next(stack, 'wrong')).toBe(502);
    const [disputed] = stack.chain.keys();
    expect(stack.sellerBilled()).toBe(COST);
    // The seller declines to close it: it is owed the charge.
    expect(await stack.close()).toMatchObject({ status: 'rejected', code: 'pending_auth' });
    expect(stack.buyer.getActiveSession(stack.sellerPeerId)?.sessionId).toBe(disputed);

    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: 0n, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    expect([...stack.signedByChannel().values()]).toEqual([0n, COST]);
  }, 60_000);

  it('pays what was owed on it before, and only that', async () => {
    const stack = setup(['wrong'], COST);
    expect(await next(stack, 'paid')).toBe(200);
    expect(await next(stack, 'wrong')).toBe(502);
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    expect([...stack.signedByChannel().values()]).toEqual([COST, COST]);
  }, 60_000);

  it('stays the buyer\'s channel while the deposits cannot fund its replacement, and is replaced once they can', async () => {
    const stack = setup(['wrong'], 0n);
    expect(await next(stack, 'paid')).toBe(200);
    expect(await next(stack, 'wrong')).toBe(502);
    const [disputed] = stack.chain.keys();
    // It releases its reserve less what is owed on it: less than another reserve.
    expect(await next(stack, 'short')).toBe(402);
    expect(stack.buyer.getActiveSession(stack.sellerPeerId)).toMatchObject({ sessionId: disputed, status: CHANNEL_STATUS.ACTIVE });
    expect(stack.reserve).toHaveBeenCalledTimes(1);

    stack.addDeposit(COST);
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    expect([...stack.signedByChannel().values()]).toEqual([COST, COST]);
  }, 60_000);

  /** A stack whose first channel the buyer cannot go on with, and the id of that channel. */
  const disputed = async (outside: bigint, wrong = ['wrong']): Promise<{ stack: BuyerSellerStack; first: string }> => {
    const stack = setup(wrong, outside);
    expect(await next(stack, 'wrong')).toBe(502);
    return { stack, first: [...stack.chain.keys()][0]! };
  };
  const statusOf = (stack: BuyerSellerStack, channelId: string) => stack.buyerStore.getChannel(channelId)?.status;
  const replacedOnChain = [{ deposit: RESERVE, settled: 0n, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }];

  it('records how the seller closed it once its replacement is confirmed', async () => {
    const { stack, first } = await disputed(0n);
    expect(await next(stack, 'right')).toBe(200);
    await vi.waitFor(() => expect(stack.buyerStore.getChannel(first)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: '0' }));
  }, 60_000);

  it.each(['never reaches the seller', 'cannot be sent', 'cannot be signed', 'cannot be stored'])('is replaced after all when its replacement %s, with and without a restart', async (how) => {
    for (const restarted of [true, false]) {
      const { stack, first } = await disputed(0n);
      const failed = [
        // The wait for the seller's answer is cut short.
        vi.spyOn(stack.buyer, 'isLockRejected').mockReturnValue(true),
      ];
      if (how === 'cannot be signed') {
        const sign = stack.buyer.signer.signTypedData.bind(stack.buyer.signer);
        failed.push(vi.spyOn(stack.buyer.signer, 'signTypedData').mockImplementation(async (domain, types, value) => {
          if ('ReserveAuth' in types) throw new Error('signer unavailable');
          return sign(domain, types, value);
        }) as never);
      }
      if (how === 'cannot be stored') {
        const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
        failed.push(vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((channel, services) => {
          if (channel.sessionId !== first) throw new Error('disk full');
          commit(channel, services);
        }) as never);
      }
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId === first) send();
        else if (how === 'cannot be sent') throw new Error('connection closed');
      };
      await expect(stack.send(image('lost'))).rejects.toThrow();
      expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: 0n, status: 1 }]);
      expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.ACTIVE);

      for (const spy of failed) spy.mockRestore();
      stack.onSpendingAuth = null;
      if (restarted) {
        stack.restartBuyer();
        await stack.reconcile();
        expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.ACTIVE);
      }
      expect(await next(stack, 'right')).toBe(200);
      expect(await next(stack, 'right too')).toBe(200);
      expect(onChain(stack)).toEqual(replacedOnChain);
      await vi.waitFor(() => expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.SETTLED));
      expect(stack.signedByChannel().get(first)).toBe(0n);
    }
  }, 60_000);

  it('goes on with the replacement after a restart when only its acknowledgement was lost', async () => {
    const { stack, first } = await disputed(0n);
    vi.spyOn(stack.buyer, 'handleAuthAck').mockResolvedValue(undefined);
    vi.spyOn(stack.buyer, 'isLockRejected').mockImplementation(() => stack.chain.size === 2);
    await expect(stack.send(image('lost'))).rejects.toThrow();
    await vi.waitFor(() => expect(onChain(stack)).toEqual(replacedOnChain));

    stack.restartBuyer();
    await stack.reconcile();
    expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.SETTLED);
    expect(await next(stack, 'right')).toBe(200);
    expect(await next(stack, 'right too')).toBe(200);
    expect(onChain(stack)).toEqual(replacedOnChain);
  }, 60_000);

  it('is the buyer\'s channel again when the deposits no longer cover a replacement that was lost', async () => {
    const { stack, first } = await disputed(0n);
    vi.spyOn(stack.buyer, 'isLockRejected').mockReturnValue(true);
    stack.onSpendingAuth = (payload, send) => { if (payload.channelId === first) send(); };
    await expect(stack.send(image('lost'))).rejects.toThrow();
    stack.onSpendingAuth = null;
    stack.restartBuyer();
    stack.addDeposit(-1n);
    expect(await next(stack, 'short')).toBe(402);
    expect(stack.buyer.getActiveSession(stack.sellerPeerId)).toMatchObject({ sessionId: first, status: CHANNEL_STATUS.ACTIVE });
    // It still signs nothing beyond what it verified there.
    expect(stack.buyer.getCumulativeAmount(stack.sellerPeerId)).toBe(0n);

    stack.addDeposit(1n);
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual(replacedOnChain);
    expect(stack.signedByChannel().get(first)).toBe(0n);
  }, 60_000);

  it.each([
    ['while it is asked to close', 'none', 0n, 402],
    ['while it is asked to close', 'enough for it', COST, 200],
    ['once its release was counted', 'none', 0n, 402],
    ['once its release was counted', 'enough for it', COST, 200],
  ])('releases less when an answer on it is paid %s, with %s of the deposits outside it', async (when, _name, outside, status) => {
    const { stack, first } = await disputed(outside);
    let paid = false;
    /** Another image of the right size came meanwhile, and the buyer pays it. */
    const payMeanwhile = async (): Promise<void> => {
      if (paid) return;
      paid = true;
      stack.seller.recordSpend(first, COST);
      stack.buyer.recordDeliveredResponse(stack.sellerPeerId, 'meanwhile', { costUsdc: COST });
      const { payload } = await stack.buyer.signPerRequestAuth(stack.sellerPeerId, {
        requestId: 'meanwhile', inputBytes: new Uint8Array(), outputBytes: new Uint8Array(), reportedInputTokens: 50n, reportedOutputTokens: 100n,
      });
      await stack.seller.handleSpendingAuth(stack.buyerPeerId, payload, { sendAuthAck: () => {}, sendNeedAuth: () => {} } as never);
    };
    if (when === 'while it is asked to close') {
      const close = stack.seller.handleCloseChannelRequest.bind(stack.seller);
      vi.spyOn(stack.seller, 'handleCloseChannelRequest').mockImplementation(async (...args) => {
        await payMeanwhile();
        return close(...args);
      });
    } else {
      const authorize = stack.buyer.authorizeSpending.bind(stack.buyer);
      vi.spyOn(stack.buyer, 'authorizeSpending').mockImplementation(async (...args) => {
        await payMeanwhile();
        return authorize(...args);
      });
    }
    expect(await next(stack, 'right')).toBe(status);
    expect(paid).toBe(true);
    // A reserve the deposits cannot cover is never asked for.
    expect(stack.reserve).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
    if (status === 200) expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    else expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.ACTIVE);
  }, 60_000);
});
