import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MeteringStorage } from '../src/metering/storage.js';
import { startMeteringRetention, type MeteringRetentionFailure } from '../src/metering/retention.js';
import { AntseedNode } from '../src/node.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/index.js';
import type { MeteringEvent, SessionMetrics, TokenCount, UsageReceipt } from '../src/types/metering.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T12:00:00.000Z').getTime();
const OLD = NOW - 40 * DAY_MS;
const RECENT = NOW - 2 * DAY_MS;

const tokens: TokenCount = { inputTokens: 6, outputTokens: 4, totalTokens: 10, method: 'content-length', confidence: 'high' };

function event(eventId: string, sessionId: string, buyerPeerId: string, timestamp: number): MeteringEvent {
  return {
    eventId, sessionId, timestamp, provider: 'openai', sellerPeerId: 'seller', buyerPeerId,
    tokens, latencyMs: 100, statusCode: 200, wasStreaming: false,
  };
}

function receipt(receiptId: string, sessionId: string, buyerPeerId: string, timestamp: number): UsageReceipt {
  return {
    receiptId, sessionId, eventId: `${receiptId}-event`, timestamp, provider: 'openai', sellerPeerId: 'seller', buyerPeerId,
    tokens, unitPriceCentsPerThousandTokens: 10, costCents: 1, signature: 'a'.repeat(128),
  };
}

function session(sessionId: string, buyerPeerId: string, startedAt: number, endedAt: number | null): SessionMetrics {
  return {
    sessionId, sellerPeerId: 'seller', buyerPeerId, provider: 'openai', startedAt, endedAt,
    totalRequests: 1, totalTokens: 10, totalCostCents: 1, avgLatencyMs: 100, peerSwitches: 0, disputedReceipts: 0,
  };
}

/** One buyer's old session with an event, a receipt and its verification. */
function seed(storage: MeteringStorage, name: string, buyer: string, endedAt: number | null, at = OLD): void {
  storage.upsertSession(session(`${name}-session`, buyer, at, endedAt));
  storage.insertEvent(event(`${name}-event`, `${name}-session`, buyer, at));
  storage.insertReceipt(receipt(`${name}-receipt`, `${name}-session`, buyer, at));
  storage.insertVerification({
    receiptId: `${name}-receipt`, signatureValid: true, buyerTokenEstimate: tokens, sellerTokenEstimate: tokens,
    tokenDifference: 0, percentageDifference: 0, disputed: false, verifiedAt: at,
  });
}

function left(storage: MeteringStorage, name: string): { session: boolean; events: number; receipts: number } {
  return {
    session: storage.getSession(`${name}-session`) !== null,
    events: storage.getEventsBySession(`${name}-session`).length,
    receipts: storage.getReceiptsBySession(`${name}-session`).length,
  };
}

describe('MeteringStorage.pruneFinishedOlderThan', () => {
  let storage: MeteringStorage;
  beforeEach(() => { storage = new MeteringStorage(':memory:'); });
  afterEach(() => { storage.close(); });

  it('deletes old records of ended sessions, and keeps live sessions, open-channel buyers and recent records', () => {
    seed(storage, 'done', 'buyer-done', OLD + 1_000);
    seed(storage, 'open', 'buyer-open-session', null);
    seed(storage, 'channel', 'BUYER-Open-Channel', OLD + 1_000);
    seed(storage, 'recent', 'buyer-recent', RECENT + 1_000, RECENT);

    const result = storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS, ['buyer-open-channel'], ['open-session']);

    expect(result).toEqual({ eventsDeleted: 1, receiptsDeleted: 1, verificationsDeleted: 1, sessionsDeleted: 1 });
    expect(left(storage, 'done')).toEqual({ session: false, events: 0, receipts: 0 });
    // A session the seller is serving keeps its records, however old.
    expect(left(storage, 'open')).toEqual({ session: true, events: 1, receipts: 1 });
    // A buyer whose channel is not known to have ended keeps its records (matched case-insensitively).
    expect(left(storage, 'channel')).toEqual({ session: true, events: 1, receipts: 1 });
    expect(left(storage, 'recent')).toEqual({ session: true, events: 1, receipts: 1 });
  });

  it('prunes a session an earlier process left unfinished once its records are old', () => {
    // A seller killed before finalizing: the row has no end time and no live session has its ID.
    seed(storage, 'abandoned', 'buyer-abandoned', null);
    seed(storage, 'abandoned-recent', 'buyer-abandoned-recent', null, RECENT);
    storage.upsertSession(session('abandoned-late-session', 'buyer-late', OLD, null));
    storage.insertEvent(event('abandoned-late-event', 'abandoned-late-session', 'buyer-late', RECENT));

    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS, [], []);

    expect(left(storage, 'abandoned')).toEqual({ session: false, events: 0, receipts: 0 });
    expect(left(storage, 'abandoned-recent')).toEqual({ session: true, events: 1, receipts: 1 });
    // Started before the cutoff but still has a recent event: kept until that event ages out too.
    expect(left(storage, 'abandoned-late')).toEqual({ session: true, events: 1, receipts: 0 });
  });

  it('keeps an unfinished session of a buyer whose channel has not ended', () => {
    seed(storage, 'abandoned', 'buyer-channel', null);
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS, ['buyer-channel'], []);
    expect(left(storage, 'abandoned')).toEqual({ session: true, events: 1, receipts: 1 });
  });

  it('keeps a session that ended after the cutoff even when it started before it', () => {
    seed(storage, 'long', 'buyer-long', RECENT);
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS);
    expect(left(storage, 'long').session).toBe(true);
  });

  it('adds what it deletes to the pruned totals, pass after pass', () => {
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 0, requests: 0, sessions: 0 });
    seed(storage, 'first', 'buyer-a', OLD + 1_000);
    seed(storage, 'recent', 'buyer-b', RECENT + 1_000, RECENT);
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS);
    const once = { requests: 1, totalTokens: 10, inputTokens: 6, outputTokens: 4, receiptRevenueCents: 0.1, sessions: 1 };
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 1, ...once });

    // A pass with nothing to delete changes nothing.
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS);
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 1, ...once });

    storage.pruneFinishedOlderThan(NOW);
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 2, requests: 2, totalTokens: 20, receiptRevenueCents: 0.2, sessions: 2 });
  });

  it('keeps an event as long as its receipt, so a failed request never turns into revenue', () => {
    const cutoff = NOW - 30 * DAY_MS;
    storage.insertEvent({ ...event('failed', 's', 'buyer', cutoff - 1), statusCode: 500 });
    storage.insertReceipt({ ...receipt('failed-receipt', 's', 'buyer', cutoff + 1), eventId: 'failed' });

    storage.pruneFinishedOlderThan(cutoff);
    expect(storage.getEventsBySession('s')).toHaveLength(1);
    expect(storage.getRevenueCents(0, NOW)).toBe(0);

    storage.pruneFinishedOlderThan(cutoff + DAY_MS);
    expect(storage.getEventsBySession('s')).toHaveLength(0);
    expect(storage.getPrunedTotals()).toMatchObject({ requests: 1, receiptRevenueCents: 0 });
  });

  it('leaves free-tier usage alone', () => {
    storage.consumeFreeTierRequest({
      buyerAddress: '0x1', remoteIp: null, service: 'free', maxRequestsPerAddress: 10, maxRequestsPerIp: null,
      windowMs: 60 * DAY_MS, nowMs: OLD,
    });
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS);
    const second = storage.consumeFreeTierRequest({
      buyerAddress: '0x1', remoteIp: null, service: 'free', maxRequestsPerAddress: 1, maxRequestsPerIp: null,
      windowMs: 60 * DAY_MS, nowMs: NOW,
    });
    // The old request still counts inside its 60-day window, so a limit of one is already used.
    expect(second).toMatchObject({ allowed: false });
  });
});

describe('metering retention schedule', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('prunes on start and once a day, reading the open-channel buyers and live sessions each time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const storage = new MeteringStorage(':memory:');
    try {
      seed(storage, 'done', 'buyer-done', OLD + 1_000);
      seed(storage, 'channel', 'buyer-channel', OLD + 1_000);
      seed(storage, 'live', 'buyer-live', null);
      let openChannelBuyers = ['buyer-channel'];
      let liveSessionIds = ['live-session'];
      const stop = startMeteringRetention({
        metering: storage, retentionDays: 30, openChannelBuyers: () => openChannelBuyers, liveSessionIds: () => liveSessionIds,
        onPass: () => {},
      });

      expect(left(storage, 'done').session).toBe(false);
      expect(left(storage, 'channel').session).toBe(true);
      expect(left(storage, 'live').session).toBe(true);

      // The channel settles and the session is gone: the next daily run prunes their old records too.
      openChannelBuyers = [];
      liveSessionIds = [];
      vi.advanceTimersByTime(DAY_MS);
      expect(left(storage, 'channel').session).toBe(false);
      expect(left(storage, 'live').session).toBe(false);

      stop();
      seed(storage, 'later', 'buyer-later', OLD + 1_000);
      vi.advanceTimersByTime(DAY_MS);
      expect(left(storage, 'later').session).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('keeps going when a run fails', () => {
    vi.useFakeTimers();
    const zero = { eventsDeleted: 0, receiptsDeleted: 0, verificationsDeleted: 0, sessionsDeleted: 0 };
    const pruneFinishedOlderThan = vi.fn()
      .mockImplementationOnce(() => { throw new Error('database is locked'); })
      .mockReturnValue(zero);
    const onPass = vi.fn();
    let stop: (() => void) | undefined;
    try {
      expect(() => {
        stop = startMeteringRetention({ metering: { pruneFinishedOlderThan }, retentionDays: 30, openChannelBuyers: () => [], liveSessionIds: () => [], onPass });
      }).not.toThrow();
      vi.advanceTimersByTime(DAY_MS);
      expect(pruneFinishedOlderThan).toHaveBeenCalledTimes(2);
      expect(onPass.mock.calls).toEqual([['database is locked'], [null]]);
    } finally {
      stop?.();
    }
  });
});

describe('AntseedNode metering retention', () => {
  type RetentionInternals = {
    _metering: MeteringStorage | null;
    _channelStore: ChannelStore | null;
    _startMeteringRetention(dataDir: string): void;
    _stopMeteringRetention: (() => void) | null;
    meteringRetentionFailure: MeteringRetentionFailure | null;
  };

  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'metering-retention-')); });
  afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

  function sellerChannel(sessionByte: string, peerId: string, overrides: Partial<StoredChannel> = {}): StoredChannel {
    const now = Date.now();
    return {
      sessionId: '0x' + sessionByte.repeat(32), peerId, role: CHANNEL_ROLE.SELLER, channelKind: CHANNEL_KIND.PAID,
      sellerEvmAddr: '0x' + 'bb'.repeat(20), buyerEvmAddr: '0x' + sessionByte.repeat(20), nonce: 1, authMax: '1000000',
      deadline: Math.floor(now / 1000) + 3600, previousSessionId: '0x' + '00'.repeat(32), previousConsumption: '0',
      tokensDelivered: '0', requestCount: 0, reservedAt: now, settledAt: null, settledAmount: null,
      status: CHANNEL_STATUS.ACTIVE, latestBuyerSig: null, latestSpendingAuthSig: null, latestMetadata: null,
      createdAt: now, updatedAt: now, ...overrides,
    };
  }

  function seedOld(storage: MeteringStorage, name: string, buyer: string): void {
    const now = Date.now();
    seed(storage, name, buyer, now - 40 * DAY_MS, now - 41 * DAY_MS);
  }

  it('keeps the records of buyers whose seller channel has not ended, a timed-out one still awaiting its close included', () => {
    const storage = new MeteringStorage(':memory:');
    const channels = new ChannelStore(join(dataDir, 'payments'));
    const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
    try {
      seedOld(storage, 'done', 'buyer-done');
      seedOld(storage, 'paid', 'buyer-paid');
      seedOld(storage, 'video', 'buyer-video');
      seedOld(storage, 'timeout', 'buyer-timeout');
      seedOld(storage, 'ended', 'buyer-ended');
      channels.upsertChannel(sellerChannel('a1', 'buyer-paid'));
      channels.upsertChannel(sellerChannel('a2', 'buyer-video', { channelKind: CHANNEL_KIND.ONE_OFF }));
      channels.upsertChannel(sellerChannel('a3', 'buyer-timeout'));
      // Close attempts ran out: timed out locally, no settlement recorded, maybe still open on-chain.
      channels.updateChannelStatus('0x' + 'a3'.repeat(32), CHANNEL_STATUS.TIMEOUT);
      channels.upsertChannel(sellerChannel('a4', 'buyer-ended'));
      // A timeout with a settlement recorded: the channel is known to have ended.
      channels.updateChannelStatus('0x' + 'a4'.repeat(32), CHANNEL_STATUS.TIMEOUT, '0');
      channels.upsertChannel(sellerChannel('a5', 'buyer-done', { status: CHANNEL_STATUS.SETTLED, settledAt: Date.now(), settledAmount: '0' }));

      node._metering = storage;
      node._channelStore = channels;
      node._startMeteringRetention(dataDir);

      expect(node.meteringRetentionFailure).toBeNull();
      expect(left(storage, 'done').session).toBe(false);
      expect(left(storage, 'ended').session).toBe(false);
      expect(left(storage, 'paid').session).toBe(true);
      expect(left(storage, 'video').session).toBe(true);
      expect(left(storage, 'timeout').session).toBe(true);
    } finally {
      node._stopMeteringRetention?.();
      channels.close();
      storage.close();
    }
  });

  it('runs with payments off, reading the channels of an earlier paid run from the local store', () => {
    const storage = new MeteringStorage(':memory:');
    const earlier = new ChannelStore(join(dataDir, 'payments'));
    earlier.upsertChannel(sellerChannel('b1', 'buyer-paid'));
    earlier.close();
    const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
    try {
      seedOld(storage, 'done', 'buyer-done');
      seedOld(storage, 'paid', 'buyer-paid');
      node._metering = storage;
      node._startMeteringRetention(dataDir);

      expect(node.meteringRetentionFailure).toBeNull();
      expect(left(storage, 'done').session).toBe(false);
      expect(left(storage, 'paid').session).toBe(true);
    } finally {
      node._stopMeteringRetention?.();
      storage.close();
    }
  });

  it('keeps everything without a retention setting, or when the channel store cannot be opened', () => {
    const storage = new MeteringStorage(':memory:');
    try {
      seedOld(storage, 'done', 'buyer-done');
      const unset = new AntseedNode({ role: 'seller' }) as unknown as RetentionInternals;
      unset._metering = storage;
      unset._startMeteringRetention(dataDir);
      // A file where the data directory should be: the payments store cannot be created under it.
      const blocked = join(dataDir, 'blocked');
      writeFileSync(blocked, '');
      const noStore = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
      noStore._metering = storage;
      noStore._startMeteringRetention(blocked);
      expect(left(storage, 'done').session).toBe(true);
      expect(unset.meteringRetentionFailure).toBeNull();
      expect(noStore.meteringRetentionFailure).toMatchObject({ reason: 'channel-store' });

      const noMetering = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
      noMetering._startMeteringRetention(dataDir);
      expect(noMetering.meteringRetentionFailure).toMatchObject({ reason: 'metering-store' });
    } finally {
      storage.close();
    }
  });

  it('reports a pass that fails, on start and later, until one succeeds', () => {
    vi.useFakeTimers();
    const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 });
    const internals = node as unknown as RetentionInternals;
    const zero = { eventsDeleted: 0, receiptsDeleted: 0, verificationsDeleted: 0, sessionsDeleted: 0 };
    const pruneFinishedOlderThan = vi.fn().mockImplementation(() => { throw new Error('database or disk is full'); });
    const reported: MeteringRetentionFailure[] = [];
    node.on('metering:retention-failed', (failure: MeteringRetentionFailure) => reported.push(failure));
    const full = { reason: 'prune', error: 'database or disk is full' };
    try {
      internals._metering = { pruneFinishedOlderThan } as unknown as MeteringStorage;
      internals._startMeteringRetention(dataDir);
      expect(node.meteringRetentionFailure).toEqual(full);

      vi.advanceTimersByTime(DAY_MS);
      expect(reported).toEqual([full, full]);

      pruneFinishedOlderThan.mockReturnValue(zero);
      vi.advanceTimersByTime(DAY_MS);
      expect(node.meteringRetentionFailure).toBeNull();
      expect(reported).toHaveLength(2);
    } finally {
      internals._stopMeteringRetention?.();
      vi.useRealTimers();
    }
  });
});
