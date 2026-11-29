import { describe, expect, it, vi } from 'vitest';
import { VIDEO_DOWNLOAD_BUSY_CODE as NODE_BUSY_CODE } from '@antseed/node';
import type { SerializedHttpRequest } from '@antseed/node';
import { DEFAULT_MAX_VIDEO_DOWNLOADS, VIDEO_DOWNLOAD_BUSY_CODE, VIDEO_DOWNLOAD_BUSY_RETRY_AFTER_SECONDS, VideoFile, createVideoResponseStreamer, parseMaxVideoDownloads, retrieveVideo, type streamVideoResponse, videoDownloadSignal, videoJsonResponse } from './video-download.js';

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
    const failsLate: typeof streamVideoResponse = async (req, _upstream, cb) => {
      cb.onResponseStart({ requestId: req.requestId, statusCode: 200, headers: { 'content-type': 'video/mp4' }, body: new Uint8Array(0) });
      throw new Error('cut off');
    };
    await expect(retrieveVideo(retrieve, callbacks(), failsLate, 'Upstream', async () => new VideoFile(new Response('mp4')))).rejects.toThrow('cut off');
  });

  it('streams a returned video file', async () => {
    const stream = vi.fn(async () => videoJsonResponse(retrieve, 200, { streamed: true }));
    const response = await retrieveVideo(retrieve, callbacks(), stream, 'Upstream', async () => new VideoFile(new Response('mp4')));
    expect(stream).toHaveBeenCalledTimes(1);
    expect(JSON.parse(Buffer.from(response.body).toString())).toEqual({ streamed: true });
  });
});
