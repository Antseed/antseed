/**
 * A seller that charges for an image the buyer refused, as one from before image sizes were checked does: the real
 * buyer stack against the real seller stack; only the chain is faked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupBuyerSellerStack, type BuyerSellerStack } from './helpers/buyer-seller-stack.js';
import { CHANNEL_STATUS } from '../src/payments/channel-store.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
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

    vi.mocked(DepositsClient.prototype.getBuyerBalance).mockResolvedValue({ available: COST, reserved: RESERVE, lastActivityAt: 0n });
    expect(await next(stack, 'right')).toBe(200);
    expect(onChain(stack)).toEqual([{ deposit: RESERVE, settled: COST, status: 2 }, { deposit: RESERVE, settled: 0n, status: 1 }]);
    expect([...stack.signedByChannel().values()]).toEqual([COST, COST]);
  }, 60_000);
});
