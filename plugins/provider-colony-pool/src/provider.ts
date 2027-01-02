import { ANTSEED_STREAMING_RESPONSE_HEADER, PROVIDER_BUSY_HEADER } from '@antseed/node';
import type {
  Provider,
  ProviderRequestCharge,
  ProviderStreamCallbacks,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ServiceApiProtocol,
  ServiceCapabilities,
} from '@antseed/node';
import {
  isChargeablePrice,
  parsedEnvelopeRecipients,
  WORKER_ASSIGN_PATH,
  WORKER_E2E_CAPABILITY,
  WORKER_PROOF_CAPABILITY,
  WORKER_REASSIGN_CODE,
  WORKER_REASSIGN_HEADER,
  WORKER_UNAVAILABLE_CODE,
  WORKER_UNAVAILABLE_STATUS,
  workerE2EProviderCapability,
} from '@antseed/node/worker-e2e';
import { tryParseJsonObject } from '@antseed/protocol/json-codec';
import type { WorkerLedger } from './ledger.js';
import { NoWorkerAvailableError, RequestTooLargeError, WorkerBusyError, WorkerReassignError, WorkerUnavailableError, type AssignPolicy, type ColonyPool, type DeliveryDecision } from './pool.js';
import { MAX_BUFFERED_RESPONSE_BYTES } from './protocol.js';
import { DEFAULT_PROTOCOL_FEE_BPS } from './share.js';

export { MAX_BUFFERED_RESPONSE_BYTES };

export interface ColonyPoolProviderOptions {
  pool: ColonyPool;
  ledger: WorkerLedger;
  pricing: Provider['pricing'];
  workerShareBps: number;
  /** Protocol fee AntseedChannels takes before the pool's split (basis points). */
  protocolFeeBps?: number;
  maxConcurrency: number;
  serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;
  serviceCapabilities?: Record<string, ServiceCapabilities>;
}

function errorResponse(requestId: string, statusCode: number, message: string, code?: string, headers: Record<string, string> = {}): SerializedHttpResponse {
  return {
    requestId,
    statusCode,
    headers: { 'content-type': 'application/json', ...headers },
    body: new TextEncoder().encode(JSON.stringify({ error: { message, type: 'colony_pool_error', ...(code ? { code } : {}) } })),
  };
}

/** The buyer's answer to a dispatch that failed before any of the response reached it; null for an error it doesn't map. */
function dispatchErrorResponse(requestId: string, error: unknown): SerializedHttpResponse | null {
  if (error instanceof RequestTooLargeError) return errorResponse(requestId, 413, error.message, 'request_too_large');
  // Every recipient failed: the buyer takes other workers (the pool benches one that never answered).
  if (error instanceof WorkerReassignError) return errorResponse(requestId, WORKER_UNAVAILABLE_STATUS, error.message, WORKER_REASSIGN_CODE);
  if (error instanceof WorkerBusyError) return errorResponse(requestId, 503, error.message, 'worker_busy', { 'retry-after': '2' });
  if (error instanceof WorkerUnavailableError) return errorResponse(requestId, WORKER_UNAVAILABLE_STATUS, error.message, WORKER_UNAVAILABLE_CODE);
  return null;
}

/**
 * The model a parsed request body names, and how many worker certificates an
 * assignment asks for (its `recipients` field). That is how many workers the
 * buyer holds, not how many it encrypts each request for.
 */
function routeOf(body: Record<string, unknown> | null): { model: string | null; workers: number } {
  const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null;
  const workers = typeof body?.recipients === 'number' && Number.isInteger(body.recipients) ? body.recipients : 1;
  return { model, workers };
}

/** The most worker addresses an assignment's `policy` may list. */
const MAX_POLICY_ENTRIES = 1024;
/** Longest field of a buyer's challenge the pool relays, in characters. */
const MAX_CHALLENGE_FIELD = 4096;

/**
 * The buyer's worker policy an assignment request carries (its `policy`
 * field), so the pool ranks only workers the buyer accepts; null when it is
 * malformed.
 */
function assignPolicyOf(body: Record<string, unknown> | null): AssignPolicy | null {
  const raw = body?.policy;
  if (raw === undefined) return {};
  if (typeof raw !== 'object' || raw === null) return null;
  const { workers, proofs, chips, teamIds, appleVerifiedBoundMacs } = raw as Record<string, unknown>;
  const list = (value: unknown, entry: RegExp): value is string[] =>
    Array.isArray(value) && value.length <= MAX_POLICY_ENTRIES && value.every((item) => typeof item === 'string' && entry.test(item));
  const policy: AssignPolicy = {};
  if (workers !== undefined) {
    if (!list(workers, /^0x[0-9a-fA-F]{40}$/)) return null;
    policy.workers = new Set(workers.map((worker) => worker.toLowerCase()));
  }
  if (proofs !== undefined) {
    if (!list(proofs, /^[a-z0-9-]{1,32}$/)) return null;
    policy.proofs = new Set(proofs);
  }
  if (chips !== undefined) {
    if (!list(chips, /^[0-9a-f]{64}$/)) return null;
    policy.chips = new Set(chips);
  }
  // What a buyer of an earlier release sends: honored, so it is assigned only Macs it will accept.
  if (teamIds !== undefined) {
    if (!list(teamIds, /^.{1,64}$/)) return null;
    policy.teamIds = new Set(teamIds);
  }
  if (appleVerifiedBoundMacs !== undefined) {
    if (typeof appleVerifiedBoundMacs !== 'boolean') return null;
    if (appleVerifiedBoundMacs) policy.appleVerifiedBoundMacs = true;
  }
  return policy;
}

/**
 * A buyer's challenge to one worker (the assignment route's `prove` field):
 * the worker and the challenge; null when it is malformed.
 */
function proofRequestOf(raw: unknown): { worker: string; challenge: Record<string, string> } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { worker, challenge } = raw as { worker?: unknown; challenge?: unknown };
  if (typeof worker !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(worker)) return null;
  if (typeof challenge !== 'object' || challenge === null || Array.isArray(challenge)) return null;
  // Only the fields a proof type's challenge has, rebuilt from what was checked: nothing else a buyer
  // sends, under any name or of any size, is passed on to a worker.
  const { nonce, credential, ...unknown } = challenge as Record<string, unknown>;
  if (Object.keys(unknown).length > 0 || typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) return null;
  if (credential === undefined) return { worker, challenge: { nonce } };
  if (typeof credential !== 'string' || credential.length > MAX_CHALLENGE_FIELD || !/^[A-Za-z0-9+/]+={0,2}$/.test(credential)) return null;
  return { worker, challenge: { nonce, credential } };
}

/**
 * The channel a parsed sealed request's buyer binding names: `paid` for a
 * payment channel, `free` for the zero channel, null without a buyer binding.
 * Workers check the signature; this only routes.
 */
function bindingOf(body: Record<string, unknown> | null): 'paid' | 'free' | null {
  const envelope = body?.antseed_e2e as { buyer?: unknown; sig?: unknown; channel?: unknown } | undefined;
  if (typeof envelope?.buyer !== 'string' || typeof envelope.sig !== 'string') return null;
  if (typeof envelope.channel !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(envelope.channel)) return null;
  return /^0x0+$/.test(envelope.channel) ? 'free' : 'paid';
}

/**
 * A worker's estimated share of a charge of `grossUsdc`, as the contracts
 * compute it: AntseedChannels takes its protocol fee, then the pool its
 * operator fee (what the worker share leaves), each fee floored and then
 * subtracted. Batched settlement can still round differently.
 */
export function workerEarningUsdc(grossUsdc: bigint, protocolFeeBps: bigint, workerShareBps: bigint): bigint {
  const net = grossUsdc - (grossUsdc * protocolFeeBps) / 10_000n;
  return net - (net * (10_000n - workerShareBps)) / 10_000n;
}

function protocolFeeBpsOf(bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error('protocolFeeBps must be a whole number from 0 to 10000');
  return BigInt(bps);
}

/** The worker and dispatch that served a request, and what is known so far of its charge and delivery. */
interface ServedRequest {
  worker: string;
  dispatchId: string;
  charge?: ProviderRequestCharge;
  delivered?: boolean;
}

/**
 * Seller-side provider that serves every request from a pool worker. Its
 * announced `services` follow the connected workers, and each paid request
 * whose answer reached the buyer is credited to the worker that served it.
 */
export class ColonyPoolProvider implements Provider {
  readonly name = 'colony-pool';
  readonly services: string[] = [];
  readonly pricing: Provider['pricing'];
  readonly maxConcurrency: number;
  readonly serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;
  readonly serviceCapabilities?: Record<string, ServiceCapabilities>;
  /** Buyers encrypt to a worker only for the services of a provider named in a capability. */
  readonly peerCapabilities = [WORKER_E2E_CAPABILITY, WORKER_PROOF_CAPABILITY, workerE2EProviderCapability(this.name)];

  private readonly pool: ColonyPool;
  private readonly ledger: WorkerLedger;
  private workerShareBps: bigint;
  private protocolFeeBps: bigint;
  /**
   * The worker and dispatch that served each request, until it is both charged
   * and known delivered: earnings are recorded only for an answer whose end
   * reached the buyer. Keyed by the request object, since buyers' request IDs
   * can collide.
   */
  private readonly servedBy = new WeakMap<SerializedHttpRequest, ServedRequest>();
  /** Each answered request's delivery decision, until the seller says whether the answer's end reached the buyer. */
  private readonly deliveries = new WeakMap<SerializedHttpRequest, DeliveryDecision>();
  private servicesChanged: (() => void) | null = null;

  /** The share now credited to workers, when it changes on-chain (see share.ts). */
  setWorkerShareBps(bps: number): void {
    this.workerShareBps = BigInt(bps);
  }

  /** The protocol fee AntseedChannels now takes, when it changes on-chain (see share.ts). */
  setProtocolFeeBps(bps: number): void {
    this.protocolFeeBps = protocolFeeBpsOf(bps);
  }

  constructor(opts: ColonyPoolProviderOptions) {
    this.pool = opts.pool;
    this.ledger = opts.ledger;
    this.pricing = opts.pricing;
    this.maxConcurrency = opts.maxConcurrency;
    this.workerShareBps = BigInt(opts.workerShareBps);
    this.protocolFeeBps = protocolFeeBpsOf(opts.protocolFeeBps ?? DEFAULT_PROTOCOL_FEE_BPS);
    if (opts.serviceApiProtocols) this.serviceApiProtocols = opts.serviceApiProtocols;
    if (opts.serviceCapabilities) this.serviceCapabilities = opts.serviceCapabilities;
    this.syncServices();
    this.pool.onChange(() => {
      this.syncServices();
      this.servicesChanged?.();
    });
  }

  setServicesChangedListener(listener: () => void): void {
    this.servicesChanged = listener;
  }

  getCapacity(): { current: number; max: number } {
    const { current, max } = this.pool.capacity();
    return { current, max: Math.min(max, this.maxConcurrency) };
  }

  handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    return this.forward(req, null);
  }

  handleRequestStream(req: SerializedHttpRequest, callbacks: ProviderStreamCallbacks): Promise<SerializedHttpResponse> {
    return this.forward(req, callbacks);
  }

  /**
   * The seller's health probe: the pool seals it to a worker itself, as a
   * check. Only the in-process health checker calls this; a buyer's request
   * always takes `forward`, which serves only requests sealed to a worker.
   */
  async handleHealthProbe(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    const { model: service } = routeOf(tryParseJsonObject(req.body));
    if (!service) return errorResponse(req.requestId, 400, 'Request body must name a model');
    try {
      const response = await this.pool.probe(service, req.body, req.requestId, req.path.split('?')[0]);
      return { requestId: req.requestId, statusCode: response.status, headers: response.headers, body: response.body };
    } catch (err) {
      // Every worker for the model is serving buyers: busy, not broken, so the health checker doesn't count it.
      if (err instanceof NoWorkerAvailableError && err.busy) return errorResponse(req.requestId, 503, err.message, 'worker_busy', { 'retry-after': '2', [PROVIDER_BUSY_HEADER]: '1' });
      if (err instanceof NoWorkerAvailableError) return errorResponse(req.requestId, 503, err.message);
      if (err instanceof RequestTooLargeError) return errorResponse(req.requestId, 413, err.message, 'request_too_large');
      return errorResponse(req.requestId, 502, err instanceof Error ? err.message : String(err));
    }
  }

  /** Free route: assign the top-ranked workers the buyer asks for and hand it their key certificates. */
  async handleControlRequest(req: SerializedHttpRequest, signal?: AbortSignal): Promise<SerializedHttpResponse> {
    if (req.method !== 'POST' || req.path.split('?')[0] !== WORKER_ASSIGN_PATH) {
      return errorResponse(req.requestId, 404, `Unknown colony pool route ${req.method} ${req.path}`);
    }
    const parsed = tryParseJsonObject(req.body);
    const { model, workers: count } = routeOf(parsed);
    if (!model) return errorResponse(req.requestId, 400, 'Request body must name a model');
    if (parsed?.prove !== undefined) return this.relayProof(req.requestId, model, parsed.prove, signal);
    const policy = assignPolicyOf(parsed);
    if (!policy) return errorResponse(req.requestId, 400, 'Malformed assignment policy');
    try {
      const workers = this.pool.assign(model, count, policy);
      return {
        requestId: req.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ workers })),
      };
    } catch (err) {
      if (err instanceof NoWorkerAvailableError) return errorResponse(req.requestId, 503, err.message);
      throw err;
    }
  }

  /** A buyer checking a worker for itself: its challenge there, the worker's evidence back, unread. */
  private async relayProof(requestId: string, model: string, raw: unknown, signal?: AbortSignal): Promise<SerializedHttpResponse> {
    const request = proofRequestOf(raw);
    if (!request) return errorResponse(requestId, 400, 'Malformed proof request');
    try {
      const evidence = await this.pool.relayProof(request.worker, model, request.challenge, signal);
      return {
        requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ evidence })),
      };
    } catch (err) {
      if (err instanceof WorkerUnavailableError) return errorResponse(requestId, 503, err.message);
      throw err;
    }
  }

  /** The seller sent the answer's end to the buyer (or could not): only now does the worker hear whether it is owed. */
  onResponseDelivered(req: SerializedHttpRequest, delivered: boolean): void {
    const decide = this.deliveries.get(req);
    this.deliveries.delete(req);
    decide?.(delivered);
    const served = this.servedBy.get(req);
    if (!served) return;
    // An answer whose end never reached the buyer is not owed: whatever the seller charges, the worker earned nothing.
    if (!delivered) {
      this.servedBy.delete(req);
      this.pool.takeTiming(served.worker, served.dispatchId);
      return;
    }
    served.delivered = true;
    if (served.charge) this.recordEarning(req, served, served.charge);
  }

  /** Charged: recorded once the seller also reports the answer delivered (the two can come in either order). */
  onRequestCharged(charge: ProviderRequestCharge): void {
    const served = charge.request ? this.servedBy.get(charge.request) : undefined;
    if (!served || !charge.request || served.charge) return;
    served.charge = charge;
    if (served.delivered) this.recordEarning(charge.request, served, charge);
  }

  private recordEarning(req: SerializedHttpRequest, served: ServedRequest, charge: ProviderRequestCharge): void {
    this.servedBy.delete(req);
    const { worker, dispatchId } = served;
    const timing = this.pool.takeTiming(worker, dispatchId);
    // Only a streamed answer's first byte to end is its decode time; a buffered
    // one arrives in one burst after generation and would read as instant.
    const streamMs = timing?.streamed && timing.firstByteAt ? Math.max(1, timing.endedAt - timing.firstByteAt) : undefined;
    this.ledger.recordEarning({
      requestId: dispatchId,
      worker,
      ...(charge.service ? { service: charge.service } : {}),
      grossUsdc: charge.costUsdc,
      workerUsdc: workerEarningUsdc(charge.costUsdc, this.protocolFeeBps, this.workerShareBps),
      inputTokens: charge.inputTokens,
      outputTokens: charge.outputTokens,
      ...(streamMs ? { streamMs } : {}),
    });
    if (streamMs) this.pool.recordThroughput(worker, charge.outputTokens, streamMs);
  }

  private syncServices(): void {
    // Mutate in place: the node's announcer holds this array by reference.
    this.services.splice(0, this.services.length, ...this.pool.availableServices());
  }

  private forward(req: SerializedHttpRequest, callbacks: ProviderStreamCallbacks | null): Promise<SerializedHttpResponse> {
    // Parsed once: a sealed request's body is as large as the prompt it carries.
    const body = tryParseJsonObject(req.body);
    const { model: service } = routeOf(body);
    if (!service) return Promise.resolve(errorResponse(req.requestId, 400, 'Request body must name a model'));
    const recipients = parsedEnvelopeRecipients(body);
    if (recipients.length === 0) {
      return Promise.resolve(errorResponse(
        req.requestId,
        428,
        'This seller is a colony pool: requests must be encrypted to one of its workers. Update your Antseed buyer.',
        'e2e_required',
      ));
    }
    // Workers serve only a buyer's signed request (an unbound one would be a check of the pool's own): bound to
    // its channel for a paid service, to the zero channel for a free one, which pays its workers nothing.
    const binding = bindingOf(body);
    const free = !isChargeablePrice(this.pricing.services?.[service] ?? this.pricing.defaults);
    if (binding !== (free ? 'free' : 'paid')) {
      return Promise.resolve(errorResponse(
        req.requestId,
        428,
        free
          ? `${service} is free on this colony pool: requests must be signed by the buyer and bound to no payment channel.`
          : 'Requests to a colony pool must be signed by the buyer and bound to its payment channel with this seller.',
        'channel_binding_required',
      ));
    }

    // The buyer encrypts for one worker and can take the request back when that one is busy.
    const canReassign = Object.entries(req.headers).some(([name, value]) => name.toLowerCase() === WORKER_REASSIGN_HEADER && value === '1');
    return new Promise<SerializedHttpResponse>((resolve, reject) => {
      let start: { statusCode: number; headers: Record<string, string> } | null = null;
      // The buyer's callbacks while the response streams to it (an SSE response to a streaming request).
      let streamCallbacks: ProviderStreamCallbacks | null = null;
      const chunks: Uint8Array[] = [];
      let bufferedBytes = 0;
      // Settled early (an answer too large to send whole): what the dispatch does next no longer reaches the buyer.
      let settled = false;
      const settle = (response: SerializedHttpResponse | Error): void => {
        if (settled) return;
        settled = true;
        if (response instanceof Error) reject(response);
        else resolve(response);
      };
      // Cancels the dispatch with the buyer's request, or when this provider gives up on it.
      const cancel = new AbortController();
      const onBuyerAbort = (): void => cancel.abort();
      if (callbacks?.signal?.aborted) cancel.abort();
      else callbacks?.signal?.addEventListener('abort', onBuyerAbort, { once: true });
      const done = (): void => callbacks?.signal?.removeEventListener('abort', onBuyerAbort);
      const response = (): SerializedHttpResponse => ({
        requestId: req.requestId,
        statusCode: start!.statusCode,
        headers: start!.headers,
        body: Buffer.concat(chunks),
      });

      // The worker the pool tried last: the one that answered, when the response ends.
      let worker = '';
      let dispatchId = '';
      try {
        this.pool.dispatch(recipients, service, req, {
          onAttempt: (address, id) => {
            worker = address;
            dispatchId = id;
          },
          onStart: (statusCode, workerHeaders) => {
            // Only the worker's content type is passed on: its other headers, Antseed's transport markers among
            // them, must not change how the seller frames the answer or how the buyer reads it.
            const headers = workerResponseHeaders(workerHeaders);
            start = { statusCode, headers };
            streamCallbacks = (headers['content-type'] ?? '').includes('text/event-stream') ? callbacks : null;
            streamCallbacks?.onResponseStart({ ...response(), headers: { ...headers, [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' } });
          },
          onChunk: (data) => {
            if (settled) return;
            chunks.push(data);
            if (!streamCallbacks) {
              // Sent to the buyer in one frame: past the transport's limit it could never arrive, so it fails here, not there.
              bufferedBytes += data.length;
              if (bufferedBytes > MAX_BUFFERED_RESPONSE_BYTES) {
                chunks.length = 0;
                done();
                settle(errorResponse(req.requestId, 502, `The worker's answer is larger than the ${MAX_BUFFERED_RESPONSE_BYTES} bytes a buffered answer may be; ask for a streamed answer`, 'response_too_large'));
                cancel.abort();
              }
              return;
            }
            // Resolves once the buyer's connection takes more: until then the pool queues this answer's next chunks.
            return streamCallbacks.onResponseChunk({ requestId: req.requestId, data, done: false });
          },
          onEnd: (delivered) => {
            done();
            if (settled) {
              delivered(false);
              return;
            }
            void streamCallbacks?.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
            this.servedBy.set(req, { worker, dispatchId });
            // Settled by the seller once it sent the end on (onResponseDelivered).
            this.deliveries.set(req, delivered);
            settle(response());
          },
          onError: (error) => {
            done();
            // Nothing reached the buyer: answered in full; else the stream breaks off.
            settle(start ? error : dispatchErrorResponse(req.requestId, error) ?? errorResponse(req.requestId, WORKER_UNAVAILABLE_STATUS, error.message, WORKER_UNAVAILABLE_CODE));
          },
        }, cancel.signal, { reassign: canReassign });
      } catch (err) {
        done();
        settle(dispatchErrorResponse(req.requestId, err) ?? (err instanceof Error ? err : new Error(String(err))));
      }
    });
  }
}

/** The headers of a worker's answer the seller relays: its content type, and nothing else it sent. */
function workerResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const contentType = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  return contentType ? { 'content-type': contentType } : {};
}
