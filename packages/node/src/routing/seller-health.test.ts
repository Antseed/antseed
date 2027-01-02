import { describe, expect, it } from 'vitest';
import {
  SELLER_HEALTH_HALF_LIFE_MS,
  SellerHealthBook,
  adaptiveFirstTokenTimeoutMs,
  networkSpeed,
  orderAdaptiveRoutes,
  scoreAdaptiveRoute,
  type AdaptiveOrderOptions,
  type AdaptiveRouteInput,
  type RouteRequestShape,
  type SellerHealthStats,
} from './seller-health.js';

const NOW = 1_800_000_000_000;
const SHAPE = { inputTokens: 35_000, outputTokens: 200 };
const id = (seed: string): string => seed.repeat(40);

type Seller = AdaptiveRouteInput;
const seller = (seed: string, input: number, output: number, overrides: Partial<Seller> = {}): Seller => ({
  peerId: id(seed), serviceId: 'model-x', inputUsdPerMillion: input, outputUsdPerMillion: output, trustScore: 70, coolingDown: false, ...overrides,
});
const order = (
  sellers: Seller[],
  book: SellerHealthBook,
  options: Partial<AdaptiveOrderOptions> = {},
  shape: RouteRequestShape = SHAPE,
) => orderAdaptiveRoutes(sellers, (s) => s, book, shape, {
  now: NOW, random: () => 0, explorationRate: 0, ...options,
});
const first = (sellers: Seller[], book: SellerHealthBook, random?: () => number) =>
  order(sellers, book, random ? { random } : {}).ordered[0]!.peerId[0];
/**
 * What routing makes of free sellers for a 500-token answer: their order, best first, the sharing pool, the seconds
 * it expects of each, and the speed of the buyer's own it counted (null where it counted a reported or network one).
 */
const for500Tokens = (
  book: SellerHealthBook,
  sellers: Seller[],
  spread: Pick<AdaptiveOrderOptions, 'spreadTolerance'> = { spreadTolerance: 0 },
  streamed?: boolean,
) => {
  const result = order(
    sellers,
    book,
    spread,
    { inputTokens: 1_000, outputTokens: 500, ...(streamed !== undefined ? { streamed } : {}) },
  );
  return {
    order: result.ordered.map((s) => s.peerId[0]),
    pool: result.pool,
    seconds: (s: Seller): number => result.scores.get(s)!.expectedSeconds,
    start: (s: Seller): number => result.scores.get(s)!.observedFirstTokenMs!,
    speed: (s: Seller): number | null => result.scores.get(s)!.observedTokensPerSecond,
  };
};
/** The part of those seconds that is generation: 500 tokens at the speed counted for the seller. */
const generationSeconds = (book: SellerHealthBook, s: Seller): number => {
  const routed = for500Tokens(book, [s]);
  return routed.seconds(s) - routed.start(s) / 1000;
};
const unstreamed = (book: SellerHealthBook, s: Seller, outputTokens: number, durationMs: number, times = 1): void => {
  for (let i = 0; i < times; i += 1) book.recordSuccess(s.peerId, s.serviceId, NOW, { firstTokenMs: durationMs, streamed: false, outputTokens });
};
const streamedAt = (book: SellerHealthBook, s: Seller, tokensPerSecond: number, firstTokenMs = 500): void =>
  book.recordSuccess(s.peerId, s.serviceId, NOW, { firstTokenMs, streamed: true, streamMs: 1000, outputTokens: tokensPerSecond });

describe('seller health', () => {
  it('a seller failing every request falls behind pricier healthy sellers within a few requests', () => {
    const book = new SellerHealthBook();
    const cheap = seller('a', 0.1, 0.3);
    const pricier = seller('b', 0.2, 0.6);
    expect(first([cheap, pricier], book)).toBe('a');
    book.recordFailure(cheap.peerId, 'model-x', NOW, 'HTTP 403');
    book.recordFailure(cheap.peerId, 'model-x', NOW, 'HTTP 403');
    const result = order([cheap, pricier], book);
    expect(result.ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
    expect(result.scores.get(cheap)!.unhealthy).toBe(true);
  });

  it('one blip does not knock a seller off the top, and failures fade without any timer', () => {
    const book = new SellerHealthBook();
    const cheap = seller('a', 0.1, 0.3);
    const pricier = seller('b', 0.2, 0.6);
    for (let i = 0; i < 10; i += 1) book.recordSuccess(cheap.peerId, 'model-x', NOW - 60_000, { firstTokenMs: 2000, streamed: true });
    book.recordFailure(cheap.peerId, 'model-x', NOW, 'HTTP 503');
    expect(first([cheap, pricier], book)).toBe('a');

    const broken = new SellerHealthBook();
    for (let i = 0; i < 6; i += 1) broken.recordFailure(cheap.peerId, 'model-x', NOW, 'HTTP 403');
    expect(order([cheap, pricier], broken).scores.get(cheap)!.unhealthy).toBe(true);
    expect(order([cheap, pricier], broken, { now: NOW + 4 * SELLER_HEALTH_HALF_LIFE_MS }).scores.get(cheap)!.unhealthy).toBe(false);
  });

  it('a recovered seller comes back as soon as it serves again', () => {
    const book = new SellerHealthBook();
    const cheap = seller('a', 0.1, 0.3);
    const pricier = seller('b', 0.3, 0.9);
    for (let i = 0; i < 4; i += 1) book.recordFailure(cheap.peerId, 'model-x', NOW, 'HTTP 403');
    expect(first([cheap, pricier], book)).toBe('b');
    for (let i = 0; i < 3; i += 1) book.recordSuccess(cheap.peerId, 'model-x', NOW, { firstTokenMs: 1500, streamed: true });
    expect(first([cheap, pricier], book)).toBe('a');
  });

  it('a much slower seller loses to a slightly pricier fast one; a much cheaper slow one still competes', () => {
    const book = new SellerHealthBook();
    const slow = seller('a', 0.1, 0.3);
    const fast = seller('b', 0.11, 0.33);
    const slowCheap = seller('c', 0.05, 0.2);
    for (let i = 0; i < 5; i += 1) {
      book.recordSuccess(slow.peerId, 'model-x', NOW, { firstTokenMs: 23_000, streamed: false, outputTokens: 50 });
      book.recordSuccess(fast.peerId, 'model-x', NOW, { firstTokenMs: 8_000, streamed: false, outputTokens: 50 });
      book.recordSuccess(slowCheap.peerId, 'model-x', NOW, { firstTokenMs: 23_000, streamed: false, outputTokens: 50 });
    }
    expect(order([slow, fast, slowCheap], book).ordered.map((s) => s.peerId[0])).toEqual(['b', 'c', 'a']);
  });

  it('spreads traffic among sellers close to the best, weighted toward the cheapest', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0.1, 0.3);
    const b = seller('b', 0.11, 0.33);
    const far = seller('c', 1, 3);
    const picks = { a: 0, b: 0, c: 0 } as Record<string, number>;
    for (let i = 0; i < 1000; i += 1) picks[first([a, b, far], book, () => i / 1000)!]! += 1;
    expect(picks['c']).toBe(0);
    expect(picks['a']).toBeGreaterThan(picks['b']!);
    expect(picks['b']).toBeGreaterThan(300);
  });

  it('explores a seller with no recent data on a small share of requests, keeping the usual order as fallback', () => {
    const book = new SellerHealthBook();
    const known = seller('a', 0.1, 0.3);
    const unknown = seller('b', 1, 3);
    book.recordSuccess(known.peerId, 'model-x', NOW, { firstTokenMs: 1000, streamed: true });
    const draws = [0.01];
    const result = orderAdaptiveRoutes([known, unknown], (s) => s, book, SHAPE, { now: NOW, random: () => draws.shift() ?? 0, explorationRate: 0.05 });
    expect(result.explored).toBe(unknown);
    expect(result.ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
    expect(orderAdaptiveRoutes([known, unknown], (s) => s, book, SHAPE, { now: NOW, random: () => 0.5, explorationRate: 0.05 }).explored).toBeNull();
  });

  it('cooling-down sellers go last; unhealthy ones before them', () => {
    const book = new SellerHealthBook();
    const cooling = seller('a', 0, 0, { coolingDown: true });
    const sick = seller('b', 0.01, 0.01);
    const fine = seller('c', 1, 3);
    for (let i = 0; i < 5; i += 1) book.recordFailure(sick.peerId, 'model-x', NOW, 'empty answer');
    expect(order([cooling, sick, fine], book).ordered.map((s) => s.peerId[0])).toEqual(['c', 'b', 'a']);
  });

  it('with no observations the order is plain price order, unpriced sellers last', () => {
    const book = new SellerHealthBook();
    const sellers = [seller('a', 1, 3), seller('b', null as unknown as number, null as unknown as number), seller('c', 0.1, 0.3), seller('d', 0, 0)];
    expect(orderAdaptiveRoutes(sellers, (s) => s, book, SHAPE, { now: NOW, spreadTolerance: 0, explorationRate: 0 }).ordered.map((s) => s.peerId[0]))
      .toEqual(['d', 'c', 'a', 'b']);
  });

  it('round-trips through persistence and drops malformed entries', () => {
    const book = new SellerHealthBook();
    book.recordSuccess(id('a'), 'model-x', NOW, { firstTokenMs: 3000, streamed: true, streamMs: 2000, outputTokens: 100 });
    book.recordFailure(id('a'), 'model-x', NOW, 'HTTP 403');
    const raw = JSON.parse(JSON.stringify([...book.serialize(NOW), ['junk', null], 7]));
    const restored = SellerHealthBook.parse(raw, NOW);
    const stats = restored.stats(id('a'), 'model-x', NOW)!;
    expect(stats.successes).toBeCloseTo(1);
    expect(stats.failures).toBeCloseTo(1);
    expect(stats.tokensPerSecond).toBeCloseTo(50);
    expect(restored.entries(NOW)).toHaveLength(1);
  });

  it('adaptive timeouts follow the seller’s own speed, within bounds, and need data first', () => {
    const book = new SellerHealthBook();
    expect(adaptiveFirstTokenTimeoutMs(book.stats(id('a'), 'm', NOW), 200, true)).toBeNull();
    for (let i = 0; i < 3; i += 1) book.recordSuccess(id('a'), 'm', NOW, { firstTokenMs: 6000, streamed: true });
    expect(adaptiveFirstTokenTimeoutMs(book.stats(id('a'), 'm', NOW), 200, true)).toBe(30_000);
    for (let i = 0; i < 3; i += 1) book.recordSuccess(id('c'), 'm', NOW, { firstTokenMs: 10_000, streamed: true });
    expect(adaptiveFirstTokenTimeoutMs(book.stats(id('c'), 'm', NOW), 200, true)).toBe(40_000);
    for (let i = 0; i < 3; i += 1) book.recordSuccess(id('d'), 'm', NOW, { firstTokenMs: 60_000, streamed: true });
    expect(adaptiveFirstTokenTimeoutMs(book.stats(id('d'), 'm', NOW), 200, true)).toBe(120_000);
  });

  it('a fast seller answering without a stream does not read as starting in 0 ms', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0, { serviceId: 'm' });
    // 64 tokens in 600 ms: at the default 50 tokens a second the generation alone would be 1.28 s, and at the
    // 100 to 107 the answers prove, at least the whole answer. At least a tenth of it counts as the start.
    unstreamed(book, a, 64, 600, 3);
    expect(book.stats(a.peerId, a.serviceId, NOW)!.firstTokenMs).toBeCloseTo(60);
  });

  it('with a measured speed, at least a tenth of an answer without a stream counts as its start', () => {
    const book = new SellerHealthBook();
    const b = seller('b', 0, 0, { serviceId: 'm' });
    // About 25 tokens a second measured on a stream, so 64 tokens would take 2.5 s: more than the 2 s answer.
    book.recordSuccess(b.peerId, b.serviceId, NOW, { firstTokenMs: 500, streamed: true, streamMs: 4000, outputTokens: 100 });
    unstreamed(book, b, 64, 2000);
    expect(book.stats(b.peerId, b.serviceId, NOW)!.firstTokenMs).toBeCloseTo(500 * 0.7 + 200 * 0.3);
  });

  it('a first-token time stuck at 0 ms comes back up with the next answers without a stream', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0, { serviceId: 'm' });
    book.recordSuccess(a.peerId, a.serviceId, NOW, { firstTokenMs: 0, streamed: true });
    unstreamed(book, a, 64, 600);
    expect(book.stats(a.peerId, a.serviceId, NOW)!.firstTokenMs).toBeCloseTo(60 * 0.3);
  });

  it('a seller answering without a stream at about the default speed keeps its lead over a slower one', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    // A answered 500 tokens without a stream in 10.5 s; at the default 50 tokens a second, 10 s of it is generation.
    // B streamed its first token after 1.5 s, with no measured speed. For a 500-token answer A expects about 11 s,
    // B 11.5 s.
    unstreamed(book, a, 500, 10_500);
    book.recordSuccess(b.peerId, 'model-x', NOW, { firstTokenMs: 1_500, streamed: true });
    const routed = for500Tokens(book, [a, b], {}); // Keep the production spread default.
    expect(routed.seconds(a)).toBeLessThan(routed.seconds(b));
    expect(routed.pool.map((s) => s.peerId[0]).sort()).toEqual(['a', 'b']);
  });

  it('an answer without a stream whose generation fits well inside it is split as before', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0, { serviceId: 'm' });
    const b = seller('b', 0, 0, { serviceId: 'm' });
    // Default speed: 50 tokens take 1 s of a 23 s answer.
    unstreamed(book, a, 50, 23_000);
    expect(book.stats(a.peerId, a.serviceId, NOW)!.firstTokenMs).toBe(22_000);
    // Measured 25 tokens a second: 10 tokens take 400 ms of a 2 s answer.
    book.recordSuccess(b.peerId, b.serviceId, NOW, { firstTokenMs: 500, streamed: true, streamMs: 4000, outputTokens: 100 });
    unstreamed(book, b, 10, 2000);
    expect(book.stats(b.peerId, b.serviceId, NOW)!.firstTokenMs).toBeCloseTo(500 * 0.7 + 1600 * 0.3);
  });

  it('a fast seller that never streams is counted at the speed its answers prove, and gets ahead of a slower one', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0), c = seller('c', 0, 0);
    // A answers 60 tokens in 600 ms without a stream: at least 100 tokens a second. B and C stream at 60 and 40,
    // so a seller with no speed of its own is counted at their median, 50. For 500 tokens B expects 0.5 s + 8.3 s.
    // At 50 tokens a second A would expect 0.06 s + 10 s; at the speed it proved, 0.06 s + 5 s.
    unstreamed(book, a, 60, 600, 3);
    for (let i = 0; i < 3; i += 1) { streamedAt(book, b, 60); streamedAt(book, c, 40); }
    const routed = for500Tokens(book, [c, b, a]);
    expect(routed.seconds(a)).toBeCloseTo(0.06 + 5);
    expect(routed.order).toEqual(['a', 'b', 'c']);
    // What it proved is kept apart from a speed measured on streams, which it still does not have.
    const stats = book.stats(a.peerId, 'model-x', NOW)!;
    expect(stats.provenTokensPerSecond).toBeCloseTo(100);
    expect(stats.tokensPerSecond).toBeNull();
  });

  it('a slow answer without a stream does not lower the speed counted for a seller', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    // 50 tokens in 23 s is 2.2 tokens a second over the whole answer, most of it the wait for the start. The seller
    // is still counted at the default 50: 22 s to start and 10 s for 500 tokens.
    unstreamed(book, a, 50, 23_000, 3);
    expect(for500Tokens(book, [a]).seconds(a)).toBeCloseTo(22 + 10);
  });

  it('a speed a seller proved replaces the one it reports only when it is higher', () => {
    const reports90 = (seed: string): Seller => seller(seed, 0, 0, { reported: { requests: 20, successRate: 1, tokensPerSecondP50: 90 } });
    const book = new SellerHealthBook();
    // 64 tokens in 1 s prove 64 tokens a second, which says nothing against the 90 the seller reports.
    const a = reports90('a');
    unstreamed(book, a, 64, 1000, 30);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 90);
    // The 64 is then not the speed routing counted, and is not given as one.
    expect(for500Tokens(book, [a]).speed(a)).toBeNull();
    // 60 tokens in 300 ms prove 200.
    const b = reports90('b');
    unstreamed(book, b, 60, 300, 30);
    expect(generationSeconds(book, b)).toBeCloseTo(500 / 200);
    expect(for500Tokens(book, [b]).speed(b)).toBeCloseTo(200);
  });

  it('a speed a seller proved raises a slower one measured on its streams, and slow answers do not lower that one', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    streamedAt(book, a, 25);
    // The stream proved 25 tokens in 1.5 s, 16.7 a second. 60 tokens in 600 ms prove 100, but one answer counts
    // for at most twice the 25 counted so far.
    unstreamed(book, a, 60, 600);
    expect(book.stats(a.peerId, 'model-x', NOW)!.provenTokensPerSecond).toBeCloseTo(0.7 * (25 / 1.5) + 0.3 * 50);
    unstreamed(book, a, 60, 600, 30);
    expect(book.stats(a.peerId, 'model-x', NOW)!.tokensPerSecond).toBeCloseTo(25);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 100);
    // Slow answers follow: what they prove falls under the measured 25, which stays the speed counted.
    unstreamed(book, a, 50, 23_000, 20);
    expect(book.stats(a.peerId, 'model-x', NOW)!.tokensPerSecond).toBeCloseTo(25);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 25);
  });

  it('a streaming request prefers a seller’s measured stream speed over faster buffered answers', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    // A alternates between 25 tok/s streams and 100 tok/s buffered answers; B streams at 40 tok/s.
    for (let i = 0; i < 6; i += 1) {
      streamedAt(book, a, 25);
      unstreamed(book, a, 60, 600);
      streamedAt(book, b, 40);
    }
    expect(book.stats(a.peerId, 'model-x', NOW)!.provenTokensPerSecond).toBeGreaterThan(40);
    // A streaming request trusts A's measured 25 tok/s stream speed and prefers B (40 tok/s).
    const streamed = for500Tokens(book, [a, b], { spreadTolerance: 0 }, true);
    expect(streamed.order).toEqual(['b', 'a']);
    // A non-streamed request uses A's higher proven throughput and prefers A.
    const buffered = for500Tokens(book, [a, b], { spreadTolerance: 0 }, false);
    expect(buffered.order).toEqual(['a', 'b']);

    // A fast seller with only buffered answers (no measured stream speed) still benefits from proven throughput on streaming requests.
    const bufferedOnly = seller('d', 0, 0), fastStreamer = seller('c', 0, 0);
    unstreamed(book, bufferedOnly, 60, 600, 3);
    streamedAt(book, fastStreamer, 60, 500);
    const streamedVsBufferedOnly = for500Tokens(book, [bufferedOnly, b, fastStreamer], { spreadTolerance: 0 }, true);
    expect(streamedVsBufferedOnly.seconds(bufferedOnly)).toBeCloseTo(0.06 + 500 / 100);
    expect(streamedVsBufferedOnly.order[0]).toBe('d');

    // The speed of its own that a score gives is the one it counted: none for a proven speed under the fallback.
    const slowBuffered = seller('e', 0, 0);
    unstreamed(book, slowBuffered, 50, 23_000, 3);
    expect(for500Tokens(book, [slowBuffered], {}, false).speed(slowBuffered)).toBeNull();
    expect(for500Tokens(book, [bufferedOnly], {}, true).speed(bufferedOnly)).toBeCloseTo(100);
    expect(for500Tokens(book, [a], {}, true).speed(a)).toBeCloseTo(25);
    expect(for500Tokens(book, [a], {}, false).speed(a)!).toBeGreaterThan(40);
  });

  it('long buffered replies do not displace a seller with a faster measured streaming start', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    // A streams at 50 tok/s after 0.5 s, then answers five long buffered replies (6,000 tokens in 60 s each).
    // Each counts 1 s as its start, which raises A's shared firstTokenMs to 0.92 s. B streams at 50 tok/s after 0.7 s.
    streamedAt(book, a, 50, 500);
    unstreamed(book, a, 6_000, 60_000, 5);
    for (let i = 0; i < 6; i += 1) streamedAt(book, b, 50, 700);
    expect(book.stats(a.peerId, 'model-x', NOW)!.firstTokenMs!).toBeCloseTo(916, 0);
    expect(book.stats(a.peerId, 'model-x', NOW)!.streamFirstTokenMs).toBeCloseTo(500);

    // For a 400-token stream, A stays at its measured 0.5 s start (8.5 s total) ahead of B (8.7 s) and in the pool.
    const streamed = orderAdaptiveRoutes(
      [a, b],
      (s) => s,
      book,
      { inputTokens: 1_000, outputTokens: 400, streamed: true },
      { now: NOW, random: () => 0, explorationRate: 0 },
    );
    expect(streamed.scores.get(a)!.expectedSeconds).toBeCloseTo(0.5 + 8);
    expect(streamed.scores.get(b)!.expectedSeconds).toBeCloseTo(0.7 + 8);
    expect(streamed.ordered.map((s) => s.peerId[0])).toEqual(['a', 'b']);
    expect(streamed.pool.map((s) => s.peerId[0])).toContain('a');
  });

  it('keeps the measured streaming timeout after fast buffered replies', () => {
    const book = new SellerHealthBook();
    const c = seller('c', 0, 0);
    for (let i = 0; i < 2; i += 1) streamedAt(book, c, 50, 10_000);
    unstreamed(book, c, 64, 600, 5);
    expect(adaptiveFirstTokenTimeoutMs(book.stats(c.peerId, c.serviceId, NOW), 400, true)).toBe(40_000);
  });

  it('slow answers without a stream do not lengthen the timeout for a streamed one', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    // A's streams start after 1 s, at 50 tokens a second. Its answers without a stream are 1,000 tokens in 40 s:
    // 20 s of generation, so 20 s count as their start, and the shared first-token time climbs to 16.8 s.
    for (let i = 0; i < 2; i += 1) streamedAt(book, a, 50, 1_000);
    unstreamed(book, a, 1_000, 40_000, 5);
    const stats = book.stats(a.peerId, a.serviceId, NOW)!;
    expect(stats.firstTokenMs!).toBeCloseTo(16_807, 0);
    // A stream of A's that has not started after the 30 s minimum is late: its streams still start after 1 s.
    expect(adaptiveFirstTokenTimeoutMs(stats, 400, true)).toBe(30_000);
    // An answer without a stream is timed on all of it: 4 x (16.8 s + 8 s for 400 tokens).
    expect(adaptiveFirstTokenTimeoutMs(stats, 400, false)).toBe(Math.round(4 * (stats.firstTokenMs! + 8_000)));
  });

  it('fast streams after restoring legacy state decay an established streaming deadline gradually', () => {
    const legacy = [[`${id('a')}|model-x`, {
      successes: 10,
      failures: 0,
      decayedAt: NOW,
      firstTokenMs: 20_000,
      tokensPerSecond: 50,
      lastSuccessAt: NOW,
      lastFailureAt: 0,
      lastFailureReason: null,
    }]];
    const book = SellerHealthBook.parse(legacy, NOW);
    const a = seller('a', 0, 0);
    // The saved record has a measured speed, so its 20 s are taken as its stream start too.
    expect(book.stats(a.peerId, a.serviceId, NOW)!.streamFirstTokenMs).toBe(20_000);
    // One fast post-upgrade stream (1 s): the stream start moves from 20 s to 14.3 s (57.2 s deadline).
    streamedAt(book, a, 50, 1_000);
    expect(adaptiveFirstTokenTimeoutMs(book.stats(a.peerId, a.serviceId, NOW), 400, true)).toBe(57_200);
    // A second fast stream moves the deadline gradually to 41.24 s (so a 35 s request still completes).
    streamedAt(book, a, 50, 1_000);
    expect(adaptiveFirstTokenTimeoutMs(book.stats(a.peerId, a.serviceId, NOW), 400, true)).toBe(41_240);
    // Continued fast streams eventually bring the deadline down to the 30 s floor.
    for (let i = 0; i < 6; i += 1) streamedAt(book, a, 50, 1_000);
    expect(adaptiveFirstTokenTimeoutMs(book.stats(a.peerId, a.serviceId, NOW), 400, true)).toBe(30_000);
  });

  it('network start-time fallback follows the request mode so unmeasured sellers do not jump ahead on buffered requests', () => {
    const book = new SellerHealthBook();
    const known = seller('a', 0, 0), unknown = seller('b', 0, 0);
    // Known seller streams at 50 tok/s after 0.5 s, then answers five slow-start buffered replies (1,000 tokens in 40 s).
    streamedAt(book, known, 50, 500);
    unstreamed(book, known, 1_000, 40_000, 5);
    const knownStats = book.stats(known.peerId, known.serviceId, NOW)!;
    expect(knownStats.firstTokenMs!).toBeGreaterThan(15_000);
    expect(knownStats.streamFirstTokenMs).toBeCloseTo(500);

    // Buffered request: unmeasured seller inherits the blended start median (~16.7 s), not 0.5 s, so known stays first.
    const buffered = for500Tokens(book, [unknown, known], { spreadTolerance: 0 }, false);
    expect(buffered.seconds(unknown)).toBeCloseTo(knownStats.firstTokenMs! / 1000 + 500 / 50);
    expect(buffered.order).toEqual(['a', 'b']);

    // Streaming request: unmeasured seller inherits the streaming start median (0.5 s).
    const streamed = for500Tokens(book, [unknown, known], { spreadTolerance: 0 }, true);
    expect(streamed.seconds(unknown)).toBeCloseTo(0.5 + 500 / 50);
    expect(streamed.order).toEqual(['a', 'b']);
  });

  it('accepts caller-constructed SellerHealthStats without provenTokensPerSecond', () => {
    const legacyStats: SellerHealthStats = {
      successes: 4,
      failures: 0,
      decayedAt: NOW,
      firstTokenMs: 1_000,
      tokensPerSecond: 50,
      lastSuccessAt: NOW,
      lastFailureAt: 0,
      lastFailureReason: null,
    };
    const score = scoreAdaptiveRoute(
      seller('a', 0, 0),
      legacyStats,
      { inputTokens: 1_000, outputTokens: 500, streamed: false },
      { firstTokenMs: 4_000, tokensPerSecond: 50 },
      NOW,
    );
    expect(score.expectedSeconds).toBeCloseTo(1 + 10);
    expect(adaptiveFirstTokenTimeoutMs(legacyStats, 400, false)).toBe(36_000);
    const streamedScore = scoreAdaptiveRoute(
      seller('a', 0, 0),
      legacyStats,
      { inputTokens: 1_000, outputTokens: 500, streamed: true },
      { firstTokenMs: 4_000, tokensPerSecond: 50 },
      NOW,
    );
    expect(streamedScore.expectedSeconds).toBeCloseTo(1 + 10);
    expect(adaptiveFirstTokenTimeoutMs(legacyStats, 400, true)).toBe(30_000);
  });

  it('a seller that slows down stops being counted at the speed it proved earlier', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    unstreamed(book, a, 60, 600, 3);
    unstreamed(book, b, 60, 600, 3);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 100);
    // 64 tokens in 3.2 s prove 20 tokens a second: after a dozen, A is back at the default 50.
    unstreamed(book, a, 64, 3200, 12);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 50);
    // B streams from now on, at 40 tokens a second: the speed measured on its streams takes over.
    for (let i = 0; i < 8; i += 1) streamedAt(book, b, 40);
    expect(generationSeconds(book, b)).toBeCloseTo(500 / 40);
  });

  it('a long answer without a stream does not read as a long wait for its start', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    // Both prove 100 tokens a second: A with 6,000 tokens in 60 s, B with 60 tokens in 0.6 s. Generation at that
    // speed fills each answer, so a tenth of it counts as the start, up to 1 s: 1 s for A, not 6 s.
    unstreamed(book, a, 6_000, 60_000, 3);
    unstreamed(book, b, 60, 600, 3);
    expect(book.stats(a.peerId, 'model-x', NOW)!.firstTokenMs).toBeCloseTo(1_000);
    const routed = for500Tokens(book, [a, b], {}); // Keep the production spread default.
    expect(routed.seconds(a)).toBeCloseTo(1 + 5);
    expect(routed.seconds(b)).toBeCloseTo(0.06 + 5);
    // Equally fast sellers share the traffic whatever the length of the answers they gave before.
    expect(routed.pool.map((s) => s.peerId[0]).sort()).toEqual(['a', 'b']);
  });

  it('one answer that came back in no time at most doubles the speed counted for a seller, and fades', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    // 64 tokens in 1 ms read as 64,000 tokens a second. It counts for twice the default 50.
    unstreamed(book, a, 64, 1);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 100);
    // The usual answers follow, 64 tokens in 1.6 s (40 a second): after six the seller is back at the default.
    unstreamed(book, a, 64, 1600, 6);
    expect(generationSeconds(book, a)).toBeCloseTo(500 / 50);
  });

  it('an answer without a stream with too few tokens, or timed at 0 ms, proves no speed', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    unstreamed(book, a, 19, 100);
    unstreamed(book, b, 64, 0);
    // Both stay at the default 50 tokens a second: 19 tokens in 100 ms would otherwise read as 190, and 0 ms as no time at all.
    for (const s of [a, b]) expect(generationSeconds(book, s)).toBeCloseTo(500 / 50);
  });

  it('non-finite or negative output token counts do not poison latency or speed', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0), c = seller('c', 0, 0);
    book.recordSuccess(a.peerId, a.serviceId, NOW, { firstTokenMs: 1_000, streamed: false, outputTokens: Number.NaN });
    book.recordSuccess(b.peerId, b.serviceId, NOW, { firstTokenMs: 1_000, streamed: false, outputTokens: -50 });
    book.recordSuccess(c.peerId, c.serviceId, NOW, { firstTokenMs: 500, streamMs: 1_000, streamed: true, outputTokens: Number.POSITIVE_INFINITY });
    expect(book.stats(a.peerId, a.serviceId, NOW)).toMatchObject({ firstTokenMs: 1_000, provenTokensPerSecond: null });
    expect(book.stats(b.peerId, b.serviceId, NOW)).toMatchObject({ firstTokenMs: 1_000, provenTokensPerSecond: null });
    expect(book.stats(c.peerId, c.serviceId, NOW)).toMatchObject({ firstTokenMs: 500, streamFirstTokenMs: 500, tokensPerSecond: null, provenTokensPerSecond: null });
  });

  it('an answer with no time for its start, or for all of it, proves no speed', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0), b = seller('b', 0, 0);
    // Sent while the seller's payment channel was opening: counted as a success, with no first-token time.
    book.recordSuccess(a.peerId, a.serviceId, NOW, { firstTokenMs: null, streamed: false, outputTokens: 64 });
    expect(book.stats(a.peerId, a.serviceId, NOW)).toMatchObject({ successes: 1, firstTokenMs: null, provenTokensPerSecond: null });
    // A stream without one still measures the stream's speed, but its whole time is unknown.
    book.recordSuccess(b.peerId, b.serviceId, NOW, { firstTokenMs: null, streamed: true, streamMs: 1_000, outputTokens: 64 });
    expect(book.stats(b.peerId, b.serviceId, NOW)).toMatchObject({ tokensPerSecond: 64, provenTokensPerSecond: null });
  });

  it('a stream delivered in one frame proves a speed over its whole time, and measures none', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    // 60 tokens arrive at once after 600 ms: the stream itself lasted 0 ms, which measures nothing.
    book.recordSuccess(a.peerId, a.serviceId, NOW, { firstTokenMs: 600, streamed: true, streamMs: 0, outputTokens: 60 });
    expect(book.stats(a.peerId, a.serviceId, NOW)).toMatchObject({ tokensPerSecond: null, firstTokenMs: 600, streamFirstTokenMs: 600 });
    expect(book.stats(a.peerId, a.serviceId, NOW)!.provenTokensPerSecond).toBeCloseTo(100);
  });

  it('the timeout for an answer without a stream is not shortened by the speed a seller proved', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    // 3,000 tokens in 40 s prove 75 tokens a second, and the start reads as 1 s. A request with no token limit is
    // expected to be 400 tokens: at the default 50 the timeout is 4 x (1 s + 8 s). At 75 it would be
    // 4 x (1 s + 5.3 s), which is under the 30 s minimum.
    unstreamed(book, a, 3_000, 40_000, 3);
    expect(adaptiveFirstTokenTimeoutMs(book.stats(a.peerId, 'model-x', NOW), 400, false)).toBe(36_000);
  });

  it('a proved speed and measured stream start survive persistence, and malformed or missing values are dropped', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0, 0);
    streamedAt(book, a, 50, 500);
    unstreamed(book, a, 60, 600, 30);
    const raw = JSON.parse(JSON.stringify(book.serialize(NOW))) as Array<[string, Record<string, unknown>]>;
    const restored = () => SellerHealthBook.parse(raw, NOW).stats(id('a'), 'model-x', NOW)!;
    expect(restored().provenTokensPerSecond).toBeCloseTo(100);
    expect(restored().streamFirstTokenMs).toBeCloseTo(500);
    for (const malformed of [0, -5, 'fast', null]) {
      raw[0]![1]['provenTokensPerSecond'] = malformed;
      expect(restored().provenTokensPerSecond).toBeNull();
    }
    for (const malformed of [-5, 'fast', null]) {
      raw[0]![1]['streamFirstTokenMs'] = malformed;
      expect(restored().streamFirstTokenMs).toBeNull();
    }
    // A state file written before these figures existed: a seller with a measured speed has streamed, so its
    // stream start goes on from the first-token time it was part of. Without one, it is still unknown.
    delete raw[0]![1]['provenTokensPerSecond'];
    delete raw[0]![1]['streamFirstTokenMs'];
    expect(restored().provenTokensPerSecond).toBeNull();
    expect(restored().firstTokenMs).not.toBeNull();
    expect(restored().streamFirstTokenMs).toBe(restored().firstTokenMs);
    delete raw[0]![1]['tokensPerSecond'];
    expect(restored().streamFirstTokenMs).toBeNull();

    // A record saved since: a measured speed and no stream start (its streams went out while a payment channel
    // was opening, so none was timed). The start it has is an estimate for an answer without a stream, and is
    // not taken for a stream's.
    const saved = new SellerHealthBook();
    saved.recordSuccess(a.peerId, a.serviceId, NOW, { firstTokenMs: null, streamed: true, streamMs: 1_000, outputTokens: 64 });
    unstreamed(saved, a, 50, 23_000);
    const reloaded = SellerHealthBook.parse(JSON.parse(JSON.stringify(saved.serialize(NOW))), NOW).stats(a.peerId, a.serviceId, NOW)!;
    expect(reloaded).toMatchObject({ tokensPerSecond: 64, firstTokenMs: saved.stats(a.peerId, a.serviceId, NOW)!.firstTokenMs, streamFirstTokenMs: null });
    expect(reloaded.firstTokenMs).toBeGreaterThan(20_000);
  });

  it('keeps each conversation on one seller while different conversations spread', () => {
    const book = new SellerHealthBook();
    const sellers = [seller('a', 0.1, 0.3), seller('b', 0.11, 0.33), seller('c', 0.105, 0.31)];
    const pick = (key: string) => orderAdaptiveRoutes(sellers, (s) => s, book, SHAPE, { now: NOW, affinityKey: key, random: Math.random }).ordered[0]!.peerId[0];
    for (let turn = 0; turn < 20; turn += 1) expect(pick('conversation-1')).toBe(pick('conversation-1'));
    const spread = new Set(Array.from({ length: 60 }, (_, i) => pick(`conversation-${i}`)));
    expect(spread.size).toBe(3);
  });

  it('a conversation stays put when another seller joins or leaves the pool, unless its own seller leaves', () => {
    const book = new SellerHealthBook();
    const a = seller('a', 0.1, 0.3), b = seller('b', 0.1, 0.3), c = seller('c', 0.1, 0.3);
    const pick = (sellers: Seller[], key: string) => orderAdaptiveRoutes(sellers, (s) => s, book, SHAPE, { now: NOW, affinityKey: key }).ordered[0]!.peerId[0];
    let moved = 0;
    for (let i = 0; i < 200; i += 1) {
      const before = pick([a, b], `k${i}`);
      const after = pick([a, b, c], `k${i}`);
      if (after !== before && after !== 'c') moved += 1;
    }
    expect(moved).toBe(0);
  });

  it('spreads only across sellers with an open channel; a new reserve only for a clearly better seller', () => {
    const book = new SellerHealthBook();
    const open = seller('a', 0.11, 0.33, { channelOpen: true });
    const closedCheaper = seller('b', 0.1, 0.3, { channelOpen: false });
    const firsts = new Set(Array.from({ length: 50 }, (_, i) => order([open, closedCheaper], book, { random: () => i / 50 }).ordered[0]!.peerId[0]));
    expect([...firsts]).toEqual(['a']);
    const closedMuchCheaper = seller('c', 0.001, 0.001, { channelOpen: false });
    const shape = { inputTokens: 500_000, outputTokens: 200 };
    expect(orderAdaptiveRoutes([open, closedMuchCheaper], (s) => s, book, shape, { now: NOW, explorationRate: 0 }).ordered[0]!.peerId[0]).toBe('c');
  });

  it('never probes a seller that would need a new reserve, nor during a conversation', () => {
    const book = new SellerHealthBook();
    const known = seller('a', 0.1, 0.3, { channelOpen: true });
    const stranger = seller('b', 1, 3, { channelOpen: false });
    book.recordSuccess(known.peerId, 'model-x', NOW, { firstTokenMs: 1000, streamed: true });
    expect(orderAdaptiveRoutes([known, stranger], (s) => s, book, SHAPE, { now: NOW, random: () => 0, explorationRate: 1 }).explored).toBeNull();
    const idle = seller('c', 1, 3, { channelOpen: true });
    expect(orderAdaptiveRoutes([known, idle], (s) => s, book, SHAPE, { now: NOW, random: () => 0, explorationRate: 1, affinityKey: 'chat' }).explored).toBeNull();
    expect(orderAdaptiveRoutes([known, idle], (s) => s, book, SHAPE, { now: NOW, random: () => 0, explorationRate: 1 }).explored).toBe(idle);
  });

  it('a seller failing on one model starts behind on a model the buyer has not used with it yet', () => {
    const book = new SellerHealthBook();
    const flaky = seller('a', 0.1, 0.3, { serviceId: 'other-model' });
    const fine = seller('b', 0.12, 0.36, { serviceId: 'other-model' });
    for (let i = 0; i < 6; i += 1) book.recordFailure(flaky.peerId, 'model-x', NOW, 'HTTP 403');
    expect(first([flaky, fine], book)).toBe('b');
    expect(book.stats(flaky.peerId, 'other-model', NOW)!.failures).toBeCloseTo(3);
    expect(book.stats(flaky.peerId, 'other-model', NOW)!.firstTokenMs).toBeNull();
  });

  it('a seller already at its advertised capacity for this buyer is not drawn and goes after sellers with room', () => {
    const book = new SellerHealthBook();
    const full = seller('a', 0.1, 0.3, { saturated: true });
    const roomy = seller('b', 0.105, 0.31);
    const roomier = seller('c', 0.106, 0.31);
    for (let i = 0; i < 20; i += 1) {
      const ordered = order([full, roomy, roomier], book, { random: () => i / 20 }).ordered.map((s) => s.peerId[0]);
      expect(ordered[0]).not.toBe('a');
      expect(ordered.indexOf('a')).toBe(2);
    }
  });

  it('never probes a seller already at its advertised capacity', () => {
    const book = new SellerHealthBook();
    const known = seller('a', 0.1, 0.3, { channelOpen: true });
    const full = seller('b', 1, 3, { channelOpen: true, saturated: true });
    book.recordSuccess(known.peerId, 'model-x', NOW, { firstTokenMs: 1000, streamed: true });
    const result = orderAdaptiveRoutes([known, full], (s) => s, book, SHAPE, { now: NOW, random: () => 0, explorationRate: 1 });
    expect(result.explored).toBeNull();
    expect(result.ordered.map((s) => s.peerId[0])).toEqual(['a', 'b']);
  });

  it('the only open-channel seller in the pool goes first even when a seller needing a new channel scores better', () => {
    const book = new SellerHealthBook();
    const closedLeader = seller('a', 0.1, 0.3, { channelOpen: false });
    const openAlternative = seller('b', 0.13, 0.39, { channelOpen: true });
    const result = order([closedLeader, openAlternative], book);
    expect(result.scores.get(closedLeader)!.score).toBeLessThan(result.scores.get(openAlternative)!.score);
    expect(result.pool).toEqual([openAlternative]);
    expect(result.ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
  });
});

describe('seller first-token time after a slow answer', () => {
  const MINUTE = 60_000;
  const stream = (book: SellerHealthBook, s: Seller, firstTokenMs: number | null, at = NOW, times = 1): void => {
    for (let i = 0; i < times; i += 1) book.recordSuccess(s.peerId, s.serviceId, at, { firstTokenMs, streamed: true, streamMs: 4_000, outputTokens: 200 });
  };
  /** Routes a stream at `at`, with the production spread and no probes, while the other seller keeps answering. */
  const route = (book: SellerHealthBook, sellers: Seller[], at = NOW, streamed = true) =>
    order(sellers, book, { now: at }, { ...SHAPE, streamed });
  const poolOf = (result: ReturnType<typeof route>) => result.pool.map((s) => s.peerId[0]).sort();

  it('one slow answer does not put a fast seller behind a slower one, streamed or not', () => {
    const fast = seller('a', 0.1, 0.3), slower = seller('b', 0.1, 0.3);
    for (const streamed of [true, false]) {
      const book = new SellerHealthBook();
      const answer = (s: Seller, firstTokenMs: number, times: number): void => {
        for (let i = 0; i < times; i += 1) book.recordSuccess(s.peerId, s.serviceId, NOW, { firstTokenMs, streamed });
      };
      answer(fast, 200, 10);
      answer(slower, 1_000, 10);
      answer(fast, 15_000, 1);
      const result = route(book, [slower, fast], NOW, streamed);
      expect(result.ordered.map((s) => s.peerId[0])).toEqual(['a', 'b']);
      expect(poolOf(result)).toEqual(['a', 'b']);
    }
  });

  it('several slow answers at once, as requests held together give, still leave a fast seller its share of the traffic', () => {
    const book = new SellerHealthBook();
    const fast = seller('a', 0.1, 0.3), slower = seller('b', 0.1, 0.3);
    stream(book, fast, 200, NOW, 10);
    stream(book, slower, 1_000, NOW, 10);
    stream(book, fast, 15_000, NOW, 3);
    expect(poolOf(route(book, [slower, fast]))).toEqual(['a', 'b']);
  });

  it('a seller that turns slow falls behind and out of the traffic within a few answers', () => {
    const book = new SellerHealthBook();
    const turned = seller('a', 0.1, 0.3), steady = seller('b', 0.1, 0.3);
    stream(book, turned, 200, NOW, 10);
    stream(book, steady, 1_000, NOW, 10);
    stream(book, turned, 15_000, NOW, 4);
    expect(route(book, [turned, steady]).ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
    stream(book, turned, 15_000, NOW, 6);
    expect(poolOf(route(book, [turned, steady]))).toEqual(['b']);
  });

  it('a seller whose only answer was slow gets traffic again long before its record expires, and keeps it once it is fast', () => {
    const book = new SellerHealthBook();
    const starved = seller('a', 0.1, 0.3), other = seller('b', 0.1, 0.3);
    stream(book, starved, 15_000);
    stream(book, other, 500);
    expect(poolOf(route(book, [starved, other]))).toEqual(['b']);
    // Only the other seller is used from here on. A restart in between keeps the age of the slow answer.
    const later = NOW + 90 * MINUTE;
    stream(book, other, 500, later);
    const restored = SellerHealthBook.parse(JSON.parse(JSON.stringify(book.serialize(later))), later);
    expect(poolOf(route(restored, [starved, other], later))).toEqual(['a', 'b']);
    // The first answer it gives then replaces the old one, which must not lock it out again.
    stream(restored, starved, 500, later);
    expect(poolOf(route(restored, [starved, other], later))).toEqual(['a', 'b']);
  });

  it('an answer without a first-token time does not make the old slow one count as new', () => {
    const book = new SellerHealthBook();
    const starved = seller('a', 0.1, 0.3), other = seller('b', 0.1, 0.3);
    stream(book, starved, 15_000);
    const later = NOW + 90 * MINUTE;
    stream(book, other, 500, later);
    // Sent while its payment channel was opening: a success with no time for its start.
    stream(book, starved, null, later);
    expect(poolOf(route(book, [starved, other], later))).toEqual(['a', 'b']);
  });

  it('answers without a stream do not keep an old slow stream start alive', () => {
    const book = new SellerHealthBook();
    const starved = seller('a', 0.1, 0.3), other = seller('b', 0.1, 0.3);
    stream(book, starved, 15_000);
    const later = NOW + 90 * MINUTE;
    stream(book, other, 500, later);
    book.recordSuccess(starved.peerId, starved.serviceId, later, { firstTokenMs: 500, streamed: false });
    expect(poolOf(route(book, [starved, other], later))).toEqual(['a', 'b']);
  });

  it('a seller that is slow every time stays behind a fast one, and falls back again after each new try', () => {
    const book = new SellerHealthBook();
    const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
    stream(book, slow, 15_000, NOW, 5);
    for (let at = NOW; at <= NOW + 240 * MINUTE; at += 5 * MINUTE) {
      stream(book, fast, 500, at);
      const result = route(book, [slow, fast], at);
      expect(result.ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
      if (!result.pool.includes(slow)) continue;
      stream(book, slow, 15_000, at);
      expect(poolOf(route(book, [slow, fast], at))).toEqual(['b']);
    }
  });

  it('a slow time a seller reports does not keep it out after its own slow answer has faded', () => {
    const book = new SellerHealthBook();
    // The 9 s are the median over all its buyers. Conversations carry an affinity key, so none of them probes it.
    const slow = seller('a', 0.1, 0.3, { channelOpen: true, reported: { requests: 100, successRate: 1, firstTokenMsP50: 9_000 } });
    const fast = seller('b', 0.1, 0.3, { channelOpen: true });
    stream(book, slow, 15_000);
    stream(book, fast, 500, NOW, 10);
    const poolAt = (minutes: number) => {
      const at = NOW + minutes * MINUTE;
      stream(book, fast, 500, at);
      return poolOf(order([slow, fast], book, { now: at, affinityKey: `chat-${minutes}`, explorationRate: 1 }, { inputTokens: 1_000, outputTokens: 50, streamed: true }));
    };
    expect(poolAt(30)).toEqual(['b']);
    expect(poolAt(180)).toEqual(['a', 'b']);
    // Until the buyer has measured it, what it reports still counts.
    const unmeasured = route(new SellerHealthBook(), [slow]).scores.get(slow)!;
    expect(unmeasured.observedFirstTokenMs).toBeNull();
    expect(unmeasured.expectedSeconds).toBeCloseTo(9 + 200 / 50);
  });

  it('only a slow start fades, and the answer timeout keeps counting the recorded one', () => {
    const book = new SellerHealthBook();
    const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
    stream(book, slow, 20_000, NOW, 2);
    stream(book, fast, 500, NOW, 2);
    const later = NOW + 120 * MINUTE;
    stream(book, slow, 20_000, later);
    expect(route(book, [slow, fast], later).scores.get(fast)!.observedFirstTokenMs).toBeCloseTo(500);
    const idle = book.stats(slow.peerId, slow.serviceId, later)!;
    expect(adaptiveFirstTokenTimeoutMs({ ...idle, successes: 2 }, 200, true)).toBe(80_000);
    const muchLater = later + 120 * MINUTE;
    expect(adaptiveFirstTokenTimeoutMs({ ...book.stats(slow.peerId, slow.serviceId, muchLater)!, successes: 2 }, 200, true)).toBe(80_000);
  });

  it('a buyer with a request every 15 minutes still comes back to a seller whose only answer was slow', () => {
    for (const streamed of [true, false]) {
      for (const thirdIsSlow of [false, true]) {
        let book = new SellerHealthBook();
        const starved = seller('a', 0.1, 0.3, { channelOpen: true }), other = seller('b', 0.1, 0.3, { channelOpen: true });
        const third = seller('c', 0.1, 0.3, { channelOpen: true });
        const sellers = thirdIsSlow ? [starved, other, third] : [starved, other];
        const answer = (s: Seller, firstTokenMs: number, at: number): void =>
          book.recordSuccess(s.peerId, s.serviceId, at, { firstTokenMs, streamed });
        answer(starved, 15_000, NOW);
        answer(other, 500, NOW);
        const rejoined: number[] = [];
        for (let minutes = 15; minutes <= 25 * 60; minutes += 15) {
          const at = NOW + minutes * MINUTE;
          // The only recent sample can be another seller's slow one.
          if (thirdIsSlow) answer(third, 15_000, at - MINUTE);
          // Each request is a new conversation, so none of them probes, and every record is stale when it is routed.
          const result = order(sellers, book, { now: at, affinityKey: `chat-${minutes}`, explorationRate: 1 }, { ...SHAPE, streamed });
          if (result.pool.includes(starved)) rejoined.push(minutes);
          answer(other, 500, at);
          // Restarts drop a record after a day without an answer; a buyer that keeps running holds on to it.
          if (minutes <= 12 * 60) book = SellerHealthBook.parse(JSON.parse(JSON.stringify(book.serialize(at))), at);
        }
        expect(rejoined[0]).toBe(30);
        expect(rejoined).toHaveLength(99);
      }
    }
  });

  it('a seller that is slow at every new try is tried ever less often, and still comes back within a day once it is fast', () => {
    for (const everyMinutes of [1, 15]) {
      const book = new SellerHealthBook();
      const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
      const sellers = [slow, fast];
      const serve = (minutes: number, slowMs: number): Seller => {
        const at = NOW + minutes * MINUTE;
        const picked = order(sellers, book, { now: at, affinityKey: `chat-${minutes}` }, { ...SHAPE, streamed: true }).ordered[0]!;
        stream(book, picked, picked === slow ? slowMs : 500, at);
        return picked;
      };
      stream(book, slow, 15_000);
      stream(book, fast, 500);
      const days = 7 * 24 * 60;
      let slowServed = 0;
      for (let minutes = everyMinutes; minutes <= days; minutes += everyMinutes) if (serve(minutes, 15_000) === slow) slowServed += 1;
      expect(slowServed).toBeGreaterThan(0);
      expect(slowServed / (days / everyMinutes)).toBeLessThan(0.1);
      // From here on it is fast. It gets a request within a day, and a fair share of them after that.
      let back = 0;
      let served = 0;
      for (let minutes = days + everyMinutes; minutes <= days + 2 * 24 * 60; minutes += everyMinutes) {
        if (serve(minutes, 500) !== slow) continue;
        back ||= minutes - days;
        if (minutes > days + 24 * 60) served += 1;
      }
      expect(back).toBeGreaterThan(0);
      expect(back).toBeLessThan(24 * 60);
      expect(served / (24 * 60 / everyMinutes)).toBeGreaterThan(0.3);
    }
  });

  it('one fast answer after a pause does not shorten the answer timeout of a slow seller', () => {
    const slow = seller('a', 0.1, 0.3);
    for (const [firstTokenMs, expected] of [[35_000, 99_200], [20_000, 57_200]] as const) {
      const book = new SellerHealthBook();
      for (let i = 0; i < 10; i += 1) stream(book, slow, firstTokenMs, NOW + i * MINUTE);
      const later = NOW + 39 * MINUTE;
      stream(book, slow, 1_000, later);
      const restored = SellerHealthBook.parse(JSON.parse(JSON.stringify(book.serialize(later))), later);
      for (const streamed of [true, false]) {
        const stats = restored.stats(slow.peerId, slow.serviceId, later)!;
        expect(stats.successes).toBeGreaterThan(2);
        expect(adaptiveFirstTokenTimeoutMs(stats, 0, streamed)).toBe(expected);
      }
    }
  });

  it('several slow answers lengthen the answer timeout at once, whatever routing counts', () => {
    const book = new SellerHealthBook();
    const turned = seller('a', 0.1, 0.3);
    stream(book, turned, 1_000, NOW, 2);
    stream(book, turned, 20_000, NOW, 5);
    const stats = book.stats(turned.peerId, turned.serviceId, NOW)!;
    expect(stats.streamFirstTokenMs).toBeCloseTo(16_807, 0);
    expect(adaptiveFirstTokenTimeoutMs(stats, 0, true)).toBe(67_227);
    expect(route(book, [turned]).scores.get(turned)!.observedFirstTokenMs).toBeLessThan(7_000);
  });

  it('a slow start fades with the half-life the book was made with, and scoring one seller agrees with ordering', () => {
    const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
    for (const halfLifeMinutes of [1, 15, 60]) {
      const book = new SellerHealthBook(halfLifeMinutes * MINUTE);
      const later = NOW + 15 * MINUTE;
      stream(book, slow, 15_000);
      stream(book, fast, 500, later);
      const ordered = route(book, [slow, fast], later);
      const expected = 500 + 14_500 * 0.5 ** (15 / halfLifeMinutes);
      expect(ordered.scores.get(slow)!.observedFirstTokenMs).toBeCloseTo(expected);
      const stats = [slow, fast].map((s) => book.stats(s.peerId, s.serviceId, later));
      const direct = scoreAdaptiveRoute(slow, stats[0]!, { ...SHAPE, streamed: true }, networkSpeed(stats, true), later, undefined, book.halfLifeMs);
      expect(direct).toEqual(ordered.scores.get(slow));
    }
  });

  it('a saved record with a malformed or future start for routing falls back to the typical one', () => {
    const book = new SellerHealthBook();
    const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
    stream(book, slow, 15_000);
    stream(book, fast, 500);
    const counted = (start: unknown): number => {
      const raw = JSON.parse(JSON.stringify(book.serialize(NOW))) as Array<[string, Record<string, unknown>]>;
      raw[0]![1]['routingStreamStart'] = start;
      return route(SellerHealthBook.parse(raw, NOW), [slow, fast]).scores.get(slow)!.observedFirstTokenMs!;
    };
    for (const malformed of [undefined, null, 7, {}, { ms: -1, at: NOW }, { ms: 'slow', at: NOW }, { ms: 5, at: null }]) expect(counted(malformed)).toBeCloseTo(15_000);
    expect(counted({ ms: 9_000, at: NOW + 60 * MINUTE })).toBeCloseTo(9_000);
  });

  it('one fast answer after a pause does not hide that a slow seller is still slow', () => {
    for (const streamed of [true, false]) {
      const book = new SellerHealthBook();
      const slow = seller('a', 0.1, 0.3), steady = seller('b', 0.1, 0.3);
      const answer = (s: Seller, firstTokenMs: number, at: number): void =>
        book.recordSuccess(s.peerId, s.serviceId, at, { firstTokenMs, streamed });
      for (let i = 0; i < 10; i += 1) { answer(slow, 20_000, NOW); answer(steady, 8_000, NOW); }
      const later = NOW + 60 * MINUTE;
      answer(steady, 8_000, later);
      const ranked = (from: SellerHealthBook) => route(from, [slow, steady], later, streamed).ordered.map((s) => s.peerId[0]);
      answer(slow, 1_000, later);
      expect(ranked(book)).toEqual(['a', 'b']);
      const restored = SellerHealthBook.parse(JSON.parse(JSON.stringify(book.serialize(later))), later);
      for (const current of [book, restored]) {
        for (let i = 0; i < 2; i += 1) {
          current.recordSuccess(slow.peerId, slow.serviceId, later, { firstTokenMs: 20_000, streamed });
          expect(ranked(current)).toEqual(['b', 'a']);
        }
      }
    }
  });

  it('answers a bit faster than before are not taken for a recovery after one very fast one', () => {
    const book = new SellerHealthBook();
    const slow = seller('a', 0.1, 0.3), steady = seller('b', 0.1, 0.3);
    stream(book, slow, 30_000, NOW, 10);
    stream(book, steady, 5_000, NOW, 10);
    const later = NOW + 60 * MINUTE;
    stream(book, steady, 5_000, later, 3);
    stream(book, slow, 1_000, later);
    stream(book, slow, 9_000, later, 2);
    expect(route(book, [slow, steady], later).ordered.map((s) => s.peerId[0])).toEqual(['b', 'a']);
  });

  it('a slow seller that really recovered stays ahead after a few fast answers, also when one is slow later', () => {
    const book = new SellerHealthBook();
    const recovered = seller('a', 0.1, 0.3), steady = seller('b', 0.1, 0.3);
    stream(book, recovered, 20_000, NOW, 10);
    const later = NOW + 60 * MINUTE;
    stream(book, steady, 8_000, later, 10);
    stream(book, recovered, 1_000, later, 8);
    expect(route(book, [recovered, steady], later).scores.get(recovered)!.observedFirstTokenMs).toBeLessThan(1_100);
    stream(book, recovered, 20_000, later);
    expect(route(book, [recovered, steady], later).ordered.map((s) => s.peerId[0])).toEqual(['a', 'b']);
  });

  it('a record saved before routing kept its own start ages from when it was saved, not from later answers without one', () => {
    const slow = seller('a', 0.1, 0.3), fast = seller('b', 0.1, 0.3);
    const legacy = [[`${slow.peerId}|model-x`, {
      successes: 5, failures: 0, decayedAt: NOW, firstTokenMs: 15_000, streamFirstTokenMs: 15_000, tokensPerSecond: 50,
      lastSuccessAt: NOW, lastFailureAt: 0, lastFailureReason: null,
    }]];
    const later = NOW + 60 * MINUTE;
    const faded = 500 + 14_500 * 0.5 ** 4;
    for (const [timing, streamed] of [
      [{ firstTokenMs: 1_000, streamed: false }, true],
      [{ firstTokenMs: null, streamed: true }, true],
      [{ firstTokenMs: null, streamed: false }, false],
    ] as const) {
      const book = SellerHealthBook.parse(legacy, NOW);
      stream(book, fast, 500, later);
      book.recordSuccess(slow.peerId, slow.serviceId, later, timing);
      const reloaded = SellerHealthBook.parse(JSON.parse(JSON.stringify(book.serialize(later))), later);
      for (const from of [book, reloaded]) {
        expect(route(from, [slow, fast], later, streamed).scores.get(slow)!.observedFirstTokenMs).toBeCloseTo(faded);
      }
    }
  });
});
