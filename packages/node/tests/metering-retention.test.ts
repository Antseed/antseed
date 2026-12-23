import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MeteringStorage, type PruneFinishedSessionsOptions } from '../src/metering/storage.js';
import { METERING_RETENTION_STARTUP_DELAY_MS, MeteringRetention } from '../src/metering/retention.js';
import { AntseedNode } from '../src/node.js';
import { ChannelStore, CHANNEL_KIND, CHANNEL_ROLE, CHANNEL_STATUS, type StoredChannel } from '../src/payments/index.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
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

describe('MeteringStorage.pruneFinishedSessions', () => {
  let storage: MeteringStorage;
  beforeEach(() => { storage = new MeteringStorage(':memory:'); });
  afterEach(() => { storage.close(); });

  const prune = (options: { olderThanMs?: number; keep?: string[]; live?: string[]; channelHistoryStartMs?: number; batchSize?: number; batchRows?: number; signal?: AbortSignal } = {}) =>
    storage.pruneFinishedSessions({
      olderThanMs: options.olderThanMs ?? NOW - 30 * DAY_MS,
      keepBuyerPeerIds: () => options.keep ?? [],
      liveSessionIds: () => options.live ?? [],
      channelHistoryStartMs: options.channelHistoryStartMs ?? 0,
      ...(options.batchSize !== undefined ? { batchSize: options.batchSize } : {}),
      ...(options.batchRows !== undefined ? { batchRows: options.batchRows } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

  it('deletes old finished sessions, and keeps live sessions, open-channel buyers and recent records', async () => {
    seed(storage, 'done', 'buyer-done', OLD + 1_000);
    seed(storage, 'open', 'buyer-open-session', null);
    seed(storage, 'channel', 'BUYER-Open-Channel', OLD + 1_000);
    seed(storage, 'recent', 'buyer-recent', RECENT + 1_000, RECENT);

    expect(await prune({ keep: ['buyer-open-channel'], live: ['open-session'] })).toEqual({
      eventsDeleted: 1, receiptsDeleted: 1, verificationsDeleted: 1, sessionsDeleted: 1, unknownChannelSessions: false,
    });
    expect(left(storage, 'done')).toEqual({ session: false, events: 0, receipts: 0 });
    // A session the seller is serving keeps its records, however old.
    expect(left(storage, 'open')).toEqual({ session: true, events: 1, receipts: 1 });
    // A buyer whose channel is not known to have ended keeps its records (matched case-insensitively).
    expect(left(storage, 'channel')).toEqual({ session: true, events: 1, receipts: 1 });
    expect(left(storage, 'recent')).toEqual({ session: true, events: 1, receipts: 1 });
  });

  it('deletes a session whole or not at all, so request details never show part of one as all of it', async () => {
    storage.upsertSession({ ...session('long', 'buyer-long', OLD, RECENT), totalRequests: 2 });
    for (const [name, at] of [['first', OLD], ['second', RECENT]] as const) {
      storage.insertEvent(event(name, 'long', 'buyer-long', at));
      storage.insertReceipt({ ...receipt(`${name}-receipt`, 'long', 'buyer-long', at), eventId: name });
    }
    await prune();
    expect(storage.getEventDetail('second')).toMatchObject({ session_position: 2, session: { total_requests: 2, revenue_cents: 0.2 } });

    await prune({ olderThanMs: NOW });
    expect(storage.getSession('long')).toBeNull();
    expect(storage.getEventsBySession('long')).toHaveLength(0);
    expect(storage.getReceiptsBySession('long')).toHaveLength(0);
  });

  it('deletes what an earlier process left unfinished or never saved a session for, once all of it is old', async () => {
    // A seller killed before finalizing: the row has no end time and no live session has its ID.
    seed(storage, 'abandoned', 'buyer-abandoned', null);
    storage.upsertSession(session('late-session', 'buyer-late', OLD, null));
    storage.insertEvent(event('late-event', 'late-session', 'buyer-late', RECENT));
    // Killed before the session was first saved.
    storage.insertEvent(event('unsaved-event', 'unsaved-session', 'buyer-unsaved', OLD));
    storage.insertEvent(event('unsaved-live-event', 'unsaved-live-session', 'buyer-live', OLD));
    storage.insertEvent(event('unsaved-kept-event', 'unsaved-kept-session', 'buyer-kept', OLD));
    storage.insertReceipt(receipt('unsaved-receipt-only-receipt', 'unsaved-receipt-only-session', 'buyer-unsaved', OLD));

    await prune({ keep: ['buyer-kept'], live: ['unsaved-live-session'] });

    expect(left(storage, 'abandoned')).toEqual({ session: false, events: 0, receipts: 0 });
    expect(left(storage, 'late')).toEqual({ session: true, events: 1, receipts: 0 });
    expect(left(storage, 'unsaved').events).toBe(0);
    expect(left(storage, 'unsaved-receipt-only').receipts).toBe(0);
    expect(left(storage, 'unsaved-live').events).toBe(1);
    expect(left(storage, 'unsaved-kept').events).toBe(1);
  });

  it('keeps an old session whose receipt was verified recently', async () => {
    storage.upsertSession(session('disputed-session', 'buyer-disputed', OLD, OLD + 1_000));
    storage.insertReceipt(receipt('disputed-receipt', 'disputed-session', 'buyer-disputed', OLD));
    storage.insertVerification({
      receiptId: 'disputed-receipt', signatureValid: true, buyerTokenEstimate: tokens, sellerTokenEstimate: tokens,
      tokenDifference: 0, percentageDifference: 0, disputed: true, verifiedAt: RECENT,
    });
    expect(await prune()).toMatchObject({ sessionsDeleted: 0, receiptsDeleted: 0, verificationsDeleted: 0 });
    expect(await prune({ olderThanMs: NOW })).toMatchObject({ sessionsDeleted: 1, receiptsDeleted: 1, verificationsDeleted: 1 });
  });

  it('keeps every session from before the known channel history, and says so', async () => {
    seed(storage, 'paid', 'buyer-paid', OLD + 1_000);
    // Paid per image: its receipt counts no tokens and no price, like a free request's.
    const noTokens: TokenCount = { inputTokens: 0, outputTokens: 0, totalTokens: 0, method: 'fallback', confidence: 'low' };
    storage.upsertSession(session('image-session', 'buyer-image', OLD, OLD + 1_000));
    storage.insertReceipt({
      ...receipt('image-receipt', 'image-session', 'buyer-image', OLD), tokens: noTokens, unitPriceCentsPerThousandTokens: 0, costCents: 0,
    });
    storage.insertEvent(event('unsaved-event', 'unsaved-session', 'buyer-unsaved', OLD));
    seed(storage, 'later', 'buyer-later', OLD + 2 * DAY_MS, OLD + 2 * DAY_MS);

    expect(await prune({ channelHistoryStartMs: OLD + DAY_MS })).toMatchObject({ sessionsDeleted: 1, unknownChannelSessions: true });
    expect(left(storage, 'paid')).toEqual({ session: true, events: 1, receipts: 1 });
    expect(left(storage, 'image')).toEqual({ session: true, events: 0, receipts: 1 });
    expect(left(storage, 'unsaved').events).toBe(1);
    expect(left(storage, 'later').session).toBe(false);

    expect(await prune({ channelHistoryStartMs: OLD })).toMatchObject({ sessionsDeleted: 2, unknownChannelSessions: false });
    expect(left(storage, 'unsaved').events).toBe(0);
  });

  it('dates an unsaved session by its first record, event or receipt', async () => {
    // The channel history starts between the two, so nothing tells whether its channel ended.
    storage.insertEvent(event('split-event', 'split-session', 'buyer', OLD));
    storage.insertReceipt(receipt('split-receipt', 'split-session', 'buyer', OLD + 10));
    expect(await prune({ channelHistoryStartMs: OLD + 5 })).toMatchObject({ eventsDeleted: 0, receiptsDeleted: 0, unknownChannelSessions: true });
    expect(left(storage, 'split')).toEqual({ session: false, events: 1, receipts: 1 });

    expect(await prune({ channelHistoryStartMs: OLD })).toMatchObject({ eventsDeleted: 1, receiptsDeleted: 1, unknownChannelSessions: false });
  });

  it('works in batches, lets other work run between them, and stops when asked', async () => {
    for (let i = 0; i < 5; i += 1) seed(storage, `s${i}`, 'buyer', OLD + 1_000);
    const abort = new AbortController();
    const running = prune({ batchSize: 2, signal: abort.signal });
    abort.abort();
    expect(await running).toMatchObject({ sessionsDeleted: 2 });
    expect(await prune({ batchSize: 0 })).toMatchObject({ sessionsDeleted: 3 });
    expect(storage.getPrunedTotals()).toMatchObject({ requests: 5, sessions: 5 });
  });

  it('uses the default limits for a batch size that is not a number', async () => {
    const firstBatch = async (limits: Pick<PruneFinishedSessionsOptions, 'batchSize' | 'batchRows'>) => {
      const abort = new AbortController();
      const running = prune({ ...limits, signal: abort.signal });
      abort.abort();
      return (await running).sessionsDeleted;
    };
    // 100 sessions by default.
    for (let i = 0; i < 201; i += 1) seed(storage, `s${i}`, 'buyer', OLD + 1_000);
    expect(await firstBatch({ batchSize: NaN })).toBe(100);
    expect(await firstBatch({ batchSize: Infinity })).toBe(100);
    expect(await firstBatch({ batchSize: NaN })).toBe(1);

    // 5,000 rows by default: two of these sessions.
    for (let i = 0; i < 5; i += 1) {
      for (let j = 0; j < 2_500; j += 1) storage.insertEvent(event(`large-${i}-${j}`, `large-${i}`, 'buyer', OLD));
      storage.upsertSession(session(`large-${i}`, 'buyer', OLD, OLD + 1_000));
    }
    expect(await firstBatch({ batchRows: NaN })).toBe(2);
    expect(await firstBatch({ batchRows: Infinity })).toBe(2);
  });

  it('ends a batch at its row limit, but never splits a session', async () => {
    // An event and a receipt each: a second session would pass the limit of three rows, and fits one of four.
    for (let i = 0; i < 5; i += 1) seed(storage, `s${i}`, 'buyer', OLD + 1_000);
    for (const [batchRows, sessionsDeleted] of [[3, 1], [4, 2]] as const) {
      const abort = new AbortController();
      const running = prune({ batchRows, signal: abort.signal });
      abort.abort();
      expect(await running).toMatchObject({ sessionsDeleted, eventsDeleted: sessionsDeleted, receiptsDeleted: sessionsDeleted });
    }

    // Alone over the limit, and first by id: it goes whole, and the batch ends with it.
    for (let i = 0; i < 5; i += 1) storage.insertEvent(event(`large-${i}`, 'a-large-session', 'buyer', OLD));
    storage.upsertSession(session('a-large-session', 'buyer', OLD, OLD + 1_000));
    storage.upsertSession(session('b-empty-session', 'buyer', OLD, OLD + 1_000));
    const abort = new AbortController();
    const large = prune({ batchRows: 3, signal: abort.signal });
    abort.abort();
    expect(await large).toMatchObject({ sessionsDeleted: 1, eventsDeleted: 5, receiptsDeleted: 0 });
    expect(storage.getEventsBySession('a-large-session')).toHaveLength(0);

    // The sessions left for later batches are not skipped.
    expect(await prune({ batchRows: 3 })).toMatchObject({ sessionsDeleted: 3 });
    expect(storage.getPrunedTotals()).toMatchObject({ requests: 10, sessions: 7 });
  });

  it('deletes nothing once aborted, and ends quietly when the store closes between batches', async () => {
    for (let i = 0; i < 3; i += 1) seed(storage, `s${i}`, 'buyer', OLD + 1_000);
    const abort = new AbortController();
    abort.abort();
    expect(await prune({ signal: abort.signal })).toMatchObject({ sessionsDeleted: 0, eventsDeleted: 0 });

    const running = prune({ batchSize: 1 });
    storage.close();
    expect(await running).toMatchObject({ sessionsDeleted: 1 });
    expect(await prune()).toMatchObject({ sessionsDeleted: 0 });
  });

  it('reads the kept buyers and live sessions again for every batch', async () => {
    for (const name of ['a', 'b', 'c']) seed(storage, name, `buyer-${name}`, OLD + 1_000);
    let batches = 0;
    await storage.pruneFinishedSessions({
      olderThanMs: NOW - 30 * DAY_MS, channelHistoryStartMs: 0, batchSize: 1, liveSessionIds: () => [],
      // Buyer b opens a channel after the first batch.
      keepBuyerPeerIds: () => (++batches > 1 ? ['buyer-b'] : []),
    });
    expect(['a', 'b', 'c'].map((name) => left(storage, name).session)).toEqual([false, true, false]);
  });

  it('adds what it deletes to the pruned totals, and counts a generation when the newest rows go', async () => {
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 0, requests: 0, sessions: 0 });
    seed(storage, 'first', 'buyer-a', OLD + 1_000);
    seed(storage, 'recent', 'buyer-b', RECENT + 1_000, RECENT);
    await prune();
    const once = { requests: 1, totalTokens: 10, inputTokens: 6, outputTokens: 4, sessions: 1 };
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 1, generation: 0, maxEventRowid: 1, ...once });

    // A pass with nothing to delete changes nothing.
    await prune();
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 1, ...once });

    await prune({ olderThanMs: NOW });
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 2, generation: 1, maxEventRowid: 0, requests: 2, totalTokens: 20, sessions: 2 });
    expect(storage.getPrunedTotals().receiptRevenueCents).toBeCloseTo(0.2);
  });

  it('keeps no rowid mark when the first prune ever takes the newest rows', async () => {
    seed(storage, 'only', 'buyer', OLD + 1_000);
    await prune();
    // Their rowids are given out again: a mark left here would make the exporter start over after every later prune.
    expect(storage.getPrunedTotals()).toMatchObject({ revision: 1, generation: 1, requests: 1, maxEventRowid: 0, maxReceiptRowid: 0 });
  });

  it('counts no revenue for a failed request', async () => {
    storage.upsertSession(session('failed-session', 'buyer', OLD, OLD + 1_000));
    storage.insertEvent({ ...event('failed', 'failed-session', 'buyer', OLD), statusCode: 500 });
    storage.insertReceipt({ ...receipt('failed-receipt', 'failed-session', 'buyer', OLD), eventId: 'failed' });
    await prune();
    expect(storage.getPrunedTotals()).toMatchObject({ requests: 1, receiptRevenueCents: 0 });
  });

  it('leaves free-tier usage alone', async () => {
    storage.consumeFreeTierRequest({
      buyerAddress: '0x1', remoteIp: null, service: 'free', maxRequestsPerAddress: 10, maxRequestsPerIp: null,
      windowMs: 60 * DAY_MS, nowMs: OLD,
    });
    await prune();
    const second = storage.consumeFreeTierRequest({
      buyerAddress: '0x1', remoteIp: null, service: 'free', maxRequestsPerAddress: 1, maxRequestsPerIp: null,
      windowMs: 60 * DAY_MS, nowMs: NOW,
    });
    // The old request still counts inside its 60-day window, so a limit of one is already used.
    expect(second).toMatchObject({ allowed: false });
  });
});

const nothing = { eventsDeleted: 0, receiptsDeleted: 0, verificationsDeleted: 0, sessionsDeleted: 0, unknownChannelSessions: false };

describe('metering retention schedule', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('prunes shortly after start and once a day until stopped, and warns when old records are left', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const pruneFinishedSessions = vi.fn()
      .mockRejectedValueOnce(new Error('database is locked'))
      .mockResolvedValueOnce({ ...nothing, unknownChannelSessions: true })
      .mockResolvedValue(nothing);
    const onWarning = vi.fn();
    const retention = new MeteringRetention({
      metering: { pruneFinishedSessions }, retentionDays: 30, openChannelBuyers: () => [], liveSessionIds: () => [],
      channelHistoryStart: () => 5, onWarning,
    });
    retention.start();
    await vi.advanceTimersByTimeAsync(METERING_RETENTION_STARTUP_DELAY_MS - 1);
    expect(pruneFinishedSessions).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    const firstPassAt = NOW + METERING_RETENTION_STARTUP_DELAY_MS;
    expect(pruneFinishedSessions).toHaveBeenLastCalledWith(expect.objectContaining({ olderThanMs: firstPassAt - 30 * DAY_MS, channelHistoryStartMs: 5 }));
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringContaining('database is locked'));

    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(pruneFinishedSessions).toHaveBeenLastCalledWith(expect.objectContaining({ olderThanMs: firstPassAt - 29 * DAY_MS }));
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringContaining('payment channel store'));

    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(pruneFinishedSessions).toHaveBeenCalledTimes(3);
    expect(onWarning).toHaveBeenCalledTimes(2);

    await retention.stop();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(pruneFinishedSessions).toHaveBeenCalledTimes(3);
  });

  it('aborts a pass in progress on stop, and waits for it', async () => {
    vi.useFakeTimers();
    let endPass = (): void => {};
    const passEnds = new Promise<void>((resolve) => { endPass = resolve; });
    let aborted = false;
    const pruneFinishedSessions = vi.fn(async ({ signal }: PruneFinishedSessionsOptions) => {
      signal!.addEventListener('abort', () => { aborted = true; }, { once: true });
      await passEnds;
      return { ...nothing, unknownChannelSessions: true };
    });
    const onWarning = vi.fn();
    const retention = new MeteringRetention({
      metering: { pruneFinishedSessions }, retentionDays: 30, openChannelBuyers: () => [], liveSessionIds: () => [],
      channelHistoryStart: () => 0, onWarning,
    });
    retention.start();
    await vi.advanceTimersByTimeAsync(METERING_RETENTION_STARTUP_DELAY_MS);
    expect(pruneFinishedSessions).toHaveBeenCalledTimes(1);
    expect(aborted).toBe(false);

    let stopped = false;
    const stopping = retention.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted).toBe(true);
    expect(stopped).toBe(false);
    endPass();
    await stopping;
    expect(onWarning).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DAY_MS);
    expect(pruneFinishedSessions).toHaveBeenCalledTimes(1);
  });
});

describe('AntseedNode metering retention', () => {
  type RetentionInternals = {
    _metering: MeteringStorage | null;
    _channelStore: ChannelStore | null;
    _started: boolean;
    _startSeller: () => Promise<void>;
    _meteringRetention: MeteringRetention | null;
    _startMeteringRetention(dataDir: string): void;
    _stopMeteringRetention(): Promise<void>;
  };

  let dataDir: string;
  let storage: MeteringStorage;
  let stop: (() => Promise<void>) | null;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'metering-retention-'));
    storage = new MeteringStorage(':memory:');
    stop = null;
  });
  afterEach(async () => {
    await stop?.();
    storage.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('takes whole days only, as the CLI does', () => {
    for (const meteringRetentionDays of [0, 0.25, 1.5, -1, NaN]) {
      expect(() => new AntseedNode({ role: 'seller', meteringRetentionDays })).toThrow('meteringRetentionDays must be an integer >= 1');
    }
  });

  /** Start retention on a node with `storage`, run its first pass now, and return the warnings. */
  async function firstPass(channels: ChannelStore | null = null, dir = dataDir, metering: MeteringStorage | null = storage): Promise<string[]> {
    const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 });
    const internals = node as unknown as RetentionInternals;
    internals._metering = metering;
    internals._channelStore = channels;
    const warnings: string[] = [];
    node.on('metering:retention-warning', ({ message }: { message: string }) => { warnings.push(message); });
    internals._startMeteringRetention(dir);
    stop = () => internals._stopMeteringRetention();
    await internals._meteringRetention?.runOnce();
    return warnings;
  }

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

  function seedOld(name: string, buyer: string): void {
    const now = Date.now();
    seed(storage, name, buyer, now - 40 * DAY_MS, now - 41 * DAY_MS);
  }

  /** A channel that ended long ago: the store knows of channels since then. */
  const settledLongAgo = () => sellerChannel('a0', 'buyer-long-ago', {
    status: CHANNEL_STATUS.SETTLED, settledAt: Date.now() - 90 * DAY_MS, settledAmount: '0', createdAt: Date.now() - 100 * DAY_MS,
  });

  it('keeps the records of buyers whose seller channel has not ended, a timed-out one still awaiting its close included', async () => {
    const channels = new ChannelStore(join(dataDir, 'payments'));
    try {
      for (const name of ['done', 'paid', 'video', 'timeout', 'ended']) seedOld(name, `buyer-${name}`);
      channels.upsertChannel(settledLongAgo());
      channels.upsertChannel(sellerChannel('a1', 'buyer-paid'));
      channels.upsertChannel(sellerChannel('a2', 'buyer-video', { channelKind: CHANNEL_KIND.ONE_OFF }));
      channels.upsertChannel(sellerChannel('a3', 'buyer-timeout'));
      // Close attempts ran out: timed out locally, no settlement recorded, maybe still open on-chain.
      channels.updateChannelStatus('0x' + 'a3'.repeat(32), CHANNEL_STATUS.TIMEOUT);
      channels.upsertChannel(sellerChannel('a4', 'buyer-ended'));
      // A timeout with a settlement recorded: the channel is known to have ended.
      channels.updateChannelStatus('0x' + 'a4'.repeat(32), CHANNEL_STATUS.TIMEOUT, '0');
      channels.upsertChannel(sellerChannel('a5', 'buyer-done', { status: CHANNEL_STATUS.SETTLED, settledAt: Date.now(), settledAmount: '0' }));

      expect(await firstPass(channels)).toEqual([]);
      const kept = ['done', 'paid', 'video', 'timeout', 'ended'].filter((name) => left(storage, name).session);
      expect(kept).toEqual(['paid', 'video', 'timeout']);
    } finally {
      await stop?.();
      channels.close();
    }
  });

  it('runs with payments off, reading the channels of an earlier paid run from the local store', async () => {
    const earlier = new ChannelStore(join(dataDir, 'payments'));
    earlier.upsertChannel(settledLongAgo());
    earlier.upsertChannel(sellerChannel('b1', 'buyer-paid'));
    earlier.close();
    seedOld('done', 'buyer-done');
    seedOld('paid', 'buyer-paid');

    expect(await firstPass()).toEqual([]);
    expect(left(storage, 'done').session).toBe(false);
    expect(left(storage, 'paid').session).toBe(true);
  });

  it('keeps the sessions when the channel store is missing, also once a new one took its place', async () => {
    seedOld('paid', 'buyer-paid');
    for (const run of ['the store is created', 'the store from the last run is there']) {
      expect(await firstPass(), run).toEqual([expect.stringContaining('from before the local payment channel store')]);
      expect(left(storage, 'paid').session).toBe(true);
      await stop?.();
    }
  });

  it('starts only once the seller has started, however long that takes', async () => {
    vi.useFakeTimers();
    try {
      const newNode = () => new AntseedNode({
        role: 'seller', meteringRetentionDays: 30, dataDir, identity: identityFromPrivateKeyHex('11'.repeat(32)), noOfficialBootstrap: true,
      });
      const pruneFinishedSessions = vi.spyOn(storage, 'pruneFinishedSessions').mockResolvedValue({
        eventsDeleted: 0, receiptsDeleted: 0, verificationsDeleted: 0, sessionsDeleted: 0, unknownChannelSessions: false,
      });

      const failing = newNode();
      const failingInternals = failing as unknown as RetentionInternals;
      failingInternals._startSeller = async () => { throw new Error('DHT bind failed'); };
      const startRetention = vi.spyOn(failingInternals, '_startMeteringRetention');
      await expect(failing.start()).rejects.toThrow('DHT bind failed');
      expect(startRetention).not.toHaveBeenCalled();

      const node = newNode();
      const internals = node as unknown as RetentionInternals;
      let finishStart = (): void => {};
      const sellerStarts = new Promise<void>((resolve) => { finishStart = resolve; });
      internals._startSeller = async () => {
        internals._metering = storage;
        await sellerStarts;
      };
      const starting = node.start();
      await vi.advanceTimersByTimeAsync(2 * METERING_RETENTION_STARTUP_DELAY_MS);
      expect(internals._meteringRetention).toBeNull();
      finishStart();
      await starting;
      stop = () => node.stop();
      expect(pruneFinishedSessions).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(METERING_RETENTION_STARTUP_DELAY_MS);
      expect(pruneFinishedSessions).toHaveBeenCalledTimes(1);
      await node.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not disturbed by a warning listener that throws', async () => {
    seedOld('old', 'buyer-old');
    for (const metering of [null, storage]) {
      const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30 });
      const internals = node as unknown as RetentionInternals;
      internals._metering = metering;
      const listener = vi.fn(() => { throw new Error('listener failed'); });
      node.on('metering:retention-warning', listener);
      stop = () => internals._stopMeteringRetention();
      // Without a metering store it warns at once, otherwise after a pass that kept a session.
      expect(() => internals._startMeteringRetention(dataDir)).not.toThrow();
      await internals._meteringRetention?.runOnce();
      expect(listener).toHaveBeenCalledTimes(1);
    }
  });

  it('starts no pass while the node shuts down', async () => {
    vi.useFakeTimers();
    try {
      const node = new AntseedNode({ role: 'seller', meteringRetentionDays: 30, dataDir });
      const internals = node as unknown as RetentionInternals;
      internals._metering = storage;
      internals._started = true;
      // A provider that takes longer to stop than the first pass waits.
      node.registerProvider({
        name: 'slow', stop: () => new Promise<void>((resolve) => { setTimeout(resolve, 2 * METERING_RETENTION_STARTUP_DELAY_MS); }),
      } as unknown as Provider);
      const pruneFinishedSessions = vi.spyOn(storage, 'pruneFinishedSessions');
      internals._startMeteringRetention(dataDir);
      const stopping = node.stop();
      await vi.advanceTimersByTimeAsync(2 * METERING_RETENTION_STARTUP_DELAY_MS);
      await stopping;
      expect(pruneFinishedSessions).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps everything without a retention setting, or when a store cannot be opened', async () => {
    seedOld('done', 'buyer-done');
    const unset = new AntseedNode({ role: 'seller' });
    (unset as unknown as RetentionInternals)._metering = storage;
    (unset as unknown as RetentionInternals)._startMeteringRetention(dataDir);
    expect((unset as unknown as RetentionInternals)._meteringRetention).toBeNull();
    // A file where the data directory should be: the payments store cannot be created under it.
    const blocked = join(dataDir, 'blocked');
    writeFileSync(blocked, '');
    expect(await firstPass(null, blocked)).toEqual([expect.stringContaining('payment channel store could not be opened')]);
    expect(await firstPass(null, dataDir, null)).toEqual([expect.stringContaining('metering.db could not be opened')]);
    expect(left(storage, 'done').session).toBe(true);
  });
});
