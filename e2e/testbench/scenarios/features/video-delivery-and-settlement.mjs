import { createVideoHelper, errorPreview, isMp4ContentType, mp4BoxType, OPENING_FEE, videoTopology } from '../../lib/video.mjs';

export const meta = {
  description: 'Native Venice video delivery and on-chain settlement: a <= $1.00 66 MiB MP4 (past the 64 MiB legacy cap) streams directly with valid ftyp/mvhd and settles once; a > $1.00 ($2.00) download_url job strips download_url on create, mines the $0.65 opening-fee topUp(), streams from the upstream download_url, settles the remaining $1.35 delta on close, and matches signed totals with zero leftover reserves.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
  covers: [
    'Venice video direct and download_url streaming (plugins/provider-venice-video/src/index.ts, packages/provider-core/src/video-download.ts)',
    'buyer streaming download window and 512 MiB default cap (apps/cli/src/proxy/video-download.ts, packages/protocol/src/http.ts)',
    'one-off video channel reserve, topUp opening fee, delivery settlement and close (packages/buyer-core/src/buyer-payment-manager.ts, packages/node/src/payments/seller-payment-manager.ts)',
  ],
};

// Past the 64 MiB legacy download cap: proves the raised default cap and sliding download window.
const DIRECT_BYTES = 66 * 1024 * 1024;
const DOWNLOAD_URL_BYTES = 2 * 1024 * 1024;
const JOB1_COST = 500_000n;       // 5s x $0.10 = $0.50 (<= $1.00)
const JOB2_COST = 2_000_000n;     // 20s x $0.10 = $2.00 (> $1.00)
const JOB2_REMAINDER = JOB2_COST - OPENING_FEE; // 1_350_000n ($1.35)
const TOTAL_COST = JOB1_COST + JOB2_COST;

export const topology = videoTopology();

export async function run(tb) {
  const [seller] = tb.sellers;
  const {
    deposit,
    createVideo,
    retrieveVideo,
    waitForNewOneOffChannel,
    waitForChannelClosed,
    checkFreshStart,
  } = createVideoHelper(tb, seller);

  await checkFreshStart();

  // Job 1: <= $1.00 ($0.50), 66 MiB valid MP4 streamed directly after 1 processing poll.
  await tb.setMockVideo(seller.id, {
    bytes: DIRECT_BYTES,
    pollsBeforeComplete: 1,
    deliveryMode: 'direct',
    status: 'COMPLETED',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const create1 = await createVideo('5s', 'a red fox running through snow');
  const queueId1 = create1.json?.queue_id;
  tb.check(
    'job 1 create ($0.50, 5s) returned 200 with queue_id and no download_url',
    create1.status === 200 && typeof queueId1 === 'string' && queueId1.length > 0 && create1.json?.download_url === undefined,
    { status: create1.status, body: errorPreview(create1) },
  );
  const ch1 = await waitForNewOneOffChannel('job 1 one-off channel');

  const poll1 = await retrieveVideo(queueId1);
  tb.check(
    'job 1 poll #1 returned 200 processing while generating',
    poll1.status === 200 && poll1.json?.status === 'processing',
    { status: poll1.status, body: errorPreview(poll1) },
  );
  const ch1Active = await tb.channelState(ch1.channelId);
  const bal1Active = await tb.buyerBalance();
  tb.check(
    'job 1 one-off channel is active on-chain with $0.50 reserved and $0 settled before delivery',
    ch1Active.status === 1 && ch1Active.deposit === String(JOB1_COST) && ch1Active.settled === '0' && bal1Active.reserved === JOB1_COST,
    { channel: ch1Active, reserved: String(bal1Active.reserved) },
  );

  const download1Start = Date.now();
  const download1 = await retrieveVideo(queueId1, 180_000);
  const download1Ms = Date.now() - download1Start;
  const box1 = mp4BoxType(download1.head);
  tb.check(
    'job 1 poll #2 streamed the full 66 MiB valid MP4 directly (past the 64 MiB legacy cap)',
    download1.status === 200
      && download1.interrupted === false
      && isMp4ContentType(download1.headers)
      && download1.bytes === DIRECT_BYTES
      && box1 === 'ftyp',
    {
      status: download1.status,
      interrupted: download1.interrupted,
      contentType: download1.headers?.['content-type'] ?? null,
      bytes: download1.bytes,
      expectedBytes: DIRECT_BYTES,
      boxType: box1,
      error: download1.error ?? null,
    },
  );
  tb.metric('directVideoBytes', download1.bytes);
  tb.metric('directVideoDownloadMs', download1Ms);

  const job1Done = await waitForChannelClosed(ch1.channelId, {
    expectedChannelSettled: JOB1_COST,
    expectedSignedTotal: JOB1_COST,
    requireLocalSettled: true,
    label: 'job 1 one-off channel settlement and reserve release',
  });
  tb.check(
    'job 1 settled $0.50 on-chain, released all reserve, and marked the buyer one-off channel settled',
    job1Done.chain.status === 2
      && job1Done.chain.settled === String(JOB1_COST)
      && job1Done.balance.reserved === 0n
      && job1Done.balance.available === deposit - JOB1_COST
      && job1Done.local.status === 'settled'
      && job1Done.local.cumulativeSigned === String(JOB1_COST),
    {
      chain: job1Done.chain,
      available: String(job1Done.balance.available),
      reserved: String(job1Done.balance.reserved),
      localStatus: job1Done.local.status,
      cumulativeSigned: job1Done.local.cumulativeSigned,
    },
  );

  // Job 2: > $1.00 ($2.00), 2 MiB MP4 via upstream download_url with $0.65 opening-fee topUp().
  await tb.setMockVideo(seller.id, {
    bytes: DOWNLOAD_URL_BYTES,
    pollsBeforeComplete: 1,
    deliveryMode: 'download_url',
    status: 'COMPLETED',
    omitContentLength: false,
    cutAfterBytes: null,
  });
  const create2 = await createVideo('20s', 'aerial coastline at golden hour');
  const queueId2 = create2.json?.queue_id;
  tb.check(
    'job 2 create ($2.00, 20s) returned 200 with queue_id and stripped upstream download_url',
    create2.status === 200 && typeof queueId2 === 'string' && queueId2.length > 0 && create2.json?.download_url === undefined,
    { status: create2.status, body: errorPreview(create2) },
  );
  const ch2 = await waitForNewOneOffChannel('job 2 one-off channel');

  const toppedUp = await tb.waitFor(async () => {
    const [chain, balance] = await Promise.all([tb.channelState(ch2.channelId), tb.buyerBalance()]);
    return chain.status === 1
      && chain.deposit === String(JOB2_COST)
      && chain.settled === String(OPENING_FEE)
      && balance.reserved === JOB2_REMAINDER
      ? { chain, balance }
      : null;
  }, 'job 2 async opening-fee topUp() to mine', { timeoutMs: 60_000, intervalMs: 250 });
  tb.check(
    'job 2 mined topUp() to $2.00 deposit with $0.65 opening fee settled and $1.35 remaining reserved',
    toppedUp.chain.status === 1
      && toppedUp.chain.deposit === String(JOB2_COST)
      && toppedUp.chain.settled === String(OPENING_FEE)
      && toppedUp.balance.reserved === JOB2_REMAINDER,
    { chain: toppedUp.chain, reserved: String(toppedUp.balance.reserved) },
  );

  const poll2a = await retrieveVideo(queueId2);
  tb.check(
    'job 2 poll #1 returned 200 processing',
    poll2a.status === 200 && poll2a.json?.status === 'processing',
    { status: poll2a.status, body: errorPreview(poll2a) },
  );

  const download2 = await retrieveVideo(queueId2);
  const box2 = mp4BoxType(download2.head);
  const upstreamAfterJob2 = await tb.mockRequests(seller.id);
  const fetchedDownloadUrl = upstreamAfterJob2.some((entry) => entry.method === 'GET' && entry.path === `/mock-video/${queueId2}`);
  tb.check(
    'job 2 poll #2 streamed the exact 2 MiB MP4 fetched from the upstream download_url',
    download2.status === 200
      && download2.interrupted === false
      && isMp4ContentType(download2.headers)
      && download2.bytes === DOWNLOAD_URL_BYTES
      && box2 === 'ftyp'
      && fetchedDownloadUrl,
    {
      status: download2.status,
      interrupted: download2.interrupted,
      contentType: download2.headers?.['content-type'] ?? null,
      bytes: download2.bytes,
      expectedBytes: DOWNLOAD_URL_BYTES,
      boxType: box2,
      fetchedDownloadUrl,
      error: download2.error ?? null,
    },
  );
  tb.metric('downloadUrlVideoBytes', download2.bytes);

  const job2Done = await waitForChannelClosed(ch2.channelId, {
    expectedChannelSettled: JOB2_COST,
    expectedSignedTotal: TOTAL_COST,
    requireLocalSettled: true,
    label: 'job 2 one-off channel settlement and reserve release',
  });
  const ch2Events = (await tb.settledEvents(seller.id)).filter(
    (entry) => String(entry.args.channelId).toLowerCase() === ch2.channelId.toLowerCase(),
  );
  const ch2Deltas = ch2Events.map((entry) => entry.args.delta);
  tb.check(
    'job 2 closed on-chain at $2.00 with two ChannelSettled deltas ($0.65 opening fee + $1.35 delivery) and zero reserve',
    job2Done.chain.status === 2
      && job2Done.chain.settled === String(JOB2_COST)
      && job2Done.balance.reserved === 0n
      && ch2Deltas.length === 2
      && ch2Deltas[0] === OPENING_FEE
      && ch2Deltas[1] === JOB2_REMAINDER,
    {
      chain: job2Done.chain,
      reserved: String(job2Done.balance.reserved),
      deltas: ch2Deltas.map(String),
      expectedDeltas: [String(OPENING_FEE), String(JOB2_REMAINDER)],
    },
  );

  await tb.closeAll();
  const settlement = await tb.assertSettlementMatchesSigned();
  tb.metric('settledMicroUsdc', settlement.totalPaidMicroUsdc);
  tb.check(
    'exact on-chain settlement equals $2.50 across both video jobs with zero leftover reserves',
    BigInt(settlement.totalPaidMicroUsdc) === TOTAL_COST && BigInt(settlement.reservedMicroUsdc) === 0n,
    { settled: settlement.totalPaidMicroUsdc, expected: String(TOTAL_COST), reserved: settlement.reservedMicroUsdc },
  );
}
