import { headerValue } from '@antseed/api-adapter';
import type { BuyerPeerView, BuyerSigner } from '@antseed/buyer-core';
import type { SealedWorkerRequest, WorkerE2EClient, WorkerSealOptions } from '@antseed/buyer-core/worker-e2e';
import { WORKER_SLOTS_FULL_CODE } from '@antseed/buyer-core/worker-e2e';
import { peerIdToAddress } from '@antseed/protocol/peer-id';
import type { SerializedHttpRequest, SerializedHttpResponse } from '../types/http.js';
import {
  MAX_WORKER_RECIPIENTS,
  sealRequest,
  verifyWorkerKeyCertificate,
  type WorkerAssignment,
  WORKER_CERTIFICATE_USABILITY_MARGIN_S,
  WORKER_REASSIGN_HEADER,
} from './worker-crypto.js';
import { usageCounts } from './worker-payment.js';
import { verifyUsageReceipt } from './usage-receipt.js';
import { beginWorkerProof, isWorkerProofClaim, trustedSparkChips, type SealedSparkReference, type VerifiedWorkerProof, type WorkerProofTrust, APPLE_MAC_PROOF, SEALED_SPARK_PROOF } from './worker-proof.js';

/** Error code of a request no assigned worker could be encrypted for: the channel's worker slots are taken. */
export { WORKER_SLOTS_FULL_CODE as WORKER_SLOTS_FULL } from '@antseed/buyer-core/worker-e2e';

const MAX_CACHED_ASSIGNMENTS = 1024;
/** How long before a verified proof runs out the buyer challenges its worker again: two refreshes' worth. */
const PROOF_RENEW_MARGIN_S = 240;
/** The most TPM chips an assignment policy lists (what a pool accepts). */
const MAX_POLICY_CHIPS = 1024;
/** Keys whose proof this buyer verified, kept until it expires. */
const MAX_CACHED_PROOFS = 1024;

/** Workers a request is encrypted for unless the buyer says otherwise: one, so a single Mac can read it. */
export const DEFAULT_WORKER_RECIPIENTS = 1;
/**
 * Workers the buyer asks the pool for and holds: each request is still
 * encrypted for only `recipients` of them, rotating, so one buyer's concurrent
 * requests (a gateway's) spread over several workers instead of queueing on one.
 */
const ASSIGNED_WORKERS = MAX_WORKER_RECIPIENTS;

export interface NodeWorkerE2EClientOptions {
  /**
   * How many of the pool's top-ranked workers each request is encrypted for
   * (1 to 3, default 1). With 1, every request is readable by a single Mac and
   * is never sent to another (see `failover`); a request handed back unsent
   * because its worker was busy is encrypted for another of the held workers.
   * With more, the pool sends each request to whichever of them has a free
   * slot and fails over between them without a round trip, and any of them
   * could read the request.
   */
  recipients?: number;
  /**
   * Only encrypt to these worker addresses. The pool chooses the workers, and
   * its operator may run some itself: this is how a buyer keeps its requests
   * to Macs it trusts. Unset, any worker that passes its proof is used. A
   * Mac's proof rests on the pool operator's MDM enrollment and on the app's
   * own report of its hardening, so this is also how to use only the Macs of
   * operators the buyer trusts.
   */
  allowedWorkers?: string[];
  /**
   * This buyer's references of sealed DGX Sparks, beside the shipped ones. A
   * worker is encrypted to only once its proof passed against one of them.
   */
  sealedSparks?: readonly SealedSparkReference[];
  /** Trust anchor of the TPM certificates; Nuvoton's root unless a test overrides it. */
  tpmRootCertificate?: string;
  /** Trust anchors of Apple's device attestations; Apple's root unless a test overrides it. */
  deviceAttestationRoots?: string[];
  /**
   * Let the pool hand a request back unsent when its one worker is busy, and
   * encrypt it again for another held worker (default off). Only the pool's word
   * says no worker read it, so off keeps each request with its one worker: the
   * pool waits for that worker's slot.
   */
  reassign?: boolean;
  now?: () => number;
}

/** The address buyers pay a seller: its seller contract when it announces one, else its own. */
export function sellerPayeeAddress(peer: BuyerPeerView): string {
  const contract = peer.metadata?.sellerContract;
  return contract ? `0x${contract.replace(/^0x/, '')}` : peerIdToAddress(peer.peerId);
}

function parseAssignments(response: SerializedHttpResponse): WorkerAssignment[] {
  if (response.statusCode !== 200) {
    throw new Error(`Colony pool could not assign a worker (HTTP ${response.statusCode})`);
  }
  const parsed = JSON.parse(new TextDecoder().decode(response.body)) as { workers?: unknown };
  if (!Array.isArray(parsed.workers) || parsed.workers.length === 0) throw new Error('Colony pool returned a malformed assignment');
  return parsed.workers.map((worker) => parseAssignment(worker));
}

function parseAssignment(raw: unknown): WorkerAssignment {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<WorkerAssignment>;
  if (
    typeof value.worker !== 'string' || typeof value.key !== 'string' || typeof value.expires !== 'number'
    || typeof value.certificate !== 'string' || typeof value.pool !== 'string'
    || (value.attestationKey !== undefined && typeof value.attestationKey !== 'string')
    || (value.proof !== undefined && !isWorkerProofClaim(value.proof))
  ) {
    throw new Error('Colony pool returned a malformed assignment');
  }
  return value as WorkerAssignment;
}

/** How long a buyer stays on its workers before it asks the pool again, so work spreads to workers that joined since. */
export const ASSIGNMENT_REFRESH_S = 120;
/** Assign calls a buyer makes per minute and service after `worker_unavailable`: well under a seller's limit of 30. */
const REASSIGN_BUDGET = 10;
const REASSIGN_WINDOW_S = 60;

interface HeldAssignment {
  workers: WorkerAssignment[];
  /** When its first worker stops being usable (certificate or proof). */
  usableUntil: number;
  assignedAt: number;
  /** Its workers could not take a request: replaced as soon as the reassign budget allows. */
  forgotten: boolean;
  /** The assignment a refresh replaced, kept for a channel that can't credit the new workers. */
  previous?: HeldAssignment | undefined;
}

/** One assign call in flight, shared by the requests waiting on it. */
interface SharedAssignment {
  promise: Promise<HeldAssignment>;
  /** Aborts the call: only once every request waiting on it has stopped waiting. */
  controller: AbortController;
  waiting: number;
}

/**
 * Wait on a shared assign call until it settles or `signal` aborts. The call
 * is aborted only when no request is waiting on it any more.
 */
function waitShared(shared: SharedAssignment, signal: AbortSignal | undefined): Promise<HeldAssignment> {
  if (!signal) {
    shared.waiting += 1;
    return shared.promise.finally(() => { shared.waiting -= 1; });
  }
  if (signal.aborted) return Promise.reject(abortError(signal));
  shared.waiting += 1;
  return new Promise<HeldAssignment>((resolve, reject) => {
    let left = false;
    const leave = (): void => {
      if (left) return;
      left = true;
      signal.removeEventListener('abort', onAbort);
      shared.waiting -= 1;
    };
    const onAbort = (): void => {
      leave();
      if (shared.waiting === 0) shared.controller.abort();
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    shared.promise.then(
      (held) => { leave(); resolve(held); },
      (err: unknown) => { leave(); reject(err); },
    );
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Request aborted');
}

/** What a verified proof is kept under: the worker and both keys it was about. */
function proofKey(w: { worker: string; key: string; attestationKey?: string }): string {
  return `${w.worker.toLowerCase()}|${w.key.toLowerCase()}|${w.attestationKey?.toLowerCase() ?? ''}`;
}

/** A worker address and its encryption key, as a retry pins them. */
function pinKey(recipient: { worker: string; key: string }): string {
  return `${recipient.worker.toLowerCase()}|${recipient.key.toLowerCase()}`;
}

/**
 * Assignments are per seller, payee, provider and service: certificates certify a worker's key for
 * one payee, so a seller that announces another pool contract starts over, never reusing (or falling
 * back to) workers certified for the one before.
 */
function assignmentKey(peer: BuyerPeerView, provider: string, service: string): string {
  return `${peer.peerId.toLowerCase()}|${sellerPayeeAddress(peer).toLowerCase()}|${provider}|${service}`;
}

/**
 * Encrypts requests to a colony pool's workers and keeps one assignment (the
 * pool's top-ranked few workers) per (seller, payee, provider, service). It asks again
 * every ASSIGNMENT_REFRESH_S, so a worker that joins later gets work from
 * buyers that already had one, and after `forget`, within a budget: a busy
 * pool must not use up the seller's assign rate limit and lock the buyer out.
 * While an assignment is usable, a refresh that fails keeps it.
 */
export class NodeWorkerE2EClient implements WorkerE2EClient {
  private readonly assignments = new Map<string, HeldAssignment>();
  /** Assign calls in flight, shared by the requests that need them. */
  private readonly pending = new Map<string, SharedAssignment>();
  /** When each key was recently assigned (seconds), for the reassign budget. */
  private readonly recentAssigns = new Map<string, number[]>();
  private readonly now: () => number;
  private readonly recipients: number;
  /** Whether a request the pool hands back busy is encrypted again for another held worker (NodeWorkerE2EClientOptions.reassign). */
  readonly reassign: boolean;
  /** Per assignment key: where the next request starts in its held workers. */
  private readonly rotation = new Map<string, number>();
  private readonly allowedWorkers: Set<string> | null;
  private readonly trust: WorkerProofTrust;
  /** `proofKey` → the proof this buyer verified. */
  private readonly proofs = new Map<string, VerifiedWorkerProof>();
  /**
   * Assigned worker → the key its machine signs usage receipts with. Kept with
   * the assignment itself, not in the bounded proof cache: an evicted proof
   * must never drop the receipt requirement of a worker still held.
   */
  private readonly receiptKeys = new WeakMap<WorkerAssignment, string>();

  constructor(private readonly signer: BuyerSigner, options: NodeWorkerE2EClientOptions = {}) {
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    const wanted = options.recipients ?? DEFAULT_WORKER_RECIPIENTS;
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > MAX_WORKER_RECIPIENTS) {
      throw new Error(`colonyPoolRecipients must be 1 to ${MAX_WORKER_RECIPIENTS}`);
    }
    this.recipients = wanted;
    this.reassign = options.reassign === true;
    // Restrictions this client no longer has are refused, not ignored: a caller that still passes one
    // (from JavaScript, or from saved options) would otherwise encrypt to workers it meant to leave out.
    const removed = options as { allowedTeamIds?: unknown; requireAppleVerifiedBoundMacs?: unknown };
    if (removed.allowedTeamIds !== undefined) {
      throw new Error('allowedTeamIds was removed: a team ID is a worker\'s own report. Restrict workers with allowedWorkers');
    }
    if (removed.requireAppleVerifiedBoundMacs) {
      throw new Error('requireAppleVerifiedBoundMacs was removed: every worker is now proven, and sealed DGX Sparks are not Macs. Restrict workers with allowedWorkers');
    }
    if (options.allowedWorkers?.some((worker) => !/^0x[0-9a-fA-F]{40}$/.test(worker))) {
      throw new Error('colonyPoolAllowedWorkers must be worker addresses (0x and 40 hex digits)');
    }
    this.allowedWorkers = options.allowedWorkers ? new Set(options.allowedWorkers.map((worker) => worker.toLowerCase())) : null;
    this.trust = {
      ...(options.sealedSparks ? { sealedSparks: options.sealedSparks } : {}),
      ...(options.tpmRootCertificate ? { tpmRootCertificate: options.tpmRootCertificate } : {}),
      ...(options.deviceAttestationRoots ? { deviceAttestationRoots: options.deviceAttestationRoots } : {}),
    };
  }

  async seal(
    peer: BuyerPeerView,
    request: SerializedHttpRequest,
    service: string,
    assign: (body: Uint8Array, signal: AbortSignal) => Promise<SerializedHttpResponse>,
    channelId: string | null,
    options: WorkerSealOptions = {},
  ): Promise<SealedWorkerRequest> {
    // A request its caller already gave up starts no assign call.
    if (options.signal?.aborted) throw abortError(options.signal);
    const provider = headerValue(request.headers, 'x-antseed-provider').trim().toLowerCase();
    const key = assignmentKey(peer, provider, service);
    const held = await this.assignment(peer, provider, service, assign, options.signal);
    // A retry stays with the workers and keys its first attempt was encrypted to, whatever the pool
    // assigns since: another Mac that took over a worker's wallet under a new key must not read it.
    const pinned = options.pin ? new Set(options.pin.map(pinKey)) : null;
    const isPinned = (w: WorkerAssignment): boolean => pinned!.has(pinKey(w));
    const previous = held.previous && this.now() < held.previous.usableUntil ? held.previous : undefined;
    if (pinned && ![...held.workers, ...(previous?.workers ?? [])].some(isPinned)) {
      throw new Error('The worker key this request was encrypted to is no longer assigned; it is not encrypted to another');
    }
    // This request's workers, rotated so a buyer's concurrent requests start on different workers,
    // then the first `recipients` the channel can credit.
    const creditable = (assigned: WorkerAssignment[]): WorkerAssignment[] => {
      if (pinned) assigned = assigned.filter(isPinned);
      if (assigned.length === 0) return [];
      const start = (this.rotation.get(key) ?? 0) % assigned.length;
      const ordered = [...assigned.slice(start), ...assigned.slice(0, start)];
      if (!options.chooseRecipients) return ordered.slice(0, this.recipients);
      const chosen = new Set(options.chooseRecipients(ordered.map((w) => w.worker), this.recipients).map((w) => w.toLowerCase()));
      return ordered.filter((w) => chosen.has(w.worker.toLowerCase())).slice(0, this.recipients);
    };
    const handedBack = (w: WorkerAssignment): boolean => options.avoid?.has(w.worker.toLowerCase()) === true;
    let workers: WorkerAssignment[] = [];
    let fromPrevious = false;
    // Workers that did not hand this request back first. Only when the channel can credit none of
    // them does it go back to one that did, which the pool then waits for (it is not told it may hand it back).
    let toHandedBack = false;
    for (const returned of [false, true]) {
      workers = creditable(held.workers.filter((w) => handedBack(w) === returned));
      if (workers.length === 0 && previous) {
        // A refresh only spreads work: the channel can't credit the new workers, so it stays with the ones it had.
        workers = creditable(previous.workers.filter((w) => handedBack(w) === returned));
        fromPrevious = workers.length > 0;
      }
      if (workers.length > 0) {
        toHandedBack = returned;
        break;
      }
    }
    if (fromPrevious && !pinned) this.keep(key, held, { ...previous!, assignedAt: this.now() });
    if (workers.length === 0) {
      // Assigned again next time: the pool may then rank a worker this channel can credit.
      this.forget(peer.peerId, service);
      throw Object.assign(
        new Error('This channel already credits the most workers one channel can, and the pool assigned none of them; retry once it settles'),
        { code: WORKER_SLOTS_FULL_CODE },
      );
    }
    // A retry is the same request: the next new one starts on the next worker.
    if (!pinned) {
      this.rotation.set(key, (this.rotation.get(key) ?? 0) + 1);
      if (this.rotation.size > MAX_CACHED_ASSIGNMENTS) this.rotation.delete(this.rotation.keys().next().value!);
    }
    const payment = options.payment;
    const sealed = await sealRequest({
      body: request.body,
      route: { method: request.method.toUpperCase(), path: request.path },
      recipients: workers.map((w) => ({ worker: w.worker, key: w.key })),
      buyer: {
        address: this.signer.address,
        ...(channelId ? { channel: channelId } : {}),
        ...(channelId && payment ? { payment } : {}),
        signMessage: (message) => this.signer.signMessage(message),
      },
    });
    // The keys whose answers are paid only with a receipt, as proven when the request was sealed to them.
    const receiptKeys = new Map(workers.flatMap((w) => {
      const signingKey = this.receiptKeys.get(w);
      return signingKey ? [[w.worker.toLowerCase(), signingKey] as const] : [];
    }));
    /**
     * Whether an answer from a machine that signs receipts carries one, for this request and this
     * answer, saying what the sealed usage says. An error answer is owed nothing and needs none.
     */
    const receiptHolds = (): boolean => {
      const worker = sealed.opener.worker;
      const signingKey = worker ? receiptKeys.get(worker.toLowerCase()) : undefined;
      const signed = sealed.opener.receipt;
      if (!worker || !signingKey || !signed || signed.status >= 400) return true;
      const counts = verifyUsageReceipt(signed.receipt, {
        worker, channel: sealed.channel, request: sealed.request, answer: signed.answer, status: signed.status,
      }, signingKey);
      const { authenticated } = sealed.opener.usage;
      const own = usageCounts(authenticated);
      return counts !== null && counts.inputTokens === own.inputTokens && counts.cachedInputTokens === own.cachedInputTokens
        && counts.outputTokens === own.outputTokens;
    };
    const headers: Record<string, string> = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== 'content-length'));
    // Readable by one worker, and the buyer opted in: the pool may hand it back unsent when that one is busy and another is free.
    if (this.reassign && this.recipients === 1 && held.workers.length > 1 && !toHandedBack) headers[WORKER_REASSIGN_HEADER] = '1';
    return {
      recipients: workers.map((w) => w.worker),
      recipientKeys: workers.map((w) => ({ worker: w.worker, key: w.key.toLowerCase() })),
      get worker() {
        return sealed.opener.worker;
      },
      request: { ...request, headers, body: sealed.body },
      openBody: (body, status) => sealed.opener.openBody(body, status),
      pushStream: (chunk, status) => sealed.opener.pushStream(chunk, status),
      get verified() {
        return sealed.opener.verified;
      },
      get usageConsistent() {
        if (!receiptHolds()) return false;
        const { authenticated, clear } = sealed.opener.usage;
        if (clear === null) return true;
        // Every token count the seller bills by, read the same way on both copies: the seller adds
        // its own fields to the clear usage (estimated_cost), which the worker never authenticated.
        const a = authenticated ?? { inputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
        return a.inputTokens === clear.inputTokens && a.freshInputTokens === clear.freshInputTokens
          && a.cachedInputTokens === clear.cachedInputTokens && a.outputTokens === clear.outputTokens;
      },
      get usage() {
        const { authenticated, authenticatedBeforeDetailsSubset } = sealed.opener.usage;
        const counts = usageCounts(authenticated);
        // A machine that signs receipts is owed what its receipt says and no more: the receipt was
        // checked against these counts, so no other reading of the same usage may raise the charge.
        const worker = sealed.opener.worker;
        if (worker && receiptKeys.has(worker.toLowerCase())) return counts;
        // A pool seller on an older release bills one usage shape higher: kept beside, only where it differs.
        const older = usageCounts(authenticatedBeforeDetailsSubset);
        const differs = older.inputTokens !== counts.inputTokens || older.cachedInputTokens !== counts.cachedInputTokens
          || older.outputTokens !== counts.outputTokens;
        return differs ? { ...counts, beforeDetailsSubset: older } : counts;
      },
    };
  }

  /** A request none of its workers could take is sent again to new workers only when it was already readable by more than one. */
  get failover(): boolean {
    return this.recipients > 1;
  }

  forget(peerId: string, service: string): void {
    const peer = `${peerId.toLowerCase()}|`;
    for (const key of this.assignments.keys()) {
      if (key.startsWith(peer) && key.endsWith(`|${service}`)) this.assignments.get(key)!.forgotten = true;
    }
  }

  private async assignment(
    peer: BuyerPeerView,
    provider: string,
    service: string,
    assign: (body: Uint8Array, signal: AbortSignal) => Promise<SerializedHttpResponse>,
    signal?: AbortSignal,
  ): Promise<HeldAssignment> {
    // Per provider too: two pools on one seller have different workers.
    const key = assignmentKey(peer, provider, service);
    const cached = this.assignments.get(key);
    const now = this.now();
    const usable = cached !== undefined && now < cached.usableUntil;
    if (usable) {
      const due = cached.forgotten ? this.mayReassign(key, now) : now - cached.assignedAt >= ASSIGNMENT_REFRESH_S;
      if (!due) return cached;
    }
    let shared = this.pending.get(key);
    if (!shared || shared.controller.signal.aborted) {
      this.noteAssign(key, now);
      // Its own signal: one waiting request's abort must not fail the others, only all of them leaving.
      const controller = new AbortController();
      const entry: SharedAssignment = {
        controller,
        waiting: 0,
        promise: this.requestAssignment(peer, key, service, (body) => assign(body, controller.signal), usable && !cached.forgotten ? cached : undefined)
          .finally(() => { if (this.pending.get(key) === entry) this.pending.delete(key); }),
      };
      // Its waiters may all have left before it fails: that failure is no one's to handle.
      entry.promise.catch(() => {});
      shared = entry;
      this.pending.set(key, entry);
    }
    try {
      return await waitShared(shared, signal);
    } catch (err) {
      // This request left: nothing more to do for it.
      if (signal?.aborted) throw err;
      // Busy or rate limited: what it has still works, and is asked about again later. Rechecked
      // now, not when the call began: an assignment that expired while it ran must seal nothing.
      if (!usable || this.now() >= cached.usableUntil) throw err;
      cached.assignedAt = now;
      return cached;
    }
  }

  /** Whether a forgotten assignment may be replaced now: at most REASSIGN_BUDGET assign calls a minute. */
  private mayReassign(key: string, now: number): boolean {
    return (this.recentAssigns.get(key) ?? []).filter((at) => now - at < REASSIGN_WINDOW_S).length < REASSIGN_BUDGET;
  }

  private noteAssign(key: string, now: number): void {
    const recent = (this.recentAssigns.get(key) ?? []).filter((at) => now - at < REASSIGN_WINDOW_S);
    // Re-inserted, so the key asked about longest ago is the first dropped.
    this.recentAssigns.delete(key);
    this.recentAssigns.set(key, [...recent, now]);
    if (this.recentAssigns.size > MAX_CACHED_ASSIGNMENTS) this.recentAssigns.delete(this.recentAssigns.keys().next().value!);
  }

  /** Put `next` back unless a newer assignment replaced `held` meanwhile. */
  private keep(key: string, held: HeldAssignment, next: HeldAssignment): void {
    if (this.assignments.get(key) === held) this.assignments.set(key, next);
  }

  private async requestAssignment(
    peer: BuyerPeerView,
    key: string,
    service: string,
    assign: (body: Uint8Array) => Promise<SerializedHttpResponse>,
    previous: HeldAssignment | undefined,
  ): Promise<HeldAssignment> {
    // The wire's `recipients` is how many certificates to send: the workers held, not those each request is encrypted for.
    const wanted = Math.max(this.recipients, ASSIGNED_WORKERS);
    // This buyer's policy goes with it, so the pool cuts its ranked list to `wanted` only after
    // leaving out workers this buyer would refuse. Every one it sends is still checked below.
    // A sealed Spark passes only when one of this buyer's references names its TPM chip, so it names those
    // chips (or, with no reference, asks for Macs only): Sparks it would refuse must not fill the shortlist
    // ahead of a worker it can verify. More chips than a policy may list are left to the checks below.
    const chips = trustedSparkChips(this.trust);
    // Always named: a pool sends a sealed Spark only to a buyer that says it can challenge one.
    const policy = {
      ...(this.allowedWorkers ? { workers: [...this.allowedWorkers] } : {}),
      proofs: chips.length === 0 ? [APPLE_MAC_PROOF] : [APPLE_MAC_PROOF, SEALED_SPARK_PROOF],
      ...(chips.length > 0 && chips.length <= MAX_POLICY_CHIPS ? { chips } : {}),
    };
    const request = { model: service, recipients: wanted, policy };
    const offered = parseAssignments(await assign(new TextEncoder().encode(JSON.stringify(request))));
    const seen = new Set<string>();
    const candidates = offered.slice(0, wanted);
    for (const { worker } of candidates) {
      if (seen.has(worker.toLowerCase())) throw new Error('Colony pool assigned the same worker twice');
      seen.add(worker.toLowerCase());
    }
    // A worker that fails is left out; the others still serve.
    const checks = await Promise.allSettled(candidates.map(async (worker) => ({
      worker,
      until: await this.check(peer, service, worker, assign),
    })));
    // Checked against the clock now that every answer is here: a certificate or proof
    // that expired while the calls ran must not encrypt a request.
    const now = this.now();
    const workers: WorkerAssignment[] = [];
    let usableUntil = Infinity;
    let refusal = '';
    checks.forEach((check) => {
      if (check.status === 'rejected') refusal = check.reason instanceof Error ? check.reason.message : String(check.reason);
      else if (check.value.until <= now) refusal = 'Colony pool assigned a worker whose key or proof is no longer usable';
      else {
        usableUntil = Math.min(usableUntil, check.value.until);
        workers.push(check.value.worker);
      }
    });
    if (workers.length === 0) throw new Error(refusal || 'Colony pool assigned no usable worker');
    if (this.assignments.size >= MAX_CACHED_ASSIGNMENTS) {
      const oldest = this.assignments.keys().next().value;
      if (oldest !== undefined) this.assignments.delete(oldest);
    }
    const held: HeldAssignment = {
      workers,
      usableUntil,
      assignedAt: now,
      forgotten: false,
      ...(previous ? { previous: { ...previous, previous: undefined } } : {}),
    };
    this.assignments.set(key, held);
    return held;
  }

  /**
   * Checks one assigned worker; returns when it stops being usable. Throws when
   * it fails. Nothing is encrypted to a key this buyer has not challenged
   * itself. What that shows depends on the machine. For a sealed DGX Spark the
   * pool's word counts for nothing: the TPM evidence is checked against this
   * buyer's own reference. For a Mac it shows less: Apple attests a Mac the
   * pool's operator enrolled in its MDM, and that the app is hardened is the
   * app's own report, so a Mac's proof still trusts that operator and that app.
   */
  private async check(
    peer: BuyerPeerView,
    service: string,
    certificate: WorkerAssignment,
    ask: (body: Uint8Array) => Promise<SerializedHttpResponse>,
  ): Promise<number> {
    if (this.allowedWorkers && !this.allowedWorkers.has(certificate.worker.toLowerCase())) {
      throw new Error('Colony pool assigned a worker this buyer does not allow');
    }
    // The key must be certified by its worker for the seller this buyer pays.
    if (!verifyWorkerKeyCertificate(certificate, sellerPayeeAddress(peer), this.now())) {
      throw new Error('Colony pool returned a worker key that is not certified for this seller');
    }
    const usableUntil = certificate.expires - WORKER_CERTIFICATE_USABILITY_MARGIN_S;
    const key = proofKey(certificate);
    const usable = (proof: VerifiedWorkerProof): number => {
      if (proof.receiptKey) this.receiptKeys.set(certificate, proof.receiptKey);
      return Math.min(usableUntil, proof.validUntil);
    };
    // Renewed while it still stands, on one of the refreshes before it runs out: were it only replaced
    // once expired, every request would wait on a new round of challenges, with nothing to fall back on.
    const held = this.proofs.get(key);
    const proven = held && this.now() < held.validUntil ? held : undefined;
    if (proven && this.now() < proven.validUntil - PROOF_RENEW_MARGIN_S) return usable(proven);
    if (!proven) this.proofs.delete(key);
    try {
      const pending = beginWorkerProof(certificate.proof, certificate, this.trust, this.now());
      const request = { model: service, prove: { worker: certificate.worker, challenge: pending.challenge } };
      const response = await ask(new TextEncoder().encode(JSON.stringify(request)));
      if (response.statusCode !== 200) throw new Error(`the pool did not relay the challenge (HTTP ${response.statusCode})`);
      const { evidence } = JSON.parse(new TextDecoder().decode(response.body)) as { evidence?: unknown };
      const verified = pending.verify(evidence, this.now());
      if (this.proofs.size >= MAX_CACHED_PROOFS) this.proofs.delete(this.proofs.keys().next().value!);
      this.proofs.delete(key);
      this.proofs.set(key, verified);
      return usable(verified);
    } catch (err) {
      // The renewal failed (a busy worker, a pool relaying too many challenges): the proof held still stands.
      if (proven && this.now() < proven.validUntil) return usable(proven);
      throw new Error(`Colony pool assigned a worker without a valid proof of a locked machine: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
