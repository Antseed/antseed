import { expect, it } from 'vitest';
import { createStreamingResponseHash, hashResponse, createResponseAuthPayload, verifyResponseAuth } from '../src/verification/response-auth.js';
import { VIDEO_DOWNLOAD_HARD_MAX_BYTES, VIDEO_DOWNLOAD_MAX_BYTES } from '../src/types/http.js';
import { Wallet } from 'ethers';

const request = { requestId: 'video', method: 'POST', path: '/api/v1/video/retrieve', headers: {}, body: new TextEncoder().encode('{"queue_id":"job"}') };
const body = new Uint8Array(3 * 1024 * 1024 + 17).fill(42);
const response = { requestId: request.requestId, statusCode: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(body.length), 'x-antseed-streaming': '1' }, body };

it('incremental hashing exactly matches v1 response authentication for any chunk boundaries', () => {
  for (const size of [65536, 12345]) {
    const hash = createStreamingResponseHash(response);
    for (let offset = 0; offset < body.length; offset += size) hash.update(body.subarray(offset, offset + size));
    const streamed = { ...response, body: new Uint8Array(), streamedBody: hash.finish() };
    expect(hashResponse(streamed)).toBe(hashResponse(response));
    const wallet = Wallet.createRandom();
    const context = { request, buyerPeerId: '11'.repeat(20), sellerPeerId: wallet.address, advertisedService: 'venice' };
    const auth = createResponseAuthPayload({ ...context, response: streamed, provider: 'venice', responseStartedAt: 1, responseCompletedAt: 2 }, wallet as unknown as Wallet);
    expect(verifyResponseAuth(auth, { ...context, response }).valid).toBe(true);
    const corrupt = new Uint8Array(body);
    corrupt[0] ^= 1;
    expect(verifyResponseAuth(auth, { ...context, response: { ...response, body: corrupt } }).valid).toBe(false);
  }
});

it('supports bounded streams without a content length and rejects invalid declared lengths', () => {
  const unknownLength = { ...response, headers: { 'content-type': 'video/mp4', 'x-antseed-streaming': '1' } };
  const hash = createStreamingResponseHash(unknownLength);
  hash.update(body.subarray(0, 20));
  hash.update(body.subarray(20));
  expect(hash.finish().byteLength).toBe(body.length);
  for (const length of ['', '0', '-1', 'NaN', '4294967296']) expect(() => createStreamingResponseHash({ ...response, headers: { 'content-length': length } })).toThrow();
  const truncated = createStreamingResponseHash(response);
  truncated.update(body.subarray(0, 20));
  expect(() => truncated.finish()).toThrow('Incomplete');
  const excessive = createStreamingResponseHash(response);
  excessive.update(body);
  expect(() => excessive.update(new Uint8Array(1))).toThrow('exceeds');
});

it('accepts finished video streams larger than 64 MiB under the default limit', () => {
  const seventyFiveMiB = 75 * 1024 * 1024;
  const largeResponse = {
    ...response,
    headers: { 'content-type': 'video/mp4', 'content-length': String(seventyFiveMiB), 'x-antseed-streaming': '1' },
    body: new Uint8Array(0),
  };
  const hash = createStreamingResponseHash(largeResponse);
  const chunk = new Uint8Array(1024 * 1024).fill(7);
  for (let offset = 0; offset < seventyFiveMiB; offset += chunk.length) {
    hash.update(chunk);
  }
  expect(hash.finish().byteLength).toBe(seventyFiveMiB);
});

it('enforces custom maxBytes for both declared and unknown-length streams and clamps to [1, uint32]', () => {
  const unknownLength = { ...response, headers: { 'content-type': 'video/mp4', 'x-antseed-streaming': '1' }, body: new Uint8Array(0) };
  expect(() => createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': '1025' } }, 1024))
    .toThrow('Invalid video content length');

  const bounded = createStreamingResponseHash(unknownLength, 1024);
  bounded.update(new Uint8Array(1024));
  expect(() => bounded.update(new Uint8Array(1))).toThrow('exceeds');

  // Clamping: 1 enforces 1-byte cap, fractional values >= 1 floor, > uint32 ceiling clamps to VIDEO_DOWNLOAD_HARD_MAX_BYTES,
  // and invalid values (<= 0, < 1, NaN, Infinity) fall back to VIDEO_DOWNLOAD_MAX_BYTES.
  expect(() => createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': '2' } }, 1))
    .toThrow('Invalid video content length');
  const minHash = createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': '1' } }, 1.9);
  minHash.update(new Uint8Array(1));
  expect(minHash.finish().byteLength).toBe(1);

  expect(() => createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': String(VIDEO_DOWNLOAD_HARD_MAX_BYTES + 1) } }, Number.MAX_SAFE_INTEGER))
    .toThrow('Invalid video content length');
  const maxHeaderHash = createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': String(VIDEO_DOWNLOAD_HARD_MAX_BYTES) } }, Number.MAX_SAFE_INTEGER);
  expect(maxHeaderHash).toBeDefined();

  for (const invalid of [0, -5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': String(VIDEO_DOWNLOAD_MAX_BYTES) } }, invalid)).toBeDefined();
    expect(() => createStreamingResponseHash({ ...unknownLength, headers: { ...unknownLength.headers, 'content-length': String(VIDEO_DOWNLOAD_MAX_BYTES + 1) } }, invalid))
      .toThrow('Invalid video content length');
  }
});
