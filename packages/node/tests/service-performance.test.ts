import { describe, expect, it, vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import { encodeHttpRequest } from '../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { MessageType } from '../src/types/protocol.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { VerificationMux } from '../src/verification/index.js';
import { ServicePerformanceTracker } from '../src/health/service-performance.js';
import { StreamOutcome } from '../src/health/stream-outcome.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, getMetadataCodec } from '../src/discovery/metadata-codec.js';
import { validateMetadata } from '../src/discovery/metadata-validator.js';
import { mergeProviderAnnouncements, type PeerMetadata, type ProviderAnnouncement } from '../src/discovery/peer-metadata.js';
import { buildNetworkServiceOffers } from '../src/discovery/service-catalog.js';
import { MIN_REPORTED_REQUESTS, SELLER_SUCCESS_PRIOR, SellerHealthBook, orderAdaptiveRoutes, scoreAdaptiveRoute } from '../src/routing/seller-health.js';

const NOW = 1_800_000_000_000;

describe('ServicePerformanceTracker', () => {
  it('reports requests, success rate, first-token percentiles and speed over the last hour', () => {
    const tracker = new ServicePerformanceTracker();
    tracker.record('openai', 'm1', { ok: true }, NOW - 2 * 60 * 60_000);
    for (let i = 10; i >= 1; i -= 1) {
      tracker.record('openai', 'm1', { ok: true, firstTokenMs: i * 100, streamMs: 2_000, outputTokens: 100 }, NOW - i * 1_000);
    }
    tracker.record('openai', 'm1', { ok: false }, NOW);

    const performance = tracker.performance('openai', 'm1', NOW)!;
    expect(performance).toMatchObject({ requests: 11, successRate: 0.9091 });
    // Percentiles come from log-scale bins 10% wide.
    expect(performance.firstTokenMsP50).toBeGreaterThan(500 * 0.94);
    expect(performance.firstTokenMsP50).toBeLessThan(500 * 1.06);
    expect(performance.firstTokenMsP90).toBeGreaterThan(900 * 0.94);
    expect(performance.firstTokenMsP90).toBeLessThan(900 * 1.06);
    expect(performance.tokensPerSecondP50).toBeGreaterThan(50 * 0.94);
    expect(performance.tokensPerSecondP50).toBeLessThan(50 * 1.06);
  });

  it('leaves out speed it cannot judge: unstreamed answers, short answers and failures', () => {
    const tracker = new ServicePerformanceTracker();
    tracker.record('openai', 'm1', { ok: true, outputTokens: 500 }, NOW);
    tracker.record('openai', 'm1', { ok: true, firstTokenMs: 300, streamMs: 100, outputTokens: 5 }, NOW);
    tracker.record('openai', 'm1', { ok: false, firstTokenMs: 9_000, streamMs: 100, outputTokens: 500 }, NOW);

    const performance = tracker.performance('openai', 'm1', NOW)!;
    expect(performance).toMatchObject({ requests: 3, successRate: 0.6667 });
    expect(performance.firstTokenMsP50).toBe(performance.firstTokenMsP90);
    expect(performance.tokensPerSecondP50).toBeUndefined();
  });

  it('counts every request in the window, at any volume', () => {
    const tracker = new ServicePerformanceTracker();
    for (let i = 0; i < 20_000; i += 1) {
      tracker.record('openai', 'm1', { ok: i % 4 !== 0, firstTokenMs: i % 10 === 0 ? 9_000 : 300 }, NOW - 50 * 60_000 + i * 150);
    }
    const performance = tracker.performance('openai', 'm1', NOW)!;
    expect(performance).toMatchObject({ requests: 20_000, successRate: 0.75 });
    expect(performance.firstTokenMsP50).toBeLessThan(330);
    expect(performance.firstTokenMsP90).toBeLessThan(330);
  });

  it('drops a slice once it is out of the window, and caches the summary until then', () => {
    const tracker = new ServicePerformanceTracker();
    tracker.record('openai', 'm1', { ok: false }, NOW - 58 * 60_000);
    tracker.record('openai', 'm1', { ok: true }, NOW);
    const first = tracker.performance('openai', 'm1', NOW);
    expect(first).toMatchObject({ requests: 2, successRate: 0.5 });
    expect(tracker.performance('openai', 'm1', NOW + 1_000)).toBe(first);
    expect(tracker.performance('openai', 'm1', NOW + 10 * 60_000)).toMatchObject({ requests: 1, successRate: 1 });
    tracker.record('openai', 'm1', { ok: true }, NOW + 10 * 60_000);
    expect(tracker.performance('openai', 'm1', NOW + 10 * 60_000)).toMatchObject({ requests: 2 });
  });

  it('announces only listed services with traffic in the window, and forgets idle ones', () => {
    const tracker = new ServicePerformanceTracker();
    tracker.record('openai', 'm1', { ok: true }, NOW);
    tracker.record('openai', 'old', { ok: true }, NOW - 2 * 60 * 60_000);
    tracker.record('anthropic', 'm2', { ok: true }, NOW);

    expect(tracker.snapshot('openai', ['m1', 'm2', 'old'], NOW)).toEqual({ m1: { requests: 1, successRate: 1 } });
    expect(tracker.snapshot('openai', ['old'], NOW)).toBeUndefined();
  });
});

describe('StreamOutcome', () => {
  const sse = (text: string) => new TextEncoder().encode(text);

  it('takes the first generated token, not start events, empty deltas or keepalives', () => {
    const outcome = new StreamOutcome();
    outcome.observe(sse(': keepalive\n\nevent: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n'), 1);
    outcome.observe(sse('data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'), 2);
    expect(outcome.firstTokenAt).toBeNull();
    outcome.observe(sse('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hi"}}\n\n'), 3);
    outcome.observe(sse('data: {"choices":[{"delta":{"content":"later"}}]}\n\n'), 4);
    expect(outcome.firstTokenAt).toBe(3);
    expect(outcome.failed).toBe(false);
  });

  it('reads OpenAI chat and Responses deltas, also split across chunks', () => {
    const chat = new StreamOutcome();
    chat.observe(sse('data: {"choices":[{"delta":{"reasoning_con'), 1);
    chat.observe(sse('tent":"thinking"}}]}\n\n'), 2);
    expect(chat.firstTokenAt).toBe(2);
    const responses = new StreamOutcome();
    responses.observe(sse('event: response.created\ndata: {"type":"response.created"}\n\n'), 1);
    responses.observe(sse('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi"}\n\n'), 5);
    expect(responses.firstTokenAt).toBe(5);
  });

  it('marks a 200 stream failed when it reports an error, from the upstream or the relay', () => {
    for (const text of [
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error"}}\n\n',
      'data: {"error":{"message":"upstream overloaded"}}\n\n',
      'event: response.failed\ndata: {"type":"response.failed"}\n\n',
      // Named only by its event line: the data carries no type.
      'event: response.failed\ndata: {"response":{"status":"failed"}}\n\n',
      'event: error\ndata: socket hang up\n\n',
    ]) {
      const outcome = new StreamOutcome();
      outcome.observe(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'), 1);
      outcome.observe(sse(text), 2);
      expect(outcome.failed, text).toBe(true);
    }
    const fine = new StreamOutcome();
    fine.observe(sse('data: {"choices":[{"delta":{"content":"the word \\"error\\": is fine here"}}]}\n\n'), 1);
    expect(fine.failed).toBe(false);
  });

  it('reads lines ended by CR alone, and a CRLF split across chunks, as LF', () => {
    const crOnly = new StreamOutcome();
    crOnly.observe(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\r\r'), 1);
    crOnly.observe(sse('event: response.failed\rdata: {"response":{"status":"failed"}}\r\r'), 2);
    expect(crOnly.firstTokenAt).toBe(1);
    expect(crOnly.failed).toBe(true);

    for (const chunks of [
      ['event: response.failed\r', '\ndata: {"response":{"status":"failed"}}\r\n\r\n'],
      ['event: custom\r', '\n', 'data: {"response":{"status":"failed"}}\r\n\r\n'],
      ['data: {"choices":[{"delta":{"content":"x"}}]}\r', '\n\r', '\nevent: response.failed\r\ndata: {}\r\n\r\n'],
    ]) {
      const split = new StreamOutcome();
      const whole = new StreamOutcome();
      split.observe(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\r\n\r\n'), 1);
      whole.observe(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'), 1);
      for (const chunk of chunks) split.observe(sse(chunk), 2);
      whole.observe(sse(chunks.join('').replace(/\r\n/g, '\n')), 2);
      expect([split.failed, split.firstTokenAt], chunks.join('|')).toEqual([whole.failed, whole.firstTokenAt]);
    }
  });

  it('joins multiline SSE data lines before classifying failures, while keeping standalone JSON lines', () => {
    // Multiline response.failed split across data: lines and across chunks, with no event: line.
    const multiline = new StreamOutcome();
    multiline.observe(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'), 1);
    multiline.observe(sse('data: {\n'), 2);
    multiline.observe(sse('data:   "type": "response.failed",\n'), 3);
    multiline.observe(sse('data:   "response": {"status": "failed"}\n'), 4);
    multiline.observe(sse('data: }\n\n'), 5);
    expect(multiline.firstTokenAt).toBe(1);
    expect(multiline.failed).toBe(true);

    // A pretty-printed multiline object carrying a nested error-shaped line is not a top-level error.
    const nested = new StreamOutcome();
    nested.observe(sse(
      'data: {"choices":[{"delta":{"content":"hi"}}],"items":[\n'
      + 'data: {"error":{"message":"not top-level"}}\n'
      + 'data: ]}\n\n',
    ), 1);
    expect(nested.firstTokenAt).toBe(1);
    expect(nested.failed).toBe(false);

    // A line-delimited stream without blank lines still reports standalone errors and TTFT on finish.
    const lineDelimited = new StreamOutcome();
    lineDelimited.observe(sse(
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n'
      + 'data: {"error":{"message":"boom"}}\n',
    ), 1);
    lineDelimited.finish(2);
    expect(lineDelimited.firstTokenAt).toBe(1);
    expect(lineDelimited.failed).toBe(true);

    // Single-line event without trailing blank line preserves arrival timestamp on finish().
    const singleNoBlank = new StreamOutcome();
    singleNoBlank.observe(sse('data: {"choices":[{"delta":{"content":"early"}}]}\n'), 100);
    singleNoBlank.finish(5_000);
    expect(singleNoBlank.firstTokenAt).toBe(100);
    expect(singleNoBlank.failed).toBe(false);
  });

  it('handles >64 KiB errors and first-token events consistently whole or chunked', () => {
    const big = 'x'.repeat(100 * 1024);
    const bigToken = `data: {"choices":[{"delta":{"content":"${big}"}}]}\n\n`;
    const bigError = `data: {"error":{"message":"${big}"}}\n\n`;
    const lineDelimitedBigError = `data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: {"error":{"message":"${big}"}}\n`;

    for (const chunkSize of [undefined, 16 * 1024]) {
      const feed = (text: string, now: number, outcome: StreamOutcome) => {
        const bytes = sse(text);
        const step = chunkSize ?? bytes.length;
        for (let i = 0; i < bytes.length; i += step) {
          outcome.observe(bytes.subarray(i, i + step), now);
        }
      };

      const tokenOutcome = new StreamOutcome();
      feed(bigToken, 42, tokenOutcome);
      expect(tokenOutcome.firstTokenAt, `token chunkSize=${chunkSize}`).toBe(42);
      expect(tokenOutcome.failed, `token chunkSize=${chunkSize}`).toBe(false);

      const errorOutcome = new StreamOutcome();
      feed(bigError, 42, errorOutcome);
      expect(errorOutcome.failed, `error chunkSize=${chunkSize}`).toBe(true);

      const ldOutcome = new StreamOutcome();
      feed(lineDelimitedBigError, 42, ldOutcome);
      ldOutcome.finish(99);
      expect(ldOutcome.firstTokenAt, `ld chunkSize=${chunkSize}`).toBe(42);
      expect(ldOutcome.failed, `ld chunkSize=${chunkSize}`).toBe(true);
    }
  });

  it('stamps firstTokenAt from data arrival time even when the blank separator arrives later', () => {
    const delayedBlank = new StreamOutcome();
    delayedBlank.observe(sse('data: {"choices":[{"delta":{"content":"hi"}}]}\n'), 100);
    delayedBlank.observe(sse('\n'), 900);
    expect(delayedBlank.firstTokenAt).toBe(100);
    expect(delayedBlank.failed).toBe(false);

    const multilineDelayedBlank = new StreamOutcome();
    multilineDelayedBlank.observe(sse('data: {\n'), 100);
    multilineDelayedBlank.observe(sse('data: "choices":[{"delta":{"content":"hi"}}]\n'), 150);
    multilineDelayedBlank.observe(sse('data: }\n'), 200);
    multilineDelayedBlank.observe(sse('\n'), 900);
    expect(multilineDelayedBlank.firstTokenAt).toBe(200);
    expect(multilineDelayedBlank.failed).toBe(false);
  });

  it('preserves standalone tokens and errors across oversized lines without false positives on pretty-printed JSON', () => {
    const huge = 'x'.repeat(4 * 1024 * 1024 + 100);
    const tokenLine = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n';
    const hugeLine = `data: {"choices":[{"delta":{"content":"${huge}"}}]}\n`;
    const errorLine = 'data: {"error":{"message":"boom"}}\n';

    // Normal line 1, oversized line 2, small error line 3 (whole and chunked).
    for (const step of [undefined, 64 * 1024]) {
      const outcome = new StreamOutcome();
      const feedChunked = (text: string, now: number) => {
        const bytes = sse(text);
        const size = step ?? bytes.length;
        for (let i = 0; i < bytes.length; i += size) outcome.observe(bytes.subarray(i, i + size), now);
      };
      feedChunked(tokenLine, 100);
      feedChunked(hugeLine, 200);
      feedChunked(errorLine, 300);
      outcome.finish(400);
      expect(outcome.firstTokenAt, `step=${step}`).toBe(100);
      expect(outcome.failed, `step=${step}`).toBe(true);
    }

    // Oversized line 1 followed by error line 2.
    const hugeFirstErr = new StreamOutcome();
    hugeFirstErr.observe(sse(hugeLine), 100);
    hugeFirstErr.observe(sse(errorLine), 200);
    hugeFirstErr.finish(300);
    expect(hugeFirstErr.failed).toBe(true);

    // Oversized line 1 followed by token line 2 and error line 3 (even with a truncated tail line).
    const hugeFirstTokenErr = new StreamOutcome();
    hugeFirstTokenErr.observe(sse(hugeLine), 100);
    hugeFirstTokenErr.observe(sse(tokenLine), 200);
    hugeFirstTokenErr.observe(sse(errorLine), 300);
    hugeFirstTokenErr.observe(sse('data: {"choices":[{"delta":{"content":"cut'), 350);
    hugeFirstTokenErr.finish(400);
    expect(hugeFirstTokenErr.firstTokenAt).toBe(200);
    expect(hugeFirstTokenErr.failed).toBe(true);

    // Pretty-printed >4 MiB JSON with a nested error object does not falsely mark failed.
    const prettyOpen = new StreamOutcome();
    prettyOpen.observe(sse(`data: {\ndata: "content":"${huge}",\ndata: "items":[\ndata: {"error":{"message":"not top-level"}}\ndata: ]\ndata: }\n\n`), 100);
    prettyOpen.finish(200);
    expect(prettyOpen.failed).toBe(false);

    const prettyHugeFirst = new StreamOutcome();
    prettyHugeFirst.observe(sse(`data: {"content":"${huge}","items":[\ndata: {"error":{"message":"not top-level"}}\ndata: ]}\n\n`), 100);
    prettyHugeFirst.finish(200);
    expect(prettyHugeFirst.failed).toBe(false);
  });
});

function metadata(version: number, servicePerformance?: ProviderAnnouncement['servicePerformance']): PeerMetadata {
  return {
    peerId: 'ab'.repeat(20) as PeerMetadata['peerId'],
    version,
    region: 'eu',
    timestamp: NOW,
    providers: [{
      provider: 'openai',
      services: ['m1', 'm2'],
      defaultPricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      serviceHealth: { m1: { status: 'healthy', checkedAt: NOW, source: 'traffic' } },
      ...(servicePerformance ? { servicePerformance } : {}),
      maxConcurrency: 4,
      currentLoad: 0,
    }],
    signature: 'ab'.repeat(65),
  };
}

describe('metadata v14 servicePerformance', () => {
  const performance = {
    m1: { requests: 312, successRate: 0.9712, firstTokenMsP50: 420, firstTokenMsP90: 1_250, tokensPerSecondP50: 78 },
    m2: { requests: 3, successRate: 1 },
  };

  it('round-trips through the signed bytes', () => {
    const latest = metadata(14, performance);
    const decoded = decodeMetadata(encodeMetadata(latest));
    expect(decoded.providers[0]!.servicePerformance).toEqual(performance);
    expect(encodeMetadataForSigning(decoded)).toEqual(encodeMetadataForSigning(latest));
    expect(validateMetadata(decoded)).toEqual([]);
  });

  it('is left out of the v13 and v12 documents served to older buyers', () => {
    const latest = metadata(14, performance);
    for (const version of [13, 12]) {
      const older = getMetadataCodec(version).fromLatest(latest);
      expect(older.version).toBe(version);
      expect(older.providers[0]!.servicePerformance).toBeUndefined();
      expect(decodeMetadata(encodeMetadata(older)).providers[0]!.servicePerformance).toBeUndefined();
    }
  });

  it('is rejected on older versions, for unlisted services and with out-of-range figures', () => {
    expect(validateMetadata(metadata(13, performance)).map((error) => error.message)).toContain('Service performance requires metadata version 14');
    const unlisted = validateMetadata(metadata(14, { m9: { requests: 1, successRate: 1 } }));
    expect(unlisted.map((error) => error.message)).toContain('Service performance must reference a service listed in providers[].services');
    for (const bad of [{ requests: 1, successRate: 1.5 }, { requests: -1, successRate: 1 }, { requests: 1, successRate: 1, tokensPerSecondP50: 70_000 }]) {
      expect(validateMetadata(metadata(14, { m1: bad })).some((error) => error.field === 'providers[0].servicePerformance.m1')).toBe(true);
    }
  });

  it('reaches buyers through the merged matrices and the service catalog', () => {
    const { providerPricing, providerServicePerformance } = mergeProviderAnnouncements(metadata(14, performance).providers);
    expect(providerServicePerformance['openai']?.services['m1']).toEqual(performance.m1);
    const offers = buildNetworkServiceOffers([{ peerId: 'ab'.repeat(20), providers: ['openai'], providerPricing, providerServicePerformance }]);
    expect(offers.find((offer) => offer.serviceId === 'm1')?.performance).toEqual(performance.m1);
  });
});

describe('routing with seller-reported performance', () => {
  const shape = { inputTokens: 1_000, outputTokens: 500 };
  const network = { firstTokenMs: 4_000, tokensPerSecond: 50 };
  const base = { peerId: 'a'.repeat(40), serviceId: 'm1', inputUsdPerMillion: 1, outputUsdPerMillion: 2, coolingDown: false };

  it('starts from the reported success rate and speed when the buyer has no record', () => {
    const score = scoreAdaptiveRoute({ ...base, reported: { requests: 300, successRate: 0.3, firstTokenMsP50: 500, tokensPerSecondP50: 100 } }, null, shape, network, NOW);
    expect(score.successProbability).toBeCloseTo(0.3);
    expect(score.unhealthy).toBe(true);
    expect(score.expectedSeconds).toBeCloseTo(0.5 + 500 / 100);
  });

  it('caps a reported rate (sellers grade themselves) and ignores one from too few requests', () => {
    expect(scoreAdaptiveRoute({ ...base, reported: { requests: 300, successRate: 1 } }, null, shape, network, NOW).successProbability).toBeCloseTo(0.95);
    expect(scoreAdaptiveRoute({ ...base, reported: { requests: MIN_REPORTED_REQUESTS - 1, successRate: 0.1 } }, null, shape, network, NOW).successProbability)
      .toBeCloseTo(SELLER_SUCCESS_PRIOR);
  });

  it('lets the buyer\'s own record take over', () => {
    const book = new SellerHealthBook();
    for (let i = 0; i < 20; i += 1) book.recordSuccess(base.peerId, 'm1', NOW, { firstTokenMs: 2_000, streamed: true });
    const stats = book.stats(base.peerId, 'm1', NOW);
    const score = scoreAdaptiveRoute({ ...base, reported: { requests: 300, successRate: 0.3, firstTokenMsP50: 100 } }, stats, shape, network, NOW);
    expect(score.successProbability).toBeGreaterThan(0.9);
    expect(score.expectedSeconds).toBeCloseTo(2 + 500 / 50);
  });

  it('tries a seller reporting failures after one reporting success, at the same price', () => {
    const struggling = { ...base, peerId: 'b'.repeat(40), reported: { requests: 200, successRate: 0.4 } };
    const steady = { ...base, peerId: 'c'.repeat(40), reported: { requests: 200, successRate: 0.99 } };
    const { ordered } = orderAdaptiveRoutes([struggling, steady], (candidate) => candidate, new SellerHealthBook(), shape, { now: NOW, random: () => 0, explorationRate: 0 });
    expect(ordered.map((candidate) => candidate.peerId)).toEqual([steady.peerId, struggling.peerId]);
  });
});

describe('seller request handler', () => {
  async function serve(provider: Provider, tracker: ServicePerformanceTracker) {
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [provider],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      servicePerformance: tracker,
      emit: () => false,
    });
    const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
    const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-1', method: 'POST', path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', stream: true })),
      }),
    });
  }

  function provider(overrides: Partial<Provider>): Provider {
    return {
      name: 'openai',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 1,
      handleRequest: vi.fn(async (req) => ({ requestId: req.requestId, statusCode: 502, headers: {}, body: new Uint8Array(0) })),
      getCapacity: () => ({ current: 0, max: 1 }),
      ...overrides,
    };
  }

  it('records a streamed answer\'s first-token time and an upstream failure', async () => {
    const tracker = new ServicePerformanceTracker();
    const encoder = new TextEncoder();
    await serve(provider({
      handleRequestStream: async (req, callbacks) => {
        const headers = { 'content-type': 'text/event-stream' };
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
        await new Promise((resolve) => setTimeout(resolve, 30));
        const body = encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"usage":{"prompt_tokens":5,"completion_tokens":40}}\n\ndata: [DONE]\n\n');
        await callbacks.onResponseChunk({ requestId: req.requestId, data: body, done: false });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { requestId: req.requestId, statusCode: 200, headers, body };
      },
    }), tracker);
    await serve(provider({}), tracker);

    const performance = tracker.performance('openai', 'test-model')!;
    expect(performance).toMatchObject({ requests: 2, successRate: 0.5 });
    expect(performance.firstTokenMsP50).toBeGreaterThanOrEqual(25);
  });

  it('times the first token after a start event, and counts a stream that fails after a 200 start as failed', async () => {
    const tracker = new ServicePerformanceTracker();
    const encoder = new TextEncoder();
    const stream = (events: string[], delayBefore: number) => provider({
      handleRequestStream: async (req, callbacks) => {
        const headers = { 'content-type': 'text/event-stream' };
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(events[0]!), done: false });
        await new Promise((resolve) => setTimeout(resolve, delayBefore));
        for (const event of events.slice(1)) await callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(event), done: false });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { requestId: req.requestId, statusCode: 200, headers, body: encoder.encode(events.join('')) };
      },
    });
    const start = 'event: message_start\ndata: {"type":"message_start"}\n\n';
    await serve(stream([start, 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"Hi"}}\n\n'], 60), tracker);
    await serve(stream([start, 'event: error\ndata: upstream dropped\n\n'], 0), tracker);

    const performance = tracker.performance('openai', 'test-model')!;
    expect(performance).toMatchObject({ requests: 2, successRate: 0.5 });
    expect(performance.firstTokenMsP50).toBeGreaterThanOrEqual(55);
  });

  it('marks pre-content EOF 2xx SSE as failed in servicePerformance and finishes the buyer token limit hold with 0 tokens', async () => {
    const tracker = new ServicePerformanceTracker();
    const encoder = new TextEncoder();
    const finishSpy = vi.fn();
    const sellerBuyerLimiter = {
      admit: vi.fn(() => ({ admitted: true as const, reservation: { finish: finishSpy } })),
    };
    const body = encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"content":[],"usage":{"input_tokens":50000,"output_tokens":0}}}\n\n');
    const handler = new SellerRequestHandler({
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      providers: [provider({
        serviceApiProtocols: { 'test-model': ['anthropic-messages'] },
        handleRequestStream: async (req, callbacks) => {
          const headers = { 'content-type': 'text/event-stream' };
          callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers, body: new Uint8Array(0) });
          await callbacks.onResponseChunk({ requestId: req.requestId, data: body, done: false });
          await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
          return { requestId: req.requestId, statusCode: 200, headers, body };
        },
      })],
      sellerPaymentManager: null,
      sessionTracker: null,
      channelsClient: null,
      announcer: null,
      servicePerformance: tracker,
      sellerBuyerLimiter: sellerBuyerLimiter as never,
      emit: () => false,
    });
    const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
    const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: 1,
      payload: encodeHttpRequest({
        requestId: 'req-pre-eof', method: 'POST', path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] })),
      }),
    });

    const performance = tracker.performance('openai', 'test-model')!;
    expect(performance).toMatchObject({ requests: 1, successRate: 0 });
    expect(finishSpy).toHaveBeenCalledTimes(1);
    expect(finishSpy).toHaveBeenCalledWith(0);
  });

  it('distinguishes provider exception before content (hold=0) vs after content (hold=estimate) and flags empty omitted-content-type stream as failed', async () => {
    const encoder = new TextEncoder();
    const runWith = async (prov: Provider) => {
      const tracker = new ServicePerformanceTracker();
      const finishSpy = vi.fn();
      const sellerBuyerLimiter = {
        admit: vi.fn(() => ({ admitted: true as const, reservation: { finish: finishSpy } })),
      };
      const handler = new SellerRequestHandler({
        identity: identityFromPrivateKeyHex('11'.repeat(32)),
        providers: [prov],
        sellerPaymentManager: null,
        sessionTracker: null,
        channelsClient: null,
        announcer: null,
        servicePerformance: tracker,
        sellerBuyerLimiter: sellerBuyerLimiter as never,
        emit: () => false,
      });
      const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
      const { mux } = handler.handleConnection(conn as any, '22'.repeat(20), { sendNeedAuth: vi.fn(), sendPaymentRequired: vi.fn() } as any, new VerificationMux(conn as any));
      await mux.handleFrame({
        type: MessageType.HttpRequest,
        messageId: 1,
        payload: encodeHttpRequest({
          requestId: 'req-throw', method: 'POST', path: '/v1/messages',
          headers: { 'content-type': 'application/json' },
          body: encoder.encode(JSON.stringify({ model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hello world '.repeat(20) }] })),
        }),
      });
      return { performance: tracker.performance('openai', 'test-model')!, finishCalls: finishSpy.mock.calls };
    };

    // 1. Provider throws BEFORE any content -> earlyFailedStream=true, buyer-limit hold finishes at 0.
    const beforeRes = await runWith(provider({
      serviceApiProtocols: { 'test-model': ['anthropic-messages'] },
      handleRequestStream: async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n'), done: false });
        throw new Error('upstream reset before content');
      },
    }));
    expect(beforeRes.performance).toMatchObject({ requests: 1, successRate: 0 });
    expect(beforeRes.finishCalls).toEqual([[0]]);

    // 2. Provider throws AFTER streaming text content -> earlyFailedStream=false, buyer-limit hold falls back to estimate (> 0).
    const afterRes = await runWith(provider({
      serviceApiProtocols: { 'test-model': ['anthropic-messages'] },
      handleRequestStream: async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial answer"}}\n\n'), done: false });
        throw new Error('upstream reset mid-stream');
      },
    }));
    expect(afterRes.performance).toMatchObject({ requests: 1, successRate: 0 });
    expect(afterRes.finishCalls).toHaveLength(1);
    expect(afterRes.finishCalls[0]![0]).toBeGreaterThan(0);

    // 3. Empty 2xx streaming response with omitted content-type -> earlyFailedStream=true, ok=false, hold=0.
    const emptyRes = await runWith(provider({
      serviceApiProtocols: { 'test-model': ['anthropic-messages'] },
      handleRequestStream: async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { requestId: req.requestId, statusCode: 200, headers: {}, body: new Uint8Array(0) };
      },
    }));
    expect(emptyRes.performance).toMatchObject({ requests: 1, successRate: 0 });
    expect(emptyRes.finishCalls).toEqual([[0]]);

    // 4. Content only in withheld done:true chunk before provider throws -> never forwarded, so earlyFailedStream=true and hold=0.
    const heldDoneThrowRes = await runWith(provider({
      serviceApiProtocols: { 'test-model': ['anthropic-messages'] },
      handleRequestStream: async (req, callbacks) => {
        callbacks.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: new Uint8Array(0) });
        await callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode('event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n'), done: false });
        await callbacks.onResponseChunk({
          requestId: req.requestId,
          data: encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"never sent"}}\n\n'),
          done: true,
        });
        throw new Error('provider failed before forwarding final chunk');
      },
    }));
    expect(heldDoneThrowRes.performance).toMatchObject({ requests: 1, successRate: 0 });
    expect(heldDoneThrowRes.finishCalls).toEqual([[0]]);
  });
});

describe('SellerHealthBook samples without a first-token time', () => {
  it('takes a stream speed from an answer whose start is unknown, and leaves the first-token time alone', () => {
    const book = new SellerHealthBook();
    book.recordSuccess('a'.repeat(40), 'm1', NOW, { firstTokenMs: 1_000, streamed: true });

    book.recordSuccess('a'.repeat(40), 'm1', NOW, { firstTokenMs: null, streamMs: 10_000, outputTokens: 100, streamed: true });

    const stats = book.stats('a'.repeat(40), 'm1', NOW)!;
    expect(stats.successes).toBe(2);
    expect(stats.firstTokenMs).toBe(1_000);
    expect(stats.tokensPerSecond).toBe(10);
  });

  it('learns nothing but the success from an unstreamed answer whose start is unknown', () => {
    const book = new SellerHealthBook();
    book.recordSuccess('a'.repeat(40), 'm1', NOW, { firstTokenMs: 1_000, streamed: true });

    book.recordSuccess('a'.repeat(40), 'm1', NOW, { firstTokenMs: null, outputTokens: 100, streamed: false });

    const stats = book.stats('a'.repeat(40), 'm1', NOW)!;
    expect(stats.successes).toBe(2);
    expect(stats.firstTokenMs).toBe(1_000);
    expect(stats.tokensPerSecond).toBeNull();
  });
});
