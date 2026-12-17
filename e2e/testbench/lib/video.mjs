// Shared topology and proxy/chain helpers for native Venice video testbench scenarios.

export const VIDEO_MODEL = 'mock-venice-video';
export const USD_PER_SECOND = 0.10;
/** 6500 bps of the $1.00 opening reserve, matching Base mainnet's TOP_UP_SETTLED_THRESHOLD_BPS. */
export const OPENING_FEE = 650_000n;

/** FourCC box type at bytes 4..8 of an MP4 buffer (e.g. 'ftyp'), or null when too short. */
export const mp4BoxType = (head) => (head && head.length >= 8
  ? Buffer.from(head.buffer, head.byteOffset, head.byteLength).subarray(4, 8).toString('ascii')
  : null);

/** True when `content-type` (ignoring parameters) is `video/mp4`. */
export const isMp4ContentType = (headers) => String(headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'video/mp4';

/** Parsed JSON body or truncated text preview for `tb.check` failure details. */
export const errorPreview = (reply) => (reply.json ?? (typeof reply.text === 'string' ? reply.text.slice(0, 300) : null));

/**
 * CLI-mode single-seller Venice video topology with Base mainnet's 6500 bps top-up threshold
 * (`$0.65` opening fee on jobs over `$1.00`) and `$0.10 / video_second` unit pricing.
 */
export function videoTopology({ sellerEnv, buyer } = {}) {
  return {
    mode: 'cli',
    chain: { topUpThresholdBps: 6500 },
    sellers: [{
      id: 'seller',
      ...(sellerEnv ? { env: { ...sellerEnv } } : {}),
      providers: {
        venice: {
          plugin: 'venice-video',
          services: {
            [VIDEO_MODEL]: {
              capabilities: { inputs: ['text'], outputs: ['video'] },
              unitBillingModels: {
                'venice-video': { version: 1, components: [{ unit: 'video_seconds', priceUsd: USD_PER_SECOND }] },
              },
            },
          },
        },
      },
    }],
    buyer: { depositUsdc: '10', ...(buyer ?? {}) },
  };
}

/**
 * Per-scenario Venice video driver bound to `tb` and `seller`: creates/retrieves jobs through
 * `tb.requestRaw`, tracks one-off channels without reusing earlier IDs, and waits for full
 * on-chain settlement and reserve release between sequential jobs.
 */
export function createVideoHelper(tb, seller) {
  const deposit = BigInt(tb.manifest.depositMicros);
  const seenChannels = new Set();

  const signed = async () => (await tb.signedBySeller())[seller.id] ?? 0n;

  const createVideo = (duration, prompt) => tb.requestRaw('/api/v1/video/queue', {
    method: 'POST',
    body: { model: VIDEO_MODEL, prompt, duration },
    timeoutMs: 60_000,
  });

  const retrieveVideo = (queueId, timeoutMs = 60_000) => tb.requestRaw('/api/v1/video/retrieve', {
    method: 'POST',
    body: { model: VIDEO_MODEL, queue_id: queueId },
    timeoutMs,
  });

  const waitForNewOneOffChannel = (label) => tb.waitFor(async () => {
    const channels = await tb.oneOffChannels(seller.id);
    const created = channels.find((channel) => !seenChannels.has(channel.channelId));
    if (created) seenChannels.add(created.channelId);
    return created ?? null;
  }, label, { timeoutMs: 30_000, intervalMs: 200 });

  // Wait for on-chain close, zero reserves, and exact signed total before starting the next job
  // so async settlement never collides with 429 video_payment_pending.
  const waitForChannelClosed = (
    channelId,
    { expectedChannelSettled, expectedSignedTotal, requireLocalSettled = false, label },
  ) => tb.waitFor(async () => {
    const [chain, balance, totalSigned, channels] = await Promise.all([
      tb.channelState(channelId),
      tb.buyerBalance(),
      signed(),
      requireLocalSettled ? tb.oneOffChannels(seller.id) : Promise.resolve(null),
    ]);
    const local = channels?.find((channel) => channel.channelId.toLowerCase() === channelId.toLowerCase()) ?? null;
    if (
      chain.status !== 2
      || BigInt(chain.settled) !== expectedChannelSettled
      || balance.reserved !== 0n
      || totalSigned !== expectedSignedTotal
      || (requireLocalSettled && (local?.status !== 'settled' || BigInt(local?.cumulativeSigned ?? '0') !== expectedChannelSettled))
    ) return null;
    return { chain, balance, totalSigned, local };
  }, label, { timeoutMs: 60_000, intervalMs: 250 });

  const checkFreshStart = async () => {
    const [startBalance, startChannels, upstream] = await Promise.all([
      tb.buyerBalance(),
      tb.oneOffChannels(seller.id),
      tb.mockRequests(seller.id),
    ]);
    const startCreates = upstream.filter((entry) => entry.path === '/api/v1/video/queue');
    tb.check(
      'scenario starts on a fresh testbench (full deposit free, no one-off channels, no video creates)',
      startBalance.available === deposit && startBalance.reserved === 0n && startChannels.length === 0 && startCreates.length === 0,
      {
        available: String(startBalance.available),
        reserved: String(startBalance.reserved),
        oneOffChannels: startChannels.length,
        videoCreates: startCreates.length,
      },
    );
  };

  return {
    deposit,
    signed,
    createVideo,
    retrieveVideo,
    waitForNewOneOffChannel,
    waitForChannelClosed,
    checkFreshStart,
  };
}
