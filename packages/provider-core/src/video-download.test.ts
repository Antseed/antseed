import { describe, expect, it, vi } from 'vitest';
import { VIDEO_DOWNLOAD_BUSY_CODE as NODE_BUSY_CODE } from '@antseed/node';
import type { SerializedHttpRequest } from '@antseed/node';
import { type VideoStreamer, DEFAULT_MAX_VIDEO_DOWNLOADS, VIDEO_DOWNLOAD_BUSY_CODE, VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS, VideoFile, createVideoResponseStreamer, fetchVideoFile, readCompleteVideoJson, readVideoJson, parseMaxVideoDownloads, VideoJsonTooLargeError, retrieveVideo, streamVideoResponse, videoDownloadSignal, videoJsonResponse } from './video-download.js';

const request: SerializedHttpRequest = { requestId: 'r', method: 'POST', path: '/fal/v1/video/retrieve', headers: {}, body: new Uint8Array(0) };

describe('createVideoResponseStreamer', () => {
  it('answers a download past its limit as busy, with a retry-after the seller passes on', async () => {
    const stream = createVideoResponseStreamer(0);
    const response = await stream(request, new Response('video'), { onResponseStart: () => {}, onResponseChunk: async () => {} }, videoDownloadSignal(new AbortController().signal));
    expect(response.statusCode).toBe(429);
    expect(response.headers['retry-after']).toBe(String(VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS));
    expect(JSON.parse(Buffer.from(response.body).toString()).error.code).toBe(VIDEO_DOWNLOAD_BUSY_CODE);
  });

  it('uses the busy code the seller recognizes', () => {
    expect(VIDEO_DOWNLOAD_BUSY_CODE).toBe(NODE_BUSY_CODE);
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
