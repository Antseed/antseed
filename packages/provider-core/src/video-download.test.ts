import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VIDEO_DOWNLOAD_BUSY_CODE as NODE_BUSY_CODE,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES as NODE_VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_LEGACY_MAX_BYTES as NODE_VIDEO_DOWNLOAD_LEGACY_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES as NODE_VIDEO_DOWNLOAD_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER as NODE_VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
  VIDEO_JOB_RETIRED_HEADER,
  VIDEO_TOO_LARGE_CODE as NODE_VIDEO_TOO_LARGE_CODE,
  isPermanentVideoTooLargeResponse,
  resolveBuyerVideoDownloadMaxBytes,
  type SerializedHttpRequest,
} from '@antseed/node';
import {
  type VideoStreamer,
  DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES,
  DEFAULT_MAX_VIDEO_DOWNLOADS,
  MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD,
  VIDEO_DOWNLOAD_BUSY_CODE,
  VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS,
  VIDEO_DOWNLOAD_LEGACY_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
  VIDEO_DOWNLOAD_MAX_DURATION_MS,
  VIDEO_TOO_LARGE_CODE,
  VideoFile,
  createVideoResponseStreamer,
  fetchVideoFile,
  readCompleteVideoJson,
  readVideoJson,
  parseMaxVideoDownloadBytes,
  parseMaxVideoDownloads,
  VideoJsonTooLargeError,
  retrieveVideo,
  streamVideoResponse,
  videoDownloadSignal,
  videoJsonResponse,
} from './video-download.js';

const request: SerializedHttpRequest = { requestId: 'r', method: 'POST', path: '/fal/v1/video/retrieve', headers: {}, body: new Uint8Array(0) };

afterEach(() => {
  vi.useRealTimers();
});

describe('createVideoResponseStreamer', () => {
  it('answers a download past its limit as busy, with a retry-after the seller passes on', async () => {
    const stream = createVideoResponseStreamer(0);
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await stream(request, new Response('video'), { onResponseStart: () => {}, onResponseChunk: async () => {} }, download);
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe(String(VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS));
      expect(JSON.parse(Buffer.from(response.body).toString()).error.code).toBe(VIDEO_DOWNLOAD_BUSY_CODE);
    } finally {
      download.done();
    }
  });

  it('matches the video download protocol constants in @antseed/node', async () => {
    expect(VIDEO_DOWNLOAD_BUSY_CODE).toBe(NODE_BUSY_CODE);
    expect(VIDEO_TOO_LARGE_CODE).toBe(NODE_VIDEO_TOO_LARGE_CODE);
    expect(VIDEO_DOWNLOAD_MAX_BYTES_HEADER).toBe(NODE_VIDEO_DOWNLOAD_MAX_BYTES_HEADER);
    expect(VIDEO_DOWNLOAD_LEGACY_MAX_BYTES).toBe(NODE_VIDEO_DOWNLOAD_LEGACY_MAX_BYTES);
    expect(VIDEO_DOWNLOAD_HARD_MAX_BYTES).toBe(NODE_VIDEO_DOWNLOAD_HARD_MAX_BYTES);
    expect(DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES).toBe(NODE_VIDEO_DOWNLOAD_MAX_BYTES);
    expect(DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES).toBe(512 * 1024 * 1024);

    // Verify provider-core's local header parser agrees with @antseed/node's resolveBuyerVideoDownloadMaxBytes.
    const cases: Array<Record<string, string>> = [
      {},
      { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '0' },
      { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: 'invalid' },
      { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '0123' },
      { 'X-Antseed-Video-Max-Bytes': ' 200 ' },
      { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '999999999999' },
    ];
    for (const headers of cases) {
      const expectedCap = resolveBuyerVideoDownloadMaxBytes(headers);
      const bytes = expectedCap + 1;
      const download = videoDownloadSignal(new AbortController().signal);
      try {
        const res = await streamVideoResponse(
          { ...request, headers },
          new Response(new ReadableStream<Uint8Array>({}), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) } }),
          { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {} },
          download,
          { maxBytes: VIDEO_DOWNLOAD_HARD_MAX_BYTES },
        );
        expect(res.statusCode).toBe(413);
        expect(JSON.parse(Buffer.from(res.body).toString()).error.max_bytes).toBe(expectedCap);
      } finally {
        download.done();
      }
    }
  });

  it('threads configured seller maxBytes to streamed files and deferred fetches', async () => {
    const stream = createVideoResponseStreamer(2, { maxBytes: 100 });
    const req: SerializedHttpRequest = { ...request, headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '200' } };
    const oversized = new Response('x'.repeat(150), { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '150' } });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await stream(req, async () => ({ file: oversized }), { onResponseStart: () => {}, onResponseChunk: async () => {} }, download);
      expect(response.statusCode).toBe(413);
      expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: 'Video file size (150 bytes) exceeds seller download limit (100 bytes)',
          bytes: 150,
          max_bytes: 100,
          seller_max_bytes: 100,
        },
        retryable: false,
      });
      expect(isPermanentVideoTooLargeResponse(response)).toBe(true);
    } finally {
      download.done();
    }
  });
});

describe('parseMaxVideoDownloads', () => {
  it('defaults to six and accepts a positive integer', () => {
    expect(parseMaxVideoDownloads({})).toBe(DEFAULT_MAX_VIDEO_DOWNLOADS);
    expect(DEFAULT_MAX_VIDEO_DOWNLOADS).toBe(6);
    expect(parseMaxVideoDownloads({ ANTSEED_MAX_VIDEO_DOWNLOADS: '12' })).toBe(12);
  });

  it.each(['0', '-1', '1.5', 'many'])('rejects %s', (value) => {
    expect(() => parseMaxVideoDownloads({ ANTSEED_MAX_VIDEO_DOWNLOADS: value })).toThrow('ANTSEED_MAX_VIDEO_DOWNLOADS');
  });
});

describe('parseMaxVideoDownloadBytes', () => {
  it('defaults to 512 MiB and accepts positive decimal integers up to uint32 max', () => {
    expect(MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD.key).toBe('ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES');
    expect(MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD.default).toBe(DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES);
    expect(parseMaxVideoDownloadBytes({})).toBe(DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES);
    expect(parseMaxVideoDownloadBytes({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: '1' })).toBe(1);
    expect(parseMaxVideoDownloadBytes({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: ' 104857600 ' })).toBe(104_857_600);
    expect(parseMaxVideoDownloadBytes({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: String(VIDEO_DOWNLOAD_HARD_MAX_BYTES) })).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
  });

  it.each(['', '  ', '0', '-1', '1.5', '0123', '1e6', '512MB', String(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1)])('rejects %s', (value) => {
    expect(() => parseMaxVideoDownloadBytes({ ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES: value })).toThrow('ANTSEED_MAX_VIDEO_DOWNLOAD_BYTES');
  });
});

describe('retrieveVideo', () => {
  const retrieve: SerializedHttpRequest = { ...request, headers: { 'x-antseed-video-download': 'video-stream-v1' } };
  const callbacks = () => ({ signal: new AbortController().signal, onResponseStart: () => {}, onResponseChunk: async () => {} });

  it('refuses a download that is not streamed, without polling', async () => {
    let polled = false;
    const response = await retrieveVideo(request, callbacks(), createVideoResponseStreamer(1), 'Upstream', async () => { polled = true; return videoJsonResponse(request, 200, {}); });
    expect(response.statusCode).toBe(400);
    expect(polled).toBe(false);
  });

  it('passes a status answer through and turns a failure before streaming into a 502', async () => {
    expect((await retrieveVideo(retrieve, callbacks(), createVideoResponseStreamer(1), 'Upstream', async () => videoJsonResponse(retrieve, 200, { status: 'IN_QUEUE' }))).statusCode).toBe(200);
    const failed = await retrieveVideo(retrieve, callbacks(), createVideoResponseStreamer(1), 'Upstream', async () => { throw new Error('down'); });
    expect(failed.statusCode).toBe(502);
    expect(JSON.parse(Buffer.from(failed.body).toString()).error.message).toBe('Could not retrieve video from Upstream');
  });

  it('answers 502 when a file fails before the response starts, and rethrows once it has started', async () => {
    const failsEarly = vi.fn(async () => { throw new Error('body errored'); });
    const early = await retrieveVideo(retrieve, callbacks(), failsEarly, 'Upstream', async () => new VideoFile(new Response('mp4')));
    expect(early.statusCode).toBe(502);
    const failsLate: VideoStreamer = async (req, _upstream, cb) => {
      cb.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'video/mp4' }, body: new Uint8Array(0) });
      throw new Error('cut off');
    };
    await expect(retrieveVideo(retrieve, callbacks(), failsLate, 'Upstream', async () => new VideoFile(new Response('mp4')))).rejects.toThrow('cut off');
  });

  it('fetches a video file only once a download slot is free, and sends what the fetch answers instead of a file', async () => {
    const stream = createVideoResponseStreamer(1);
    let release!: () => void;
    const holding = new Promise<void>((resolve) => { release = resolve; });
    // One download holds the only slot.
    const first = retrieveVideo(retrieve, callbacks(), stream, 'Upstream', async () => new VideoFile(async () => {
      await holding;
      return { file: new Response('not a video', { status: 500 }) };
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const fetched = vi.fn(async () => ({ file: new Response('mp4') }));
    const busy = await retrieveVideo(retrieve, callbacks(), stream, 'Upstream', async () => new VideoFile(fetched));
    expect(busy.statusCode).toBe(429);
    expect(fetched).not.toHaveBeenCalled();
    release();
    await first;
    // A fetch may answer an error to send as is.
    const stale = await retrieveVideo(retrieve, callbacks(), stream, 'Upstream', async () => new VideoFile(async () => ({ answer: videoJsonResponse(retrieve, 502, { error: 'stale link' }) })));
    expect(stale.statusCode).toBe(502);
    expect(JSON.parse(Buffer.from(stale.body).toString())).toEqual({ error: 'stale link' });
  });

  it('streams a response from another fetch implementation as a file, not as a fetcher', async () => {
    // Response-like, but not this realm's Response.
    const foreign = new Proxy(new Response('mp4', { headers: { 'content-type': 'video/mp4' } }), {
      getPrototypeOf: () => Object.prototype,
      get: (target, key) => { const value = Reflect.get(target, key, target); return typeof value === 'function' ? value.bind(target) : value; },
    });
    expect(foreign instanceof Response).toBe(false);
    const response = await retrieveVideo(retrieve, callbacks(), createVideoResponseStreamer(1), 'Upstream', async () => new VideoFile(foreign as Response));
    expect(response.statusCode).not.toBe(502);
  });

  it('streams a returned video file', async () => {
    const stream = vi.fn(async () => videoJsonResponse(retrieve, 200, { streamed: true }));
    const response = await retrieveVideo(retrieve, callbacks(), stream, 'Upstream', async () => new VideoFile(new Response('mp4')));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({ streamed: true });
  });
});

describe('streamVideoResponse on an abort', () => {
  it('never reports a video without Content-Length complete when the download is cancelled during a read', async () => {
    let pull!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8)); },
      pull() { return new Promise<void>(resolve => { pull = resolve; }); },
    });
    const controller = new AbortController();
    const download = videoDownloadSignal(controller.signal);
    const chunks: Array<{ done: boolean }> = [];
    const streamed = streamVideoResponse(request, new Response(body, { headers: { 'content-type': 'video/mp4' } }), {
      signal: controller.signal,
      onResponseStart() {},
      onResponseChunk(chunk) { chunks.push({ done: chunk.done }); },
    }, download);
    await vi.waitFor(() => expect(pull).toBeDefined());
    controller.abort();
    await expect(streamed).rejects.toThrow();
    expect(chunks.some(chunk => chunk.done)).toBe(false);
    download.done();
  });
});

describe('streamVideoResponse Content-Length handling', () => {
  const retrieve: SerializedHttpRequest = { ...request, headers: { 'x-antseed-video-download': 'video-stream-v1' } };
  let controller: AbortController;
  let download: ReturnType<typeof videoDownloadSignal>;

  function terminatingVideoResponse(payload: Uint8Array, contentLength: number): Response {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        if (sent) {
          streamController.error(new TypeError('terminated'));
          return;
        }
        sent = true;
        streamController.enqueue(payload);
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(contentLength) },
    });
  }

  beforeEach(() => {
    controller = new AbortController();
    download = videoDownloadSignal(controller.signal);
  });

  afterEach(() => {
    download.done();
    vi.unstubAllGlobals();
  });

  it('completes without an extra EOF read once Content-Length bytes are forwarded when trustContentLength is set', async () => {
    const payload = new Uint8Array(1024).fill(7);
    const chunks: Array<{ len: number; done: boolean }> = [];
    const response = await streamVideoResponse(
      request,
      terminatingVideoResponse(payload, payload.length),
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { chunks.push({ len: chunk.data.length, done: chunk.done }); },
      },
      download,
      { trustContentLength: true },
    );
    expect(response.statusCode).toBe(200);
    expect(chunks.reduce((sum, c) => sum + c.len, 0)).toBe(payload.length);
    expect(chunks.at(-1)?.done).toBe(true);
  });

  it('forwards trustContentLength through createVideoResponseStreamer and retrieveVideo for unmarked responses', async () => {
    const payload = new Uint8Array(1024).fill(5);
    const streamer = createVideoResponseStreamer(1);

    const directChunks: Array<{ len: number; done: boolean }> = [];
    const directResponse = await streamer(
      request,
      terminatingVideoResponse(payload, payload.length),
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { directChunks.push({ len: chunk.data.length, done: chunk.done }); },
      },
      download,
      { trustContentLength: true },
    );
    expect(directResponse.statusCode).toBe(200);
    expect(directChunks.reduce((sum, c) => sum + c.len, 0)).toBe(payload.length);
    expect(directChunks.at(-1)?.done).toBe(true);

    const wrappedChunks: Array<{ len: number; done: boolean }> = [];
    const wrappedResponse = await retrieveVideo(
      retrieve,
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { wrappedChunks.push({ len: chunk.data.length, done: chunk.done }); },
      },
      streamer,
      'Upstream',
      async () => new VideoFile(terminatingVideoResponse(payload, payload.length)),
      { trustContentLength: true },
    );
    expect(wrappedResponse.statusCode).toBe(200);
    expect(wrappedChunks.reduce((sum, c) => sum + c.len, 0)).toBe(payload.length);
    expect(wrappedChunks.at(-1)?.done).toBe(true);
  });

  it('automatically completes without an extra EOF read for fetchVideoFile responses via retrieveVideo and VideoFile.at', async () => {
    const payload = new Uint8Array(1024).fill(9);
    const fetchMock = vi.fn(async () => terminatingVideoResponse(payload, payload.length));
    vi.stubGlobal('fetch', fetchMock);
    const chunks: Array<{ len: number; done: boolean }> = [];
    const response = await retrieveVideo(
      retrieve,
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { chunks.push({ len: chunk.data.length, done: chunk.done }); },
      },
      createVideoResponseStreamer(1),
      'Upstream',
      async (signal) => VideoFile.at('https://cdn.example/video.mp4', signal),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(response.statusCode).toBe(200);
    expect(chunks.reduce((sum, c) => sum + c.len, 0)).toBe(payload.length);
    expect(chunks.at(-1)?.done).toBe(true);
  });

  it('still throws Video download interrupted when the stream errors before Content-Length is reached', async () => {
    const fullLength = 1024;
    const chunks: Array<{ done: boolean }> = [];
    await expect(streamVideoResponse(
      request,
      terminatingVideoResponse(new Uint8Array(fullLength / 2).fill(7), fullLength),
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { chunks.push({ done: chunk.done }); },
      },
      download,
      { trustContentLength: true },
    )).rejects.toThrow('Video download interrupted');
    expect(chunks.some(c => c.done)).toBe(false);
  });

  it('rechecks cancellation before signaling done when the final chunk callback aborts and resolves', async () => {
    const payload = new Uint8Array(1024).fill(7);
    const chunks: Array<{ done: boolean }> = [];
    await expect(streamVideoResponse(
      request,
      new Response(payload, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(payload.length) } }),
      {
        signal: controller.signal,
        onResponseStart() {},
        async onResponseChunk(chunk) {
          chunks.push({ done: chunk.done });
          if (!chunk.done) controller.abort();
        },
      },
      download,
      { trustContentLength: true },
    )).rejects.toThrow('Video download interrupted');
    expect(chunks.some(c => c.done)).toBe(false);
  });

  it('keeps EOF validation for custom Response bodies split at a declared Content-Length that understates the body', async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        if (sent === 0) {
          sent = 1;
          streamController.enqueue(new Uint8Array(512).fill(1));
        } else if (sent === 1) {
          sent = 2;
          streamController.enqueue(new Uint8Array(64).fill(2));
        } else {
          streamController.close();
        }
      },
    });
    const chunks: Array<{ done: boolean }> = [];
    await expect(streamVideoResponse(
      request,
      new Response(body, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '512' } }),
      {
        signal: controller.signal,
        onResponseStart() {},
        onResponseChunk(chunk) { chunks.push({ done: chunk.done }); },
      },
      download,
    )).rejects.toThrow('Video download interrupted');
    expect(chunks.some(c => c.done)).toBe(false);
  });
});

describe('streamVideoResponse size negotiation, 413 video_too_large, and edge cases', () => {
  const callbacks = (onChunk?: (bytes: number) => void) => ({
    signal: new AbortController().signal,
    onResponseStart() {},
    async onResponseChunk(chunk: { data: Uint8Array; done: boolean }) {
      if (chunk.data.length > 0) onChunk?.(chunk.data.length);
    },
  });

  const makeFixedChunkStream = (totalChunks: number, chunkBytes: number) => {
    const chunk = new Uint8Array(chunkBytes);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= totalChunks) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
  };

  it('streams a video larger than 64 MiB under the raised 512 MiB default when buyer negotiates a higher limit', async () => {
    const chunkBytes = 64 * 1024;
    const totalChunks = 1025; // 64 MiB + 64 KiB = 67,174,400 bytes
    const totalBytes = totalChunks * chunkBytes;
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: String(512 * 1024 * 1024) },
    };
    const upstream = new Response(makeFixedChunkStream(totalChunks, chunkBytes), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(totalBytes) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    let received = 0;
    try {
      const response = await streamVideoResponse(req, upstream, callbacks(n => { received += n; }), download);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-length']).toBe(String(totalBytes));
      expect(received).toBe(totalBytes);
    } finally {
      download.done();
    }
  });

  it('streams a video larger than 512 MiB when both seller custom maxBytes and buyer header allow it', async () => {
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: String(1024 * 1024 * 1024) },
    };
    const body = new Uint8Array(128).fill(1);
    const upstream = new Response(body, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(body.length) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    let received = 0;
    try {
      const response = await streamVideoResponse(req, upstream, callbacks(n => { received += n; }), download, { maxBytes: 1024 * 1024 * 1024 });
      expect(response.statusCode).toBe(200);
      expect(received).toBe(body.length);
    } finally {
      download.done();
    }
  });

  it('caps a legacy buyer (no x-antseed-video-max-bytes header) at 64 MiB without retiring the job', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const bytes = 70 * 1024 * 1024;
    const upstream = new Response(body, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await streamVideoResponse(request, upstream, callbacks(), download);
      expect(cancelled).toBe(true);
      expect(response.statusCode).toBe(413);
      expect(response.headers[VIDEO_JOB_RETIRED_HEADER]).toBeUndefined();
      expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: `Video file size (${bytes} bytes) exceeds buyer download limit (${VIDEO_DOWNLOAD_LEGACY_MAX_BYTES} bytes)`,
          bytes,
          max_bytes: VIDEO_DOWNLOAD_LEGACY_MAX_BYTES,
          seller_max_bytes: DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES,
        },
        retryable: false,
      });
      expect(isPermanentVideoTooLargeResponse(response)).toBe(false);
    } finally {
      download.done();
    }
  });

  it('caps an upgraded buyer with a lower header (case-insensitive) at the buyer limit without retiring the job', async () => {
    const bytes = 100 * 1024 * 1024;
    const buyerCap = 80 * 1024 * 1024;
    const req: SerializedHttpRequest = {
      ...request,
      headers: { 'X-Antseed-Video-Max-Bytes': String(buyerCap) },
    };
    const upstream = new Response(new ReadableStream<Uint8Array>({}), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await streamVideoResponse(req, upstream, callbacks(), download, { maxBytes: 256 * 1024 * 1024 });
      expect(response.statusCode).toBe(413);
      expect(response.headers[VIDEO_JOB_RETIRED_HEADER]).toBeUndefined();
      expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: `Video file size (${bytes} bytes) exceeds buyer download limit (${buyerCap} bytes)`,
          bytes,
          max_bytes: buyerCap,
          seller_max_bytes: 256 * 1024 * 1024,
        },
        retryable: false,
      });
      expect(isPermanentVideoTooLargeResponse(response)).toBe(false);
    } finally {
      download.done();
    }
  });

  it('returns 413 video_too_large with permanent seller_max_bytes metadata (and no wire retirement header) when file exceeds sellerMaxBytes', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const bytes = 600 * 1024 * 1024;
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: String(1024 * 1024 * 1024) },
    };
    const upstream = new Response(body, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(bytes) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await streamVideoResponse(req, upstream, callbacks(), download);
      expect(cancelled).toBe(true);
      expect(response.statusCode).toBe(413);
      expect(response.headers[VIDEO_JOB_RETIRED_HEADER]).toBeUndefined();
      expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: `Video file size (${bytes} bytes) exceeds seller download limit (${DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES} bytes)`,
          bytes,
          max_bytes: DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES,
          seller_max_bytes: DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES,
        },
        retryable: false,
      });
      expect(isPermanentVideoTooLargeResponse(response)).toBe(true);
    } finally {
      download.done();
    }
  });

  it('reports seller limit exceeded when bytes exceed both buyerMaxBytes and sellerMaxBytes', async () => {
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '200' },
    };
    const upstream = new Response(new ReadableStream<Uint8Array>({}), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '500' },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await streamVideoResponse(req, upstream, callbacks(), download, {
        maxBytes: 300,
      });
      expect(response.statusCode).toBe(413);
      expect(response.headers[VIDEO_JOB_RETIRED_HEADER]).toBeUndefined();
      expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({
        error: {
          code: VIDEO_TOO_LARGE_CODE,
          message: 'Video file size (500 bytes) exceeds seller download limit (300 bytes)',
          bytes: 500,
          max_bytes: 200,
          seller_max_bytes: 300,
        },
        retryable: false,
      });
      expect(isPermanentVideoTooLargeResponse(response)).toBe(true);
    } finally {
      download.done();
    }
  });

  it('aborts cleanly when a chunked response without Content-Length exceeds effectiveMaxBytes', async () => {
    let cancelled = false;
    let count = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        count += 1;
        controller.enqueue(new Uint8Array(64));
        if (count >= 10) controller.close();
      },
      cancel() { cancelled = true; },
    });
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '128' },
    };
    const upstream = new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } });
    const download = videoDownloadSignal(new AbortController().signal);
    const chunks: Array<{ done: boolean }> = [];
    try {
      await expect(streamVideoResponse(req, upstream, {
        signal: new AbortController().signal,
        onResponseStart() {},
        onResponseChunk(chunk) { chunks.push({ done: chunk.done }); },
      }, download, { maxBytes: 128 })).rejects.toThrow();
      expect(cancelled).toBe(true);
      expect(chunks.some(c => c.done)).toBe(false);
    } finally {
      download.done();
    }
  });

  it.each([Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects invalid programmatic seller maxBytes (%s) instead of silently restoring the default',
    async (invalidMaxBytes) => {
      const expected = `maxBytes must be an integer in [1, ${VIDEO_DOWNLOAD_HARD_MAX_BYTES}], got ${invalidMaxBytes}`;
      expect(() => createVideoResponseStreamer(1, { maxBytes: invalidMaxBytes })).toThrow(expected);

      let cancelled = false;
      const upstream = new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '16' },
      });
      const download = videoDownloadSignal(new AbortController().signal);
      try {
        await expect(streamVideoResponse(request, upstream, callbacks(), download, { maxBytes: invalidMaxBytes }))
          .rejects.toThrow(expected);
        expect(cancelled).toBe(true);
      } finally {
        download.done();
      }

      const retrieveReq: SerializedHttpRequest = { ...request, headers: { 'x-antseed-video-download': 'video-stream-v1' } };
      await expect(retrieveVideo(
        retrieveReq,
        callbacks(),
        createVideoResponseStreamer(1),
        'Upstream',
        async () => videoJsonResponse(retrieveReq, 200, { status: 'IN_QUEUE' }),
        { maxBytes: invalidMaxBytes },
      )).rejects.toThrow(expected);
    },
  );

  it('clamps programmatic seller maxBytes above VIDEO_DOWNLOAD_HARD_MAX_BYTES to VIDEO_DOWNLOAD_HARD_MAX_BYTES', async () => {
    const req: SerializedHttpRequest = {
      ...request,
      headers: { [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: String(VIDEO_DOWNLOAD_HARD_MAX_BYTES) },
    };
    const oversized = new Response(new ReadableStream<Uint8Array>({}), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': String(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1) },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const response = await streamVideoResponse(req, oversized, callbacks(), download, {
        maxBytes: VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1024,
      });
      expect(response.statusCode).toBe(413);
      expect(JSON.parse(Buffer.from(response.body).toString()).error).toMatchObject({
        code: VIDEO_TOO_LARGE_CODE,
        max_bytes: VIDEO_DOWNLOAD_HARD_MAX_BYTES,
        seller_max_bytes: VIDEO_DOWNLOAD_HARD_MAX_BYTES,
      });
    } finally {
      download.done();
    }
  });

  it('still loads and matches headers case-insensitively under an older @antseed/node without headerValue', async () => {
    vi.resetModules();
    vi.doMock('@antseed/node', async () => {
      const actual = await vi.importActual<Record<string, unknown>>('@antseed/node');
      const { headerValue: _omitted, ...legacyNode } = actual;
      return legacyNode;
    });
    try {
      const legacyMod = await import('./video-download.js');
      const req: SerializedHttpRequest = {
        ...request,
        headers: {
          'X-Antseed-Video-Download': 'video-stream-v1',
          'X-Antseed-Video-Max-Bytes': '100',
        },
      };
      const oversized = new Response(new ReadableStream<Uint8Array>({}), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '150' },
      });
      const response = await legacyMod.retrieveVideo(
        req,
        callbacks(),
        legacyMod.createVideoResponseStreamer(1, { maxBytes: 500 }),
        'LegacyUpstream',
        async () => new legacyMod.VideoFile(oversized),
      );
      expect(response.statusCode).toBe(413);
      expect(JSON.parse(Buffer.from(response.body).toString()).error).toMatchObject({
        code: VIDEO_TOO_LARGE_CODE,
        max_bytes: 100,
        seller_max_bytes: 500,
      });
    } finally {
      vi.doUnmock('@antseed/node');
      vi.resetModules();
    }
  });

  it('checks upstream HTTP status and content-type before the size limit', async () => {
    const huge = String(600 * 1024 * 1024);
    const download = videoDownloadSignal(new AbortController().signal);
    try {
      const notFound = await streamVideoResponse(request, new Response(new ReadableStream<Uint8Array>({}), {
        status: 404,
        headers: { 'content-type': 'video/mp4', 'content-length': huge },
      }), callbacks(), download);
      expect(notFound.statusCode).toBe(404);
      expect(JSON.parse(Buffer.from(notFound.body).toString()).error.code).toBe('video_download_unavailable');

      const badGateway = await streamVideoResponse(request, new Response(new ReadableStream<Uint8Array>({}), {
        status: 500,
        headers: { 'content-type': 'video/mp4', 'content-length': huge },
      }), callbacks(), download);
      expect(badGateway.statusCode).toBe(502);
      expect(JSON.parse(Buffer.from(badGateway.body).toString()).error.code).toBe('video_download_unavailable');

      const html = await streamVideoResponse(request, new Response(new ReadableStream<Uint8Array>({}), {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-length': huge },
      }), callbacks(), download);
      expect(html.statusCode).toBe(502);
      expect(JSON.parse(Buffer.from(html.body).toString()).error.code).toBe('video_download_unavailable');
    } finally {
      download.done();
    }
  });

  it('matches content-type and content-encoding case-insensitively', async () => {
    const upstream = new Response(new Uint8Array(16).fill(3), {
      status: 200,
      headers: { 'content-type': 'VIDEO/MP4; codecs="avc1.42E01E"', 'content-encoding': 'Identity', 'content-length': '16' },
    });
    const download = videoDownloadSignal(new AbortController().signal);
    let received = 0;
    try {
      const response = await streamVideoResponse(request, upstream, callbacks(n => { received += n; }), download);
      expect(response.statusCode).toBe(200);
      expect(received).toBe(16);
    } finally {
      download.done();
    }
  });
});

describe('videoDownloadSignal idle timeout and max duration ceiling', () => {
  it('uses a 60 s idle timeout and a 30 min max duration ceiling by default', () => {
    expect(VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(VIDEO_DOWNLOAD_MAX_DURATION_MS).toBe(30 * 60_000);
  });

  it('resets the idle timeout on progress() and aborts on a stall', () => {
    vi.useFakeTimers();
    const download = videoDownloadSignal(new AbortController().signal, { idleTimeoutMs: 1_000, maxDurationMs: 10_000 });
    vi.advanceTimersByTime(700);
    expect(download.signal.aborted).toBe(false);
    download.progress();
    vi.advanceTimersByTime(700);
    expect(download.signal.aborted).toBe(false);
    download.progress();
    vi.advanceTimersByTime(700);
    expect(download.signal.aborted).toBe(false);
    // Stall past 1000 ms without progress -> aborts.
    vi.advanceTimersByTime(300);
    expect(download.signal.aborted).toBe(true);
    expect(String(download.signal.reason)).toContain('stalled');
    download.done();
  });

  it('aborts at the max-duration ceiling even while progress() keeps firing', () => {
    vi.useFakeTimers();
    const download = videoDownloadSignal(new AbortController().signal, { idleTimeoutMs: 1_000, maxDurationMs: 2_500 });
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(600);
      expect(download.signal.aborted).toBe(false);
      download.progress();
    }
    vi.advanceTimersByTime(100);
    expect(download.signal.aborted).toBe(true);
    expect(String(download.signal.reason)).toContain('maximum duration');
    download.done();
  });

  it('clears both timers on done() and ignores subsequent progress() calls', () => {
    vi.useFakeTimers();
    const download = videoDownloadSignal(new AbortController().signal, { idleTimeoutMs: 1_000, maxDurationMs: 2_000 });
    download.done();
    download.progress();
    vi.advanceTimersByTime(10_000);
    expect(download.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears both timers immediately when the caller aborts or is already aborted', () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const download = videoDownloadSignal(caller.signal, { idleTimeoutMs: 1_000, maxDurationMs: 2_000 });
    expect(vi.getTimerCount()).toBe(2);
    caller.abort(new Error('client left'));
    expect(download.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const already = videoDownloadSignal(caller.signal, { idleTimeoutMs: 1_000, maxDurationMs: 2_000 });
    expect(already.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps an active retrieveVideo download alive past idleTimeoutMs while chunks flow, and aborts on a stall', async () => {
    const retrieve: SerializedHttpRequest = { ...request, headers: { 'x-antseed-video-download': 'video-stream-v1' } };
    const slowFlow = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 4; i += 1) {
          await new Promise(resolve => setTimeout(resolve, 20));
          controller.enqueue(new Uint8Array(16));
        }
        controller.close();
      },
    });
    let received = 0;
    const ok = await retrieveVideo(
      retrieve,
      { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk(chunk) { received += chunk.data.length; } },
      createVideoResponseStreamer(1),
      'Upstream',
      async () => new VideoFile(new Response(slowFlow, { headers: { 'content-type': 'video/mp4', 'content-length': '64' } })),
      { idleTimeoutMs: 50, maxDurationMs: 1_000 },
    );
    expect(ok.statusCode).toBe(200);
    expect(received).toBe(64);

    // A stalled stream past idleTimeoutMs rejects after streaming started.
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8)); },
    });
    await expect(retrieveVideo(
      retrieve,
      { signal: new AbortController().signal, onResponseStart() {}, onResponseChunk() {} },
      createVideoResponseStreamer(1),
      'Upstream',
      async () => new VideoFile(new Response(stalled, { headers: { 'content-type': 'video/mp4' } })),
      { idleTimeoutMs: 30, maxDurationMs: 1_000 },
    )).rejects.toThrow('Video download interrupted');
  });
});

describe('fetchVideoFile', () => {
  const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
  const signal = () => new AbortController().signal;

  it('refuses redirects unless the provider follows them, and never sends credentials or encodings', async () => {
    const fetchMock = vi.fn(async () => new Response('mp4'));
    vi.stubGlobal('fetch', fetchMock);
    await fetchVideoFile('https://cdn.example/v.mp4', signal());
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example/v.mp4', { headers: { 'accept-encoding': 'identity' }, redirect: 'error', signal: expect.anything() });
    vi.unstubAllGlobals();
  });

  it('follows https redirects for a provider whose links redirect, as many as fetch would', async () => {
    const fetchMock = vi.fn(async (url: string) => url === 'https://cdn.example/v.mp4' ? redirect('/files/v.mp4') : url === 'https://cdn.example/files/v.mp4' ? redirect('https://store.example/v.mp4') : new Response('mp4'));
    vi.stubGlobal('fetch', fetchMock);
    const response = await fetchVideoFile('https://cdn.example/v.mp4', signal(), { followHttpsRedirects: true });
    expect(await response.text()).toBe('mp4');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://cdn.example/v.mp4', 'https://cdn.example/files/v.mp4', 'https://store.example/v.mp4']);
    expect(fetchMock.mock.calls.every(([, init]) => (init as RequestInit).redirect === 'manual')).toBe(true);
    // A chain of 20, the most fetch follows, still ends at the video.
    let hop = 0;
    vi.stubGlobal('fetch', vi.fn(async () => hop < 20 ? redirect(`https://cdn.example/${++hop}`) : new Response('mp4')));
    expect(await (await fetchVideoFile('https://cdn.example/v.mp4', signal(), { followHttpsRedirects: true })).text()).toBe('mp4');
    vi.unstubAllGlobals();
  });

  it('follows only the statuses fetch treats as redirects', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 300, headers: { location: 'https://cdn.example/other.mp4' } }));
    vi.stubGlobal('fetch', fetchMock);
    expect((await fetchVideoFile('https://cdn.example/v.mp4', signal(), { followHttpsRedirects: true })).status).toBe(300);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it.each([
    ['plain http', ['http://cdn.example/v.mp4']],
    ['a URL with credentials', ['https://user:pw@cdn.example/v.mp4']],
    ['a 21st hop', Array.from({ length: 21 }, (_, i) => `https://a.example/${i + 1}`)],
  ])('refuses a redirect to %s', async (_name, hops) => {
    let hop = 0;
    vi.stubGlobal('fetch', vi.fn(async () => hop < hops.length ? redirect(hops[hop++]!) : new Response('mp4')));
    await expect(fetchVideoFile('https://cdn.example/v.mp4', signal(), { followHttpsRedirects: true })).rejects.toThrow(/Refused a video redirect/);
    vi.unstubAllGlobals();
  });

  it('never contacts a host the provider\'s results don\'t come from, as the link or a redirect', async () => {
    const allowedHost = (hostname: string) => hostname.endsWith('.cdn.example');
    const fetchMock = vi.fn(async (url: string) => url === 'https://a.cdn.example/v.mp4' ? redirect('https://169.254.169.254/latest') : new Response('mp4'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchVideoFile('https://internal.example/v.mp4', signal(), { allowedHost })).rejects.toThrow('Refused a video download from internal.example');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(fetchVideoFile('https://a.cdn.example/v.mp4', signal(), { allowedHost, followHttpsRedirects: true })).rejects.toThrow('Refused a video download from 169.254.169.254');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://a.cdn.example/v.mp4']);
    expect(await (await fetchVideoFile('https://b.cdn.example/v.mp4', signal(), { allowedHost })).text()).toBe('mp4');
    vi.unstubAllGlobals();
  });
});

describe('readVideoJson', () => {
  it('reads a JSON object answer', async () => {
    expect(await readVideoJson(new Response(JSON.stringify({ status: 'ok' })))).toEqual({ status: 'ok' });
    expect(await readVideoJson(new Response('[1]'))).toBeNull();
    expect(await readVideoJson(new Response('not json'))).toBeNull();
  });

  it('tells a body too large to read from an empty one, for a caller that needs to', async () => {
    const large = () => new Response('x'.repeat(2 * 1024 * 1024));
    await expect(readCompleteVideoJson(large())).rejects.toBeInstanceOf(VideoJsonTooLargeError);
    await expect(readCompleteVideoJson(new Response('x', { headers: { 'content-length': String(2 * 1024 * 1024) } }))).rejects.toBeInstanceOf(VideoJsonTooLargeError);
    expect(await readCompleteVideoJson(new Response(''))).toBeNull();
    expect(await readVideoJson(large())).toBeNull();
  });

  it('throws when the body breaks off, so the caller answers a retryable error rather than read it as a refusal', async () => {
    const broken = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error('connection reset')); } });
    await expect(readVideoJson(new Response(broken))).rejects.toThrow('connection reset');
  });

  it('stops reading an answer without Content-Length once it passes 1 MiB', async () => {
    let cancelled = false;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 256 * 1024;
        controller.enqueue(new Uint8Array(256 * 1024).fill(32));
      },
      cancel() { cancelled = true; },
    });
    expect(await readVideoJson(new Response(body))).toBeNull();
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
