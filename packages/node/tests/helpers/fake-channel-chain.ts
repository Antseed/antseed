/**
 * A fake AntseedChannels contract for tests that run the real buyer and seller
 * stacks: a map of channel records keyed by channelId that reserve(), topUp(),
 * settle() and close() mutate and getSession() reads. It follows the
 * contract's rules: `firstSignCap` caps reserve(), and topUp() settles the
 * authorized amount and needs 8500 bps of the old deposit settled first.
 */
import { vi } from 'vitest';
import { computeChannelId } from '@antseed/protocol/signatures';
import type { ChannelsClient } from '../../src/payments/evm/channels-client.js';

export interface ChainChannel { deposit: bigint; settled: bigint; status: number }

export interface CloseCall {
  channelId: string;
  finalAmount: bigint;
  metadata: string;
  buyerSig: string;
}

export interface FakeChannelChain {
  /** Channels the fake chain holds, by channel id. */
  chain: Map<string, ChainChannel>;
  reserve: ReturnType<typeof vi.fn>;
  topUp: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
  getLatestBlockTimestamp: ReturnType<typeof vi.fn>;
  /** Exact arguments passed to every `close()` call, in order. */
  closeCalls: CloseCall[];
  /** Stubbed block timestamp (Unix seconds) returned by `getLatestBlockTimestamp()`. */
  readonly blockTimestampSecs: number;
  /** Attach another ChannelsClient (for example after seller restart) to the same backing state and spies. */
  attach(client: ChannelsClient): void;
}

export function fakeChannelChain(client: ChannelsClient, options: {
  buyerAddress: string;
  sellerAddress: string;
  firstSignCap: bigint;
  /** Runs before each topUp() lands: throw to revert it, or wait to hold it. */
  beforeTopUp?: () => Promise<void>;
  /** Optional stubbed chain block timestamp in Unix seconds. Default: deterministic `now - 5s`. */
  getLatestBlockTimestamp?: () => number;
}): FakeChannelChain {
  const chain = new Map<string, ChainChannel>();
  const closeCalls: CloseCall[] = [];
  const defaultBlockTimestampSecs = Math.floor(Date.now() / 1000) - 5;
  const readBlockTimestamp = options.getLatestBlockTimestamp ?? (() => defaultBlockTimestampSecs);
  const channelOf = (channelId: string): ChainChannel => {
    const channel = chain.get(channelId);
    if (!channel) throw new Error('execution reverted: ChannelNotFound');
    return channel;
  };
  const reserve = vi.fn(async (...args: Parameters<ChannelsClient['reserve']>) => {
    const [, buyerAddr, salt, maxAmount] = args;
    if (maxAmount > options.firstSignCap) throw new Error('execution reverted: FirstSignCapExceeded');
    const channelId = computeChannelId(buyerAddr, options.sellerAddress, salt);
    if (chain.has(channelId)) throw new Error('execution reverted: ChannelExists');
    chain.set(channelId, { deposit: maxAmount, settled: 0n, status: 1 });
    return '0xreserve';
  });
  const topUp = vi.fn(async (...args: Parameters<ChannelsClient['topUp']>) => {
    const [, channelId, cumulative, , , newMax] = args;
    await options.beforeTopUp?.();
    const channel = channelOf(channelId);
    if (cumulative > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    if (cumulative > channel.settled) channel.settled = cumulative;
    if (channel.settled * 10_000n < channel.deposit * 8_500n) throw new Error('execution reverted: TopUpThresholdNotMet');
    channel.deposit = newMax;
    return '0xtopup';
  });
  const close = vi.fn(async (...args: Parameters<ChannelsClient['close']>) => {
    const [, channelId, finalAmount, metadata, buyerSig] = args;
    const channel = channelOf(channelId);
    if (channel.status !== 1) throw new Error('execution reverted: ChannelNotActive');
    if (finalAmount < channel.settled) throw new Error('execution reverted: FinalAmountBelowSettled');
    if (finalAmount > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    closeCalls.push({ channelId, finalAmount, metadata, buyerSig });
    channel.settled = finalAmount;
    channel.status = 2;
    return '0xclose';
  });
  const settle = vi.fn(async (...args: Parameters<ChannelsClient['settle']>) => {
    const [, channelId, amount] = args;
    channelOf(channelId).settled = amount;
    return '0xsettle';
  });
  const getSession = vi.fn(async (channelId: string) => {
    const channel = chain.get(channelId) ?? { deposit: 0n, settled: 0n, status: 0 };
    return {
      buyer: options.buyerAddress, seller: options.sellerAddress,
      deposit: channel.deposit, settled: channel.settled, metadataHash: '0x' + '00'.repeat(32),
      deadline: 0n, settledAt: 0n, closeRequestedAt: 0n, status: channel.status,
    };
  });
  const getLatestBlockTimestamp = vi.fn(async () => readBlockTimestamp());

  const attach = (target: ChannelsClient): void => {
    vi.spyOn(target, 'getFirstSignCap').mockResolvedValue(options.firstSignCap);
    vi.spyOn(target, 'getTopUpSettledThresholdBps').mockResolvedValue(8_500n);
    vi.spyOn(target, 'reserve').mockImplementation((...args) => reserve(...args));
    vi.spyOn(target, 'topUp').mockImplementation((...args) => topUp(...args));
    vi.spyOn(target, 'close').mockImplementation((...args) => close(...args));
    vi.spyOn(target, 'settle').mockImplementation((...args) => settle(...args));
    vi.spyOn(target, 'getSession').mockImplementation((...args) => getSession(...args));
    vi.spyOn(target, 'getLatestBlockTimestamp').mockImplementation(() => getLatestBlockTimestamp());
  };
  attach(client);

  return {
    chain,
    reserve: reserve as unknown as ReturnType<typeof vi.fn>,
    topUp: topUp as unknown as ReturnType<typeof vi.fn>,
    close: close as unknown as ReturnType<typeof vi.fn>,
    settle: settle as unknown as ReturnType<typeof vi.fn>,
    getLatestBlockTimestamp: getLatestBlockTimestamp as unknown as ReturnType<typeof vi.fn>,
    closeCalls,
    get blockTimestampSecs() { return readBlockTimestamp(); },
    attach,
  };
}
