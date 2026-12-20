// Shared topology and proxy/chain helpers for native Venice video testbench scenarios.
import { buildSyntheticMp4Header, syntheticMp4Sha256 } from './mock.mjs';

export const VIDEO_MODEL = 'mock-venice-video';
export const USD_PER_SECOND = 0.10;
/** Base mainnet's TOP_UP_SETTLED_THRESHOLD_BPS (65% of the $1.00 opening reserve). */
export const TOP_UP_THRESHOLD_BPS = 6500;
/** Expected opening fee in micro-USDC derived from `TOP_UP_THRESHOLD_BPS` on the $1.00 opening reserve. */
export const OPENING_FEE = (1_000_000n * BigInt(TOP_UP_THRESHOLD_BPS)) / 10_000n;

/** FourCC box type at bytes 4..8 of an MP4 buffer (e.g. 'ftyp'), or null when too short. */
export const mp4BoxType = (head) => (head && head.length >= 8
  ? Buffer.from(head.buffer, head.byteOffset, head.byteLength).subarray(4, 8).toString('ascii')
  : null);

/** True when `content-type` (ignoring parameters) is `video/mp4`. */
export const isMp4ContentType = (headers) => String(headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'video/mp4';

/** Parsed JSON body or truncated text preview for `tb.check` failure details. */
export const errorPreview = (reply) => (reply.json ?? (typeof reply.text === 'string' ? reply.text.slice(0, 300) : null));

/**
 * Verifies a client-received synthetic MP4 download in O(1) memory: HTTP 200, uninterrupted,
 * `video/mp4` content type, exact byte length, full 64-byte header (`ftyp` + `moov`/`mvhd`
 * duration + `mdat`), and streaming SHA-256 digest of the entire payload.
 */
export function inspectMp4Download(reply, expectedBytes, expectedDurationMs = 5000) {
  const expectedHeader = buildSyntheticMp4Header(expectedBytes, expectedDurationMs);
  const expectedSha256 = syntheticMp4Sha256(expectedBytes, expectedDurationMs);
  const headBuf = reply.head
    ? Buffer.from(reply.head.buffer, reply.head.byteOffset, reply.head.byteLength)
    : Buffer.alloc(0);
  const boxType = mp4BoxType(headBuf);
  const mvhdDurationMs = headBuf.length >= 56 && headBuf.subarray(32, 36).toString('ascii') === 'mvhd'
    ? headBuf.readUInt32BE(52)
    : null;
  const headerMatches = headBuf.length === expectedHeader.length && headBuf.equals(expectedHeader);
  const sha256Matches = reply.sha256 === expectedSha256;
  const ok = reply.status === 200
    && reply.interrupted === false
    && isMp4ContentType(reply.headers)
    && reply.bytes === expectedBytes
    && boxType === 'ftyp'
    && headerMatches
    && sha256Matches;
  return {
    ok,
    detail: {
      status: reply.status,
      interrupted: reply.interrupted,
      contentType: reply.headers?.['content-type'] ?? null,
      bytes: reply.bytes,
      expectedBytes,
      boxType,
      headerMatches,
      mvhdDurationMs,
      expectedDurationMs,
      sha256Matches,
      sha256: reply.sha256 ?? null,
      expectedSha256,
      ...(reply.status === 200 ? {} : { body: errorPreview(reply) }),
      error: reply.error ?? null,
    },
  };
}

/**
 * CLI-mode single-seller Venice video topology with Base mainnet's 6500 bps top-up threshold
 * (`$0.65` opening fee on jobs over `$1.00`) and `$0.10 / video_second` unit pricing.
 */
export function videoTopology({ sellerEnv, buyer } = {}) {
  return {
    mode: 'cli',
    chain: { topUpThresholdBps: TOP_UP_THRESHOLD_BPS },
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

  const createQueuedVideo = async (duration, prompt, label, { expectNoDownloadUrl = false } = {}) => {
    const reply = await createVideo(duration, prompt);
    const queueId = reply.json?.queue_id;
    tb.check(
      label,
      reply.status === 200
        && typeof queueId === 'string'
        && queueId.length > 0
        && (!expectNoDownloadUrl || reply.json?.download_url === undefined),
      { status: reply.status, body: errorPreview(reply) },
    );
    return queueId;
  };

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

  const checkRetiredRetry = async (queueId, label) => {
    const upstreamBefore = (await tb.mockRequests(seller.id)).length;
    const retry = await retrieveVideo(queueId);
    const upstreamAfter = (await tb.mockRequests(seller.id)).length;
    tb.check(
      label,
      retry.status === 404
        && retry.json?.error?.code === 'video_route_not_found'
        && retry.headers?.['x-antseed-video-job-retired'] === '1'
        && upstreamAfter === upstreamBefore,
      {
        status: retry.status,
        retiredHeader: retry.headers?.['x-antseed-video-job-retired'] ?? null,
        body: errorPreview(retry),
        upstreamBefore,
        upstreamAfter,
      },
    );
    return retry;
  };

  return {
    deposit,
    signed,
    createVideo,
    createQueuedVideo,
    retrieveVideo,
    waitForNewOneOffChannel,
    waitForChannelClosed,
    checkFreshStart,
    checkRetiredRetry,
  };
}
