/**
 * A fake AntseedChannels contract for tests that run the real buyer and seller
 * stacks: a map of channel records keyed by channelId that reserve(), topUp(),
 * settle() and close() mutate and getSession() reads. It follows the
 * contract's rules: `firstSignCap` caps reserve(), and topUp() settles the
 * authorized amount and needs 8500 bps of the old deposit settled first.
 */
import { vi } from 'vitest';
import { keccak256, ZeroAddress } from 'ethers';
import { computeChannelId } from '@antseed/protocol/signatures';
import type { ChannelsClient } from '../../src/payments/evm/channels-client.js';

export interface ChainChannel { deposit: bigint; settled: bigint; status: number }

export interface FakeChannelChain {
  /** Channels the fake chain holds, by channel id. */
  chain: Map<string, ChainChannel>;
  /** Latest on-chain settled metadata hash recorded via `_settleSpend`, by channel id. */
  settledMetadataHash: Map<string, string>;
  reserve: ReturnType<typeof vi.fn>;
  topUp: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

const ZERO_BYTES32 = '0x' + '00'.repeat(32);

function hashMetadataHex(metadata: unknown): string {
  if (typeof metadata === 'string') return keccak256(metadata);
  if (metadata instanceof Uint8Array) return keccak256(metadata);
  throw new Error('execution reverted: InvalidMetadata');
}

export function fakeChannelChain(client: ChannelsClient, options: {
  buyerAddress: string;
  sellerAddress: string;
  firstSignCap: bigint;
  /** Runs before each topUp() lands: throw to revert it, or wait to hold it. */
  beforeTopUp?: () => Promise<void>;
}): FakeChannelChain {
  const chain = new Map<string, ChainChannel>();
  const settledMetadataHash = new Map<string, string>();
  const channelOf = (channelId: string): ChainChannel => {
    const channel = chain.get(channelId);
    if (!channel) throw new Error('execution reverted: ChannelNotFound');
    return channel;
  };
  const settleSpend = (channelId: string, channel: ChainChannel, amount: bigint, metadata: unknown): void => {
    const metadataHash = hashMetadataHex(metadata);
    channel.settled = amount;
    settledMetadataHash.set(channelId, metadataHash);
  };
  vi.spyOn(client, 'getFirstSignCap').mockResolvedValue(options.firstSignCap);
  vi.spyOn(client, 'getTopUpSettledThresholdBps').mockResolvedValue(8_500n);
  const reserve = vi.spyOn(client, 'reserve').mockImplementation(async (_signer, buyerAddr, salt, maxAmount) => {
    if (maxAmount > options.firstSignCap) throw new Error('execution reverted: FirstSignCapExceeded');
    const channelId = computeChannelId(buyerAddr, options.sellerAddress, salt);
    if (chain.has(channelId)) throw new Error('execution reverted: ChannelExists');
    chain.set(channelId, { deposit: maxAmount, settled: 0n, status: 1 });
    return '0xreserve';
  });
  const topUp = vi.spyOn(client, 'topUp').mockImplementation(async (_signer, channelId, cumulative, meta, _sig, newMax) => {
    await options.beforeTopUp?.();
    const channel = channelOf(channelId);
    if (channel.status !== 1) throw new Error('execution reverted: ChannelNotActive');
    if (newMax <= channel.deposit) throw new Error('execution reverted: TopUpAmountTooLow');
    if (cumulative > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    const proposedSettled = cumulative > channel.settled ? cumulative : channel.settled;
    const threshold = (channel.deposit * 8_500n) / 10_000n;
    if (proposedSettled < threshold) throw new Error('execution reverted: TopUpThresholdNotMet');
    if (cumulative > channel.settled) settleSpend(channelId, channel, cumulative, meta);
    channel.deposit = newMax;
    return '0xtopup';
  });
  const close = vi.spyOn(client, 'close').mockImplementation(async (_signer, channelId, finalAmount, metadata) => {
    const channel = channelOf(channelId);
    if (channel.status !== 1) throw new Error('execution reverted: ChannelNotActive');
    if (finalAmount < channel.settled) throw new Error('execution reverted: FinalAmountBelowSettled');
    if (finalAmount > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    // Mirrors AntseedChannels.sol:295: _settleSpend (and metadataHash recording) runs ONLY when finalAmount > channel.settled.
    if (finalAmount > channel.settled) {
      settleSpend(channelId, channel, finalAmount, metadata);
    }
    channel.status = 2;
    return '0xclose';
  });
  vi.spyOn(client, 'settle').mockImplementation(async (_signer, channelId, amount, metadata) => {
    const channel = channelOf(channelId);
    if (channel.status !== 1) throw new Error('execution reverted: ChannelNotActive');
    if (amount <= channel.settled || amount > channel.deposit) throw new Error('execution reverted: InvalidAmount');
    settleSpend(channelId, channel, amount, metadata);
    return '0xsettle';
  });
  vi.spyOn(client, 'getSession').mockImplementation(async (channelId) => {
    const channel = chain.get(channelId);
    if (!channel) {
      return {
        buyer: ZeroAddress, seller: ZeroAddress,
        deposit: 0n, settled: 0n,
        metadataHash: ZERO_BYTES32,
        deadline: 0n, settledAt: 0n, closeRequestedAt: 0n, status: 0,
      };
    }
    return {
      buyer: options.buyerAddress, seller: options.sellerAddress,
      deposit: channel.deposit, settled: channel.settled,
      metadataHash: settledMetadataHash.get(channelId) ?? ZERO_BYTES32,
      deadline: 0n, settledAt: 0n, closeRequestedAt: 0n, status: channel.status,
    };
  });
  return {
    chain,
    settledMetadataHash,
    reserve: reserve as unknown as ReturnType<typeof vi.fn>,
    topUp: topUp as unknown as ReturnType<typeof vi.fn>,
    close: close as unknown as ReturnType<typeof vi.fn>,
  };
}
