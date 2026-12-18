import { createMp4Inspector } from '@antseed/api-adapter';
import {
  ANTSEED_STREAMING_RESPONSE_HEADER,
  VIDEO_DOWNLOAD_MAX_BYTES,
  clampVideoDownloadMaxBytes,
  headerValue,
  type SerializedHttpRequest,
  type SerializedHttpResponse,
} from '@antseed/protocol/http';
import type { Wallet } from 'ethers';
import type { ResponseAuthPayload } from '@antseed/protocol/messages';
import { bytesToHex, hexToBytes, signData, verifySignature } from '@antseed/protocol/signing';
import { encodeHttpRequestPrefix, encodeHttpResponsePrefix } from '@antseed/protocol/request-codec';
import { createIncrementalKeccak256, keccak256HexOfParts } from './keccak.js';

const RESPONSE_AUTH_DOMAIN = 'antseed-response-auth-v1';

export interface ResponseAuthInput {
  request: SerializedHttpRequest;
  /** `hashRequest` of the request, when the caller hashed it already. `request.body` is then not read. */
  requestHash?: string;
  response: SerializedHttpResponse;
  buyerPeerId: string;
  sellerPeerId: string;
  advertisedService: string;
  provider: string;
  responseStartedAt: number;
  responseCompletedAt: number;
  channelId?: string | null;
}

export interface ResponseAuthVerificationExpected {
  request: SerializedHttpRequest;
  response: SerializedHttpResponse;
  buyerPeerId: string;
  sellerPeerId: string;
  advertisedService: string;
  channelId?: string | null;
}

export interface ResponseAuthVerificationResult {
  valid: boolean;
  reason?: string;
}

export function createResponseAuthPayload(input: ResponseAuthInput, signer: Wallet): ResponseAuthPayload {
  const payload: Omit<ResponseAuthPayload, 'signature'> = {
    version: 1,
    requestId: input.request.requestId,
    ...(input.channelId ? { channelId: input.channelId } : {}),
    buyerPeerId: normalizePeerId(input.buyerPeerId),
    sellerPeerId: normalizePeerId(input.sellerPeerId),
    advertisedService: input.advertisedService,
    provider: input.provider,
    statusCode: input.response.statusCode,
    requestHash: input.requestHash ?? hashRequest(input.request),
    responseHash: hashResponse(input.response),
    responseStartedAt: input.responseStartedAt,
    responseCompletedAt: input.responseCompletedAt,
  };
  const signature = bytesToHex(signData(signer, encodeResponseAuthSigningPayload(payload)));
  return { ...payload, signature };
}

function verifyResponseAuthFields(
  payload: ResponseAuthPayload,
  expected: ResponseAuthVerificationExpected,
  checkResponseHash: boolean,
): ResponseAuthVerificationResult {
  const expectedRequestHash = hashRequest(expected.request);
  if (payload.requestHash !== expectedRequestHash) {
    return { valid: false, reason: 'request_hash_mismatch' };
  }

  if (checkResponseHash) {
    const expectedResponseHash = hashResponse(expected.response);
    if (payload.responseHash !== expectedResponseHash) {
      return { valid: false, reason: 'response_hash_mismatch' };
    }
  }

  if (payload.requestId !== expected.request.requestId) {
    return { valid: false, reason: 'request_id_mismatch' };
  }
  if (payload.statusCode !== expected.response.statusCode) {
    return { valid: false, reason: 'status_code_mismatch' };
  }
  if (normalizePeerId(payload.buyerPeerId) !== normalizePeerId(expected.buyerPeerId)) {
    return { valid: false, reason: 'buyer_peer_mismatch' };
  }
  if (normalizePeerId(payload.sellerPeerId) !== normalizePeerId(expected.sellerPeerId)) {
    return { valid: false, reason: 'seller_peer_mismatch' };
  }
  if (payload.advertisedService !== expected.advertisedService) {
    return { valid: false, reason: 'advertised_service_mismatch' };
  }
  if (expected.channelId && payload.channelId !== expected.channelId) {
    return { valid: false, reason: 'channel_id_mismatch' };
  }

  const { signature: _signature, ...unsigned } = payload;
  let validSignature = false;
  try {
    const signature = hexToBytes(payload.signature);
    validSignature = verifySignature(
      normalizePeerId(expected.sellerPeerId),
      signature,
      encodeResponseAuthSigningPayload(unsigned),
    );
  } catch {
    validSignature = false;
  }
  if (!validSignature) {
    return { valid: false, reason: 'invalid_signature' };
  }

  return checkResponseHash
    ? { valid: true }
    : { valid: false, reason: 'response_body_truncated' };
}

export function verifyResponseAuth(
  payload: ResponseAuthPayload,
  expected: ResponseAuthVerificationExpected,
): ResponseAuthVerificationResult {
  return verifyResponseAuthFields(payload, expected, true);
}

/**
 * Verifies every v1 receipt field and the seller signature when an unknown-length
 * SSE stream exceeded `maxStreamBufferBytes` and its body digest cannot be recomputed.
 * Always returns `valid: false`, preserving `invalid_signature` and metadata mismatches
 * while reporting `response_body_truncated` when everything else verified.
 */
export function verifyResponseAuthWithoutBodyHash(
  payload: ResponseAuthPayload,
  expected: ResponseAuthVerificationExpected,
): ResponseAuthVerificationResult {
  return verifyResponseAuthFields(payload, expected, false);
}

/** Keccak-256 of the request's wire encoding. The body is hashed in place, not copied into an encoding first. */
export function hashRequest(request: SerializedHttpRequest): string {
  const { body, ...requestWithoutBody } = request;
  return keccak256HexOfParts([encodeHttpRequestPrefix(requestWithoutBody, body.length), body]);
}

/** Keccak-256 of the response's wire encoding, hashed like `hashRequest`. */
export function hashResponse(response: SerializedHttpResponse): string {
  if (response.streamedBody) return response.streamedBody.responseHash;
  const { body: sentBody, ...responseWithoutBody } = stripStreamingHeader(response);
  const body = sentBody ?? new Uint8Array(0);
  return keccak256HexOfParts([encodeHttpResponsePrefix(responseWithoutBody, body.length), body]);
}

function createResponseWireDigest(response: SerializedHttpResponse, bodyLength: number) {
  const { body: _body, ...head } = stripStreamingHeader(response);
  const hash = createIncrementalKeccak256();
  hash.update(encodeHttpResponsePrefix(head, bodyLength));
  return {
    update: (data: Uint8Array) => hash.update(data),
    digestHex: () => `0x${bytesToHex(hash.digest())}`,
  };
}

/** Parses a valid uint32 `content-length` header, or `null` when absent or malformed. */
export function parseResponseContentLength(headers: Record<string, string>): number | null {
  const rawLength = headerValue(headers, 'content-length')?.trim();
  if (rawLength === undefined || !/^(?:0|[1-9][0-9]*)$/.test(rawLength)) return null;
  const parsed = Number(rawLength);
  return Number.isSafeInteger(parsed) && parsed <= 0xffff_ffff ? parsed : null;
}

/**
 * Incremental Keccak-256 of a streamed response's wire encoding in O(1) memory.
 * Returns `null` when `content-length` is absent or invalid (and `finish()` returns
 * `null` if `received !== declaredLength`), because `hashResponse` embeds the exact
 * body length before the body bytes.
 */
export function createIncrementalResponseHash(response: SerializedHttpResponse) {
  const declaredLength = parseResponseContentLength(response.headers);
  if (declaredLength === null) return null;
  const digest = createResponseWireDigest(response, declaredLength);
  let received = 0;
  return {
    update(data: Uint8Array): void {
      if (data.length === 0) return;
      received += data.length;
      digest.update(data);
    },
    finish(): NonNullable<SerializedHttpResponse['streamedBody']> | null {
      if (received !== declaredLength) return null;
      return {
        byteLength: received,
        responseHash: digest.digestHex(),
      };
    },
  };
}

export function createStreamingResponseHash(response: SerializedHttpResponse, maxBytes: number = VIDEO_DOWNLOAD_MAX_BYTES) {
  const limit = clampVideoDownloadMaxBytes(maxBytes, VIDEO_DOWNLOAD_MAX_BYTES);
  const rawLength = response.headers['content-length'];
  if (rawLength !== undefined) {
    const declaredLength = Number(rawLength);
    if (!/^[1-9][0-9]*$/.test(rawLength) || !Number.isSafeInteger(declaredLength) || declaredLength > limit) {
      throw new Error('Invalid video content length');
    }
  }
  const byteLength = rawLength === undefined ? undefined : Number(rawLength);
  const digest = createResponseWireDigest(response, byteLength ?? 0);
  const mp4 = createMp4Inspector();
  let received = 0;
  return {
    update(data: Uint8Array): void {
      received += data.length;
      if (received > limit || (byteLength !== undefined && received > byteLength)) throw new Error('Video exceeds content length');
      digest.update(data);
      mp4.update(data);
    },
    finish(): NonNullable<SerializedHttpResponse['streamedBody']> {
      if (byteLength !== undefined && received !== byteLength) throw new Error('Incomplete video');
      const video = mp4.finish();
      return {
        byteLength: received,
        responseHash: digest.digestHex(),
        ...(video ? { videoDurationMs: video.durationMs } : {}),
      };
    },
  };
}

export function encodeResponseAuthSigningPayload(
  payload: Omit<ResponseAuthPayload, 'signature'>,
): Uint8Array {
  const encoder = new TextEncoder();
  const fields = [
    RESPONSE_AUTH_DOMAIN,
    String(payload.version),
    payload.requestId,
    payload.channelId ?? '',
    normalizePeerId(payload.buyerPeerId),
    normalizePeerId(payload.sellerPeerId),
    payload.advertisedService,
    payload.provider,
    String(payload.statusCode),
    payload.requestHash,
    payload.responseHash,
    String(payload.responseStartedAt),
    String(payload.responseCompletedAt),
  ].map((field) => encoder.encode(field));

  const totalLength = fields.reduce((sum, field) => sum + 4 + field.length, 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const field of fields) {
    view.setUint32(offset, field.length);
    offset += 4;
    out.set(field, offset);
    offset += field.length;
  }
  return out;
}

function stripStreamingHeader(response: SerializedHttpResponse): SerializedHttpResponse {
  if (response.headers[ANTSEED_STREAMING_RESPONSE_HEADER] !== '1') {
    return response;
  }
  const headers = { ...response.headers };
  delete headers[ANTSEED_STREAMING_RESPONSE_HEADER];
  return { ...response, headers };
}

function normalizePeerId(peerId: string): string {
  return peerId.startsWith('0x') ? peerId.slice(2).toLowerCase() : peerId.toLowerCase();
}
