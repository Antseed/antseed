import { describe, it, expect } from 'vitest';
import {
  MAX_VIDEO_DOWNLOAD_WINDOW,
  VIDEO_DOWNLOAD_CHUNK_BYTES,
  VIDEO_DOWNLOAD_DEFAULT_WINDOW,
  VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  VIDEO_DOWNLOAD_LEGACY_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES,
  VIDEO_DOWNLOAD_MAX_BYTES_HEADER,
  VIDEO_TOO_LARGE_CODE,
  clampVideoDownloadMaxBytes,
  headerValue,
  isPermanentVideoTooLargeResponse,
  parseVideoDownloadMaxBytes,
  parseVideoDownloadWindow,
  resolveBuyerVideoDownloadMaxBytes,
} from './http.js';

describe('parseVideoDownloadWindow', () => {
  it('reads an absent header as stop-and-wait, as peers on the previous release speak', () => {
    expect(parseVideoDownloadWindow(undefined)).toBe(1);
  });

  it('reads anything but a positive decimal integer as 1', () => {
    for (const value of ['', ' ', '0', '-4', '1.5', '0x10', '16abc', 'abc', '1e3', '+8', '00']) {
      expect(parseVideoDownloadWindow(value), value).toBe(1);
    }
  });

  it('grants the asked window up to the maximum', () => {
    expect(parseVideoDownloadWindow('1')).toBe(1);
    expect(parseVideoDownloadWindow('16')).toBe(16);
    expect(parseVideoDownloadWindow(' 8 ')).toBe(8);
    expect(parseVideoDownloadWindow(String(MAX_VIDEO_DOWNLOAD_WINDOW))).toBe(MAX_VIDEO_DOWNLOAD_WINDOW);
    expect(parseVideoDownloadWindow('33')).toBe(MAX_VIDEO_DOWNLOAD_WINDOW);
    expect(parseVideoDownloadWindow('9'.repeat(400))).toBe(MAX_VIDEO_DOWNLOAD_WINDOW);
  });

  it('keeps the bytes in flight per download within 2 MiB', () => {
    expect(VIDEO_DOWNLOAD_DEFAULT_WINDOW).toBeLessThanOrEqual(MAX_VIDEO_DOWNLOAD_WINDOW);
    expect(VIDEO_DOWNLOAD_CHUNK_BYTES).toBeLessThanOrEqual(64 * 1024);
    expect(MAX_VIDEO_DOWNLOAD_WINDOW * VIDEO_DOWNLOAD_CHUNK_BYTES).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});

describe('video download size limits', () => {
  it('exports the expected default, legacy, and hard uint32 bounds', () => {
    expect(VIDEO_DOWNLOAD_MAX_BYTES).toBe(512 * 1024 * 1024);
    expect(VIDEO_DOWNLOAD_LEGACY_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(VIDEO_DOWNLOAD_HARD_MAX_BYTES).toBe(0xFFFF_FFFF);
    expect(VIDEO_DOWNLOAD_MAX_BYTES_HEADER).toBe('x-antseed-video-max-bytes');
    expect(VIDEO_TOO_LARGE_CODE).toBe('video_too_large');
  });

  it('parses valid positive decimal byte limits and clamps to the hard uint32 ceiling', () => {
    expect(parseVideoDownloadMaxBytes('1')).toBe(1);
    expect(parseVideoDownloadMaxBytes(' 104857600 ')).toBe(104_857_600);
    expect(parseVideoDownloadMaxBytes(String(VIDEO_DOWNLOAD_MAX_BYTES))).toBe(VIDEO_DOWNLOAD_MAX_BYTES);
    expect(parseVideoDownloadMaxBytes(String(VIDEO_DOWNLOAD_HARD_MAX_BYTES))).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
    expect(parseVideoDownloadMaxBytes(String(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1))).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
    expect(parseVideoDownloadMaxBytes('9'.repeat(400))).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
  });

  it('returns undefined for absent or malformed byte limits', () => {
    expect(parseVideoDownloadMaxBytes(undefined)).toBeUndefined();
    for (const value of ['', ' ', '0', '00', '0123', '-1', '+100', '1.5', '0x10', '100mb', '1e6', 'NaN']) {
      expect(parseVideoDownloadMaxBytes(value), value).toBeUndefined();
    }
  });

  it('resolves the buyer limit case-insensitively and falls back to 64 MiB for legacy or malformed headers', () => {
    expect(resolveBuyerVideoDownloadMaxBytes(undefined)).toBe(VIDEO_DOWNLOAD_LEGACY_MAX_BYTES);
    expect(resolveBuyerVideoDownloadMaxBytes({})).toBe(VIDEO_DOWNLOAD_LEGACY_MAX_BYTES);
    expect(resolveBuyerVideoDownloadMaxBytes({ [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: 'bad' })).toBe(VIDEO_DOWNLOAD_LEGACY_MAX_BYTES);
    expect(resolveBuyerVideoDownloadMaxBytes({ 'X-Antseed-Video-Max-Bytes': '268435456' })).toBe(256 * 1024 * 1024);
    expect(resolveBuyerVideoDownloadMaxBytes({ [VIDEO_DOWNLOAD_MAX_BYTES_HEADER]: '999999999999' })).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
  });

  it('looks up headers case-insensitively and ignores missing maps or prototype keys', () => {
    expect(headerValue(undefined, 'content-type')).toBeUndefined();
    expect(headerValue({}, 'content-type')).toBeUndefined();
    expect(headerValue({}, 'toString')).toBeUndefined();
    expect(headerValue({ 'Content-Type': 'video/mp4' }, 'content-type')).toBe('video/mp4');
    expect(headerValue({ 'content-type': 'video/mp4' }, 'CONTENT-TYPE')).toBe('video/mp4');
    expect(headerValue({ 'X-Custom': '' }, 'x-custom')).toBe('');
  });

  it('clamps configured download byte limits to [1, uint32] and falls back for invalid values', () => {
    const fallback = VIDEO_DOWNLOAD_MAX_BYTES;
    expect(clampVideoDownloadMaxBytes(undefined, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(Number.NaN, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(Number.POSITIVE_INFINITY, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(Number.NEGATIVE_INFINITY, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(0, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(-5, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(0.5, fallback)).toBe(fallback);
    expect(clampVideoDownloadMaxBytes(1, fallback)).toBe(1);
    expect(clampVideoDownloadMaxBytes(1.9, fallback)).toBe(1);
    expect(clampVideoDownloadMaxBytes(1024.7, fallback)).toBe(1024);
    expect(clampVideoDownloadMaxBytes(VIDEO_DOWNLOAD_HARD_MAX_BYTES, fallback)).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
    expect(clampVideoDownloadMaxBytes(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1, fallback)).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
    expect(clampVideoDownloadMaxBytes(Number.MAX_SAFE_INTEGER, fallback)).toBe(VIDEO_DOWNLOAD_HARD_MAX_BYTES);
  });

  it('identifies permanent seller-side 413 video_too_large responses only when bytes exceed seller_max_bytes', () => {
    const make413 = (body: unknown, overrides: Partial<{ statusCode: number; headers: Record<string, string>; streamedBody: { byteLength: number; responseHash: string } }> = {}) => ({
      statusCode: overrides.statusCode ?? 413,
      headers: overrides.headers ?? { 'Content-Type': 'application/json; charset=utf-8' },
      body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
      ...(overrides.streamedBody ? { streamedBody: overrides.streamedBody } : {}),
    });

    expect(isPermanentVideoTooLargeResponse(make413({
      error: { code: VIDEO_TOO_LARGE_CODE, message: 'too large', bytes: 600_000_000, max_bytes: 536_870_912, seller_max_bytes: 536_870_912 },
      retryable: false,
    }))).toBe(true);

    // Buyer's own limit was lower than the seller's limit: not permanent, job stays open.
    expect(isPermanentVideoTooLargeResponse(make413({
      error: { code: VIDEO_TOO_LARGE_CODE, message: 'too large for buyer', bytes: 100_000_000, max_bytes: 67_108_864, seller_max_bytes: 536_870_912 },
      retryable: false,
    }))).toBe(false);

    // Equal to seller_max_bytes is not strictly greater.
    expect(isPermanentVideoTooLargeResponse(make413({
      error: { code: VIDEO_TOO_LARGE_CODE, bytes: 100, seller_max_bytes: 100 },
    }))).toBe(false);

    // Wrong code, status, content-type, non-positive seller_max_bytes, malformed JSON, or streamedBody.
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: 'video_download_unavailable', bytes: 200, seller_max_bytes: 100 } }))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: VIDEO_TOO_LARGE_CODE, bytes: 200, seller_max_bytes: 100 } }, { statusCode: 400 }))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: VIDEO_TOO_LARGE_CODE, bytes: 200, seller_max_bytes: 100 } }, { headers: { 'content-type': 'text/plain' } }))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: VIDEO_TOO_LARGE_CODE, bytes: 200, seller_max_bytes: 0 } }))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: VIDEO_TOO_LARGE_CODE, bytes: 200, seller_max_bytes: -1 } }))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413('{not json'))).toBe(false);
    expect(isPermanentVideoTooLargeResponse(make413({ error: { code: VIDEO_TOO_LARGE_CODE, bytes: 200, seller_max_bytes: 100 } }, { streamedBody: { byteLength: 10, responseHash: '0x0' } }))).toBe(false);
  });
});
