import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate, type ZlibOptions } from 'node:zlib';
import { debugWarn } from './debug.js';
import { MAX_FRAME_PLAINTEXT_BYTES } from '../p2p/secure-channel.js';
import { exposedResponseHeaders } from './response-headers.js';

type Decoder = (body: Uint8Array, options: ZlibOptions & { info: true }) => Promise<{ buffer: Buffer; engine: { bytesWritten: number } }>;

/** The content encodings a data answer is decoded from. */
const CONTENT_DECODERS = new Map<string, Decoder>([
  ['gzip', promisify(gunzip) as unknown as Decoder],
  ['x-gzip', promisify(gunzip) as unknown as Decoder],
  ['deflate', promisify(inflate) as unknown as Decoder],
  ['br', promisify(brotliDecompress) as unknown as Decoder],
]);

/**
 * Whether a body starts as the encoding's own format does, so a failure to decode it means it is
 * corrupt rather than already decoded. Brotli has no such mark.
 */
function hasEncodingSignature(encoding: string, body: Uint8Array): boolean {
  if (encoding === 'gzip' || encoding === 'x-gzip') return body[0] === 0x1f && body[1] === 0x8b;
  if (encoding === 'deflate') return body.length >= 2 && (body[0]! & 0x0f) === 8 && ((body[0]! << 8) | body[1]!) % 31 === 0;
  return false;
}

/**
 * The largest data answer the node relays. A data answer leaves in one frame, which also holds the
 * response's status and headers, so the cap leaves them room, as image answers do.
 */
export const MAX_DATA_RESPONSE_BYTES = MAX_FRAME_PLAINTEXT_BYTES - 64 * 1024;

/** Refusals this node wrote itself, keyed on their body, which copies of the response keep. */
const refusals = new WeakSet<Uint8Array>();

/** Whether a data answer is this node's own refusal, not the API's answer. */
export function isDataResponseRefusal(response: { body: Uint8Array }): boolean {
  return refusals.has(response.body);
}

function isOutputTooLarge(error: unknown): boolean {
  return error instanceof RangeError || (error as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE';
}

type DataAnswer = { statusCode: number; headers: Record<string, string>; body: Uint8Array };

function refusal<T extends DataAnswer>(response: T, code: string, message: string): T {
  debugWarn(`[SellerHandler] Data answer refused (${code}): ${message}`);
  const body = new TextEncoder().encode(JSON.stringify({ error: { code, message } }));
  refusals.add(body);
  return { ...response, statusCode: 502, headers: { 'content-type': 'application/json' }, body };
}

function tooLarge<T extends DataAnswer>(response: T): T {
  return refusal(response, 'data_response_too_large', `The data API's answer is larger than ${MAX_DATA_RESPONSE_BYTES} bytes, the most one answer carries.`);
}

/**
 * A data provider's answer for the buyer. Its headers pass the filter every answer passes, less
 * any `x-antseed-*` header: those are Antseed's own, set by the node after this, never by the API.
 * Its body is decoded when the provider sent it compressed (gzip, deflate or br), since the
 * encoding header is not exposed. Nothing else in the body changes: it is the API's own answer,
 * so it is exempt from the cost rewrite inference answers get (`withExposedBody`), as a video
 * download is.
 *
 * An encoding this node cannot undo goes on as sent, with its Content-Encoding. A body that does
 * not decode, or decodes from only part of its bytes, goes on without it: a plugin that fetched
 * it has usually had it decoded already, and kept the header. One that starts as its encoding
 * does and still fails is corrupt. A corrupt body, and one larger than `MAX_DATA_RESPONSE_BYTES`
 * as sent or decoded, is answered with a 502 the node writes itself (`isDataResponseRefusal`),
 * which is never billed.
 */
export async function exposedDataResponse<T extends DataAnswer & { requestId: string }>(response: T): Promise<T> {
  if (response.body.length > MAX_DATA_RESPONSE_BYTES) return tooLarge(response);
  const headers = Object.fromEntries(Object.entries(exposedResponseHeaders(response.headers))
    .filter(([name]) => !name.toLowerCase().startsWith('x-antseed-')));
  const encodingHeader = Object.entries(response.headers).find(([name]) => name.toLowerCase() === 'content-encoding');
  const encodings = (encodingHeader?.[1] ?? '').split(',').map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0 && value !== 'identity');
  if (encodings.length === 0 || response.body.length === 0) return { ...response, headers };
  if (encodings.some((encoding) => !CONTENT_DECODERS.has(encoding))) {
    return { ...response, headers: { ...headers, [encodingHeader![0]]: encodingHeader![1] } };
  }
  let body: Uint8Array = response.body;
  // Encodings are listed in the order they were applied: undo them last first.
  for (const encoding of [...encodings].reverse()) {
    let failure: string;
    try {
      const decoded = await CONTENT_DECODERS.get(encoding)!(body, { maxOutputLength: MAX_DATA_RESPONSE_BYTES, info: true });
      // A decoder that stops early read something else: brotli takes a body that starts with
      // `3` or `;` as an empty stream and ignores the rest.
      if (decoded.engine.bytesWritten === body.length) {
        body = new Uint8Array(decoded.buffer);
        continue;
      }
      failure = `only ${decoded.engine.bytesWritten} of ${body.length} bytes decode`;
    } catch (error) {
      if (isOutputTooLarge(error)) return tooLarge(response);
      failure = error instanceof Error ? error.message : String(error);
    }
    if (hasEncodingSignature(encoding, body)) {
      return refusal(response, 'data_response_undecodable', `The data API's answer is labelled ${encoding} and does not decode.`);
    }
    debugWarn(`[SellerHandler] Data answer labelled ${encoding} does not decode (${failure}): passing it on as sent, without its Content-Encoding`);
    return { ...response, headers };
  }
  return { ...response, headers, body };
}
