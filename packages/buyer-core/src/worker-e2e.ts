import { isStreamError, isStreamErrorType, parseJsonObject, parseSseBlock, SseBlockScanner } from '@antseed/api-adapter';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/protocol/http';
import type { BuyerPeerView } from './interfaces.js';

/**
 * Buyer-side hook for colony pools (docs/protocol/colony-pool.md). Requests
 * for a service a seller's colony-pool provider offers are encrypted to a
 * few of its workers; the seller's other services are untouched. The crypto lives
 * in @antseed/node so this package stays free of Node-only modules.
 */

export const WORKER_E2E_CAPABILITY = 'colony-pool-e2e.v2';
/**
 * Announced by a pool that relays a buyer's challenge to its workers, beside
 * WORKER_E2E_CAPABILITY. A pool without it cannot show a buyer that a worker's
 * key is on a locked machine, so nothing is encrypted to its workers.
 */
export const WORKER_PROOF_CAPABILITY = 'colony-pool-proof.v1';
/** Free control route that assigns a worker; body `{ "model": <service> }`. */
export const WORKER_ASSIGN_PATH = '/_antseed/provider/colony-pool/assign';
/** Status and error code a pool answers when the worker a request names cannot take it. */
export const WORKER_UNAVAILABLE_STATUS = 421;
export const WORKER_UNAVAILABLE_CODE = 'worker_unavailable';
/**
 * Sent by a buyer that encrypts each request for one worker and can take a
 * busy one back: the pool then answers WORKER_REASSIGN_CODE at once, instead
 * of waiting, when that worker is busy and another has a free slot.
 */
export const WORKER_REASSIGN_HEADER = 'x-antseed-colony-reassign';
/**
 * Code (with WORKER_UNAVAILABLE_STATUS) for a request the pool handed back
 * without sending it to any worker: encrypt it for another and send it again.
 */
export const WORKER_REASSIGN_CODE = 'worker_reassign';
/**
 * Code of the error a WorkerE2EClient throws when no assigned worker can be
 * credited on the buyer's channel (its worker slots are taken): the buyer
 * closes the channel and takes the workers on a new one.
 */
export const WORKER_SLOTS_FULL_CODE = 'worker_slots_full';

/** A worker and the encryption key (lowercase hex) a request was sealed for. */
export interface WorkerRecipientKey {
  worker: string;
  key: string;
}

export interface SealedWorkerRequest {
  /** Workers the request is encrypted for, in the order the pool tries them. */
  recipients: string[];
  /** The same workers with the keys the request was encrypted to: a retry is pinned to these exact keys. */
  recipientKeys: readonly WorkerRecipientKey[];
  /** The recipient whose sealed answer opened (null until one did). Only it is paid. */
  readonly worker: string | null;
  /** The request as sent on the wire. */
  request: SerializedHttpRequest;
  /**
   * Decrypt a complete body that arrived with HTTP `status`; bodies the pool
   * itself answered pass through. Throws on tampering, including a sealed
   * answer relabelled with another status.
   */
  openBody(body: Uint8Array, status: number): Uint8Array;
  /** Decrypt streamed bytes of a stream that started with HTTP `status` into plaintext SSE. Throws on tampering. */
  pushStream(chunk: Uint8Array, status: number): Uint8Array;
  /** True once the worker's end marker verified. */
  readonly verified: boolean;
  /** False when the usage the pool showed in the clear (what it bills) differs from the worker's sealed usage. */
  readonly usageConsistent: boolean;
  /** Token counts inside the worker's ciphertext (zero when it reported none). */
  readonly usage: WorkerUsage;
}

/** Token counts a worker authenticated inside its sealed answer. */
export interface WorkerUsage {
  /** Prompt tokens, cached ones included. */
  inputTokens: bigint;
  cachedInputTokens: bigint;
  outputTokens: bigint;
  /**
   * The same authenticated usage as a pool seller on an older release bills it (`extractUsageBeforeDetailsSubset`),
   * only where that differs: such a seller's charge is judged against it. Never the pool's clear usage.
   */
  beforeDetailsSubset?: { inputTokens: bigint; cachedInputTokens: bigint; outputTokens: bigint };
}

/** The buyer's latest SpendingAuth on a channel: a worker checks it pays for its earlier answers there. */
export interface WorkerPaymentProof {
  /** Decimal string, USDC base units. */
  cumulativeAmount: string;
  /** Signed metadata bytes (hex), with the worker-attribution tail. */
  metadata: string;
  signature: string;
}

export interface WorkerSealOptions {
  /** The buyer's latest SpendingAuth on `channelId`, if it signed one. */
  payment?: WorkerPaymentProof | null;
  /**
   * Given the assigned workers (in rank order), the ones to encrypt for. Called
   * once, synchronously, right after the assignment is known, so the caller can
   * reserve them before another request chooses: a channel can credit only so
   * many workers. None left fails the request before anything is sent.
   */
  chooseRecipients?: (assigned: string[], limit: number) => string[];
  /** Workers not to encrypt for: they handed this request back busy (WORKER_REASSIGN_CODE). */
  avoid?: ReadonlySet<string>;
  /**
   * Encrypt only to these workers and keys: the ones an earlier attempt of
   * the same request was encrypted to (a retry after a payment, say). Only a
   * handback or a failover shows a request to new workers or keys; with none
   * of these still held under the same key, the seal fails before anything
   * is encrypted.
   */
  pin?: readonly WorkerRecipientKey[];
  /**
   * This request's own signal: aborting it stops this request waiting for an
   * assignment, never the assign call other requests share.
   */
  signal?: AbortSignal;
}

export interface WorkerE2EClient {
  /**
   * Encrypt `request` for the workers assigned to this seller and service
   * (the pool's top-ranked few), asking the seller through `assign` when
   * none are cached. One assign call can serve several requests, so it gets
   * its own signal (aborted once all of them stopped waiting), not any one
   * request's.
   */
  seal(
    peer: BuyerPeerView,
    request: SerializedHttpRequest,
    service: string,
    assign: (body: Uint8Array, signal: AbortSignal) => Promise<SerializedHttpResponse>,
    channelId: string | null,
    options?: WorkerSealOptions,
  ): Promise<SealedWorkerRequest>;
  /** Drop a cached assignment (the pool said none of its workers could take the request). */
  forget(peerId: string, service: string): void;
  /**
   * Whether a request none of its workers could take is encrypted again for
   * new workers. Off when each request is meant for a single worker: a worker
   * that failed may already have read it, so it is not shown to another.
   */
  readonly failover: boolean;
  /**
   * Whether a request the pool hands back busy (WORKER_REASSIGN_CODE) is
   * encrypted again for another held worker. Only the pool's word says no
   * worker read it, so a buyer that keeps each request for one worker leaves
   * this off: the request stays with its worker, and WORKER_REASSIGN_HEADER
   * is not sent, so the pool waits for that worker's slot.
   */
  readonly reassign?: boolean;
}

/**
 * The peer capability a seller announces for each colony-pool provider
 * (`colony-pool-e2e.v2.<provider>`), next to WORKER_E2E_CAPABILITY, so buyers
 * encrypt only that provider's services.
 */
export function workerE2EProviderCapability(provider: string): string {
  return `${WORKER_E2E_CAPABILITY}.${provider.toLowerCase().replace(/[^a-z0-9.-]/g, '-')}`;
}

/** True when the seller announces any colony-pool provider: its payment claims must name requests the buyer sent it. */
export function peerAnnouncesWorkerE2E(peer: BuyerPeerView): boolean {
  return (peer.capabilities ?? []).includes(WORKER_E2E_CAPABILITY);
}

/** True when the seller's pool lets a buyer challenge its workers (WORKER_PROOF_CAPABILITY). */
export function peerAnnouncesWorkerProof(peer: BuyerPeerView): boolean {
  return (peer.capabilities ?? []).includes(WORKER_PROOF_CAPABILITY);
}

/** True when the peer announces `provider` as a colony-pool provider. */
export function isWorkerE2EProvider(peer: BuyerPeerView, provider: string): boolean {
  return (peer.capabilities ?? []).includes(workerE2EProviderCapability(provider));
}

/** Where a request to a peer is routed, as the buyer resolved it. */
export interface WorkerE2ERoute {
  /** The provider the request names itself (`x-antseed-provider`), before the buyer adds one. */
  explicitProvider?: string | null;
  /** The provider the request is sent under, once the buyer names its route (default: `explicitProvider`). */
  sentProvider?: string | null;
  /** The provider the buyer's billing route resolved for the service (null when none offers it). */
  routedProvider?: string | null;
}

/**
 * True when a request on this peer, routed as `route` says, must be
 * encrypted to a worker. Plaintext is only for a request the buyer resolved to an ordinary
 * provider, because a pool must never see a prompt in the clear:
 * - a request that names a colony-pool provider, or is sent under one, is
 *   encrypted, whatever the buyer's metadata says the provider offers (pools
 *   gain models as workers join, so it may be stale);
 * - a request sent under an ordinary provider stays plaintext only when that
 *   provider offers the service. Otherwise the seller would serve it through
 *   another provider, possibly its pool. So an old pin the buyer replaced with
 *   the provider it resolved is judged by that provider;
 * - without a named provider, the resolved provider decides, and a service no
 *   provider announces is encrypted, since the seller could route it to its pool.
 */
export function peerServiceUsesWorkerE2E(peer: BuyerPeerView, route: WorkerE2ERoute = {}): boolean {
  if (!peerAnnouncesWorkerE2E(peer)) return false;
  const explicit = route.explicitProvider?.trim().toLowerCase() || null;
  const sent = route.sentProvider === undefined ? explicit : route.sentProvider?.trim().toLowerCase() || null;
  const routed = route.routedProvider?.toLowerCase() ?? null;
  if (explicit && isWorkerE2EProvider(peer, explicit)) return true;
  if (sent && isWorkerE2EProvider(peer, sent)) return true;
  if (!routed) return true;
  // The seller serves the provider the request names, not the one the buyer resolved.
  if (sent && routed !== sent) return true;
  return isWorkerE2EProvider(peer, routed);
}

function workerErrorCode(response: SerializedHttpResponse): unknown {
  if (response.statusCode !== WORKER_UNAVAILABLE_STATUS) return undefined;
  try {
    return (JSON.parse(new TextDecoder().decode(response.body)) as { error?: { code?: unknown } }).error?.code;
  } catch {
    return undefined;
  }
}

export function isWorkerUnavailable(response: SerializedHttpResponse): boolean {
  return workerErrorCode(response) === WORKER_UNAVAILABLE_CODE;
}

/** The pool handed the request back unsent: its worker is busy and another is free. */
export function isWorkerReassign(response: SerializedHttpResponse): boolean {
  return workerErrorCode(response) === WORKER_REASSIGN_CODE;
}

function isTerminalSseEventType(type: unknown): boolean {
  return type === 'message_stop'
    || type === 'response.completed'
    || type === 'response.incomplete'
    || isStreamErrorType(type);
}

/** Whether an SSE event ends its stream: `[DONE]`, a finish or stop reason, `message_stop`, the Responses API's last event, or an error. */
function endsStream(block: string): boolean {
  const event = parseSseBlock(block);
  if (!event) return false;
  if (event.data.trim() === '[DONE]' || isTerminalSseEventType(event.event)) return true;
  const data = parseJsonObject(event.data);
  if (!data) return false;
  // Holding too much only delays frames until the stream verifies; missing an end would release it early. So a string `error` counts too.
  if (isStreamError(data) || typeof data.error === 'string' || isTerminalSseEventType(data.type)) return true;
  const type = typeof data.type === 'string' ? data.type : event.event;
  if (type === 'message_delta') {
    const stopReason = (data.delta as { stop_reason?: unknown } | undefined)?.stop_reason;
    return typeof stopReason === 'string' && stopReason.length > 0;
  }
  return Array.isArray(data.choices) && data.choices.some((choice) =>
    typeof (choice as { finish_reason?: unknown } | null)?.finish_reason === 'string' && (choice as { finish_reason: string }).finish_reason.length > 0);
}

/**
 * Holds back the end of a worker's decrypted stream (see endsStream) and
 * everything after it until the buyer has checked the worker's end marker and
 * usage: a client that stops reading at `[DONE]` must not take an answer the
 * buyer then rejects for a whole one. The deltas before it pass at once.
 */
export class WorkerStreamEndHold {
  private readonly scanner = new SseBlockScanner();
  private readonly decoder = new TextDecoder();
  private held = '';
  private holding = false;

  /** The decrypted SSE bytes to pass on now. */
  push(plaintext: Uint8Array): Uint8Array {
    // Line breaks normalized, so the client splits events where this did.
    const text = this.decoder.decode(plaintext, { stream: true }).replace(/\r\n?/g, '\n');
    let out = '';
    for (const block of this.scanner.push(text)) {
      if (!this.holding && endsStream(block)) this.holding = true;
      if (this.holding) this.held += `${block}\n\n`;
      else out += `${block}\n\n`;
    }
    return new TextEncoder().encode(out);
  }

  /** What was held back, once the stream verified. */
  release(): Uint8Array {
    const rest = this.scanner.flush();
    const out = this.held + (rest ? `${rest}\n\n` : '');
    this.held = '';
    return new TextEncoder().encode(out);
  }
}

/** The SSE error event a client gets in place of a worker stream's end when the buyer rejects the stream. */
export function workerStreamFailedEvent(message: string): Uint8Array {
  return new TextEncoder().encode(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message } })}\n\n`);
}
