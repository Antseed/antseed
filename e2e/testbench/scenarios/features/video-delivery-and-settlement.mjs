import { createVideoHelper, errorPreview, inspectMp4Download, OPENING_FEE, videoTopology } from '../../lib/video.mjs';

export const meta = {
  description: 'Native Venice video delivery and on-chain settlement: a <= $1.00 66 MiB MP4 (past the 64 MiB legacy cap) streams directly with valid ftyp/mvhd and exact payload digest and settles once; a > $1.00 ($2.00) download_url job strips download_url on create, mines the $0.65 opening-fee topUp(), streams 2 MiB from the upstream download_url, settles the remaining $1.35 delta on close, and matches signed totals with zero leftover reserves.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
  covers: [
    'Venice video direct and download_url streaming (plugins/provider-venice-video/src/index.ts, packages/provider-core/src/video-download.ts)',
    'buyer 512 MiB default video download cap and negotiated max-bytes header (apps/cli/src/proxy/video-download.ts, packages/protocol/src/http.ts)',
    'one-off video channel reserve, topUp opening fee, delivery settlement and close (packages/buyer-core/src/buyer-payment-manager.ts, packages/node/src/payments/seller-payment-manager.ts)',
  ],
};

// Past the 64 MiB legacy download cap: proves the raised default size cap end-to-end
// (sliding-window pipelining is verified separately in packages/node/tests/proxy-mux-download.test.ts).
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
    createQueuedVideo,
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
  const queueId1 = await createQueuedVideo(
    '5s',
    'a red fox running through snow',
    'job 1 create ($0.50, 5s) returned 200 with queue_id and no download_url',
    { expectNoDownloadUrl: true },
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
  const mp4Direct = inspectMp4Download(download1, DIRECT_BYTES, 5000);
  tb.check(
    'job 1 poll #2 streamed the full 66 MiB valid MP4 directly (past the 64 MiB legacy cap)',
    mp4Direct.ok,
    mp4Direct.detail,
  );
  tb.metric('directVideoBytes', download1.bytes);
  tb.metric('directVideoDownloadMs', download1Ms);

  const job1Done = await waitForChannelClosed(ch1.channelId, {
    expectedChannelSettled: JOB1_COST,
    expectedSignedTotal: JOB1_COST,
    requireLocalSettled: true,
    label: 'job 1 one-off channel settlement and reserve release',
  });
  const ch1Events = await tb.channelEvents(ch1.channelId);
  const ch1SettledOnClose = ch1Events.settled.length === 1
    && ch1Events.settled[0].args.delta === JOB1_COST
    && ch1Events.topUps.length === 0
    && ch1Events.closed.length === 1
    && ch1Events.settled[0].transactionHash === ch1Events.closed[0].transactionHash;
  tb.check(
    'job 1 settled $0.50 on-chain in close(), released all reserve, and marked the buyer one-off channel settled',
    job1Done.chain.status === 2
      && job1Done.chain.settled === String(JOB1_COST)
      && job1Done.balance.reserved === 0n
      && job1Done.balance.available === deposit - JOB1_COST
      && job1Done.local.status === 'settled'
      && job1Done.local.cumulativeSigned === String(JOB1_COST)
      && ch1SettledOnClose,
    {
      chain: job1Done.chain,
      available: String(job1Done.balance.available),
      reserved: String(job1Done.balance.reserved),
      localStatus: job1Done.local.status,
      cumulativeSigned: job1Done.local.cumulativeSigned,
      settledTxHashes: ch1Events.settled.map((entry) => entry.transactionHash),
      topUpTxHashes: ch1Events.topUps.map((entry) => entry.transactionHash),
      closedTxHashes: ch1Events.closed.map((entry) => entry.transactionHash),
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
  const queueId2 = await createQueuedVideo(
    '20s',
    'aerial coastline at golden hour',
    'job 2 create ($2.00, 20s) returned 200 with queue_id and stripped upstream download_url',
    { expectNoDownloadUrl: true },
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
  const mp4Url = inspectMp4Download(download2, DOWNLOAD_URL_BYTES, 20_000);
  const upstreamAfterJob2 = await tb.mockRequests(seller.id);
  const fetchedDownloadUrl = upstreamAfterJob2.some((entry) => entry.method === 'GET' && entry.path === `/mock-video/${queueId2}`);
  tb.check(
    'job 2 poll #2 streamed the exact 2 MiB MP4 fetched from the upstream download_url',
    mp4Url.ok && fetchedDownloadUrl,
    { ...mp4Url.detail, fetchedDownloadUrl },
  );
  tb.metric('downloadUrlVideoBytes', download2.bytes);

  const job2Done = await waitForChannelClosed(ch2.channelId, {
    expectedChannelSettled: JOB2_COST,
    expectedSignedTotal: TOTAL_COST,
    requireLocalSettled: true,
    label: 'job 2 one-off channel settlement and reserve release',
  });
  const ch2Events = await tb.channelEvents(ch2.channelId);
  const ch2Deltas = ch2Events.settled.map((entry) => entry.args.delta);
  const topUpTxMatch = ch2Events.topUps.length === 1
    && ch2Events.settled.length === 2
    && ch2Events.settled[0].transactionHash === ch2Events.topUps[0].transactionHash;
  const closeTxMatch = ch2Events.closed.length === 1
    && ch2Events.settled.length === 2
    && ch2Events.settled[1].transactionHash === ch2Events.closed[0].transactionHash;
  tb.check(
    'job 2 closed on-chain at $2.00 with $0.65 settled in topUp() and $1.35 delivery settled in close() and zero reserve',
    job2Done.chain.status === 2
      && job2Done.chain.settled === String(JOB2_COST)
      && job2Done.balance.reserved === 0n
      && ch2Deltas.length === 2
      && ch2Deltas[0] === OPENING_FEE
      && ch2Deltas[1] === JOB2_REMAINDER
      && topUpTxMatch
      && closeTxMatch,
    {
      chain: job2Done.chain,
      reserved: String(job2Done.balance.reserved),
      deltas: ch2Deltas.map(String),
      expectedDeltas: [String(OPENING_FEE), String(JOB2_REMAINDER)],
      settledTxHashes: ch2Events.settled.map((entry) => entry.transactionHash),
      topUpTxHashes: ch2Events.topUps.map((entry) => entry.transactionHash),
      closedTxHashes: ch2Events.closed.map((entry) => entry.transactionHash),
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
