import { createVideoHelper, errorPreview, inspectMp4Download, OPENING_FEE, videoTopology } from '../../lib/video.mjs';

export const meta = {
  description: 'Video download size limits and HTTP 413 video_too_large: permanent seller-limit 413 retires the job with x-antseed-video-job-retired: 1 and closes immediately at $0 (<= $1.00) or $0.65 (> $1.00) with zero reserves; a recoverable buyer-cap 413 keeps the job and one-off channel open across a buyer restart with a raised buyer.maxVideoDownloadBytes, then delivers and settles cleanly on retry of the same queue_id.',
  targets: ['local', 'fork'],
  requires: ['mockControl', 'buyerControl'],
  covers: [
    'seller and buyer video download byte limits and HTTP 413 video_too_large (packages/provider-core/src/video-download.ts, packages/protocol/src/http.ts, apps/cli/src/proxy/video-download.ts)',
    'permanent 413 retirement vs recoverable buyer-cap 413 persistence across buyer restart (packages/buyer-core/src/buyer-request-handler.ts, apps/cli/src/proxy/buyer-proxy.ts)',
  ],
};

const BUYER_INITIAL_MAX_BYTES = 1 * 1024 * 1024;     // 1 MiB
const BUYER_RAISED_MAX_BYTES = 8 * 1024 * 1024;      // 8 MiB
const SELLER_MAX_BYTES = 4 * 1024 * 1024;            // 4 MiB
const PERMANENT_TOO_LARGE_BYTES = 5 * 1024 * 1024;   // 5 MiB (> seller 4 MiB -> permanent)
const RECOVERABLE_TOO_LARGE_BYTES = 2 * 1024 * 1024; // 2 MiB (> buyer 1 MiB, <= seller 4 MiB -> recoverable)
const SHORT_COST = 500_000n;                         // 5s x $0.10 = $0.50 (<= $1.00)
const TOTAL_EXPECTED_SETTLED = OPENING_FEE + SHORT_COST; // 1_150_000n ($1.15)

export const topology = videoTopology({
  sellerEnv: { ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: String(SELLER_MAX_BYTES) },
  buyer: { maxVideoDownloadBytes: BUYER_INITIAL_MAX_BYTES },
});

export async function run(tb) {
  const [seller] = tb.sellers;
  const {
    deposit,
    createQueuedVideo,
    retrieveVideo,
    waitForNewOneOffChannel,
    waitForChannelClosed,
    checkFreshStart,
    checkRetiredRetry,
  } = createVideoHelper(tb, seller);

  const checkSizeLimitReply = (label, reply, { bytes, retired }) => {
    tb.check(
      label,
      reply.status === 413
        && reply.json?.error?.code === 'video_too_large'
        && reply.json?.error?.bytes === bytes
        && reply.json?.error?.max_bytes === BUYER_INITIAL_MAX_BYTES
        && reply.json?.error?.seller_max_bytes === SELLER_MAX_BYTES
        && reply.json?.retryable === false
        && reply.headers?.['x-antseed-video-job-retired'] === (retired ? '1' : undefined),
      {
        status: reply.status,
        retiredHeader: reply.headers?.['x-antseed-video-job-retired'] ?? null,
        body: errorPreview(reply),
      },
    );
  };

  await checkFreshStart();

  // Part A: Permanent 413 (<= $1.00, $0.50): 5 MiB > seller_max_bytes (4 MiB).
  await tb.setMockVideo(seller.id, {
    bytes: PERMANENT_TOO_LARGE_BYTES,
    pollsBeforeComplete: 0,
    status: 'COMPLETED',
    deliveryMode: 'direct',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const queueIdA = await createQueuedVideo('5s', 'oversized short clip', 'part A create ($0.50, 5s) returned 200 with queue_id');
  const chA = await waitForNewOneOffChannel('part A one-off channel');

  const retrieveA = await retrieveVideo(queueIdA);
  checkSizeLimitReply(
    'part A retrieve returned permanent 413 video_too_large with size metadata and x-antseed-video-job-retired: 1',
    retrieveA,
    { bytes: PERMANENT_TOO_LARGE_BYTES, retired: true },
  );

  await checkRetiredRetry(
    queueIdA,
    'retrying retired part A job answers 404 video_route_not_found with x-antseed-video-job-retired: 1 and hits no upstream',
  );

  const partADone = await waitForChannelClosed(chA.channelId, {
    expectedChannelSettled: 0n,
    expectedSignedTotal: 0n,
    label: 'part A channel close at $0',
  });
  tb.check(
    'part A closed on-chain at $0 with zero leftover reserve',
    partADone.chain.status === 2 && partADone.chain.settled === '0' && partADone.balance.reserved === 0n,
    { chain: partADone.chain, reserved: String(partADone.balance.reserved) },
  );

  // Part B: Permanent 413 (> $1.00, $2.00): 5 MiB > seller_max_bytes (4 MiB).
  const queueIdB = await createQueuedVideo('20s', 'oversized long clip', 'part B create ($2.00, 20s) returned 200 with queue_id');
  const chB = await waitForNewOneOffChannel('part B one-off channel');

  const retrieveB = await retrieveVideo(queueIdB);
  checkSizeLimitReply(
    'part B retrieve returned permanent 413 video_too_large with x-antseed-video-job-retired: 1',
    retrieveB,
    { bytes: PERMANENT_TOO_LARGE_BYTES, retired: true },
  );

  const partBDone = await waitForChannelClosed(chB.channelId, {
    expectedChannelSettled: OPENING_FEE,
    expectedSignedTotal: OPENING_FEE,
    label: 'part B channel close at $0.65 opening fee',
  });
  tb.check(
    'part B closed on-chain at $0.65 opening fee and immediately released the remaining $1.35 reserve',
    partBDone.chain.status === 2
      && partBDone.chain.settled === String(OPENING_FEE)
      && partBDone.balance.reserved === 0n
      && partBDone.balance.available === deposit - OPENING_FEE,
    {
      chain: partBDone.chain,
      available: String(partBDone.balance.available),
      reserved: String(partBDone.balance.reserved),
    },
  );

  // Part C: Recoverable buyer-cap 413 (1 MiB < 2 MiB <= 4 MiB, $0.50).
  await tb.setMockVideo(seller.id, {
    bytes: RECOVERABLE_TOO_LARGE_BYTES,
    pollsBeforeComplete: 0,
    status: 'COMPLETED',
    deliveryMode: 'direct',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const queueIdC = await createQueuedVideo('5s', 'recoverable clip above buyer 1 MiB cap', 'part C create ($0.50, 5s) returned 200 with queue_id');
  const chC = await waitForNewOneOffChannel('part C one-off channel');

  const retrieveC1 = await retrieveVideo(queueIdC);
  checkSizeLimitReply(
    'part C retrieve #1 returned recoverable 413 video_too_large without retiring the job',
    retrieveC1,
    { bytes: RECOVERABLE_TOO_LARGE_BYTES, retired: false },
  );

  const chCBeforeRestart = await tb.channelState(chC.channelId);
  const balCBeforeRestart = await tb.buyerBalance();
  tb.check(
    'part C one-off channel stays open on-chain with $0.50 reserved and $0 settled after buyer-cap 413',
    chCBeforeRestart.status === 1
      && chCBeforeRestart.deposit === String(SHORT_COST)
      && chCBeforeRestart.settled === '0'
      && balCBeforeRestart.reserved === SHORT_COST,
    { channel: chCBeforeRestart, reserved: String(balCBeforeRestart.reserved) },
  );

  // Raise buyer.maxVideoDownloadBytes across a buyer restart; one-off channels and job routes survive restart.
  await tb.stopBuyer();
  await tb.setBuyerConfig({ maxVideoDownloadBytes: BUYER_RAISED_MAX_BYTES });
  await tb.startBuyer();

  const chCAfterRestart = await tb.channelState(chC.channelId);
  const balCAfterRestart = await tb.buyerBalance();
  tb.check(
    'part C one-off channel is still open on-chain after buyer restart with raised maxVideoDownloadBytes',
    chCAfterRestart.status === 1
      && chCAfterRestart.deposit === String(SHORT_COST)
      && chCAfterRestart.settled === '0'
      && balCAfterRestart.reserved === SHORT_COST,
    { channel: chCAfterRestart, reserved: String(balCAfterRestart.reserved) },
  );

  const retrieveC2 = await retrieveVideo(queueIdC);
  const mp4C = inspectMp4Download(retrieveC2, RECOVERABLE_TOO_LARGE_BYTES, 5000);
  tb.check(
    'retrying part C on the same queue_id after raising buyer cap delivered the exact 2 MiB MP4',
    mp4C.ok,
    mp4C.detail,
  );
  tb.metric('recoveredVideoBytes', retrieveC2.bytes);

  const partCDone = await waitForChannelClosed(chC.channelId, {
    expectedChannelSettled: SHORT_COST,
    expectedSignedTotal: TOTAL_EXPECTED_SETTLED,
    label: 'part C channel close at $0.50',
  });
  tb.check(
    'part C closed on-chain at $0.50 and released all reserves',
    partCDone.chain.status === 2
      && partCDone.chain.settled === String(SHORT_COST)
      && partCDone.balance.reserved === 0n,
    { chain: partCDone.chain, reserved: String(partCDone.balance.reserved) },
  );

  await tb.closeAll();
  const settlement = await tb.assertSettlementMatchesSigned();
  tb.metric('settledMicroUsdc', settlement.totalPaidMicroUsdc);
  tb.check(
    'exact on-chain settlement equals $1.15 ($0 + $0.65 + $0.50) with zero leftover reserves',
    BigInt(settlement.totalPaidMicroUsdc) === TOTAL_EXPECTED_SETTLED && BigInt(settlement.reservedMicroUsdc) === 0n,
    { settled: settlement.totalPaidMicroUsdc, expected: String(TOTAL_EXPECTED_SETTLED), reserved: settlement.reservedMicroUsdc },
  );
}
