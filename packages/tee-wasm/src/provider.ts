/**
 * An Antseed `Provider` whose requests run inside the enclave.
 *
 * This file is on the host side of the enclave boundary. It moves bytes between
 * the seller node and the runtime and is trusted with neither: a buyer checks
 * the receipt and, over `antseed-e2e-v1`, the ciphertext itself.
 */
import type { Provider, ProviderStreamCallbacks } from '@antseed/node';
import { headerValue, type SerializedHttpRequest, type SerializedHttpResponse } from '@antseed/protocol/http';
import { TRANSPORT_ENCLAVE_E2E_CAP, VERIFICATION_TEE_RECEIPT_CAP } from '@antseed/protocol/messages';
import { DuplicateJsonKeyError, concatBytes, parseJsonBytesStrict, utf8Bytes } from './crypto/canonical.js';
import {
  EnclaveRuntimeError,
  type EnclaveRequestHandler,
  type EnclaveRequestResult,
  type EnclaveResponseFrame,
  type EnclaveRuntimeErrorCode,
  type EnclaveWireRequest,
} from './runtime/enclave-runtime.js';
import type { E2eRequestEnvelopeV1, TeeExecutionReceiptV1 } from './types.js';

/** On a request: the body is an `E2eRequestEnvelopeV1`. On a response: the body is one `E2eResponseChunkV1` per line. */
export const TEE_WASM_E2E_HEADER = 'x-antseed-e2e';
export const TEE_WASM_E2E_SCHEME = 'antseed-e2e-v1';
/** Content type of the decrypted response; the outer one describes the encrypted lines. */
export const TEE_WASM_E2E_CONTENT_TYPE_HEADER = 'x-antseed-e2e-content-type';
/** Set by the seller node from the authenticated connection, never taken from the buyer. */
export const TEE_WASM_BUYER_PEER_HEADER = 'x-antseed-buyer-peer-id';
/** Set by the buyer, who checks that the receipt names the same channel. */
export const TEE_WASM_CHANNEL_ID_HEADER = 'x-antseed-channel-id';

const NDJSON_TYPE = 'application/x-ndjson';
const JSON_TYPE = 'application/json';
const DEFAULT_MAX_CONCURRENCY = 8;
/** Identity of the seller's own health probes, which belong to no buyer. */
const PROBE_IDENTITY = { buyerPeerId: '0'.repeat(40), channelId: 'health-probe' } as const;

export interface TeeWasmRequestIdentity {
  buyerPeerId?: string;
  channelId?: string;
}

/** `EnclaveRuntime`, or anything that forwards to one. */
export interface TeeWasmProviderRuntime extends EnclaveRequestHandler {
  terminate?(): void;
}

export interface TeeWasmProviderOptions extends Pick<
  Provider,
  'serviceCategories' | 'serviceApiProtocols' | 'serviceUnitBillingModels' | 'serviceCapabilities'
> {
  /** Provisioned and serving. The caller owns it unless `terminateRuntimeOnStop` is set. */
  runtime: TeeWasmProviderRuntime;
  name: string;
  services: string[];
  pricing: Provider['pricing'];
  /** Requests beyond this are answered with 429. Default 8. */
  maxConcurrency?: number;
  /** Advertised besides the two enclave capabilities. */
  peerCapabilities?: readonly string[];
  /** Who a request belongs to. Each field it returns wins over the request's header. */
  resolveIdentity?: (req: SerializedHttpRequest) => TeeWasmRequestIdentity | undefined;
  /** The signed receipt of each buyer request, for the host to deliver. Not called for health probes. */
  onReceipt?: (receipt: TeeExecutionReceiptV1, req: SerializedHttpRequest) => void | Promise<void>;
  /** Host diagnostics of each buyer request. Contains no buyer or upstream content. */
  onRequestResult?: (result: EnclaveRequestResult, req: SerializedHttpRequest) => void | Promise<void>;
  /** `stop()` also wipes the enclave's secrets. Default false. */
  terminateRuntimeOnStop?: boolean;
}

type ErrorCode = EnclaveRuntimeErrorCode | 'ERR_CAPACITY' | 'ERR_INTERNAL';

/** Fixed text: whatever an exception says stays on this machine. */
const ERROR_RESPONSES: Partial<Record<ErrorCode, { statusCode: number; message: string }>> = {
  ERR_INVALID_REQUEST: { statusCode: 400, message: 'the request is malformed' },
  ERR_DUPLICATE_JSON_KEY: { statusCode: 400, message: 'the request body has a duplicate JSON key' },
  ERR_E2E_ENVELOPE_REJECTED: { statusCode: 400, message: 'the encrypted request cannot be opened' },
  ERR_REPLAYED_REQUEST: { statusCode: 409, message: 'the request was already served' },
  ERR_CAPACITY: { statusCode: 429, message: 'too many concurrent requests' },
  ERR_WRONG_STATE: { statusCode: 503, message: 'the enclave is not serving' },
  ERR_KEY_EXPIRED: { statusCode: 503, message: 'the enclave signing key has expired' },
};

function errorResponse(requestId: string, code: ErrorCode): SerializedHttpResponse {
  const known = ERROR_RESPONSES[code];
  const { statusCode, message } = known ?? { statusCode: 500, message: 'the enclave could not serve the request' };
  return {
    requestId,
    statusCode,
    headers: { 'content-type': JSON_TYPE },
    body: Uint8Array.from(utf8Bytes(JSON.stringify({
      type: 'error', error: { type: 'antseed_error', code: known ? code : 'ERR_INTERNAL', message },
    }))),
  };
}

/** Runs one of the host's own hooks; its failure must not change what the buyer gets. */
function runHook(name: string, hook: () => void | Promise<void>): void {
  const failed = (error: unknown): void =>
    console.warn(`[TeeWasmProvider] ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
  try {
    hook()?.catch(failed);
  } catch (error) {
    failed(error);
  }
}

/**
 * Sends one response in order: every callback waits for the one before it.
 * After an abort or a failed callback nothing more is sent, so the buyer can
 * see a response cut short but never one with a gap.
 */
class StreamDelivery {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  started = false;

  constructor(private readonly requestId: string, private readonly callbacks: ProviderStreamCallbacks) {}

  start(response: SerializedHttpResponse): void {
    this.started = true;
    this.enqueue(() => this.callbacks.onResponseStart(response));
  }

  chunk(data: Uint8Array, done = false): void {
    this.enqueue(() => this.callbacks.onResponseChunk({ requestId: this.requestId, data, done }));
  }

  async finish(): Promise<void> {
    this.chunk(new Uint8Array(0), true);
    await this.settled();
  }

  settled(): Promise<void> { return this.queue; }

  private enqueue(send: () => void | Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.stopped || this.callbacks.signal?.aborted) return;
      try {
        await send();
      } catch (error) {
        this.stopped = true;
        console.warn(`[TeeWasmProvider] response delivery stopped: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
}

export class TeeWasmProvider implements Provider {
  readonly name: string;
  readonly services: string[];
  readonly pricing: Provider['pricing'];
  readonly serviceCategories?: Provider['serviceCategories'];
  readonly serviceApiProtocols?: Provider['serviceApiProtocols'];
  readonly serviceUnitBillingModels?: Provider['serviceUnitBillingModels'];
  readonly serviceCapabilities?: Provider['serviceCapabilities'];
  readonly peerCapabilities: string[];
  readonly maxConcurrency: number;

  readonly #options: TeeWasmProviderOptions;
  #active = 0;

  constructor(options: TeeWasmProviderOptions) {
    const { maxConcurrency = DEFAULT_MAX_CONCURRENCY } = options;
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) throw new RangeError('maxConcurrency must be a positive integer');
    this.#options = options;
    this.name = options.name;
    this.services = [...options.services];
    this.pricing = options.pricing;
    this.serviceCategories = options.serviceCategories;
    this.serviceApiProtocols = options.serviceApiProtocols;
    this.serviceUnitBillingModels = options.serviceUnitBillingModels;
    this.serviceCapabilities = options.serviceCapabilities;
    this.peerCapabilities = [...new Set([
      VERIFICATION_TEE_RECEIPT_CAP, TRANSPORT_ENCLAVE_E2E_CAP, ...(options.peerCapabilities ?? []),
    ])];
    this.maxConcurrency = maxConcurrency;
  }

  handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    return this.#serve(req, () => this.#wireRequest(req));
  }

  handleRequestStream(req: SerializedHttpRequest, callbacks: ProviderStreamCallbacks): Promise<SerializedHttpResponse> {
    return this.#serve(req, () => this.#wireRequest(req), new StreamDelivery(req.requestId, callbacks));
  }

  /** Probes come from the seller itself, so they carry no buyer identity and leave no receipt behind. */
  handleHealthProbe(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    return this.#serve(req, () => plaintextRequest(req, PROBE_IDENTITY), undefined, false);
  }

  getCapacity(): { current: number; max: number } {
    return { current: this.#active, max: this.maxConcurrency };
  }

  async stop(): Promise<void> {
    if (this.#options.terminateRuntimeOnStop) this.#options.runtime.terminate?.();
  }

  /** Rejects only when a streamed response broke off after it had started; every other failure is a response. */
  async #serve(
    req: SerializedHttpRequest,
    buildWire: () => EnclaveWireRequest,
    delivery?: StreamDelivery,
    reportToHost = true,
  ): Promise<SerializedHttpResponse> {
    const refuse = async (code: ErrorCode): Promise<SerializedHttpResponse> => {
      const response = errorResponse(req.requestId, code);
      delivery?.start(response);
      await delivery?.finish();
      return response;
    };
    if (this.#active >= this.maxConcurrency) return refuse('ERR_CAPACITY');

    this.#active++;
    try {
      const chunks: Uint8Array[] = [];
      let headers: Record<string, string> | undefined;
      const push = (data: Uint8Array): void => {
        chunks.push(data);
        delivery?.chunk(data);
      };
      let result: EnclaveRequestResult;
      try {
        const wire = buildWire();
        result = await this.#options.runtime.handleRequest(wire, (frame: EnclaveResponseFrame) => {
          switch (frame.type) {
            case 'head':
              headers = responseHeaders(wire, frame.contentType);
              delivery?.start({ requestId: req.requestId, statusCode: frame.statusCode, headers, body: new Uint8Array(0) });
              break;
            case 'plain-chunk':
              push(frame.bytes);
              break;
            case 'e2e-chunk':
              push(Uint8Array.from(utf8Bytes(`${JSON.stringify(frame.chunk)}\n`)));
              break;
            case 'receipt':
              if (reportToHost) runHook('onReceipt', () => this.#options.onReceipt?.(frame.receipt, req));
              break;
            case 'end':
              break; // the same status is in the result
          }
        });
        if (!headers) throw new Error('the enclave sent no response head');
      } catch (error) {
        if (delivery?.started) {
          // Ending the stream normally would make a truncated answer look complete.
          await delivery.settled();
          throw new Error('the enclave stopped before its response was complete');
        }
        return await refuse(error instanceof EnclaveRuntimeError ? error.code : 'ERR_INTERNAL');
      }
      if (reportToHost) runHook('onRequestResult', () => this.#options.onRequestResult?.(result, req));
      await delivery?.finish();
      return { requestId: req.requestId, statusCode: result.statusCode, headers, body: Uint8Array.from(concatBytes(...chunks)) };
    } finally {
      this.#active--;
    }
  }

  #wireRequest(req: SerializedHttpRequest): EnclaveWireRequest {
    const resolved = this.#options.resolveIdentity?.(req);
    const buyerPeerId = resolved?.buyerPeerId ?? headerValue(req.headers, TEE_WASM_BUYER_PEER_HEADER);
    const channelId = resolved?.channelId ?? headerValue(req.headers, TEE_WASM_CHANNEL_ID_HEADER);

    const scheme = headerValue(req.headers, TEE_WASM_E2E_HEADER);
    if (scheme !== undefined) {
      if (scheme !== TEE_WASM_E2E_SCHEME) throw new EnclaveRuntimeError('ERR_E2E_ENVELOPE_REJECTED', 'unsupported E2E scheme');
      const envelope = parseEnvelope(req.body);
      // Anyone can encrypt to the enclave under any name, so the name must be the connection's own.
      if (buyerPeerId !== undefined && envelope.buyerPeerId !== buyerPeerId.toLowerCase()) {
        throw new EnclaveRuntimeError('ERR_E2E_ENVELOPE_REJECTED', 'the envelope names another buyer');
      }
      return { transport: 'e2e', envelope };
    }
    if (buyerPeerId === undefined || channelId === undefined) {
      throw new EnclaveRuntimeError('ERR_INVALID_REQUEST', 'unknown buyer or channel');
    }
    return plaintextRequest(req, { buyerPeerId: buyerPeerId.toLowerCase(), channelId });
  }
}

function plaintextRequest(req: SerializedHttpRequest, identity: { buyerPeerId: string; channelId: string }): EnclaveWireRequest {
  return {
    transport: 'plaintext',
    identity: { ...identity, requestId: req.requestId },
    request: { method: req.method, path: req.path, bodyBytes: req.body },
  };
}

/** The enclave checks every field; this only makes sure that there are fields to check. */
function parseEnvelope(body: Uint8Array): E2eRequestEnvelopeV1 {
  let parsed: unknown;
  try {
    parsed = parseJsonBytesStrict(body);
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) throw new EnclaveRuntimeError('ERR_DUPLICATE_JSON_KEY', 'duplicate key in the E2E envelope');
    throw new EnclaveRuntimeError('ERR_E2E_ENVELOPE_REJECTED', 'the E2E envelope is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new EnclaveRuntimeError('ERR_E2E_ENVELOPE_REJECTED', 'the E2E envelope is not an object');
  }
  return parsed as E2eRequestEnvelopeV1;
}

function responseHeaders(wire: EnclaveWireRequest, contentType: string): Record<string, string> {
  if (wire.transport === 'plaintext') return { 'content-type': contentType };
  return {
    'content-type': NDJSON_TYPE,
    [TEE_WASM_E2E_HEADER]: TEE_WASM_E2E_SCHEME,
    [TEE_WASM_E2E_CONTENT_TYPE_HEADER]: contentType,
  };
}
