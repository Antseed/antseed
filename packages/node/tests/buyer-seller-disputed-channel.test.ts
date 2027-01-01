/**
 * A seller that charges for an image the buyer refused, as one from before image sizes were checked does: the real
 * buyer stack against the real seller stack; only the chain is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';
import { skipIdleTime, until } from './helpers/idle-clock.js';
import { CHANNEL_STATUS, type StoredChannel } from '../src/payments/channel-store.js';
import { Wallet } from 'ethers';
import { decodeWorkerTail } from '@antseed/protocol/worker-attribution';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
import type { NeedAuthPayload, SpendingAuthPayload } from '../src/types/protocol.js';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../src/types/http.js';

const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const SERVICE = 'image-model';
const RESERVE = 500_000n;
const DEPOSIT = 2n * RESERVE;
/** What each image costs: $0.10, and 50 input tokens at $1 and 100 output tokens at $2 per million. */
const COST = 100_250n;

const stacks: BuyerSellerStack[] = [];
/** One case for each time limit calls this first: the others do not wait for theirs in real time. */
let onRealClock = (): void => {};
beforeEach(() => { onRealClock = skipIdleTime(); });
afterEach(() => {
  vi.restoreAllMocks();
  for (const stack of stacks.splice(0)) stack.cleanup();
  onRealClock();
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

interface SetupOptions {
  /** The seller announces that it takes no close requests, as one from before them does. */
  takesNoClose?: boolean;
  /** Runs before the seller's provider answers a request. */
  beforeAnswer?: (requestId: string) => Promise<void>;
  /** Changes what the seller sends as an answer. */
  answers?: (response: SerializedHttpResponse) => SerializedHttpResponse;
  /** Changes what the seller asks the buyer to sign for. */
  asks?: (payload: NeedAuthPayload) => NeedAuthPayload;
}

/** The seller bills every image; those of the requests named in `wrong` reach the buyer in another size. */
function setup(wrong: string[], outside: bigint, { takesNoClose, beforeAnswer, answers = (response) => response, asks }: SetupOptions = {}): BuyerSellerStack {
  const protocols = { [SERVICE]: ['openai-images'] } as never;
  const unitBilling = { [SERVICE]: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.1 }] } } } as never;
  const stack = setupBuyerSellerStack({
    sellerPricing: { defaults: PRICE },
    announced: {
      providerPricing: { venice: { defaults: PRICE, services: { [SERVICE]: PRICE } } },
      providerServiceApiProtocols: { venice: { services: protocols } },
      providerServiceUnitBillingModels: { venice: { services: unitBilling } },
      ...(takesNoClose ? { capabilities: ['an-older-capability'] as never } : {}),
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
      handleRequest: vi.fn(async (request: SerializedHttpRequest) => {
        await beforeAnswer?.(request.requestId);
        return { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: answerWith(1536, 1024) };
      }),
    },
    sellerAnswers: (response: SerializedHttpResponse) => answers(
      wrong.includes(response.requestId) && response.statusCode === 200 ? { ...response, body: answerWith(1280, 720) } : response,
    ),
  });
  // It waits for the charge to be signed before it declines a close: no need to here.
  vi.spyOn(stack.seller, 'awaitAcceptedAtLeast').mockResolvedValue(undefined as never);
  if (asks) {
    const handle = stack.buyer.handleNeedAuth.bind(stack.buyer);
    vi.spyOn(stack.buyer, 'handleNeedAuth').mockImplementation((seller, payload, mux) => handle(seller, asks(payload), mux));
  }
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
  const disputed = async (outside: bigint, options?: SetupOptions): Promise<{ stack: BuyerSellerStack; first: string }> => {
    const stack = setup(['wrong'], outside, options);
    expect(await next(stack, 'wrong')).toBe(502);
    return { stack, first: [...stack.chain.keys()][0]! };
  };
  const statusOf = (stack: BuyerSellerStack, channelId: string) => stack.buyerStore.getChannel(channelId)?.status;
  const replacedOnChain = [{ deposit: RESERVE, settled: 0n, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }];

  it('records how the seller closed it once its replacement is confirmed', async () => {
    const { stack, first } = await disputed(0n);
    expect(await next(stack, 'right')).toBe(200);
    await until(() => expect(stack.buyerStore.getChannel(first)).toMatchObject({ status: CHANNEL_STATUS.SETTLED, settledAmount: '0' }));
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
      await until(() => expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.SETTLED));
      expect(stack.signedByChannel().get(first)).toBe(0n);
    }
  }, 60_000);

  it('goes on with the replacement after a restart when only its acknowledgement was lost', async () => {
    const { stack, first } = await disputed(0n);
    vi.spyOn(stack.buyer, 'handleAuthAck').mockResolvedValue(undefined);
    vi.spyOn(stack.buyer, 'isLockRejected').mockImplementation(() => stack.chain.size === 2);
    await expect(stack.send(image('lost'))).rejects.toThrow();
    await until(() => expect(onChain(stack)).toEqual(replacedOnChain));

    stack.restartBuyer();
    await stack.reconcile();
    expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.SETTLED);
    expect(await next(stack, 'right')).toBe(200);
    expect(await next(stack, 'right too')).toBe(200);
    expect(onChain(stack)).toEqual(replacedOnChain);
  }, 60_000);

  /** The replacement's reserve is signed and stored, and the request that needed it fails. Returns what sends it after all. */
  const loseReplacement = async (stack: BuyerSellerStack, first: string): Promise<{ second: string; arrive: () => void }> => {
    const noAnswer = vi.spyOn(stack.buyer, 'isLockRejected').mockReturnValue(true);
    let arrive = (): void => {};
    stack.onSpendingAuth = (payload, send) => {
      if (payload.channelId === first) send();
      else arrive = send;
    };
    await expect(stack.send(image('lost'))).rejects.toThrow();
    noAnswer.mockRestore();
    stack.onSpendingAuth = null;
    expect(stack.chain.size).toBe(1);
    return { second: stack.buyer.getActiveSession(stack.sellerPeerId)!.sessionId, arrive };
  };
  /** Runs `then` between the first read that shows `channelId` missing and the buyer seeing it. */
  const afterMissingRead = (stack: BuyerSellerStack, channelId: string, then: () => Promise<void>): void => {
    const client = stack.seller.channelsClient;
    const read = vi.mocked(client.getSession).getMockImplementation()!;
    let done = false;
    vi.spyOn(client, 'getSession').mockImplementation(async (id) => {
      const state = await read(id);
      if (!done && id === channelId && state.status === 0) {
        done = true;
        await then();
      }
      return state;
    });
  };
  /** The next requests are served on `second`, over two restarts, and it is the only channel that is open. */
  const goesOnWith = async (stack: BuyerSellerStack, second: string): Promise<void> => {
    for (const round of ['once', 'twice']) {
      stack.restartBuyer();
      await stack.reconcile();
      expect(stack.buyer.getActiveSession(stack.sellerPeerId)?.sessionId).toBe(second);
      expect(await next(stack, `restarted ${round}`)).toBe(200);
    }
    expect([...stack.chain.keys()]).toHaveLength(2);
    expect(onChain(stack)).toEqual(replacedOnChain);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.ACTIVE);
  };

  it('keeps the replacement another request opened while this one held an outdated read of the chain', async () => {
    const { stack, first } = await disputed(0n);
    const { second } = await loseReplacement(stack, first);
    stack.restartBuyer();
    await stack.reconcile();

    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    afterMissingRead(stack, second, () => held);
    const requests = [stack.send(image('one')), stack.send(image('other'))];
    expect((await Promise.race(requests)).statusCode).toBe(200);
    await stack.settle();
    release();
    expect((await Promise.all(requests)).map(({ statusCode }) => statusCode)).toEqual([200, 200]);
    await stack.settle();
    await goesOnWith(stack, second);
  }, 60_000);

  it('sends a lost replacement once for requests in parallel', async () => {
    const { stack, first } = await disputed(0n);
    const { second } = await loseReplacement(stack, first);
    stack.restartBuyer();
    let sent = 0;
    stack.onSpendingAuth = (payload, send) => {
      if (payload.channelId === second && payload.reserveSalt) sent += 1;
      send();
    };
    const answers = await Promise.all(['a', 'b', 'c'].map((requestId) => stack.send(image(requestId))));
    // The others can still find the first one's image unpaid there.
    expect(answers.map(({ statusCode }) => statusCode)).toContain(200);
    expect(sent).toBe(1);
    expect(onChain(stack)).toEqual(replacedOnChain);
  }, 60_000);

  it.each([['with', true], ['without', false]])('keeps a replacement that opens after the chain was read, %s its acknowledgement', async (_name, acknowledged) => {
    const { stack, first } = await disputed(0n);
    const { second, arrive } = await loseReplacement(stack, first);
    const lostAck = acknowledged ? null : vi.spyOn(stack.buyer, 'handleAuthAck').mockResolvedValue(undefined);
    afterMissingRead(stack, second, async () => {
      arrive();
      await until(() => expect(stack.chain.has(second)).toBe(true));
      await stack.settle();
      lostAck?.mockRestore();
    });
    expect(await next(stack, 'right')).toBe(200);
    await goesOnWith(stack, second);
  }, 60_000);

  it('keeps a replacement the deposits no longer cover on record while it can still open', async () => {
    const { stack, first } = await disputed(0n);
    const { second, arrive } = await loseReplacement(stack, first);
    stack.addDeposit(-1n);
    expect(await next(stack, 'short')).toBe(402);
    expect(stack.reserve).toHaveBeenCalledTimes(1);
    expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.ACTIVE);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.ACTIVE);

    // The seller gets it after all, late.
    stack.addDeposit(1n);
    arrive();
    await until(() => expect(stack.chain.has(second)).toBe(true));
    await goesOnWith(stack, second);
  }, 60_000);

  it('keeps a replacement on record when the chain could not be read at first', async () => {
    const { stack, first } = await disputed(0n);
    const { second } = await loseReplacement(stack, first);
    vi.mocked(stack.seller.channelsClient.getSession).mockRejectedValueOnce(new Error('rate limited'));
    expect(await next(stack, 'unread')).toBe(503);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.ACTIVE);
    expect(await next(stack, 'right')).toBe(200);
    await goesOnWith(stack, second);
  }, 60_000);

  it('keeps a replacement when the seller calls its old channel used up without naming it', async () => {
    let usedUp = false;
    const { stack, first } = await disputed(0n, {
      answers: (response) => (usedUp && response.statusCode === 402 ? {
        ...response,
        body: Buffer.from(JSON.stringify({ error: 'payment_required', code: 'channel_exhausted', minBudgetPerRequest: '10000', suggestedAmount: RESERVE.toString() })),
      } : response),
    });
    const { second } = await loseReplacement(stack, first);
    usedUp = true;
    expect(await next(stack, 'right')).toBe(200);
    await goesOnWith(stack, second);
  }, 60_000);

  /** A 402 of a seller from before they name the channel. */
  const unnamed = (response: SerializedHttpResponse): SerializedHttpResponse => ({
    ...response,
    body: Buffer.from(JSON.stringify({ error: 'payment_required', code: 'channel_exhausted', minBudgetPerRequest: '10000', suggestedAmount: RESERVE.toString() })),
  });

  it.each([['with', true], ['without', false]])('keeps a replacement another request opened before the seller\'s answer about its old channel came, %s a restart', async (_name, restarted) => {
    let hold = false;
    let deliver: (() => void) | null = null;
    const { stack, first } = await disputed(0n, { answers: (response) => (hold && response.statusCode === 402 ? unnamed(response) : response) });
    const { second } = await loseReplacement(stack, first);
    if (restarted) {
      stack.restartBuyer();
      await stack.reconcile();
    }
    stack.onAnswer = (response, send) => {
      if (response.requestId === 'slow' && !deliver) deliver = send;
      else send();
    };
    hold = true;
    const slow = stack.send(image('slow'));
    await until(() => expect(deliver).not.toBeNull());
    hold = false;
    expect(await next(stack, 'fast')).toBe(200);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.ACTIVE);
    deliver!();
    expect((await slow).statusCode).toBe(200);
    await stack.settle();
    await goesOnWith(stack, second);
  }, 60_000);

  it('keeps a replacement the deposits do not cover yet when its old channel is closed and the seller\'s 402 names none', async () => {
    let old = false;
    const { stack, first } = await disputed(0n, { answers: (response) => (old && response.statusCode === 402 ? unnamed(response) : response) });
    const { second, arrive } = await loseReplacement(stack, first);
    stack.chain.set(first, { ...stack.chain.get(first)!, status: 2 });
    await stack.reconcile();
    expect(statusOf(stack, first)).toBe(CHANNEL_STATUS.SETTLED);
    stack.addDeposit(-1n);
    old = true;
    expect(await next(stack, 'short')).toBe(402);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.ACTIVE);

    old = false;
    stack.addDeposit(1n);
    arrive();
    await until(() => expect(stack.chain.has(second)).toBe(true));
    await goesOnWith(stack, second);
  }, 60_000);

  it('still replaces a channel its seller calls used up without naming it, once the seller has all that was signed on it', async () => {
    let usedUp = true;
    const stack = setup([], DEPOSIT);
    // The payment for the first image is lost on its way.
    stack.onSpendingAuth = (payload, send) => {
      if (payload.reserveSalt) send();
    };
    expect(await next(stack, 'paid')).toBe(200);
    const [first] = stack.chain.keys();
    stack.restartBuyer();
    // Nor does the seller's prompt for it arrive.
    vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
    stack.onAnswer = (response, send) => send(usedUp && response.requestId === 'next' ? { ...unnamed(response), statusCode: 402 } : undefined);
    stack.onSpendingAuth = (payload, send) => {
      if (payload.channelId !== first) usedUp = false;
      send();
    };
    expect(await next(stack, 'next')).toBe(200);
    expect(statusOf(stack, first!)).toBe(CHANNEL_STATUS.GHOST);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
  }, 60_000);

  it.each([['nothing', 0n], ['all it owes', COST]])('is replaced with what it releases when its seller calls it used up, with %s signed on it', async (_name, signed) => {
    const stack = setup(['wrong'], signed);
    if (signed > 0n) expect(await next(stack, 'paid')).toBe(200);
    expect(await next(stack, 'wrong')).toBe(502);
    const [first] = stack.chain.keys();
    stack.onAnswer = (response, send) => send(response.statusCode === 402 ? unnamed(response) : undefined);
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: signed, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    await until(() => expect(statusOf(stack, first!)).toBe(CHANNEL_STATUS.SETTLED));
  }, 60_000);

  it.each([['is saved after all', true], ['cannot be saved, and is signed again', false]])('gives up a used-up channel with no payment the store is still writing: one that %s', async (_name, saved) => {
    const stack = setup([], DEPOSIT);
    expect(await next(stack, 'paid')).toBe(200);
    const [first] = stack.chain.keys();
    // A store that shows a payment at once and has it on disk later, as the browser's does.
    const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
    let finish: (() => void) | null = null;
    let written = false;
    vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((async (channel: StoredChannel, services: never) => {
      const before = stack.buyerStore.getChannel(channel.sessionId);
      commit(channel, services);
      if (channel.sessionId !== first || channel.authMax !== (2n * COST).toString()) return;
      const held = !finish;
      if (held) await new Promise<void>((resolve) => { finish = resolve; });
      written = saved || !held;
      if (written) return;
      stack.buyerStore.upsertChannel({ ...before! });
      throw new Error('disk full');
    }) as never);
    const unsaved: string[] = [];
    let usedUp = true;
    stack.onSpendingAuth = (payload, send) => {
      if (payload.channelId !== first) usedUp = false;
      else if (!written && payload.cumulativeAmount === (2n * COST).toString()) unsaved.push(payload.cumulativeAmount);
      send();
    };
    stack.onAnswer = (response, send) => send(usedUp && response.requestId === 'next' ? { ...unnamed(response), statusCode: 402 } : undefined);
    expect((await stack.send(image('second'))).statusCode).toBe(200);
    await until(() => expect(finish).not.toBeNull());
    const replaced = stack.send(image('next'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(unsaved).toEqual([]);
    finish!();
    expect((await replaced).statusCode).toBe(200);
    await stack.settle();
    expect(unsaved).toEqual([]);
    expect(stack.chain.get(first!)).toEqual({ deposit: RESERVE, settled: 2n * COST, status: 2 });
  }, 60_000);

  it.each([
    ['after the chain was read', 'before'],
    ['once it was sent again', 'after'],
  ])('goes on at once with a replacement that opened %s, unacknowledged, with deposits to spare', async (_name, when) => {
    // The buyer's wait before it reads the chain again for a replacement.
    if (when === 'after') onRealClock();
    const { stack, first } = await disputed(RESERVE);
    const { second, arrive } = await loseReplacement(stack, first);
    const lostAck = vi.spyOn(stack.buyer, 'handleAuthAck').mockResolvedValue(undefined);
    const land = async (): Promise<void> => {
      arrive();
      await until(() => expect(stack.chain.has(second)).toBe(true));
      await stack.settle();
      lostAck.mockRestore();
    };
    if (when === 'before') afterMissingRead(stack, second, land);
    else {
      let landed: Promise<void> | null = null;
      stack.onSpendingAuth = (payload, send) => {
        if (landed || payload.channelId !== second || !payload.reserveSalt) send();
        else landed = land().then(send);
      };
    }
    const startedAt = Date.now();
    expect(await next(stack, 'right')).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    await goesOnWith(stack, second);
  }, 60_000);

  it('is the buyer\'s channel again once a replacement the deposits do not cover can no longer open', async () => {
    const { stack, first } = await disputed(0n);
    const { second } = await loseReplacement(stack, first);
    stack.restartBuyer();
    stack.addDeposit(-1n);
    // Past the deadline the reserve was signed with, an hour, and the margin for clocks that run ahead.
    vi.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
    expect(await next(stack, 'short')).toBe(402);
    expect(statusOf(stack, second)).toBe(CHANNEL_STATUS.GHOST);
    expect(stack.buyer.getActiveSession(stack.sellerPeerId)).toMatchObject({ sessionId: first, status: CHANNEL_STATUS.ACTIVE });
    // It still signs nothing beyond what it verified there.
    expect(stack.buyer.getCumulativeAmount(stack.sellerPeerId)).toBe(0n);

    stack.addDeposit(1n);
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual(replacedOnChain);
    expect(stack.signedByChannel().get(first)).toBe(0n);
  }, 60_000);

  it('answers the request that opened its replacement when recording its end fails', async () => {
    const { stack } = await disputed(0n);
    const lookUp = stack.buyer.getReplacedChannel.bind(stack.buyer);
    let failed = false;
    vi.spyOn(stack.buyer, 'getReplacedChannel').mockImplementation((channel) => {
      if (!failed && stack.chain.size === 2 && stack.buyer.isLockConfirmed(stack.sellerPeerId)) {
        failed = true;
        throw new Error('database is locked');
      }
      return lookUp(channel);
    });
    expect(await next(stack, 'right')).toBe(200);
    expect(failed).toBe(true);
    expect(onChain(stack)).toEqual(replacedOnChain);
  }, 60_000);

  it('is paid up when a seller repeats a 402 without a channel, first sent before its reserve was confirmed', async () => {
    const stack = setup([], DEPOSIT);
    // The payment for the first image is lost on its way, as is the seller's prompt for it.
    stack.onSpendingAuth = (payload, send) => {
      if (payload.reserveSalt) send();
    };
    const prompts = vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
    expect(await next(stack, 'paid')).toBe(200);
    stack.onSpendingAuth = null;

    const opening = vi.spyOn(stack.buyer, 'isOpeningReservePending').mockReturnValue(true);
    const demands: Array<Record<string, unknown>> = [];
    stack.onAnswer = (response, send) => {
      if (response.statusCode !== 402) return send();
      opening.mockRestore();
      const { channelId: _channelId, ...body } = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
      demands.push(body);
      send({ ...response, body: Buffer.from(JSON.stringify(body)) });
    };
    expect(await next(stack, 'next')).toBe(200);
    expect(demands).toHaveLength(2);
    expect(demands[1]).toEqual(demands[0]);
    expect(prompts).toHaveBeenCalled();
    expect(stack.chain.size).toBe(1);
  }, 60_000);

  describe('with another image still to come on it', () => {
    /** One image paid, a second one the seller is still working on, and one refused. */
    const oneRunning = async (takesNoClose: boolean): Promise<{ stack: BuyerSellerStack; first: string; finish: () => void; running: Promise<SerializedHttpResponse> }> => {
      let finish = (): void => {};
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      let started = false;
      const stack = setup(['wrong'], DEPOSIT, {
        takesNoClose,
        beforeAnswer: async (requestId) => {
          if (requestId !== 'running') return;
          started = true;
          await finished;
        },
      });
      expect(await next(stack, 'paid')).toBe(200);
      const running = stack.send(image('running'));
      await until(() => expect(started).toBe(true));
      expect(await next(stack, 'wrong')).toBe(502);
      return { stack, first: [...stack.chain.keys()][0]!, finish, running };
    };
    const allPaid = [{ deposit: RESERVE, settled: 2n * COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }];
    /** Runs `then` once, when the buyer signs a channel's opening reserve. */
    const whileReserveIsSigned = (stack: BuyerSellerStack, then: () => Promise<void> | void): void => {
      const sign = stack.buyer.signer.signTypedData.bind(stack.buyer.signer);
      let done = false;
      vi.spyOn(stack.buyer.signer, 'signTypedData').mockImplementation(async (domain, types, value) => {
        if (!done && 'ReserveAuth' in types) {
          done = true;
          await then();
        }
        return sign(domain, types, value);
      });
    };

    it.each([['takes no close requests', true], ['takes them', false]])('is replaced once that one is paid, with a seller that %s', async (_name, takesNoClose) => {
      const { stack, finish, running } = await oneRunning(takesNoClose);
      whileReserveIsSigned(stack, async () => {
        finish();
        await running;
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      setTimeout(finish, 500);
      const status = await next(stack, 'right');
      expect((await running).statusCode).toBe(200);
      await stack.settle();
      if (status !== 200) expect(await next(stack, 'right again')).toBe(200);
      expect(onChain(stack)).toEqual(allPaid);
      expect(stack.totalSigned()).toBe(3n * COST);
    }, 60_000);

    it.each([
      ['its answer is not billed yet', false, false],
      ['its answer is not billed yet, after a restart', false, true],
      ['the seller billed it', true, false],
    ])('is closed with all that was signed on it when sending that failed: %s', async (_name, billed, restarted) => {
      const { stack, first, finish, running } = await oneRunning(true);
      if (!billed) vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined);
      let lost = 0;
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId === first && payload.cumulativeAmount === (2n * COST).toString() && lost === 0) {
          lost += 1;
          throw new Error('connection closed');
        }
        send();
      };
      setTimeout(finish, 300);
      const status = await stack.send(image('right')).then(({ statusCode }) => statusCode, () => null);
      expect((await running).statusCode).toBe(200);
      await stack.settle();
      expect(lost).toBe(1);
      expect(stack.buyerStore.getChannel(first)?.authMax).toBe((2n * COST).toString());
      if (restarted) {
        stack.restartBuyer();
        await stack.reconcile();
      }
      if (status !== 200) expect(await next(stack, 'right again')).toBe(200);
      expect(onChain(stack)).toEqual(allPaid);
    }, 60_000);

    it('is closed with all that was signed on it when that was lost with its replacement', async () => {
      const { stack, first, finish, running } = await oneRunning(true);
      const noAnswer = vi.spyOn(stack.buyer, 'isLockRejected').mockReturnValue(true);
      // The connection drops, and what is sent on it is lost.
      stack.onSpendingAuth = () => {};
      setTimeout(finish, 300);
      await expect(stack.send(image('lost'))).rejects.toThrow();
      expect((await running).statusCode).toBe(200);
      await stack.settle();
      noAnswer.mockRestore();
      stack.onSpendingAuth = null;
      expect(stack.buyer.getActiveSession(stack.sellerPeerId)?.previousSessionId).toBe(first);
      stack.restartBuyer();
      await stack.reconcile();
      expect(await next(stack, 'right')).toBe(200);
      expect(onChain(stack)).toEqual(allPaid);
    }, 60_000);

    it('answers 503 while it takes long, and is replaced after', async () => {
      const { stack, first, finish, running } = await oneRunning(true);
      expect(await next(stack, 'early')).toBe(503);
      expect(stack.chain.size).toBe(1);
      expect(stack.buyer.getActiveSession(stack.sellerPeerId)?.sessionId).toBe(first);
      finish();
      expect((await running).statusCode).toBe(200);
      await stack.settle();
      expect(await next(stack, 'right')).toBe(200);
      expect(onChain(stack)).toEqual(allPaid);
      expect(stack.totalSigned()).toBe(3n * COST);
    }, 60_000);

    /**
     * Three images paid and one refused, with two more still to come: with those, more is verified than the reserve
     * holds, though the seller has asked for less than that so far.
     */
    const pastTheReserve = async (outside: bigint) => {
      let finish = (): void => {};
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const started = new Set<string>();
      const stack = setup(['wrong'], outside, {
        takesNoClose: true,
        beforeAnswer: async (requestId) => {
          if (!requestId.startsWith('running')) return;
          started.add(requestId);
          await finished;
        },
      });
      for (const requestId of ['paid 1', 'paid 2', 'paid 3']) expect(await next(stack, requestId)).toBe(200);
      const running = [stack.send(image('running 1')), stack.send(image('running 2'))];
      await until(() => expect(started.size).toBe(2));
      expect(await next(stack, 'wrong')).toBe(502);
      const first = [...stack.chain.keys()][0]!;
      setTimeout(finish, 300);
      return { stack, first, running };
    };
    const VERIFIED = 5n * COST;

    it('is topped up and signed for what does not fit its reserve before it is replaced', async () => {
      const { stack, first, running } = await pastTheReserve(2n * DEPOSIT);
      const signedAtOpening: bigint[] = [];
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId !== first) signedAtOpening.push(stack.chain.get(first)!.deposit, BigInt(stack.buyerStore.getChannel(first)!.authMax));
        send();
      };
      const status = await next(stack, 'right');
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      if (status !== 200) expect(await next(stack, 'right again')).toBe(200);
      expect(signedAtOpening.slice(0, 2)).toEqual([2n * RESERVE, VERIFIED]);
      expect(stack.chain.get(first)).toEqual({ deposit: 2n * RESERVE, settled: VERIFIED, status: 2 });
      expect(stack.chain.size).toBe(2);
    }, 60_000);

    it.each([['without', false], ['with', true]])('stays, with a 402, while the deposits cannot top it up for that, %s a restart', async (_name, restarted) => {
      const { stack, first, running } = await pastTheReserve(0n);
      const stays = async (requestId: string): Promise<void> => {
        expect(await next(stack, requestId)).toBe(402);
        expect(stack.buyer.getActiveSession(stack.sellerPeerId)).toMatchObject({ sessionId: first, status: CHANNEL_STATUS.ACTIVE });
        expect(stack.buyer.getVerifiedCost(stack.sellerPeerId)).toBe(VERIFIED);
        expect(stack.chain.size).toBe(1);
      };
      // A seller that asks for a small reserve, which the deposits cover, and does not say what its reserve holds.
      stack.onAnswer = (response, send) => {
        if (response.statusCode !== 402) return send();
        const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
        send({ ...response, body: Buffer.from(JSON.stringify({ ...body, suggestedAmount: '1', code: undefined, reserveMaxAmount: undefined })) });
      };
      // Nor does it close a channel that is used up, which would end it whatever the buyer does.
      vi.spyOn(stack.seller, 'closeSessionWhenIdle').mockResolvedValue(undefined as never);
      stack.addDeposit(1n);
      const early = await next(stack, 'early');
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      expect(early).toBe(402);
      if (restarted) stack.restartBuyer();
      await stays('later');
    }, 60_000);

    /** More is verified than the reserve holds, all answers are in, and the seller closes nothing by itself. */
    const owing = async (outside: bigint) => {
      const { stack, first, running } = await pastTheReserve(outside);
      vi.spyOn(stack.seller, 'closeSessionWhenIdle').mockResolvedValue(undefined as never);
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      expect(stack.buyer.getVerifiedCost(stack.sellerPeerId)).toBe(VERIFIED);
      expect(stack.buyer.getCumulativeAmount(stack.sellerPeerId)).toBe(RESERVE);
      return { stack, first };
    };
    const callsItUsedUp = (stack: BuyerSellerStack): void => {
      stack.onAnswer = (response, send) => send(response.statusCode === 402 ? unnamed(response) : undefined);
    };

    it('is topped up and signed before it is replaced also when the seller calls it used up without naming it', async () => {
      const { stack, first } = await owing(0n);
      callsItUsedUp(stack);
      stack.addDeposit(2n * DEPOSIT);
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.chain.get(first)).toEqual({ deposit: 2n * RESERVE, settled: VERIFIED, status: 2 });
      expect(stack.chain.size).toBe(2);
    }, 60_000);

    it('is topped up before it is replaced when its top-up never reached the seller', async () => {
      const { stack, first, running } = await pastTheReserve(2n * DEPOSIT);
      vi.spyOn(stack.seller, 'closeSessionWhenIdle').mockResolvedValue(undefined as never);
      let lost = 0n;
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId === first && payload.reserveSalt) lost = BigInt(payload.reserveMaxAmount!);
        else send();
      };
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      expect(lost).toBeGreaterThan(RESERVE);
      expect(stack.chain.get(first)!.deposit).toBe(RESERVE);
      expect(stack.buyer.hasPendingReserveAuth(stack.sellerPeerId)).toBe(true);

      stack.onSpendingAuth = null;
      callsItUsedUp(stack);
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.chain.get(first)).toEqual({ deposit: lost, settled: VERIFIED, status: 2 });
      expect(stack.chain.size).toBe(2);
      expect(stack.topUp).toHaveBeenCalledTimes(1);
    }, 60_000);

    /**
     * Two images are paid, four more are owed and one is refused: more than the deposit in all. The buyer topped up early,
     * which the seller cannot lock before most of the deposit is signed. It holds a payment for the first two only, or,
     * with `lost`, for what its prompts got it to sign: each frame `lost` returns true for does not arrive by itself. With `workers`,
     * pool workers served the images that are paid or owed, one after the other.
     */
    const waitingTopUp = async (outside: bigint, options?: SetupOptions, lost?: (payload: SpendingAuthPayload, send: () => void) => boolean, workers: string[] = []) => {
      let finish = (): void => {};
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const started = new Set<string>();
      const stack = setup(['wrong'], outside, {
        ...options,
        beforeAnswer: async (requestId) => {
          if (!requestId.startsWith('running')) return;
          started.add(requestId);
          await finished;
        },
      });
      const { sellerPeerId } = stack;
      if (workers.length > 0) {
        const served = ['paid 1', 'paid 2', 'running 1', 'running 2', 'running 3', 'running 4'];
        const workerOf = (requestId: string): string => workers[served.indexOf(requestId) % workers.length]!;
        stack.onAnswer = (response, send) => {
          if (response.statusCode === 200 && served.includes(response.requestId)) {
            const worker = workerOf(response.requestId);
            stack.seller.recordWorkerAnswer(stack.buyer.getActiveSession(sellerPeerId)!.sessionId, worker);
            stack.buyer.recordWorkerAttribution(sellerPeerId, response.requestId, worker);
            stack.buyer.recordWorkerDelivery(sellerPeerId, response.requestId, { inputTokens: 50n, cachedInputTokens: 0n, outputTokens: 100n }, worker);
          }
          send();
        };
      }
      expect(await next(stack, 'paid 1')).toBe(200);
      const running = [1, 2, 3, 4].map((n) => stack.send(image(`running ${n}`)));
      await until(() => expect(started.size).toBe(4));
      if (lost) {
        vi.mocked(stack.seller.awaitAcceptedAtLeast).mockRestore();
        stack.onSpendingAuth = (payload, send) => { if (!lost(payload, send)) send(); };
      }
      expect(await next(stack, 'paid 2')).toBe(200);
      const first = [...stack.chain.keys()][0]!;
      expect(stack.buyer.hasPendingReserveAuth(sellerPeerId)).toBe(true);
      const topped = stack.buyer.getReserveCeiling(sellerPeerId);
      expect(topped).toBeGreaterThan(OWED);

      // The seller's prompts for the others are lost, and it closes nothing by itself until `asUsual`.
      const held = lost ? [] : [
        vi.spyOn(stack.buyer, 'handleNeedAuth').mockResolvedValue(undefined),
        vi.spyOn(stack.seller, 'closeSessionWhenIdle').mockResolvedValue(undefined as never),
        vi.mocked(stack.seller.awaitAcceptedAtLeast),
      ];
      expect(await next(stack, 'wrong')).toBe(502);
      finish();
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      if (lost) expect(stack.buyerVerified()).toBe(OWED);
      else expect(stack.buyer.getCumulativeAmount(sellerPeerId)).toBe(2n * COST);
      // With workers, the payment for the deposit may have got there, and the top-up with it.
      expect(stack.chain.get(first)).toMatchObject(workers.length > 0 ? { status: 1 } : { deposit: RESERVE, status: 1 });
      return { stack, first, topped, asUsual: () => { for (const spy of held) spy.mockRestore(); } };
    };
    const OWED = 6n * COST;
    /** Sends requests until one is answered, as a client does that is told to retry. */
    const untilServed = async (stack: BuyerSellerStack): Promise<void> => {
      for (let i = 1; i <= 20; i += 1) if (await next(stack, `right ${i}`) === 200) return;
      expect.fail('no request was served');
    };

    it('is signed up to its deposit first when its top-up waits for that, and for the rest once topped up', async () => {
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      const signed: bigint[][] = [];
      stack.onSpendingAuth = (payload, send) => {
        const amount = BigInt(payload.cumulativeAmount);
        // What is signed already may be sent again.
        if (payload.channelId === first && !payload.reserveSalt && signed.at(-1)?.[0] !== amount) signed.push([amount, stack.chain.get(first)!.deposit]);
        send();
      };
      expect(await next(stack, 'right')).toBe(200);
      expect(signed).toEqual([[RESERVE, RESERVE], [OWED, topped]]);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
      expect(stack.chain.size).toBe(2);
    }, 60_000);

    it.each([
      ['at once', 0, true], ['at once', 0, false], ['after 300 ms', 300, true], ['after 300 ms', 300, false], ['after 3 seconds', 3_000, true],
    ])('is closed by its seller only once all is paid when the top-up lands %s (%i ms, takes no close requests: %s)', async (_name, delayMs, takesNoClose) => {
      const { stack, first, topped, asUsual } = await waitingTopUp(4n * DEPOSIT, { takesNoClose });
      asUsual();
      const land = stack.topUp.getMockImplementation()!;
      stack.topUp.mockImplementation(async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return land(...args);
      });
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 }), 10_000);
      expect(stack.topUp).toHaveBeenCalledTimes(1);
    }, 60_000);

    it.each(['fails for good', 'lands, and the buyer pays nothing more'])('is closed by its seller at what is signed when the top-up %s', async (how) => {
      const { stack, first, asUsual } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      asUsual();
      if (how === 'fails for good') stack.topUp.mockRejectedValue(new Error('execution reverted: InsufficientBalance'));
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId !== first || BigInt(payload.cumulativeAmount) <= RESERVE) send();
      };
      await next(stack, 'right');
      await until(() => expect(stack.chain.get(first)).toMatchObject({ settled: RESERVE, status: 2 }), 15_000);
      expect(stack.topUp).toHaveBeenCalledTimes(1);
    }, 60_000);

    it.each(['is lost once', 'cannot be sent once', 'is lost until a restart'])('is topped up after all when the payment that needs %s', async (how) => {
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      let failures = 0;
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId !== first || payload.reserveSalt || (failures > 0 && how !== 'is lost until a restart')) return send();
        failures += 1;
        if (how === 'cannot be sent once') throw new Error('connection closed');
      };
      if (how === 'is lost until a restart') {
        expect(await next(stack, 'early')).toBe(503);
        expect(stack.seller.getAcceptedCumulative(first)).toBe(2n * COST);
        stack.restartBuyer();
        await stack.reconcile();
        stack.onSpendingAuth = null;
      }
      expect(await next(stack, 'right')).toBe(200);
      expect(failures).toBeGreaterThan(0);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
      expect(stack.topUp).toHaveBeenCalledTimes(1);
    }, 60_000);

    it.each([
      ['is lost', true], ['is lost', false], ['cannot be sent', true], ['is lost before a restart', true], ['is lost before a restart', false],
    ])('is topped up and paid in full when the payment for its deposit %s and more is signed after it (takes no close requests: %s)', async (how, takesNoClose) => {
      let losses = 0;
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose }, (payload) => {
        if (losses > 0 || payload.reserveSalt || BigInt(payload.cumulativeAmount) !== RESERVE) return false;
        losses += 1;
        if (how === 'cannot be sent') throw new Error('connection closed');
        return true;
      });
      expect(losses).toBe(1);
      expect(stack.seller.getAcceptedCumulative(first)).toBe(4n * COST);
      if (how === 'is lost before a restart') {
        stack.restartBuyer();
        await stack.reconcile();
      }
      const stored = BigInt(stack.buyer.getActiveSession(stack.sellerPeerId)!.authMax);
      expect(stored).toBe(OWED);
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 }), 15_000);
      expect(stack.topUp).toHaveBeenCalledTimes(1);
      expect(stack.buyerStore.getChannel(first)!.authMax).toBe(OWED.toString());
    }, 60_000);

    it.each([
      ['is lost', 1], ['is lost', 2], ['cannot be sent', 2], ['is lost before a restart', 1], ['is lost before a restart', 2], ['arrives', 2],
    ])('is topped up and paid in full, its workers too, when the payment for its deposit %s (%i workers)', async (how, count) => {
      const workers = Array.from({ length: count }, () => Wallet.createRandom().address);
      let losses = 0;
      const sent: SpendingAuthPayload[] = [];
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true }, (payload) => {
        if (!payload.reserveMaxAmount) sent.push(payload);
        if (how === 'arrives' || losses > 0 || payload.reserveMaxAmount || BigInt(payload.cumulativeAmount) !== RESERVE) return false;
        losses += 1;
        if (how === 'cannot be sent') throw new Error('connection closed');
        return true;
      }, workers);
      expect(losses).toBe(how === 'arrives' ? 0 : 1);
      if (losses > 0) expect(stack.seller.getAcceptedCumulative(first)).toBe(4n * COST);
      if (how === 'is lost before a restart') {
        stack.restartBuyer();
        await stack.reconcile();
      }
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 }), 15_000);
      expect(stack.topUp).toHaveBeenCalledTimes(1);

      // No payment credits more than it is for, nor a worker less than the one before; the last one credits all.
      const credited = new Map<string, bigint>();
      for (const { cumulativeAmount, metadata } of sent.filter(({ channelId }) => channelId === first)) {
        const tail = decodeWorkerTail(metadata) ?? [];
        expect(tail.reduce((sum, entry) => sum + entry.cumulativeAmount, 0n)).toBeLessThanOrEqual(BigInt(cumulativeAmount));
        const now = new Map(tail.map((entry) => [entry.worker.toLowerCase(), entry.cumulativeAmount]));
        for (const [worker, amount] of credited) expect(now.get(worker) ?? 0n).toBeGreaterThanOrEqual(amount);
        for (const [worker, amount] of now) credited.set(worker, amount);
      }
      expect(credited).toEqual(new Map(workers.map((worker) => [worker.toLowerCase(), OWED / BigInt(count)])));
    }, 60_000);

    it.each([
      ['is behind', 1], ['is behind', 2], ['fails', 2],
    ])('is paid in full when its seller asks after the top-up and the buyer\'s read of the deposit %s (%i workers)', async (how, count) => {
      let arrive: (() => void) | undefined;
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true }, (payload, send) => {
        if (arrive || payload.reserveMaxAmount || BigInt(payload.cumulativeAmount) !== RESERVE) return false;
        arrive = send;
        return true;
      }, Array.from({ length: count }, () => Wallet.createRandom().address));
      stack.buyer.setChannelDepositReader(async () => {
        if (how === 'fails') throw new Error('rpc unavailable');
        return RESERVE;
      });
      // The payment for the deposit arrives late: the seller locks the top-up and asks once for the rest.
      arrive!();
      await until(() => expect(stack.chain.get(first)!.deposit).toBe(topped), 5_000);
      await stack.settle();
      // The buyer sends no other request.
      stack.seller.onBuyerDisconnect(stack.buyerPeerId);
      await until(() => expect(stack.chain.get(first)!.status).toBe(2), 5_000);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
    }, 60_000);

    it.each(['each bill for more than it', 'one catch-up, the payment for it lost and a close asked for'])('is paid in full when its seller overstates the deposit in %s', async (how) => {
      const bills = how.startsWith('each bill');
      let losses = 0;
      let overstated = 0;
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, {
        takesNoClose: true,
        asks: (payload) => {
          if (!bills || payload.lastRequestCost == null || BigInt(payload.requiredCumulativeAmount) <= RESERVE) return payload;
          overstated += 1;
          return { ...payload, deposit: '9'.repeat(30) };
        },
      }, (payload) => {
        if (bills || losses > 0 || payload.reserveMaxAmount || BigInt(payload.cumulativeAmount) !== RESERVE) return false;
        losses += 1;
        return true;
      }, Array.from({ length: 2 }, () => Wallet.createRandom().address));
      if (bills) {
        expect(overstated).toBeGreaterThan(0);
      } else {
        expect(losses).toBe(1);
        const mux = vi.mocked(stack.buyer.handleNeedAuth).mock.calls.at(-1)![2];
        await stack.buyer.handleNeedAuth(stack.sellerPeerId, {
          channelId: first, requiredCumulativeAmount: OWED.toString(), currentAcceptedCumulative: (4n * COST).toString(), deposit: '9'.repeat(30),
        }, mux);
        await stack.close({ timeoutMs: 20_000 });
      }
      await stack.settle();
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)!.status).toBe(2), 15_000);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
    }, 60_000);

    it.each([[1, true], [2, true], [2, false]])('is topped up and paid in full when the buyer asks for a close after losing the payment for its deposit (%i workers, takes no close requests: %s)', async (count, takesNoClose) => {
      let losses = 0;
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose }, (payload) => {
        if (losses > 0 || payload.reserveMaxAmount || BigInt(payload.cumulativeAmount) !== RESERVE) return false;
        losses += 1;
        return true;
      }, Array.from({ length: count }, () => Wallet.createRandom().address));
      expect(losses).toBe(1);
      await stack.close({ timeoutMs: 20_000 });
      await stack.settle();
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)!.status).toBe(2), 15_000);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
    }, 60_000);

    it('is sent a payment its deposit covers before the top-up when a prompt has more signed just then', async () => {
      const { stack, first, topped, asUsual } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      const sent: Array<bigint | 'top-up'> = [];
      stack.onSpendingAuth = (payload, send) => {
        if (payload.channelId !== first) return send();
        sent.push(payload.reserveMaxAmount ? 'top-up' : BigInt(payload.cumulativeAmount));
        // The first payment is lost.
        if (sent.length > 1) send();
      };
      const { buyer, sellerPeerId } = stack;
      const resend = buyer.resendSpendingAuthOnceStored.bind(buyer);
      vi.spyOn(buyer, 'resendSpendingAuthOnceStored').mockImplementationOnce(async (channel, mux, ...rest) => {
        asUsual();
        const prompt = buyer.handleNeedAuth(sellerPeerId, {
          channelId: first, requestId: 'prompt', requiredCumulativeAmount: OWED.toString(), currentAcceptedCumulative: (2n * COST).toString(), deposit: RESERVE.toString(),
        }, mux);
        await Promise.all([prompt, resend(channel, mux, ...rest)]);
      });
      await untilServed(stack);
      expect(sent.slice(0, 4)).toEqual([RESERVE, OWED, RESERVE, 'top-up']);
      await until(() => expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 }), 15_000);
    }, 60_000);

    it.each([[true], [false]])('is topped up and paid in full when only the top-up is lost (takes no close requests: %s)', async (takesNoClose) => {
      // The seller's wait for a top-up to be sent again.
      if (takesNoClose) onRealClock();
      let losses = 0;
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose }, (payload) => {
        if (losses > 0 || !payload.reserveMaxAmount) return false;
        losses += 1;
        return true;
      });
      expect(losses).toBe(1);
      expect(stack.seller.getAcceptedCumulative(first)).toBe(RESERVE);
      await untilServed(stack);
      await until(() => expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 }), 15_000);
      expect(stack.topUp).toHaveBeenCalledTimes(1);
    }, 60_000);

    it('is closed by its seller at its deposit when its top-up never arrives', async () => {
      let first: string | undefined;
      const { stack, first: id } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true }, (payload) => {
        first ??= payload.channelId;
        return payload.channelId === first && payload.reserveMaxAmount !== undefined;
      });
      await next(stack, 'right');
      await until(() => expect(stack.chain.get(id)).toEqual({ deposit: RESERVE, settled: RESERVE, status: 2 }), 15_000);
      expect(stack.topUp).not.toHaveBeenCalled();
    }, 60_000);

    it('ends a request with no 402 when one read of the channel is behind the top-up that took the deposits', async () => {
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      // The deposits hold just what the top-up needs.
      stack.addDeposit(topped - RESERVE - 4n * DEPOSIT);
      const read = vi.mocked(DepositsClient.prototype.getBuyerBalance);
      const balance = read.getMockImplementation()!;
      const session = vi.mocked(stack.seller.channelsClient.getSession);
      const current = session.getMockImplementation()!;
      let behind = 0;
      read.mockImplementationOnce(async function (this: DepositsClient, address: string) {
        await until(() => expect(stack.chain.get(first)!.deposit).toBe(topped), 1_500);
        session.mockImplementationOnce(async (channelId) => {
          behind += 1;
          return { ...await current(channelId), deposit: RESERVE };
        });
        return balance.call(this, address);
      });
      const status = await next(stack, 'right');
      expect(behind).toBe(1);
      expect(status).not.toBe(402);
      // What it takes to replace the channel comes from closing it.
      await untilServed(stack);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
    }, 60_000);

    it.each([['without', false], ['with', true]])('ends a request with a 402 while the deposits no longer cover its top-up, %s a restart', async (_name, restarted) => {
      // The buyer's wait for the answers on the channel to be paid.
      if (!restarted) onRealClock();
      const { stack, first } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      stack.addDeposit(-4n * DEPOSIT);
      expect(await next(stack, 'short')).toBe(402);
      if (restarted) {
        stack.restartBuyer();
        await stack.reconcile();
      }
      expect(await next(stack, 'still short')).toBe(402);
      expect(stack.chain.get(first)).toMatchObject({ deposit: RESERVE, status: 1 });
      expect(stack.signedByChannel().get(first)).toBe(RESERVE);

      stack.addDeposit(4n * DEPOSIT);
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.chain.get(first)).toMatchObject({ settled: OWED, status: 2 });
    }, 60_000);

    /** Sends a request that runs `onRead` at its first read of the balance, and `then` 6 seconds later. `took`: from that read to its answer. */
    const timedFromFirstRead = async (stack: BuyerSellerStack, onRead: () => void | Promise<void>, then: () => void) => {
      const read = vi.mocked(DepositsClient.prototype.getBuyerBalance);
      const balance = read.getMockImplementation()!;
      let readAt = 0;
      read.mockImplementationOnce(async function (this: DepositsClient, address: string) {
        await onRead();
        readAt = Date.now();
        setTimeout(then, 6_000);
        return balance.call(this, address);
      });
      const { statusCode } = await stack.send(image('right'));
      return { statusCode, took: Date.now() - readAt };
    };

    it('ends a request in time when the deposits look short and an answer that came late cannot be stored', async () => {
      const { stack } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      stack.addDeposit(-4n * DEPOSIT);
      let locked = false;
      let failures = 0;
      const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
      vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((channel, services) => {
        // Only a payment signed anew: what else is stored goes through.
        if (locked && channel.latestSpendingAuthSig !== stack.buyerStore.getChannel(channel.sessionId)?.latestSpendingAuthSig) {
          failures += 1;
          throw new Error('database is locked');
        }
        commit(channel, services);
      });
      const { statusCode, took } = await timedFromFirstRead(stack, () => {
        stack.buyer.recordDeliveredResponse(stack.sellerPeerId, 'late', { costUsdc: COST, service: SERVICE });
        locked = true;
      }, () => { locked = false; });
      expect(failures).toBeGreaterThan(1);
      expect(took).toBeLessThan(4_000);
      expect(statusCode).toBe(503);
      locked = false;
      await stack.settle();
    }, 60_000);

    it('ends a request in time when the deposits looked short, the top-up landed and another request still runs', async () => {
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      // The deposits hold just what the top-up needs.
      stack.addDeposit(topped - RESERVE - 4n * DEPOSIT);
      const session = vi.mocked(stack.seller.channelsClient.getSession);
      const current = session.getMockImplementation()!;
      const { buyer, sellerPeerId } = stack;
      buyer.beginPaidRequest(sellerPeerId, 'still running');
      const { statusCode, took } = await timedFromFirstRead(stack, async () => {
        await until(() => expect(stack.chain.get(first)!.deposit).toBe(topped), 1_500);
        session.mockImplementationOnce(async (channelId) => ({ ...await current(channelId), deposit: RESERVE }));
        setTimeout(() => { void buyer.reconcileReserveAmount(sellerPeerId, topped); }, 160);
      }, () => buyer.endPaidRequest(sellerPeerId, 'still running', true));
      expect(took).toBeLessThan(4_000);
      expect(statusCode).toBe(503);
      buyer.endPaidRequest(sellerPeerId, 'still running', true);
      await untilServed(stack);
      expect(stack.chain.get(first)).toEqual({ deposit: topped, settled: OWED, status: 2 });
    }, 60_000);

    it.each(['shows enough', 'fails'])('ends a request with a 503 in time when every other read of the balance %s', async (how) => {
      const { stack } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      stack.addDeposit(-4n * DEPOSIT);
      const read = vi.mocked(DepositsClient.prototype.getBuyerBalance);
      const balance = read.getMockImplementation()!;
      let reads = 0;
      let firstReadAt = 0;
      read.mockImplementation(async function (this: DepositsClient, address: string) {
        reads += 1;
        firstReadAt ||= Date.now();
        if (reads % 2 === 1) return balance.call(this, address);
        if (how === 'fails') throw new Error('rpc unavailable');
        return { available: 4n * DEPOSIT, reserved: 0n, lastActivityAt: 0n };
      });
      expect((await stack.send(image('right'))).statusCode).toBe(503);
      expect(reads).toBeGreaterThan(2);
      expect(Date.now() - firstReadAt).toBeLessThan(4_000);
    }, 60_000);

    it.each([[1_950], [2_100]])('ends a request with a 402 also when each read of the balance takes %i ms, about as long as there is to pay the answers', async (takes) => {
      const { stack } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      stack.addDeposit(-4n * DEPOSIT);
      const read = vi.mocked(DepositsClient.prototype.getBuyerBalance);
      const balance = read.getMockImplementation()!;
      read.mockImplementation(async function (this: DepositsClient, address: string) {
        await new Promise((resolve) => setTimeout(resolve, takes));
        return balance.call(this, address);
      });
      expect(await next(stack, 'short')).toBe(402);
    }, 60_000);

    it.each(['cannot be read', 'is read after the top-up was locked'])('ends a request with no 402 when the balance %s', async (how) => {
      const { stack, first, topped } = await waitingTopUp(4n * DEPOSIT, { takesNoClose: true });
      // The deposits hold just what the top-up needs.
      stack.addDeposit(topped - RESERVE - 4n * DEPOSIT);
      const read = vi.mocked(DepositsClient.prototype.getBuyerBalance);
      const balance = read.getMockImplementation()!;
      const seen: number[] = [];
      read.mockImplementation(async function (this: DepositsClient, address: string) {
        if (stack.chain.get(first)!.status !== 1) return balance.call(this, address);
        if (how === 'cannot be read') throw new Error('rpc unavailable');
        // The first read waits until the seller has locked the top-up, which took all there was.
        await until(() => expect(stack.chain.get(first)!.deposit).toBeGreaterThan(RESERVE), 1_500);
        const result = await balance.call(this, address);
        seen.push(Number(result.available));
        return result;
      });
      expect(await next(stack, 'right')).not.toBe(402);
      if (how !== 'cannot be read') expect(seen[0]).toBeLessThan(Number(RESERVE));
      expect(stack.chain.get(first)!.settled).toBeGreaterThanOrEqual(RESERVE);
    }, 60_000);

    it('is paid for an answer still to come when the seller calls it used up, with all before it signed', async () => {
      const { stack, finish, running } = await oneRunning(true);
      expect(stack.buyer.hasUnclaimableCost(stack.sellerPeerId)).toBe(false);
      callsItUsedUp(stack);
      setTimeout(finish, 300);
      const status = await next(stack, 'right');
      expect((await running).statusCode).toBe(200);
      await stack.settle();
      expect(status).toBe(200);
      expect(onChain(stack)).toEqual(allPaid);
    }, 60_000);

    it('is replaced at once when the seller calls it used up and has closed it', async () => {
      const { stack, first } = await owing(0n);
      callsItUsedUp(stack);
      stack.addDeposit(2n * DEPOSIT);
      await stack.seller.settleSession(stack.buyerPeerId);
      expect(stack.chain.get(first)?.status).toBe(2);
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.chain.get(first)).toEqual({ deposit: RESERVE, settled: RESERVE, status: 2 });
      expect(stack.chain.size).toBe(2);
    }, 60_000);

    it('answers 503, not 402, when the deposits cover its top-up and the store is locked', async () => {
      const locked = vi.fn();
      const { stack, first, running } = await pastTheReserve(2n * DEPOSIT);
      vi.spyOn(stack.seller, 'closeSessionWhenIdle').mockResolvedValue(undefined as never);
      const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
      const failing = vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((channel, services) => {
        if (channel.sessionId === first && channel.reserveAuthPending) {
          locked();
          throw new Error('database is locked');
        }
        commit(channel, services);
      });
      for (const answer of running) expect((await answer).statusCode).toBe(200);
      await stack.settle();
      // The seller does not say what its reserve holds.
      stack.onAnswer = (response, send) => {
        if (response.statusCode !== 402) return send();
        const body = JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
        send({ ...response, body: Buffer.from(JSON.stringify({ ...body, code: undefined, reserveMaxAmount: undefined })) });
      };
      expect(await next(stack, 'while locked')).toBe(503);
      expect(locked).toHaveBeenCalled();
      expect(stack.buyer.getActiveSession(stack.sellerPeerId)?.sessionId).toBe(first);
      failing.mockRestore();
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.chain.get(first)).toEqual({ deposit: 2n * RESERVE, settled: VERIFIED, status: 2 });
    }, 60_000);

    it('is replaced with all it releases while an authorization from outside is being stored for it, and fails', async () => {
      const { stack, first } = await disputed(0n, { takesNoClose: true });
      const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
      let fail = (): void => {};
      let external: Promise<unknown> | null = null;
      vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((async (channel: StoredChannel, services: never) => {
        commit(channel, services);
        if (channel.latestSpendingAuthSig !== '0xexternal') return;
        await new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('disk full')); });
      }) as never);
      const answersToPay = stack.buyer.hasAnswersToPay.bind(stack.buyer);
      vi.spyOn(stack.buyer, 'hasAnswersToPay').mockImplementation((...args) => {
        const left = answersToPay(...args);
        if (!left && !external) {
          external = stack.buyer.commitExternalAuthorization({
            ...stack.buyerStore.getChannel(first)!, authMax: '6000', latestBuyerSig: '0xexternal', latestSpendingAuthSig: '0xexternal',
          }).catch((err: unknown) => err);
        }
        return left;
      });
      const read = vi.mocked(stack.seller.channelsClient.getSession).getMockImplementation()!;
      vi.spyOn(stack.seller.channelsClient, 'getSession').mockImplementation(async (id) => {
        const state = await read(id);
        if (external) fail();
        return state;
      });
      expect(await next(stack, 'right')).toBe(200);
      expect(await external).toMatchObject({ message: 'disk full' });
      expect(stack.chain.get(first)).toEqual({ deposit: RESERVE, settled: 0n, status: 2 });
    }, 60_000);

    it('is replaced without waiting for requests sent after the seller refused one', async () => {
      const { stack } = await disputed(0n, { takesNoClose: true });
      const pay = stack.buyer.signUnpaidAnswers.bind(stack.buyer);
      let sent = 0;
      // Under steady traffic, one or another is always on its way.
      vi.spyOn(stack.buyer, 'signUnpaidAnswers').mockImplementation(async (sellerPeerId) => {
        stack.buyer.beginPaidRequest(sellerPeerId, `later ${sent += 1}`);
        return pay(sellerPeerId);
      });
      expect(await next(stack, 'right')).toBe(200);
      expect(sent).toBeGreaterThan(0);
      expect(onChain(stack)).toEqual(replacedOnChain);
    }, 60_000);

    it.each([['billed by the seller', true], ['not billed yet', false]])('pays one that comes while its replacement is signed, %s', async (_name, billed) => {
      const { stack, first } = await disputed(COST, { takesNoClose: true });
      whileReserveIsSigned(stack, () => {
        stack.seller.recordSpend(first, 250n);
        stack.buyer.recordDeliveredResponse(stack.sellerPeerId, 'meanwhile', {
          costUsdc: 250n, usage: { inputTokens: 50n, cachedInputTokens: 0n, outputTokens: 100n },
        });
        if (!billed) return;
        void stack.buyer.handleNeedAuth(stack.sellerPeerId, {
          channelId: first, requiredCumulativeAmount: (COST + 250n).toString(), currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
          requestId: 'meanwhile', lastRequestCost: '250', inputTokens: '50', outputTokens: '100', cachedInputTokens: '0', freshInputTokens: '50',
        }, { sendSpendingAuth: () => {} } as never);
      });
      expect(await next(stack, 'right')).toBe(200);
      expect(stack.buyerStore.getChannel(first)?.authMax).toBe('250');
      expect([...stack.signedByChannel().values()].at(-1)).toBe(COST);
    }, 60_000);

    it('still pays what it owes when its replacement could not be stored', async () => {
      const { stack, first } = await disputed(0n, { takesNoClose: true });
      // Given up by the caller: only the seller's bill pays it.
      stack.buyer.recordDeliveredResponse(stack.sellerPeerId, 'given up', { costUsdc: 250n, cutOff: true });
      const commit = stack.buyerStore.commitAuthorization.bind(stack.buyerStore);
      const failing = vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementation((channel, services) => {
        if (channel.sessionId !== first) throw new Error('disk full');
        commit(channel, services);
      });
      await expect(stack.send(image('not stored'))).rejects.toThrow('disk full');
      failing.mockRestore();
      const sendSpendingAuth = vi.fn();
      await stack.buyer.handleNeedAuth(stack.sellerPeerId, {
        channelId: first, requiredCumulativeAmount: (COST + 250n).toString(), currentAcceptedCumulative: '0', deposit: RESERVE.toString(),
        requestId: 'given up', lastRequestCost: '250', inputTokens: '50', outputTokens: '100', cachedInputTokens: '0', freshInputTokens: '50',
      }, { sendSpendingAuth } as never);
      expect(sendSpendingAuth.mock.calls.map(([auth]) => [auth.channelId, auth.cumulativeAmount])).toEqual([[first, '250']]);
    }, 60_000);
  });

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

describe('a channel with two top-ups sent, the first of them locked', () => {
  /**
   * The seller bills 400000 in four answers and accepts that; 500000 is locked and a top-up to 750000 is pending. Each
   * `bill` is for one more answer, and `ask` is a prompt for all of them that reports `deposit`.
   */
  const twoTopUps = async (worker?: string, readsBehind = false, olderSeller = false) => {
    const stack = setupBuyerSellerStack({
      olderSeller,
      sellerPricing: { defaults: PRICE }, announced: {}, usage: { promptTokens: 1, cachedTokens: 0, completionTokens: 1 },
      maxPerRequestUsdc: 150_000n, maxReserveAmountUsdc: 250_000n, depositUsdc: 750_000n,
    });
    stacks.push(stack);
    const { seller, sellerPeerId } = stack;
    const channelId = await stack.buyer.authorizeSpending(sellerPeerId, stack.payment, 10_000n);
    await stack.settle();
    const channel = () => stack.chain.get(channelId)!;
    let billed = 0n;
    let answers = 0;
    const ask = async (deposit: bigint, answered: { requestId?: string; lastRequestCost?: string } = {}): Promise<void> => {
      await stack.buyer.handleNeedAuth(sellerPeerId, {
        channelId, ...answered, requiredCumulativeAmount: billed.toString(),
        currentAcceptedCumulative: seller.getAcceptedCumulative(channelId).toString(), deposit: deposit.toString(),
      }, stack.payment);
      await stack.settle();
    };
    /** One more answer that the seller charges for, its prompt for it lost. */
    const deliver = (cost: bigint): string => {
      const { buyer } = stack;
      answers += 1;
      const requestId = `answer ${answers}`;
      billed += cost;
      seller.recordSpend(channelId, cost);
      if (worker) {
        seller.recordWorkerAnswer(channelId, worker);
        buyer.recordWorkerAttribution(sellerPeerId, requestId, worker);
      }
      buyer.recordDeliveredResponse(sellerPeerId, requestId, { costUsdc: cost });
      if (worker) buyer.recordWorkerDelivery(sellerPeerId, requestId, { inputTokens: 1000n, cachedInputTokens: 0n, outputTokens: 400n });
      return requestId;
    };
    const bill = async (cost: bigint): Promise<void> => {
      const requestId = deliver(cost);
      await ask(seller.getReserveMax(channelId), { requestId, lastRequestCost: cost.toString() });
    };
    await bill(110_000n);
    await stack.buyer.topUpReserve(sellerPeerId, stack.payment);
    await stack.settle();
    // The first top-up is on its way until the buyer has sent the second.
    let land = (): void => {};
    const landing = new Promise<void>((resolve) => { land = resolve; });
    const topUp = stack.topUp.getMockImplementation()!;
    stack.topUp.mockImplementationOnce(async (...args: unknown[]) => { await landing; return topUp(...args); });
    await bill(110_000n);
    expect(stack.buyer.getReserveCeiling(sellerPeerId)).toBe(750_000n);
    land();
    await stack.settle();
    if (readsBehind) stack.buyer.setChannelDepositReader(async () => 250_000n);
    await bill(90_000n);
    await bill(90_000n);
    expect(channel().deposit).toBe(500_000n);
    expect(seller.getAcceptedCumulative(channelId)).toBe(400_000n);
    expect(stack.buyer.hasPendingReserveAuth(sellerPeerId)).toBe(true);
    /** The buyer leaves without another request. */
    const settled = async (owed = 550_000n): Promise<bigint> => {
      expect(stack.buyerVerified()).toBe(owed);
      seller.onBuyerDisconnect(stack.buyerPeerId);
      await until(() => expect(channel().status).toBe(2), 8_000);
      return channel().settled;
    };
    return { stack, channelId, channel, deliver, bill, ask, settled };
  };

  it.each([
    ['an ordinary channel', undefined], ['a channel that credits a worker', Wallet.createRandom().address],
  ])('pays the last answer in full on %s when the second is locked and the buyer still reads the first', async (_name, worker) => {
    const { stack, channelId, channel, bill, settled } = await twoTopUps(worker);
    await stack.buyer.reconcileReserveAmount(stack.sellerPeerId, 500_000n);
    await bill(30_000n);
    expect(channel().deposit).toBe(750_000n);
    expect(stack.seller.getAcceptedCumulative(channelId)).toBe(430_000n);
    stack.buyer.setChannelDepositReader(async () => 500_000n);
    await bill(120_000n);
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  describe('when a 402 asks for more than is locked, on a channel that credits a worker', () => {
    const worker = Wallet.createRandom().address;
    const credited = ({ sentAuths }: BuyerSellerStack) => (decodeWorkerTail(sentAuths.at(-1)!.metadata) ?? []).map(({ cumulativeAmount }) => cumulativeAmount);
    const refuse = ({ buyer, sellerPeerId }: BuyerSellerStack): void => buyer.recordDeliveredResponse(sellerPeerId, 'refused', { costUsdc: 0n, refused: 'all' });

    it.each([
      ['with an answer refused on it', true, false], ['with an answer refused on it, read behind before', true, true], ['with none refused', false, false],
    ])('signs what is locked, and the rest once the top-up is, %s', async (_name, disputed, readsBehind) => {
      const { stack, channelId, channel, deliver, settled } = await twoTopUps(worker, readsBehind);
      const { buyer, sellerPeerId } = stack;
      buyer.setChannelDepositReader(async () => channel().deposit);
      if (disputed) refuse(stack);
      deliver(30_000n);
      deliver(120_000n);
      const before = stack.sentAuths.length;
      await buyer.extendCurrentSpendingAuth(sellerPeerId, 10_000n, stack.payment, 550_000n);
      expect(stack.sentAuths.slice(before).filter(({ reserveMaxAmount }) => !reserveMaxAmount).map(({ cumulativeAmount }) => cumulativeAmount)).toEqual(['500000']);
      expect(buyer.getCumulativeAmount(sellerPeerId)).toBe(500_000n);
      expect(stack.buyerStore.getChannel(channelId)!.authMax).toBe('500000');
      if (disputed) {
        expect(stack.buyerVerified()).toBe(550_000n);
        expect(credited(stack)).toEqual([500_000n]);
      }
      await stack.settle();
      expect(channel().deposit).toBe(750_000n);
      expect(stack.seller.getAcceptedCumulative(channelId)).toBe(550_000n);
      if (!disputed) stack.payment.sendSpendingAuth((await buyer.signUnpaidAnswers(sellerPeerId))!);
      await stack.settle();
      expect(credited(stack)).toEqual([550_000n]);
      // Credit signed after the amount it belongs to takes one base unit more, unless the channel is disputed.
      expect(await settled()).toBe(disputed ? 550_000n : 550_001n);
    }, 20_000);

    it('signs nothing and forgets no answer when all that is locked is signed', async () => {
      const { stack, channelId, channel, deliver, settled } = await twoTopUps(worker);
      const { sellerPeerId } = stack;
      refuse(stack);
      // The payment for the deposit is lost.
      stack.onSpendingAuth = () => {};
      deliver(100_000n);
      await stack.buyer.extendCurrentSpendingAuth(sellerPeerId, 10_000n, stack.payment, 500_000n);
      deliver(50_000n);
      const signer = vi.spyOn(stack.buyer.signer, 'signTypedData');
      await stack.buyer.extendCurrentSpendingAuth(sellerPeerId, 0n, stack.payment, 550_000n);
      expect(signer).not.toHaveBeenCalled();
      expect(stack.buyer.getCumulativeAmount(sellerPeerId)).toBe(500_000n);
      expect(stack.seller.getAcceptedCumulative(channelId)).toBe(400_000n);
      stack.onSpendingAuth = null;
      await stack.buyer.resendCurrentSpendingAuth(sellerPeerId, stack.payment);
      await stack.settle();
      expect(channel().deposit).toBe(750_000n);
      const rest = await stack.buyer.signUnpaidAnswers(sellerPeerId);
      if (rest) stack.payment.sendSpendingAuth(rest);
      await stack.settle();
      expect(credited(stack)).toEqual([550_000n]);
      expect(await settled()).toBe(550_000n);
    }, 20_000);

    it.each([['once', false], ['once a payment for what is locked was lost before a restart', true]])('is paid in full, and replaced, when the next request gets that 402 %s', async (_name, restarts) => {
      const { stack, channel, deliver } = await twoTopUps(worker);
      refuse(stack);
      deliver(30_000n);
      deliver(120_000n);
      if (restarts) {
        stack.onSpendingAuth = () => {};
        await stack.buyer.extendCurrentSpendingAuth(stack.sellerPeerId, 10_000n, stack.payment, 550_000n);
        stack.onSpendingAuth = null;
        stack.restartBuyer();
        await stack.reconcile();
      }
      // For the channel that replaces it.
      stack.addDeposit(1_000_000n);
      let status = 0;
      for (let i = 1; i <= 5 && status !== 200; i += 1) {
        ({ statusCode: status } = await stack.send(stack.chat(`next ${i}`)));
        await stack.settle();
      }
      expect(status).toBe(200);
      expect(channel()).toEqual({ deposit: 750_000n, settled: 550_000n, status: 2 });
    }, 20_000);
  });

  const sentAgain = async (stack: BuyerSellerStack): Promise<void> => {
    await stack.buyer.resendPendingReserveAuth(stack.sellerPeerId, stack.payment);
    await stack.settle();
  };
  const reconciled = (stack: BuyerSellerStack): Promise<void> => stack.buyer.reconcileReserveAmount(stack.sellerPeerId, 500_000n);
  /** As the buyer's next request does after it: it checks the channel on chain and sends the top-up again. */
  const restarted = async (stack: BuyerSellerStack): Promise<void> => {
    stack.restartBuyer();
    await stack.reconcile();
    await reconciled(stack);
    await sentAgain(stack);
  };
  const BEFORE = {
    'with nothing reconciled': [],
    'once that is reconciled': [reconciled],
    'once the top-up is sent again': [reconciled, sentAgain],
    'after a restart': [reconciled, restarted],
    'after the top-up is sent again and a restart': [reconciled, sentAgain, restarted],
  };
  it.each(Object.keys(BEFORE).flatMap((when) => [
    [when, 'one answer', [150_000n]], [when, 'two answers', [30_000n, 120_000n]],
  ] as Array<[keyof typeof BEFORE, string, bigint[]]>))('pays the rest in full on an ordinary channel %s, for %s', async (when, _name, costs) => {
    const { stack, channel, bill, settled } = await twoTopUps();
    for (const step of BEFORE[when]) await step(stack);
    expect(stack.buyer.getReserveCeiling(stack.sellerPeerId)).toBe(750_000n);
    for (const [index, cost] of costs.entries()) {
      // The buyer's read is behind the second top-up when that is locked before the last answer.
      if (index === costs.length - 1) stack.buyer.setChannelDepositReader(async () => 500_000n);
      await bill(cost);
    }
    expect(await settled()).toBe(550_000n);
    expect(channel().deposit).toBe(750_000n);
  }, 20_000);

  it.each([
    'a top-up reads while the payment is signed', 'the payment reads and storing that fails once',
  ])('keeps the deposit that %s, and can send a lost payment for it again', async (how) => {
    const { stack, bill, ask, settled } = await twoTopUps(Wallet.createRandom().address, true);
    const { buyer, sellerPeerId, payment } = stack;
    const confirmed = () => buyer.getActiveSession(sellerPeerId)!.confirmedReserveAmount;
    expect(confirmed()).toBe('250000');
    let losses = 0;
    stack.onSpendingAuth = (payload, send) => {
      if (losses > 0 || payload.reserveMaxAmount || payload.cumulativeAmount !== '500000') send();
      else losses += 1;
    };
    const read = vi.fn(async () => 250_000n);
    buyer.setChannelDepositReader(read);
    if (how.startsWith('a top-up')) {
      let sign = (): void => {};
      const signing = new Promise<void>((resolve) => { sign = resolve; });
      const signTypedData = buyer.signer.signTypedData.bind(buyer.signer);
      const signer = vi.spyOn(buyer.signer, 'signTypedData').mockImplementationOnce(async (...args) => { await signing; return signTypedData(...args); });
      const paid = bill(150_000n);
      await until(() => expect(signer).toHaveBeenCalled());
      read.mockResolvedValueOnce(500_000n);
      // The deposits cover no third top-up.
      await expect(buyer.topUpReserve(sellerPeerId, payment)).rejects.toThrow('Insufficient buyer deposits');
      expect(confirmed()).toBe('500000');
      sign();
      await paid;
    } else {
      read.mockResolvedValueOnce(500_000n);
      vi.spyOn(stack.buyerStore, 'commitAuthorization').mockImplementationOnce(() => { throw new Error('disk full'); });
      await bill(150_000n);
    }
    expect(losses).toBe(1);
    expect(confirmed()).toBe('500000');
    await ask(750_000n);
    await buyer.resendSpendingAuthOnceStored(buyer.getActiveSession(sellerPeerId)!, payment, 500_000n);
    await stack.settle();
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  it('fails a payment when storing the deposit it read and the payment both fail', async () => {
    const { stack, bill } = await twoTopUps(undefined, true);
    const { buyer, buyerStore, sellerPeerId } = stack;
    buyer.setChannelDepositReader(async () => 500_000n);
    const store = vi.spyOn(buyerStore, 'commitAuthorization').mockImplementation(() => { throw new Error('disk full'); });
    await expect(bill(150_000n)).rejects.toThrow('disk full');
    store.mockRestore();
    expect(buyer.getCumulativeAmount(sellerPeerId)).toBe(400_000n);
  }, 20_000);

  it.each([
    ['is behind', false], ['fails', false], ['is behind, after the top-up was sent again', true],
  ])('can send a lost payment for the locked deposit again when the seller overstates that and the next read %s', async (how, resent) => {
    const { stack, channel, bill, ask, settled } = await twoTopUps(Wallet.createRandom().address);
    const { buyer, sellerPeerId, payment } = stack;
    let losses = 0;
    stack.onSpendingAuth = (payload, send) => {
      if (losses > 0 || payload.reserveMaxAmount || payload.cumulativeAmount !== '500000') send();
      else losses += 1;
    };
    await bill(150_000n);
    expect(losses).toBe(1);
    if (resent) {
      await buyer.reconcileReserveAmount(sellerPeerId, 500_000n);
      await buyer.resendPendingReserveAuth(sellerPeerId, payment);
      await stack.settle();
    }
    buyer.setChannelDepositReader(async () => {
      if (how === 'fails') throw new Error('rpc unavailable');
      return 250_000n;
    });
    await ask(750_000n);
    await buyer.resendSpendingAuthOnceStored(buyer.getActiveSession(sellerPeerId)!, payment, 500_000n);
    await stack.settle();
    expect(await settled()).toBe(550_000n);
    expect(channel().deposit).toBe(750_000n);
  }, 20_000);

  /** The next write of the buyer's channel that `matches` fails. */
  const failsOnce = (stack: BuyerSellerStack, matches: (channel: StoredChannel) => boolean) => {
    const { buyerStore } = stack;
    const commit = buyerStore.commitAuthorization.bind(buyerStore);
    let failures = 0;
    vi.spyOn(buyerStore, 'commitAuthorization').mockImplementation((channel, services) => {
      if (failures === 0 && matches(channel)) {
        failures += 1;
        throw new Error('disk full');
      }
      commit(channel, services);
    });
    return () => failures;
  };
  const reserveOf = ({ buyer, sellerPeerId }: BuyerSellerStack) => {
    const { confirmedReserveAmount, reserveMaxAmount, reserveAuthPending } = buyer.getActiveSession(sellerPeerId)!;
    return { confirmedReserveAmount, reserveMaxAmount, reserveAuthPending };
  };

  it('pays the last answer in full to an older seller that is locking the second', async () => {
    const { stack, channelId, channel, bill, settled } = await twoTopUps(undefined, false, true);
    await reconciled(stack);
    let land = (): void => {};
    const landing = new Promise<void>((resolve) => { land = resolve; });
    const topUp = stack.topUp.getMockImplementation()!;
    stack.topUp.mockImplementationOnce(async (...args: unknown[]) => { await landing; return topUp(...args); });
    await bill(30_000n);
    expect(stack.seller.getAcceptedCumulative(channelId)).toBe(430_000n);
    stack.onSpendingAuth = (_payload, send) => { send(); setTimeout(land, 25); };
    await bill(120_000n);
    await until(() => expect(channel().deposit).toBe(750_000n));
    await stack.settle();
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  it.each(['shows the deposit again', 'is still behind', 'fails'])('pays one large answer in full on an ordinary channel when the reads were behind and the next %s', async (how) => {
    const { stack, channel, bill, settled } = await twoTopUps(undefined, true);
    expect(reserveOf(stack).confirmedReserveAmount).toBe('250000');
    stack.buyer.setChannelDepositReader(async () => {
      if (how === 'fails') throw new Error('rpc unavailable');
      return how === 'is still behind' ? 250_000n : channel().deposit;
    });
    await bill(150_000n);
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  it.each(['a top-up', 'a check of the chain'])('can send a lost payment for the locked deposit again when %s reads that during a read that is behind', async (how) => {
    const { stack, bill, ask, settled } = await twoTopUps(Wallet.createRandom().address, true);
    const { buyer, sellerPeerId, payment } = stack;
    let losses = 0;
    stack.onSpendingAuth = (payload, send) => {
      if (losses > 0 || payload.reserveMaxAmount || payload.cumulativeAmount !== '500000') send();
      else losses += 1;
    };
    await bill(150_000n);
    expect(losses).toBe(1);
    expect(reserveOf(stack).confirmedReserveAmount).toBe('250000');
    let answer = (): void => {};
    const answering = new Promise<void>((resolve) => { answer = resolve; });
    const read = vi.fn(async () => 250_000n).mockImplementationOnce(async () => { await answering; return 250_000n; });
    buyer.setChannelDepositReader(read);
    const asked = ask(750_000n);
    await until(() => expect(read).toHaveBeenCalledOnce());
    if (how === 'a top-up') {
      read.mockResolvedValueOnce(500_000n);
      await expect(buyer.topUpReserve(sellerPeerId, payment)).rejects.toThrow('Insufficient buyer deposits');
    } else {
      await reconciled(stack);
    }
    expect(reserveOf(stack).confirmedReserveAmount).toBe('500000');
    answer();
    await asked;
    await buyer.resendSpendingAuthOnceStored(buyer.getActiveSession(sellerPeerId)!, payment, 500_000n);
    await stack.settle();
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  it('pays the next answer after a restart when storing that the second is locked failed once', async () => {
    const { stack, channel, bill, settled } = await twoTopUps();
    await reconciled(stack);
    await bill(30_000n);
    expect(channel().deposit).toBe(750_000n);
    const failures = failsOnce(stack, (stored) => stored.reserveAuthPending === false);
    await bill(120_000n);
    expect(failures()).toBe(1);
    expect(reserveOf(stack)).toEqual({ confirmedReserveAmount: '750000', reserveMaxAmount: '750000', reserveAuthPending: false });
    stack.restartBuyer();
    await stack.reconcile();
    await bill(50_000n);
    expect(await settled(600_000n)).toBe(600_000n);
  }, 20_000);

  it.each([
    ['the first', { confirmedReserveAmount: '500000', reserveMaxAmount: '750000', reserveAuthPending: true }],
    ['the second', { confirmedReserveAmount: '750000', reserveMaxAmount: '750000', reserveAuthPending: false }],
  ])('pays the next answer after a restart when storing that %s is locked failed once in a top-up the deposits do not cover', async (which, reserve) => {
    const { stack, bill, settled } = await twoTopUps(undefined, true);
    const second = which === 'the second';
    if (second) {
      await reconciled(stack);
      await bill(30_000n);
    }
    stack.buyer.setChannelDepositReader(async () => BigInt(reserve.confirmedReserveAmount));
    const failures = failsOnce(stack, (stored) => stored.confirmedReserveAmount === reserve.confirmedReserveAmount);
    await expect(stack.buyer.topUpReserve(stack.sellerPeerId, stack.payment)).rejects.toThrow('Insufficient buyer deposits');
    expect(failures()).toBe(1);
    expect(reserveOf(stack)).toEqual(reserve);
    stack.restartBuyer();
    await stack.reconcile();
    await bill(second ? 120_000n : 150_000n);
    expect(await settled()).toBe(550_000n);
  }, 20_000);

  it.each([
    ['an ordinary channel', undefined], ['a channel that credits a worker', Wallet.createRandom().address],
  ].flatMap(([name, worker]) => [[name, 'is locked', worker], [name, 'is followed by a third', worker]] as Array<[string, string, string | undefined]>))(
    'does not send the second again on %s when that %s while it is signed again', async (_name, how, worker) => {
      const { stack, channel, bill } = await twoTopUps(worker);
      const { buyer, sellerPeerId, payment } = stack;
      await reconciled(stack);
      // About to expire, so it is signed again.
      (buyer as unknown as { _pendingReserveAuth: Map<string, { deadline: number }> })._pendingReserveAuth.get(sellerPeerId)!.deadline = Math.floor(Date.now() / 1000);
      let sign = (): void => {};
      const signing = new Promise<void>((resolve) => { sign = resolve; });
      const signTypedData = buyer.signer.signTypedData.bind(buyer.signer);
      const signer = vi.spyOn(buyer.signer, 'signTypedData').mockImplementationOnce(async (...args) => { await signing; return signTypedData(...args); });
      const again = buyer.resendPendingReserveAuth(sellerPeerId, payment);
      await until(() => expect(signer).toHaveBeenCalled());
      await bill(30_000n);
      expect(channel().deposit).toBe(750_000n);
      if (how === 'is locked') {
        await buyer.reconcileReserveAmount(sellerPeerId, 750_000n);
      } else {
        stack.addDeposit(250_000n);
        await buyer.topUpReserve(sellerPeerId, payment);
      }
      const reserve = reserveOf(stack);
      expect(reserve).toEqual(how === 'is locked'
        ? { confirmedReserveAmount: '750000', reserveMaxAmount: '750000', reserveAuthPending: false }
        : { confirmedReserveAmount: '750000', reserveMaxAmount: '1000000', reserveAuthPending: true });
      const sent = stack.sentAuths.length;
      sign();
      await again;
      expect(reserveOf(stack)).toEqual(reserve);
      expect(buyer.hasPendingReserveAuth(sellerPeerId)).toBe(reserve.reserveAuthPending);
      expect(buyer.getReserveCeiling(sellerPeerId)).toBe(BigInt(reserve.reserveMaxAmount!));
      expect(stack.sentAuths.length).toBe(sent);
    }, 20_000);

  describe('after a restart with the second still pending, before anything checked the chain', () => {
    /** The buyer starts again, as it does on its own: it only compares its channels with the chain. */
    const startsAgain = async (stack: BuyerSellerStack) => {
      stack.restartBuyer();
      await stack.reconcile();
      expect(stack.buyer.hasPendingReserveAuth(stack.sellerPeerId)).toBe(true);
      const read = vi.fn(async () => stack.chain.get(stack.buyer.getActiveSession(stack.sellerPeerId)!.sessionId)!.deposit);
      stack.buyer.setChannelDepositReader(read);
      return read;
    };
    /** From here on, the seller's next top-up waits for `land`. */
    const holdTopUp = (stack: BuyerSellerStack): (() => void) => {
      let land = (): void => {};
      const landing = new Promise<void>((resolve) => { land = resolve; });
      const topUp = stack.topUp.getMockImplementation()!;
      stack.topUp.mockImplementationOnce(async (...args: unknown[]) => { await landing; return topUp(...args); });
      return land;
    };

    it.each<[string, { readsBehind?: boolean; worker?: string; first?: bigint; olderSeller?: boolean; stored: string }]>([
      ['the first was locked unseen', { readsBehind: true, stored: '250000' }],
      ['the first was locked unseen, on a channel that credits a worker', { readsBehind: true, worker: Wallet.createRandom().address, stored: '250000' }],
      ['both were locked unseen', { readsBehind: true, first: 30_000n, stored: '250000' }],
      ['the second was locked unseen', { first: 30_000n, stored: '500000' }],
      ['an older seller is locking the second', { first: 30_000n, olderSeller: true, stored: '500000' }],
    ])('pays the last answer in full when %s', async (_name, { readsBehind, worker, first = 0n, olderSeller, stored }) => {
      const { stack, channel, bill, settled } = await twoTopUps(worker, readsBehind, olderSeller);
      const land = olderSeller ? holdTopUp(stack) : () => {};
      if (first > 0n) await bill(first);
      expect(channel().deposit).toBe(first > 0n && !olderSeller ? 750_000n : 500_000n);
      const read = await startsAgain(stack);
      expect(reserveOf(stack)).toEqual({ confirmedReserveAmount: stored, reserveMaxAmount: '750000', reserveAuthPending: true });
      const reserves: string[] = [];
      stack.onSpendingAuth = (payload, send) => {
        if (payload.reserveMaxAmount) reserves.push(payload.reserveMaxAmount);
        send();
        setTimeout(land, 25);
      };
      await bill(150_000n - first);
      await until(() => expect(channel().deposit).toBe(750_000n));
      await stack.settle();
      expect(read).toHaveBeenCalled();
      // None that asks for less than the one that was pending.
      expect(reserves.filter((amount) => amount !== '750000')).toEqual([]);
      expect(await settled()).toBe(550_000n);
    }, 20_000);

    it('signs up to what is locked while the second is not', async () => {
      const { stack, channelId, channel, bill } = await twoTopUps(undefined, true);
      holdTopUp(stack);
      await startsAgain(stack);
      await bill(150_000n);
      expect(stack.seller.getAcceptedCumulative(channelId)).toBe(500_000n);
      expect(stack.buyer.getCumulativeAmount(stack.sellerPeerId)).toBe(500_000n);
      expect(channel().deposit).toBe(500_000n);
      expect(reserveOf(stack)).toEqual({ confirmedReserveAmount: '500000', reserveMaxAmount: '750000', reserveAuthPending: true });
    }, 20_000);

    it('signs nothing more, and keeps the second, while the chain gives no answer', async () => {
      const { stack, bill, ask, settled } = await twoTopUps(undefined, true);
      const read = await startsAgain(stack);
      read.mockRejectedValue(new Error('rpc unavailable'));
      await bill(150_000n);
      expect(stack.buyer.getCumulativeAmount(stack.sellerPeerId)).toBe(400_000n);
      expect(reserveOf(stack)).toEqual({ confirmedReserveAmount: '250000', reserveMaxAmount: '750000', reserveAuthPending: true });
      await ask(500_000n);
      expect(await settled()).toBe(550_000n);
    }, 20_000);

    it('signs an answer no one billed in full when the second was locked unseen', async () => {
      const { stack, bill } = await twoTopUps();
      await bill(30_000n);
      await startsAgain(stack);
      const { buyer, sellerPeerId } = stack;
      buyer.recordDeliveredResponse(sellerPeerId, 'not billed', { costUsdc: 120_000n });
      expect((await buyer.signUnpaidAnswers(sellerPeerId))?.cumulativeAmount).toBe('550000');
      expect(reserveOf(stack)).toEqual({ confirmedReserveAmount: '750000', reserveMaxAmount: '750000', reserveAuthPending: false });
    }, 20_000);
  });
});
