import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel, type StoredReceipt } from '../src/payments/channel-store.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'channel-store-test-'));
}

function makeChannel(overrides: Partial<StoredChannel> = {}): StoredChannel {
  const now = Date.now();
  return {
    sessionId: '0x' + 'aa'.repeat(32),
    peerId: 'peer-abc123',
    role: CHANNEL_ROLE.BUYER,
    sellerEvmAddr: '0x' + 'bb'.repeat(20),
    buyerEvmAddr: '0x' + 'cc'.repeat(20),
    nonce: 1,
    authMax: '1000000',
    deadline: Math.floor(now / 1000) + 3600,
    previousSessionId: '0x' + '00'.repeat(32),
    previousConsumption: '0',
    tokensDelivered: '0',
    requestCount: 0,
    reservedAt: now,
    settledAt: null,
    settledAmount: null,
    status: CHANNEL_STATUS.ACTIVE,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('ChannelStore', () => {
  let tempDir: string;
  let store: ChannelStore;

  beforeEach(() => {
    tempDir = makeTempDir();
    store = new ChannelStore(tempDir);
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('test_createAndRead: insert channel, read back all fields', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);

    const loaded = store.getChannel(channel.sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.sessionId).toBe(channel.sessionId);
    expect(loaded!.peerId).toBe(channel.peerId);
    expect(loaded!.role).toBe(channel.role);
    expect(loaded!.sellerEvmAddr).toBe(channel.sellerEvmAddr);
    expect(loaded!.buyerEvmAddr).toBe(channel.buyerEvmAddr);
    expect(loaded!.nonce).toBe(channel.nonce);
    expect(loaded!.authMax).toBe(channel.authMax);
    expect(loaded!.deadline).toBe(channel.deadline);
    expect(loaded!.previousSessionId).toBe(channel.previousSessionId);
    expect(loaded!.previousConsumption).toBe(channel.previousConsumption);
    expect(loaded!.tokensDelivered).toBe(channel.tokensDelivered);
    expect(loaded!.requestCount).toBe(channel.requestCount);
    expect(loaded!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(loaded!.settledAt).toBeNull();
    expect(loaded!.settledAmount).toBeNull();
  });

  it('finds a channel by its id in any hex case, and by its exact spelling when both are stored', () => {
    const lower = '0x' + 'ab'.repeat(32);
    const upper = '0x' + 'AB'.repeat(32);
    store.upsertChannel(makeChannel({ sessionId: upper, peerId: 'peer-upper' }));

    expect(store.getChannelIgnoringCase(lower)?.sessionId).toBe(upper);
    expect(store.getChannelIgnoringCase('0x' + 'cd'.repeat(32))).toBeNull();

    store.upsertChannel(makeChannel({ sessionId: lower, peerId: 'peer-lower', nonce: 2 }));
    expect(store.getChannelIgnoringCase(lower)?.sessionId).toBe(lower);
    expect(store.getChannelIgnoringCase(upper)?.sessionId).toBe(upper);
  });

  it('never writes a channel over the row of one on another deployment, also from another process', () => {
    const theirs = makeChannel({ role: CHANNEL_ROLE.BUYER, channelsAddress: '0x' + 'c1'.repeat(20), channelsChainId: 8453 });
    const other = new ChannelStore(tempDir);
    try {
      other.commitAuthorization(theirs, []);
      const before = store.getChannel(theirs.sessionId);
      for (const deployment of [
        { channelsAddress: '0x' + 'c2'.repeat(20) },
        { channelsChainId: 84532 },
        { channelsAddress: undefined, channelsChainId: undefined },
      ]) {
        const ours = { ...theirs, ...deployment, authMax: '999' };
        expect(() => store.upsertChannel(ours)).toThrow(/another Channels contract or chain/);
        expect(() => store.commitAuthorization(ours, [])).toThrow(/another Channels contract or chain/);
        expect(store.getChannel(theirs.sessionId)).toEqual(before);
      }
      // The same one in another case, and a row that records none, are written.
      store.upsertChannel({ ...theirs, channelsAddress: '0x' + 'C1'.repeat(20), authMax: '999' });
      expect(store.getChannel(theirs.sessionId)?.authMax).toBe('999');
    } finally {
      other.close();
    }
  });

  it('takes a buyer channel in another hex case as the same one when it is on another deployment', () => {
    const theirs = makeChannel({ sessionId: '0x' + 'aB'.repeat(32), role: CHANNEL_ROLE.BUYER, channelsAddress: '0x' + 'c1'.repeat(20), channelsChainId: 8453 });
    const ours = { ...theirs, sessionId: theirs.sessionId.toLowerCase(), channelsChainId: 84532 };
    const other = new ChannelStore(tempDir);
    try {
      other.upsertChannel(theirs);
      expect(() => store.upsertChannel(ours)).toThrow(/another Channels contract or chain/);
      expect(() => store.commitAuthorization(ours, [])).toThrow(/another Channels contract or chain/);
      expect(store.getBuyerPaymentChannels(theirs.buyerEvmAddr).map((row) => row.sessionId)).toEqual([theirs.sessionId]);
      // Not one that is on the same deployment, or records none.
      store.upsertChannel({ ...ours, channelsChainId: 8453 });
      expect(store.getBuyerPaymentChannels(theirs.buyerEvmAddr)).toHaveLength(2);
    } finally {
      other.close();
    }
  });

  it('test_updateStatus: update to settled, verify', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);

    store.updateChannelStatus(channel.sessionId, CHANNEL_STATUS.SETTLED, '500000');

    const loaded = store.getChannel(channel.sessionId);
    expect(loaded!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(loaded!.settledAmount).toBe('500000');
    expect(loaded!.settledAt).toBeTypeOf('number');
  });

  it('durably preserves reserve recovery state', () => {
    const recovery = {
      reserveSalt: 'reserve-salt', initialReserveAmount: '1000000', reserveMaxAmount: '5000000',
      latestReserveAuthSig: 'reserve-signature', latestReserveDeadline: 1900000000,
      reserveAuthPending: true, confirmedReserveAmount: '1000000',
    };
    const channel = makeChannel({ ...recovery, authMax: '850000' });
    store.upsertChannel(channel);
    store.close();
    store = new ChannelStore(tempDir);
    expect(store.getChannel(channel.sessionId)).toMatchObject(recovery);
    store.upsertChannel({ ...store.getChannel(channel.sessionId)!, confirmedReserveAmount: '5000000', reserveAuthPending: false });
    store.close();
    store = new ChannelStore(tempDir);
    expect(store.getChannel(channel.sessionId)).toMatchObject({ confirmedReserveAmount: '5000000', reserveAuthPending: false });
  });

  it('stores a seller top-up\'s new deadline with its new ceiling', () => {
    const opened = makeChannel({ role: CHANNEL_ROLE.SELLER, previousConsumption: '1000000' });
    store.upsertChannel(opened);

    // As the seller records a top-up that landed: a write of the same row with its new ceiling and deadline.
    const newDeadline = opened.deadline + 3600;
    store.upsertChannel({ ...opened, previousConsumption: '2000000', deadline: newDeadline, updatedAt: Date.now() });

    expect(store.getChannel(opened.sessionId)).toMatchObject({ previousConsumption: '2000000', deadline: newDeadline });
  });

  it('stores a buyer top-up\'s deadline, matching the latest reserve deadline', () => {
    const opened = makeChannel({ latestReserveDeadline: null });
    store.upsertChannel(opened);

    // As the buyer commits a top-up ReserveAuth: deadline and latestReserveDeadline both take its deadline.
    const newDeadline = opened.deadline + 3600;
    store.commitAuthorization({
      ...opened,
      deadline: newDeadline,
      reserveMaxAmount: '2000000',
      latestReserveAuthSig: '0x' + '11'.repeat(65),
      latestReserveDeadline: newDeadline,
      reserveAuthPending: true,
      updatedAt: Date.now(),
    });

    expect(store.getChannel(opened.sessionId)).toMatchObject({ deadline: newDeadline, latestReserveDeadline: newDeadline });
  });

  it('upgrades a version-five database without changing existing channels', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);
    store.close();
    const legacyDatabase = new Database(join(tempDir, 'sessions.db'));
    legacyDatabase.exec('ALTER TABLE payment_channels DROP COLUMN payment_recovery; DELETE FROM schema_version WHERE version = 6');
    legacyDatabase.close();
    store = new ChannelStore(tempDir);
    expect(store.getChannel(channel.sessionId)).toMatchObject(channel);
    expect(store.getChannel(channel.sessionId)?.confirmedReserveAmount).toBeUndefined();
    store.upsertChannel({ ...store.getChannel(channel.sessionId)!, confirmedReserveAmount: '850000' });
    expect(store.getChannel(channel.sessionId)?.confirmedReserveAmount).toBe('850000');
  });

  it('test_updateTokensDelivered: increment tokens, verify', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);

    store.updateTokensDelivered(channel.sessionId, '250000', 3);

    const loaded = store.getChannel(channel.sessionId);
    expect(loaded!.tokensDelivered).toBe('250000');
    expect(loaded!.requestCount).toBe(3);
  });

  it('atomically commits an authorization with its service totals', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);

    store.commitAuthorization({
      ...channel,
      authMax: '250000',
      tokensDelivered: '12',
      previousConsumption: '8',
      requestCount: 1,
    }, [{
      serviceId: '0x' + '11'.repeat(32),
      cumulativeAmount: 250000n,
      cumulativeInputTokens: 12n,
      cumulativeCachedInputTokens: 2n,
      cumulativeOutputTokens: 8n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 0n,
    }]);

    expect(store.getChannel(channel.sessionId)).toMatchObject({
      authMax: '250000',
      tokensDelivered: '12',
      previousConsumption: '8',
      requestCount: 1,
    });
    expect(store.getServiceTotals(channel.sessionId)).toEqual([
      expect.objectContaining({
        cumulativeAmount: '250000',
        cumulativeInputTokens: '12',
        cumulativeOutputTokens: '8',
      }),
    ]);
  });

  it('rolls back the channel snapshot when service-total persistence fails', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);
    store.replaceServiceTotals(channel.sessionId, [{
      serviceId: '0x' + '22'.repeat(32),
      cumulativeAmount: '10',
      cumulativeInputTokens: '1',
      cumulativeCachedInputTokens: '0',
      cumulativeOutputTokens: '1',
      cumulativeRequestCount: '1',
      cumulativeOutputImages: '0',
    }]);

    expect(() => store.commitAuthorization({ ...channel, authMax: '999' }, [{
      serviceId: null as unknown as string,
      cumulativeAmount: 999n,
      cumulativeInputTokens: 9n,
      cumulativeCachedInputTokens: 0n,
      cumulativeOutputTokens: 9n,
      cumulativeRequestCount: 1n,
      cumulativeOutputImages: 0n,
    }])).toThrow();

    expect(store.getChannel(channel.sessionId)?.authMax).toBe(channel.authMax);
    expect(store.getServiceTotals(channel.sessionId)).toEqual([
      expect.objectContaining({
        serviceId: '0x' + '22'.repeat(32),
        cumulativeAmount: '10',
      }),
    ]);
  });

  it('test_getActiveByPeer: returns correct active channel', () => {
    const s1 = makeChannel({ sessionId: '0x' + '01'.repeat(32), status: CHANNEL_STATUS.SETTLED, createdAt: Date.now() - 1000 });
    const s2 = makeChannel({ sessionId: '0x' + '02'.repeat(32), status: CHANNEL_STATUS.ACTIVE, createdAt: Date.now() });
    store.upsertChannel(s1);
    store.upsertChannel(s2);

    const active = store.getActiveChannelByPeer('peer-abc123', CHANNEL_ROLE.BUYER);
    expect(active).not.toBeNull();
    expect(active!.sessionId).toBe(s2.sessionId);
  });

  it('keeps active paid and free channels separate for the same peer', () => {
    const paid = makeChannel({
      sessionId: '0x' + '10'.repeat(32),
      channelKind: CHANNEL_KIND.PAID,
      createdAt: Date.now() - 1000,
    });
    const free = makeChannel({
      sessionId: '0x' + '20'.repeat(32),
      channelKind: CHANNEL_KIND.FREE,
      authMax: '0',
      createdAt: Date.now(),
    });
    store.upsertChannel(paid);
    store.upsertChannel(free);

    expect(store.getActiveChannelByPeer('peer-abc123', CHANNEL_ROLE.BUYER)!.sessionId).toBe(paid.sessionId);
    expect(store.getActiveChannelByPeer('peer-abc123', CHANNEL_ROLE.BUYER, CHANNEL_KIND.FREE)!.sessionId).toBe(free.sessionId);
    expect(store.listAllChannels()).toHaveLength(1);
    expect(store.listAllChannels(100, CHANNEL_KIND.FREE)).toHaveLength(1);
  });

  it('sums seller totals per status over the whole history, kinds asked for only, without the buyer role', () => {
    const seller = (n: number, extra: Partial<StoredChannel>) => makeChannel({ sessionId: '0x' + n.toString(16).padStart(64, '0'), role: CHANNEL_ROLE.SELLER, ...extra });
    for (let n = 1; n <= 150; n++) store.upsertChannel(seller(n, { status: CHANNEL_STATUS.SETTLED, tokensDelivered: '10', settledAmount: '8' }));
    store.upsertChannel(seller(200, { channelKind: CHANNEL_KIND.ONE_OFF, oneOffRequestId: 'video', tokensDelivered: '5' }));
    store.upsertChannel(seller(201, { channelKind: CHANNEL_KIND.FREE, tokensDelivered: '99' }));
    store.upsertChannel(makeChannel({ sessionId: '0x' + 'ff'.repeat(32), tokensDelivered: '1000', settledAmount: '1000', status: CHANNEL_STATUS.SETTLED }));

    const totals = store.getRoleTotalsByStatus(CHANNEL_ROLE.SELLER, [CHANNEL_KIND.PAID, CHANNEL_KIND.ONE_OFF]);
    expect(totals.sort((a, b) => a.status.localeCompare(b.status))).toEqual([
      { status: CHANNEL_STATUS.ACTIVE, count: 1, tokensDelivered: 5n, settledAmount: 0n },
      { status: CHANNEL_STATUS.SETTLED, count: 150, tokensDelivered: 1500n, settledAmount: 1200n },
    ]);
  });

  it('counts a peer\'s one-off channels that ended unpaid after its last fully paid video', () => {
    const FLOOR = 10_000;
    const id = (n: number) => '0x' + n.toString(16).padStart(64, '0');
    const video = (n: number, endedAt: number, settledAmount: string | null, extra: Partial<StoredChannel> = {}) => makeChannel({
      sessionId: id(n), role: CHANNEL_ROLE.SELLER, channelKind: CHANNEL_KIND.ONE_OFF, oneOffRequestId: `video-${n}`,
      status: CHANNEL_STATUS.SETTLED, reservedAt: endedAt, settledAt: endedAt, settledAmount, ...extra,
    });
    const unpaid = (since = 0) => store.getUnpaidOneOffChannels('peer-abc123', CHANNEL_ROLE.SELLER, since, FLOOR);

    store.upsertChannel(video(1, 100, '0'));
    store.upsertChannel(video(2, 200, '800000', { tokensDelivered: '800000' }));
    expect(unpaid()).toEqual({ count: 0, lastEndedAt: 0 });

    store.upsertChannel(video(3, 300, '0'));
    store.upsertChannel(video(4, 400, '9999'));
    store.upsertChannel(video(5, 500, null, { status: CHANNEL_STATUS.TIMEOUT, settledAt: null }));
    // Delivered but not paid for: it counts, and proves nothing about the buyer.
    store.upsertChannel(video(6, 600, '0', { tokensDelivered: '800000' }));
    // None of these counts: a channel that paid for itself, one still open, and other parties' or kinds'.
    store.upsertChannel(video(7, 700, '650000'));
    store.upsertChannel(video(8, 700, null, { status: CHANNEL_STATUS.ACTIVE, settledAt: null }));
    store.upsertChannel(video(9, 700, '0', { peerId: 'other-peer' }));
    store.upsertChannel(video(10, 700, '0', { role: CHANNEL_ROLE.BUYER }));
    store.upsertChannel(video(11, 700, '0', { channelKind: CHANNEL_KIND.PAID }));
    // Paid videos of other parties or kinds start nothing again for this peer.
    store.upsertChannel(video(12, 750, '800000', { tokensDelivered: '800000', peerId: 'other-peer' }));
    store.upsertChannel(video(13, 750, '800000', { tokensDelivered: '800000', role: CHANNEL_ROLE.BUYER }));
    store.upsertChannel(video(14, 750, '800000', { tokensDelivered: '800000', channelKind: CHANNEL_KIND.PAID }));
    // A delivered video only partly paid earned enough not to count, but starts nothing again.
    store.upsertChannel(video(16, 760, '650000', { tokensDelivered: '800000' }));

    expect(unpaid()).toEqual({ count: 4, lastEndedAt: 600 });
    expect(unpaid(400)).toEqual({ count: 2, lastEndedAt: 600 });
    expect(unpaid(600)).toEqual({ count: 0, lastEndedAt: 0 });
    expect(store.getUnpaidOneOffChannels('no-such-peer', CHANNEL_ROLE.SELLER, 0, FLOOR)).toEqual({ count: 0, lastEndedAt: 0 });

    // A later retry of a timed-out close touches the row but does not move when the channel ended.
    store.updateChannelStatus(id(5), CHANNEL_STATUS.TIMEOUT);
    expect(unpaid(500)).toEqual({ count: 1, lastEndedAt: 600 });

    // A later delivered video paid in full starts the count again, and retries do not bring old channels back.
    store.upsertChannel(video(15, 800, '800000', { tokensDelivered: '800000' }));
    expect(unpaid()).toEqual({ count: 0, lastEndedAt: 0 });
    store.updateChannelStatus(id(5), CHANNEL_STATUS.TIMEOUT);
    expect(unpaid()).toEqual({ count: 0, lastEndedAt: 0 });
  });

  it('keeps one-off channels out of the session lookup and finds them by request', () => {
    const paid = makeChannel({ sessionId: '0x' + '30'.repeat(32), channelKind: CHANNEL_KIND.PAID, createdAt: Date.now() - 1000 });
    const videoA = makeChannel({ sessionId: '0x' + '40'.repeat(32), channelKind: CHANNEL_KIND.ONE_OFF, oneOffRequestId: 'video-a', createdAt: Date.now() });
    const videoB = makeChannel({ sessionId: '0x' + '50'.repeat(32), channelKind: CHANNEL_KIND.ONE_OFF, oneOffRequestId: 'video-b', createdAt: Date.now() + 1 });
    store.upsertChannel(paid);
    store.upsertChannel(videoA);
    store.upsertChannel(videoB);

    expect(store.getActiveChannelByPeer('peer-abc123', CHANNEL_ROLE.BUYER)!.sessionId).toBe(paid.sessionId);
    expect(store.getOneOffChannelByRequest('peer-abc123', CHANNEL_ROLE.BUYER, 'video-a')!.sessionId).toBe(videoA.sessionId);
    expect(store.getOneOffChannelByRequest('peer-abc123', CHANNEL_ROLE.BUYER, 'video-b')).toMatchObject({
      sessionId: videoB.sessionId,
      channelKind: CHANNEL_KIND.ONE_OFF,
      oneOffRequestId: 'video-b',
    });
    expect(store.getOneOffChannelByRequest('peer-abc123', CHANNEL_ROLE.SELLER, 'video-a')).toBeNull();
    expect(store.getOneOffChannelByRequest('peer-abc123', CHANNEL_ROLE.BUYER, 'video-c')).toBeNull();
    expect(store.getActiveChannels(CHANNEL_ROLE.BUYER, CHANNEL_KIND.ONE_OFF).map((channel) => channel.sessionId).sort())
      .toEqual([videoA.sessionId, videoB.sessionId].sort());
  });

  it('test_getActiveByPeer: returns null when no active channel', () => {
    const s1 = makeChannel({ status: CHANNEL_STATUS.SETTLED });
    store.upsertChannel(s1);

    const active = store.getActiveChannelByPeer('peer-abc123', CHANNEL_ROLE.BUYER);
    expect(active).toBeNull();
  });

  it('reads one buyer\'s channels in a status through an index instead of scanning every channel', () => {
    const buyer = makeChannel({ sessionId: 'paid', createdAt: 1 });
    for (const channel of [
      buyer,
      makeChannel({ sessionId: 'video', channelKind: CHANNEL_KIND.ONE_OFF, createdAt: 2 }),
      makeChannel({ sessionId: 'settled', status: CHANNEL_STATUS.SETTLED, createdAt: 3 }),
      makeChannel({ sessionId: 'free', channelKind: CHANNEL_KIND.FREE }),
      makeChannel({ sessionId: 'seller', role: CHANNEL_ROLE.SELLER }),
      makeChannel({ sessionId: 'other-buyer', buyerEvmAddr: '0x' + 'dd'.repeat(20) }),
    ]) store.upsertChannel(channel);

    expect(store.getBuyerPaymentChannelsByStatus(buyer.buyerEvmAddr, CHANNEL_STATUS.ACTIVE).map((channel) => channel.sessionId))
      .toEqual(['video', 'paid']);
    expect(store.getBuyerPaymentChannelsByStatus(buyer.buyerEvmAddr, CHANNEL_STATUS.SETTLED).map((channel) => channel.sessionId))
      .toEqual(['settled']);

    const plan = ((store as any)._db.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM payment_channels WHERE role = ? AND buyer_evm_addr = ? AND status = ? AND channel_kind IN (?, ?) ORDER BY created_at DESC',
    ).all('buyer', buyer.buyerEvmAddr, 'active', 'paid', 'one_off') as Array<{ detail: string }>).map((row) => row.detail).join('; ');
    expect(plan).toContain('idx_channels_role_buyer_status');
  });

  it('lists funded buyer channels across kinds and statuses without changing session lookups', () => {
    const paid = makeChannel({ sessionId: 'paid', createdAt: 1 });
    const oneOff = makeChannel({ sessionId: 'video', channelKind: CHANNEL_KIND.ONE_OFF, createdAt: 2 });
    const settled = makeChannel({ sessionId: 'settled-video', channelKind: CHANNEL_KIND.ONE_OFF, status: CHANNEL_STATUS.SETTLED, createdAt: 3 });
    for (const channel of [
      paid,
      oneOff,
      settled,
      makeChannel({ sessionId: 'free', channelKind: CHANNEL_KIND.FREE }),
      makeChannel({ sessionId: 'seller', role: CHANNEL_ROLE.SELLER, channelKind: CHANNEL_KIND.ONE_OFF }),
      makeChannel({ sessionId: 'other-buyer', buyerEvmAddr: '0x' + 'dd'.repeat(20), channelKind: CHANNEL_KIND.ONE_OFF }),
    ]) store.upsertChannel(channel);

    expect(store.getBuyerPaymentChannels(paid.buyerEvmAddr).map((channel) => channel.sessionId))
      .toEqual(['settled-video', 'video', 'paid']);
    expect(store.getActiveChannelByPeer(paid.peerId, CHANNEL_ROLE.BUYER)?.sessionId).toBe('paid');
    expect(store.getActiveChannelsByBuyer(CHANNEL_ROLE.BUYER, paid.buyerEvmAddr).map((channel) => channel.sessionId))
      .toEqual(['paid']);
  });

  it('test_getLatestByPeer: returns most recent (any status)', () => {
    const s1 = makeChannel({ sessionId: '0x' + '01'.repeat(32), status: CHANNEL_STATUS.SETTLED, createdAt: Date.now() - 2000 });
    const s2 = makeChannel({ sessionId: '0x' + '02'.repeat(32), status: CHANNEL_STATUS.SETTLED, createdAt: Date.now() - 1000 });
    const s3 = makeChannel({ sessionId: '0x' + '03'.repeat(32), status: CHANNEL_STATUS.ACTIVE, createdAt: Date.now() });
    store.upsertChannel(s1);
    store.upsertChannel(s2);
    store.upsertChannel(s3);

    const latest = store.getLatestChannel('peer-abc123', CHANNEL_ROLE.BUYER);
    expect(latest).not.toBeNull();
    expect(latest!.sessionId).toBe(s3.sessionId);
  });

  it('test_getTimedOut: returns channels past timeout', () => {
    const oldTime = Date.now() - 100_000; // 100 seconds ago
    const s1 = makeChannel({
      sessionId: '0x' + '01'.repeat(32),
      updatedAt: oldTime,
      createdAt: oldTime,
    });
    const recentTime = Date.now();
    const s2 = makeChannel({
      sessionId: '0x' + '02'.repeat(32),
      updatedAt: recentTime,
      createdAt: recentTime,
    });
    store.upsertChannel(s1);
    store.upsertChannel(s2);

    // 50 second timeout — s1 should be timed out, s2 should not
    const timedOut = store.getTimedOutChannels(50);
    expect(timedOut.length).toBe(1);
    expect(timedOut[0].sessionId).toBe(s1.sessionId);
  });

  it('test_receiptCRUD: insert and read receipts', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);

    const receipt: Omit<StoredReceipt, 'id'> = {
      sessionId: channel.sessionId,
      runningTotal: '100000',
      requestCount: 1,
      responseHash: 'dd'.repeat(32),
      sellerSig: 'ee'.repeat(64),
      buyerAckSig: null,
      createdAt: Date.now(),
    };
    store.insertReceipt(receipt);

    const receipt2: Omit<StoredReceipt, 'id'> = {
      sessionId: channel.sessionId,
      runningTotal: '200000',
      requestCount: 2,
      responseHash: 'ff'.repeat(32),
      sellerSig: 'ab'.repeat(64),
      buyerAckSig: 'cd'.repeat(64),
      createdAt: Date.now() + 1,
    };
    store.insertReceipt(receipt2);

    const receipts = store.getReceipts(channel.sessionId);
    expect(receipts.length).toBe(2);
    expect(receipts[0].runningTotal).toBe('100000');
    expect(receipts[0].requestCount).toBe(1);
    expect(receipts[0].buyerAckSig).toBeNull();
    expect(receipts[1].runningTotal).toBe('200000');
    expect(receipts[1].buyerAckSig).toBe('cd'.repeat(64));
  });

  it('test_persistence: close and reopen, data survives', () => {
    const channel = makeChannel();
    store.upsertChannel(channel);
    store.insertReceipt({
      sessionId: channel.sessionId,
      runningTotal: '50000',
      requestCount: 1,
      responseHash: 'aa'.repeat(32),
      sellerSig: 'bb'.repeat(64),
      buyerAckSig: null,
      createdAt: Date.now(),
    });

    // Close and reopen
    store.close();
    const store2 = new ChannelStore(tempDir);

    const loaded = store2.getChannel(channel.sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.peerId).toBe(channel.peerId);

    const receipts = store2.getReceipts(channel.sessionId);
    expect(receipts.length).toBe(1);
    expect(receipts[0].runningTotal).toBe('50000');

    store2.close();
    // Prevent double-close in afterEach
    store = new ChannelStore(tempDir);
  });

  it('keeps an ended-channel notice, its Channels contract, its pool and its wait until it is removed', () => {
    const first = '0x' + '01'.repeat(32);
    const second = '0x' + '02'.repeat(32);
    const channels = '0x' + 'dd'.repeat(20);
    const pool = '0x' + 'ee'.repeat(20);
    expect(store.addEndedChannelNotice(first, channels, pool)).toEqual({ sessionId: first, channelsAddress: channels, poolAddress: pool, failures: 0 });
    expect(store.addEndedChannelNotice(second, null)).toEqual({ sessionId: second, channelsAddress: null, poolAddress: null, failures: 0 });

    const now = Date.now();
    store.deferEndedChannelNotice(first, 2, now + 60_000);
    // Adding it again keeps what is stored.
    expect(store.addEndedChannelNotice(first, null)).toEqual({ sessionId: first, channelsAddress: channels, poolAddress: pool, failures: 2 });
    expect(store.getDueEndedChannelNotices(now, 10).map((notice) => notice.sessionId)).toEqual([second]);
    // Once both are due, the one that never waited comes first.
    expect(store.getDueEndedChannelNotices(now + 60_000, 10).map((notice) => notice.sessionId)).toEqual([second, first]);
    expect(store.getDueEndedChannelNotices(now + 60_000, 1)).toHaveLength(1);

    store.removeEndedChannelNotice(second);
    expect(store.countEndedChannelNotices()).toBe(1);
    store.close();
    store = new ChannelStore(tempDir);
    expect(store.getDueEndedChannelNotices(now + 60_000, 10)).toEqual([{ sessionId: first, channelsAddress: channels, poolAddress: pool, failures: 2 }]);
  });

  it('gives a channel its final status and its ended notice in one write, or neither', () => {
    const channelsAddress = '0x' + 'dd'.repeat(20);
    const sessionId = '0x' + 'aa'.repeat(32);
    store.upsertChannel(makeChannel({ role: CHANNEL_ROLE.SELLER, channelsAddress }));

    vi.spyOn(store, 'addEndedChannelNotice').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => store.endChannelWithNotice(sessionId, CHANNEL_STATUS.SETTLED, '5')).toThrow('disk full');
    expect(store.getChannel(sessionId)!.status).toBe(CHANNEL_STATUS.ACTIVE);
    expect(store.countEndedChannelNotices()).toBe(0);

    const pool = '0x' + 'ee'.repeat(20);
    expect(store.endChannelWithNotice(sessionId, CHANNEL_STATUS.SETTLED, '5', pool)).toEqual({ sessionId, channelsAddress, poolAddress: pool, failures: 0 });
    expect(store.getChannel(sessionId)!.status).toBe(CHANNEL_STATUS.SETTLED);
    expect(store.getChannel(sessionId)!.settledAmount).toBe('5');
    expect(store.countEndedChannelNotices()).toBe(1);
  });

  it('keeps the Channels contract a seller channel was reserved on', () => {
    const channelsAddress = '0x' + 'dd'.repeat(20);
    store.upsertChannel(makeChannel({ role: CHANNEL_ROLE.SELLER, channelsAddress }));
    expect(store.getChannel('0x' + 'aa'.repeat(32))!.channelsAddress).toBe(channelsAddress);
  });

  describe('getBuyerServiceUsageTotals', () => {
    const buyerAddr = '0x' + 'cc'.repeat(20);

    it('sums the same service across paid and free channels', () => {
      const paid = makeChannel({ sessionId: '0x' + 'a1'.repeat(32) });
      const free = makeChannel({ sessionId: '0x' + 'a2'.repeat(32), channelKind: CHANNEL_KIND.FREE });
      store.upsertChannel(paid);
      store.upsertChannel(free);
      store.replaceServiceTotals(paid.sessionId, [{
        serviceId: '0x' + '11'.repeat(32),
        cumulativeAmount: '1000',
        cumulativeInputTokens: '500',
        cumulativeCachedInputTokens: '100',
        cumulativeOutputTokens: '200',
        cumulativeRequestCount: '3',
        cumulativeOutputImages: '2',
        cumulativeVideoGenerations: '1',
        cumulativeVideoSeconds: '8',
        cumulativeInputCharacters: '19',
      }]);
      // Rows written before migration 005 hydrate without the images field.
      store.replaceServiceTotals(free.sessionId, [{
        serviceId: '0x' + '11'.repeat(32),
        cumulativeAmount: '0',
        cumulativeInputTokens: '400',
        cumulativeCachedInputTokens: '0',
        cumulativeOutputTokens: '300',
        cumulativeRequestCount: '2',
      }]);

      const totals = store.getBuyerServiceUsageTotals(buyerAddr);
      expect(totals.length).toBe(1);
      expect(totals[0].serviceId).toBe('0x' + '11'.repeat(32));
      expect(totals[0].amountUsdc).toBe('1000');
      expect(totals[0].inputTokens).toBe('900');
      expect(totals[0].cachedInputTokens).toBe('100');
      expect(totals[0].outputTokens).toBe('500');
      expect(totals[0].outputImages).toBe('2');
      expect(totals[0].videoGenerations).toBe('1');
      expect(totals[0].videoSeconds).toBe('8');
      expect(totals[0].inputCharacters).toBe('19');
      expect(totals[0].requestCount).toBe(5);
      // The channel's signed metadata carries the speech characters back too.
      expect(store.getChannelMetadata(paid).cumulativeInputCharacters).toBe(19n);
      expect(store.getChannelMetadata(free).cumulativeInputCharacters).toBe(0n);
    });

    it('keeps distinct services separate and excludes other buyers', () => {
      const mine = makeChannel({ sessionId: '0x' + 'b1'.repeat(32) });
      const theirs = makeChannel({ sessionId: '0x' + 'b2'.repeat(32), buyerEvmAddr: '0x' + 'dd'.repeat(20) });
      store.upsertChannel(mine);
      store.upsertChannel(theirs);
      store.replaceServiceTotals(mine.sessionId, [
        {
          serviceId: '0x' + '11'.repeat(32),
          cumulativeAmount: '10',
          cumulativeInputTokens: '1',
          cumulativeCachedInputTokens: '0',
          cumulativeOutputTokens: '1',
          cumulativeRequestCount: '1',
        },
        {
          serviceId: '0x' + '22'.repeat(32),
          cumulativeAmount: '20',
          cumulativeInputTokens: '2',
          cumulativeCachedInputTokens: '0',
          cumulativeOutputTokens: '2',
          cumulativeRequestCount: '1',
        },
      ]);
      store.replaceServiceTotals(theirs.sessionId, [{
        serviceId: '0x' + '11'.repeat(32),
        cumulativeAmount: '999',
        cumulativeInputTokens: '999',
        cumulativeCachedInputTokens: '0',
        cumulativeOutputTokens: '999',
        cumulativeRequestCount: '9',
      }]);

      const totals = store.getBuyerServiceUsageTotals(buyerAddr);
      expect(totals.length).toBe(2);
      const first = totals.find((t) => t.serviceId === '0x' + '11'.repeat(32));
      expect(first?.amountUsdc).toBe('10');
    });

    it('returns empty for a buyer with no channels', () => {
      expect(store.getBuyerServiceUsageTotals('0x' + 'ee'.repeat(20))).toEqual([]);
    });
  });
});
