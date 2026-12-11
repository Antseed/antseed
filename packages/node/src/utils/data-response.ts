import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate, type ZlibOptions } from 'node:zlib';
import { debugWarn } from './debug.js';
import { MAX_FRAME_PLAINTEXT_BYTES } from '../p2p/secure-channel.js';
import { isExposedDataResponseHeader } from './response-headers.js';

type Decoder = (body: Uint8Array, options: ZlibOptions & { info: true }) => Promise<{ buffer: Buffer; engine: { bytesWritten: number } }>;

/** The content encodings a data answer is decoded from. */
const CONTENT_DECODERS = new Map<string, Decoder>([
  ['gzip', promisify(gunzip) as unknown as Decoder],
  ['x-gzip', promisify(gunzip) as unknown as Decoder],
  ['deflate', promisify(inflate) as unknown as Decoder],
  ['br', promisify(brotliDecompress) as unknown as Decoder],
]);

/**
 * The most a data answer's body and the API's headers it keeps may hold. A data answer leaves in
 * one frame, which also holds its status and the headers the node adds, so the cap leaves them room.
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
 * A data provider's answer for the buyer. Its headers pass the filter for data answers
 * (`isExposedDataResponseHeader`), less any `x-antseed-*` header: those are Antseed's own, set by
 * the node after this, never by the API. Nothing in the body changes but its content encoding: it
 * is the API's own answer, so it is exempt from the cost rewrite inference answers get
 * (`withExposedBody`), as a video download is.
 *
 * A provider hands over its body as its Content-Encoding says it is: a provider whose HTTP client
 * decoded the body drops that header, as `HttpRelay` does. A gzip, deflate or br body is decoded
 * here, and goes on without the header. One that does not decode, or decodes from only part of
 * its bytes, is corrupt. Any other encoding, and a range of an encoded body, which does not decode
 * alone, goes on as sent with its Content-Encoding. A corrupt body, and one that with the API's
 * headers kept here is larger than `MAX_DATA_RESPONSE_BYTES`, as sent or decoded, is answered with
 * a 502 the node writes itself (`isDataResponseRefusal`), which is never billed.
 */
export async function exposedDataResponse<T extends DataAnswer & { requestId: string }>(response: T): Promise<T> {
  if (response.body.length > MAX_DATA_RESPONSE_BYTES) return tooLarge(response);
  const headers = Object.fromEntries(Object.entries(response.headers)
    .filter(([name]) => isExposedDataResponseHeader(name) && !name.toLowerCase().startsWith('x-antseed-')));
  const encodingHeader = Object.keys(headers).find((name) => name.toLowerCase() === 'content-encoding');
  const encodings = (encodingHeader ? headers[encodingHeader]! : '').split(',').map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0 && value !== 'identity');
  if (encodingHeader) delete headers[encodingHeader];
  if (encodings.length === 0 || response.body.length === 0) return fitted(response, { ...response, headers });
  const range = Object.keys(headers).some((name) => name.toLowerCase() === 'content-range');
  if (range || encodings.some((encoding) => !CONTENT_DECODERS.has(encoding))) {
    return fitted(response, { ...response, headers: { ...headers, [encodingHeader!]: response.headers[encodingHeader!]! } });
  }
  let body: Uint8Array = response.body;
  // Encodings are listed in the order they were applied: undo them last first.
  for (const encoding of [...encodings].reverse()) {
    try {
      const decoded = await CONTENT_DECODERS.get(encoding)!(body, { maxOutputLength: MAX_DATA_RESPONSE_BYTES, info: true });
      // A decoder that stops early read something else: brotli takes a body that starts with
      // `3` or `;` as an empty stream and ignores the rest.
      if (decoded.engine.bytesWritten === body.length) {
        body = new Uint8Array(decoded.buffer);
        continue;
      }
    } catch (error) {
      if (isOutputTooLarge(error)) return tooLarge(response);
    }
    return refusal(response, 'data_response_undecodable', `The data API's answer is labelled ${encoding} and does not decode.`);
  }
  return fitted(response, { ...response, headers, body });
}

const utf8 = new TextEncoder();

/** The answer, or the node's refusal when its body and the API's headers it keeps leave no room in one frame. */
function fitted<T extends DataAnswer>(original: T, answer: T): T {
  let size = answer.body.length;
  for (const [name, value] of Object.entries(answer.headers)) size += utf8.encode(name).length + utf8.encode(value).length;
  return size > MAX_DATA_RESPONSE_BYTES ? tooLarge(original) : answer;
}
