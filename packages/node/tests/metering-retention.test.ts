import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeteringStorage } from '../src/metering/storage.js';
import { pruneMeteringRecords, startMeteringRetention } from '../src/metering/retention.js';
import { AntseedNode } from '../src/node.js';
import { CHANNEL_KIND, CHANNEL_ROLE } from '../src/payments/index.js';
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

  it('deletes old records of ended sessions, and keeps open sessions, open-channel buyers and recent records', () => {
    seed(storage, 'done', 'buyer-done', OLD + 1_000);
    seed(storage, 'open', 'buyer-open-session', null);
    seed(storage, 'channel', 'BUYER-Open-Channel', OLD + 1_000);
    seed(storage, 'recent', 'buyer-recent', RECENT + 1_000, RECENT);

    const result = storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS, ['buyer-open-channel']);

    expect(result).toEqual({ eventsDeleted: 1, receiptsDeleted: 1, verificationsDeleted: 1, sessionsDeleted: 1 });
    expect(left(storage, 'done')).toEqual({ session: false, events: 0, receipts: 0 });
    // A session that has not ended keeps its records, however old.
    expect(left(storage, 'open')).toEqual({ session: true, events: 1, receipts: 1 });
    // A buyer whose channel is not settled or closed keeps its records (matched case-insensitively).
    expect(left(storage, 'channel')).toEqual({ session: true, events: 1, receipts: 1 });
    expect(left(storage, 'recent')).toEqual({ session: true, events: 1, receipts: 1 });
  });

  it('keeps a session that ended after the cutoff even when it started before it', () => {
    seed(storage, 'long', 'buyer-long', RECENT);
    storage.pruneFinishedOlderThan(NOW - 30 * DAY_MS);
    expect(left(storage, 'long').session).toBe(true);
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

  it('prunes on start and once a day, reading the open-channel buyers each time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const storage = new MeteringStorage(':memory:');
    try {
      seed(storage, 'done', 'buyer-done', OLD + 1_000);
      seed(storage, 'channel', 'buyer-channel', OLD + 1_000);
      let openChannelBuyers = ['buyer-channel'];
      const stop = startMeteringRetention({ metering: storage, retentionDays: 30, openChannelBuyers: () => openChannelBuyers });

      expect(left(storage, 'done').session).toBe(false);
      expect(left(storage, 'channel').session).toBe(true);

      // The channel settles: the next daily run prunes its buyer's old records too.
      openChannelBuyers = [];
      vi.advanceTimersByTime(DAY_MS);
      expect(left(storage, 'channel').session).toBe(false);

      stop();
      seed(storage, 'later', 'buyer-later', OLD + 1_000);
      vi.advanceTimersByTime(DAY_MS);
      expect(left(storage, 'later').session).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('keeps going when a run fails', () => {
    const metering = { pruneFinishedOlderThan: vi.fn(() => { throw new Error('database is locked'); }) };
    expect(() => pruneMeteringRecords({
      metering: metering as unknown as MeteringStorage,
      retentionDays: 30,
      openChannelBuyers: () => [],
    })).not.toThrow();
    expect(metering.pruneFinishedOlderThan).toHaveBeenCalledOnce();
  });
});

describe('AntseedNode metering retention', () => {
  type RetentionInternals = {
    _metering: MeteringStorage | null;
    _channelStore: { getActiveChannels: (role: string, kind: string) => Array<{ peerId: string }> } | null;
    _startMeteringRetention(): void;
    _stopMeteringRetention: (() => void) | null;
  };

  it('keeps the records of buyers with an active seller channel of any kind', () => {
    const storage = new MeteringStorage(':memory:');
    const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
    try {
      const now = Date.now();
      seed(storage, 'done', 'buyer-done', now - 40 * DAY_MS, now - 41 * DAY_MS);
      seed(storage, 'paid', 'buyer-paid', now - 40 * DAY_MS, now - 41 * DAY_MS);
      seed(storage, 'video', 'buyer-video', now - 40 * DAY_MS, now - 41 * DAY_MS);
      const getActiveChannels = vi.fn((role: string, kind: string) => {
        if (role !== CHANNEL_ROLE.SELLER) return [];
        if (kind === CHANNEL_KIND.PAID) return [{ peerId: 'buyer-paid' }];
        if (kind === CHANNEL_KIND.ONE_OFF) return [{ peerId: 'buyer-video' }];
        return [];
      });
      node._metering = storage;
      node._channelStore = { getActiveChannels };
      node._startMeteringRetention();

      expect(left(storage, 'done').session).toBe(false);
      expect(left(storage, 'paid').session).toBe(true);
      expect(left(storage, 'video').session).toBe(true);
      expect(getActiveChannels).toHaveBeenCalledWith(CHANNEL_ROLE.SELLER, CHANNEL_KIND.FREE);
    } finally {
      node._stopMeteringRetention?.();
      storage.close();
    }
  });

  it('keeps everything without a retention setting, or without the channel store', () => {
    const storage = new MeteringStorage(':memory:');
    try {
      const now = Date.now();
      seed(storage, 'done', 'buyer-done', now - 40 * DAY_MS, now - 41 * DAY_MS);
      const unset = new AntseedNode({ role: 'seller' }) as unknown as RetentionInternals;
      unset._metering = storage;
      unset._channelStore = { getActiveChannels: () => [] };
      unset._startMeteringRetention();
      const noStore = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 }) as unknown as RetentionInternals;
      noStore._metering = storage;
      noStore._startMeteringRetention();
      expect(left(storage, 'done').session).toBe(true);
      expect(unset._stopMeteringRetention).toBeNull();
      expect(noStore._stopMeteringRetention).toBeNull();
    } finally {
      storage.close();
    }
  });
});
