import { createVideoHelper, errorPreview, isMp4ContentType, mp4BoxType, OPENING_FEE, videoTopology } from '../../lib/video.mjs';

export const meta = {
  description: 'Video failure retirement and mid-stream recovery: upstream FAILED retires jobs with x-antseed-video-job-retired: 1 and closes one-off channels at $0 (<= $1.00) or $0.65 (> $1.00) with zero reserves; a mid-stream cut charges $0 and releases the seller\'s single concurrent download slot (ANTSEED_MAX_VIDEO_DOWNLOADS=1), allowing retry on the same queue_id to deliver and settle once, followed by a free re-download with zero extra settlement.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
  covers: [
    'upstream FAILED video retirement and one-off channel close (apps/cli/src/proxy/video-download.ts, packages/buyer-core/src/buyer-payment-manager.ts, packages/node/src/payments/seller-payment-manager.ts)',
    'mid-stream video interruption charges $0, releases seller download slot, retries cleanly and allows free re-download (packages/provider-core/src/video-download.ts, plugins/provider-venice-video/src/index.ts)',
  ],
};

const VIDEO_BYTES = 2 * 1024 * 1024;       // 2 MiB
const CUT_AFTER_BYTES = 256 * 1024;        // 256 KiB mid-stream cut
const SHORT_COST = 500_000n;               // 5s x $0.10 = $0.50 (<= $1.00)
const TOTAL_EXPECTED_SETTLED = OPENING_FEE + SHORT_COST; // 1_150_000n ($1.15)

// Single concurrent download slot: proves a mid-stream cut frees the slot instead of causing 429 video_download_busy on retry.
export const topology = videoTopology({
  sellerEnv: { ANTSEED_MAX_VIDEO_DOWNLOADS: '1' },
});

export async function run(tb) {
  const [seller] = tb.sellers;
  const {
    deposit,
    signed,
    createVideo,
    retrieveVideo,
    waitForNewOneOffChannel,
    waitForChannelClosed,
    checkFreshStart,
  } = createVideoHelper(tb, seller);

  await checkFreshStart();

  // Part A: Upstream FAILED (<= $1.00, $0.50) after 1 processing poll.
  await tb.setMockVideo(seller.id, {
    status: 'FAILED',
    pollsBeforeComplete: 1,
    bytes: VIDEO_BYTES,
    deliveryMode: 'direct',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const createA = await createVideo('5s', 'failing short job');
  const queueIdA = createA.json?.queue_id;
  tb.check(
    'part A create ($0.50, 5s) returned 200 with queue_id',
    createA.status === 200 && typeof queueIdA === 'string' && queueIdA.length > 0,
    { status: createA.status, body: errorPreview(createA) },
  );
  const chA = await waitForNewOneOffChannel('part A one-off channel');

  const pollA1 = await retrieveVideo(queueIdA);
  tb.check(
    'part A poll #1 returned 200 processing without retiring the job',
    pollA1.status === 200 && pollA1.json?.status === 'processing' && pollA1.headers?.['x-antseed-video-job-retired'] === undefined,
    { status: pollA1.status, retiredHeader: pollA1.headers?.['x-antseed-video-job-retired'] ?? null, body: errorPreview(pollA1) },
  );

  const pollA2 = await retrieveVideo(queueIdA);
  tb.check(
    'part A poll #2 returned 200 failed (upstream_status FAILED) with x-antseed-video-job-retired: 1',
    pollA2.status === 200
      && pollA2.json?.status === 'failed'
      && pollA2.json?.upstream_status === 'FAILED'
      && pollA2.headers?.['x-antseed-video-job-retired'] === '1',
    { status: pollA2.status, retiredHeader: pollA2.headers?.['x-antseed-video-job-retired'] ?? null, body: errorPreview(pollA2) },
  );

  const upstreamBeforeAfterA = (await tb.mockRequests(seller.id)).length;
  const pollA3 = await retrieveVideo(queueIdA);
  const upstreamAfterA = (await tb.mockRequests(seller.id)).length;
  tb.check(
    'subsequent retrieve on retired part A job answers 404 video_route_not_found with x-antseed-video-job-retired: 1 and hits no upstream',
    pollA3.status === 404
      && pollA3.json?.error?.code === 'video_route_not_found'
      && pollA3.headers?.['x-antseed-video-job-retired'] === '1'
      && upstreamAfterA === upstreamBeforeAfterA,
    {
      status: pollA3.status,
      retiredHeader: pollA3.headers?.['x-antseed-video-job-retired'] ?? null,
      body: errorPreview(pollA3),
      upstreamBefore: upstreamBeforeAfterA,
      upstreamAfter: upstreamAfterA,
    },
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

  // Part B: Upstream FAILED (> $1.00, $2.00) -> settles $0.65 opening fee and releases remaining $1.35.
  await tb.setMockVideo(seller.id, {
    status: 'FAILED',
    pollsBeforeComplete: 0,
    bytes: VIDEO_BYTES,
    deliveryMode: 'direct',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const createB = await createVideo('20s', 'failing long job');
  const queueIdB = createB.json?.queue_id;
  tb.check(
    'part B create ($2.00, 20s) returned 200 with queue_id',
    createB.status === 200 && typeof queueIdB === 'string' && queueIdB.length > 0,
    { status: createB.status, body: errorPreview(createB) },
  );
  const chB = await waitForNewOneOffChannel('part B one-off channel');

  const pollB = await retrieveVideo(queueIdB);
  tb.check(
    'part B retrieve returned 200 failed (upstream_status FAILED) with x-antseed-video-job-retired: 1',
    pollB.status === 200
      && pollB.json?.status === 'failed'
      && pollB.json?.upstream_status === 'FAILED'
      && pollB.headers?.['x-antseed-video-job-retired'] === '1',
    { status: pollB.status, retiredHeader: pollB.headers?.['x-antseed-video-job-retired'] ?? null, body: errorPreview(pollB) },
  );

  const partBDone = await waitForChannelClosed(chB.channelId, {
    expectedChannelSettled: OPENING_FEE,
    expectedSignedTotal: OPENING_FEE,
    label: 'part B channel close at $0.65 opening fee',
  });
  tb.check(
    'part B closed on-chain at $0.65 opening fee and released the remaining $1.35 reserve',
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

  // Part C: Mid-stream cut ($0 charged, single download slot freed) -> retry delivers & settles once -> free re-download.
  await tb.setMockVideo(seller.id, {
    status: 'COMPLETED',
    bytes: VIDEO_BYTES,
    pollsBeforeComplete: 0,
    deliveryMode: 'direct',
    omitContentLength: false,
    cutAfterBytes: CUT_AFTER_BYTES,
  });
  const createC = await createVideo('5s', 'mid-stream cut then retry');
  const queueIdC = createC.json?.queue_id;
  tb.check(
    'part C create ($0.50, 5s) returned 200 with queue_id',
    createC.status === 200 && typeof queueIdC === 'string' && queueIdC.length > 0,
    { status: createC.status, body: errorPreview(createC) },
  );
  const chC = await waitForNewOneOffChannel('part C one-off channel');

  const cut = await retrieveVideo(queueIdC);
  tb.check(
    'part C retrieve #1 streamed 200 headers then was cut mid-stream with partial bytes received',
    cut.status === 200 && cut.interrupted === true && cut.bytes > 0 && cut.bytes < VIDEO_BYTES,
    {
      status: cut.status,
      interrupted: cut.interrupted,
      bytes: cut.bytes,
      expectedFullBytes: VIDEO_BYTES,
      error: cut.error ?? null,
    },
  );
  tb.metric('interruptedVideoBytes', cut.bytes);

  const chCAfterCut = await tb.channelState(chC.channelId);
  const balAfterCut = await tb.buyerBalance();
  const signedAfterCut = await signed();
  tb.check(
    'mid-stream cut charged $0 and left part C channel open with $0.50 reserved',
    chCAfterCut.status === 1
      && chCAfterCut.settled === '0'
      && balAfterCut.reserved === SHORT_COST
      && signedAfterCut === OPENING_FEE,
    {
      channel: chCAfterCut,
      reserved: String(balAfterCut.reserved),
      signedTotal: String(signedAfterCut),
      expectedSignedTotal: String(OPENING_FEE),
    },
  );

  await tb.setMockVideo(seller.id, { cutAfterBytes: null });

  const retryC = await retrieveVideo(queueIdC);
  const boxRetry = mp4BoxType(retryC.head);
  tb.check(
    'part C retrieve #2 on the same queue_id succeeded (not 429 video_download_busy) with the full 2 MiB MP4',
    retryC.status === 200
      && retryC.interrupted === false
      && isMp4ContentType(retryC.headers)
      && retryC.bytes === VIDEO_BYTES
      && boxRetry === 'ftyp',
    {
      status: retryC.status,
      interrupted: retryC.interrupted,
      contentType: retryC.headers?.['content-type'] ?? null,
      bytes: retryC.bytes,
      expectedBytes: VIDEO_BYTES,
      boxType: boxRetry,
      body: retryC.status === 200 ? undefined : errorPreview(retryC),
      error: retryC.error ?? null,
    },
  );

  const partCDone = await waitForChannelClosed(chC.channelId, {
    expectedChannelSettled: SHORT_COST,
    expectedSignedTotal: TOTAL_EXPECTED_SETTLED,
    label: 'part C channel close at $0.50',
  });
  tb.check(
    'part C settled $0.50 on-chain and released all reserve after successful retry',
    partCDone.chain.status === 2
      && partCDone.chain.settled === String(SHORT_COST)
      && partCDone.balance.reserved === 0n,
    { chain: partCDone.chain, reserved: String(partCDone.balance.reserved) },
  );

  // Bonus: Retrieve #3 on the same queue_id is a free re-download with zero extra settlement.
  const settledEventsBeforeRedownload = (await tb.settledEvents(seller.id)).length;
  const signedBeforeRedownload = await signed();
  const channelsBeforeRedownload = (await tb.oneOffChannels(seller.id)).length;
  const redownload = await retrieveVideo(queueIdC);
  const boxRedownload = mp4BoxType(redownload.head);
  const settledEventsAfterRedownload = (await tb.settledEvents(seller.id)).length;
  const signedAfterRedownload = await signed();
  const channelsAfterRedownload = (await tb.oneOffChannels(seller.id)).length;
  const balAfterRedownload = await tb.buyerBalance();
  tb.check(
    'part C retrieve #3 on the same queue_id served a free 2 MiB re-download with zero additional settlement',
    redownload.status === 200
      && redownload.interrupted === false
      && isMp4ContentType(redownload.headers)
      && redownload.bytes === VIDEO_BYTES
      && boxRedownload === 'ftyp'
      && settledEventsAfterRedownload === settledEventsBeforeRedownload
      && signedAfterRedownload === signedBeforeRedownload
      && channelsAfterRedownload === channelsBeforeRedownload
      && balAfterRedownload.reserved === 0n,
    {
      status: redownload.status,
      interrupted: redownload.interrupted,
      bytes: redownload.bytes,
      boxType: boxRedownload,
      settledEventsBefore: settledEventsBeforeRedownload,
      settledEventsAfter: settledEventsAfterRedownload,
      signedBefore: String(signedBeforeRedownload),
      signedAfter: String(signedAfterRedownload),
      channelsBefore: channelsBeforeRedownload,
      channelsAfter: channelsAfterRedownload,
      reserved: String(balAfterRedownload.reserved),
      error: redownload.error ?? null,
    },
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
