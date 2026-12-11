import { buyerFault } from './errors.js';
import type { WorkerUsage } from './worker-e2e.js';

/**
 * Delivery records the buyer keeps beside the owed ones (which have their own
 * limit). A pending record is never evicted: its answer may still arrive and
 * must then be judged and credited. With every one pending, a new worker
 * request is refused until some finish.
 */
const MAX_WORKER_DELIVERIES = 512;
/**
 * Worker requests per seller whose delivery record was evicted unpaid. Their
 * ids are kept (across sessions) so a late NeedAuth for one is still refused;
 * past this many the buyer stops sending that seller worker requests rather
 * than forget one.
 */
const MAX_FORGOTTEN_WORKER_REQUESTS = 16_384;
/**
 * Worker requests per seller that were verified and paid (or verified and
 * free), kept so a later NeedAuth claiming one again is refused. Oldest first
 * out; they never count toward MAX_FORGOTTEN_WORKER_REQUESTS.
 */
const MAX_COMPLETED_WORKER_REQUESTS = 16_384;
/**
 * Worker requests per seller that verified but are not yet fully signed: not
 * counted yet, or counted with a remainder (a NeedAuth or post-response
 * signing capped at the reserve ceiling). They are never evicted: their cost
 * is still owed to their worker. Past this many the buyer stops sending that
 * seller worker requests.
 */
const MAX_OWED_WORKER_REQUESTS = 4_096;
/** Per pool seller: its other (non-worker) requests a NeedAuth may name, oldest dropped first. */
const MAX_POOL_SELLER_REQUESTS = 16_384;

/**
 * A request encrypted to a colony-pool worker: pending until the buyer has
 * checked the worker's sealed answer, then verified (with the usage the worker
 * authenticated) or failed. Only a verified answer is paid for.
 */
export interface WorkerDelivery {
  sellerPeerId: string;
  requestId: string;
  /** The workers the request was encrypted for (lowercase); only one of them can answer. */
  recipients: string[];
  /** The recipient whose sealed answer verified: its signed amount is attributed to it. */
  worker?: string;
  state: 'pending' | 'verified' | 'failed';
  /** Sent as a free request: a verified answer owes nothing. */
  free?: boolean;
  usage?: WorkerUsage;
  waiters: Array<() => void>;
}

/** Deliveries are per seller: a request retried on another seller keeps its ID, and each seller is judged by its own attempt. */
function deliveryKey(sellerPeerId: string, requestId: string): string {
  return `${sellerPeerId}\n${requestId}`;
}

/**
 * What a buyer knows about the requests it sent colony-pool sellers
 * (docs/protocol/colony-pool.md, "Payment for pool requests"): each worker
 * request's delivery, the worker requests it retired (paid, or evicted
 * unpaid), and the other requests it sent pool sellers. It lives as long as
 * the node, not a payment session, so a pool cannot get a request paid on a
 * later channel that this one refused. Pricing and signing decisions stay
 * with the payment manager.
 */
export class WorkerDeliveryTracker {
  /** (seller, requestId) -> whether the worker's sealed answer verified (see deliveryKey). */
  private readonly _deliveries = new Map<string, WorkerDelivery>();
  /** sellerPeerId -> worker requests evicted from _deliveries before they were paid; never paid. */
  private readonly _forgotten = new Map<string, Set<string>>();
  /** sellerPeerId -> worker requests retired verified (paid in full, or free); not paid again. */
  private readonly _completed = new Map<string, Set<string>>();
  /** Sellers announcing colony-pool workers: a delivered cost they claim must name a request the buyer sent them. */
  private readonly _workerSellers = new Set<string>();
  /** pool seller -> requests the buyer sent it that went to an ordinary provider (not encrypted to a worker). */
  private readonly _poolSellerRequests = new Map<string, Set<string>>();
  /**
   * sellerPeerId -> its verified paid (not free) records: the only ones that
   * can be owed, so the owed limits read these instead of every record. A
   * record paid in full is usually retired at once, so they are few.
   */
  private readonly _verifiedPaid = new Map<string, Set<string>>();
  private _verifiedPaidCount = 0;

  /**
   * `owes(sellerPeerId, requestId)` tells whether a request's cost is not yet
   * fully signed: counted at a cost not signed yet, or counted with a
   * remainder its worker is still owed (the payment manager's accounting).
   * Such a verified record stays until it is paid in full: evicting it as
   * completed would refuse its cost and lose its worker's attribution.
   */
  constructor(private readonly _owes: (sellerPeerId: string, requestId: string) => boolean = () => false) {}

  /** A verified paid answer whose cost is not yet fully signed. */
  private _owed(delivery: WorkerDelivery): boolean {
    return delivery.state === 'verified' && !delivery.free && this._owes(delivery.sellerPeerId, delivery.requestId);
  }

  /** Keep `_verifiedPaid` in step with a live record's state and free flag. */
  private _index(delivery: WorkerDelivery, live = true): void {
    const { requestId } = delivery;
    const verifiedPaid = live && delivery.state === 'verified' && !delivery.free;
    let ids = this._verifiedPaid.get(delivery.sellerPeerId);
    if (verifiedPaid && !ids?.has(requestId)) {
      if (!ids) {
        ids = new Set();
        this._verifiedPaid.set(delivery.sellerPeerId, ids);
      }
      ids.add(requestId);
      this._verifiedPaidCount += 1;
    } else if (!verifiedPaid && ids?.delete(requestId)) {
      this._verifiedPaidCount -= 1;
      if (ids.size === 0) this._verifiedPaid.delete(delivery.sellerPeerId);
    }
  }

  private _countOwed(sellerPeerId: string, ids: Iterable<string>): number {
    let owed = 0;
    for (const id of ids) if (this._owes(sellerPeerId, id)) owed += 1;
    return owed;
  }

  /** Records whose cost is not yet fully signed, across sellers. */
  private _owedCount(): number {
    let owed = 0;
    for (const [sellerPeerId, ids] of this._verifiedPaid) owed += this._countOwed(sellerPeerId, ids);
    return owed;
  }

  /** The seller's own record of `requestId`: another seller's attempt at the same ID is not it. */
  get(sellerPeerId: string, requestId: string | undefined): WorkerDelivery | undefined {
    return requestId != null ? this._deliveries.get(deliveryKey(sellerPeerId, requestId)) : undefined;
  }

  /** The worker to credit for `requestId`: only for the seller it went to, and only once its answer verified. */
  verifiedWorker(requestId: string | undefined, sellerPeerId: string): string | undefined {
    const delivery = this.get(sellerPeerId, requestId);
    return delivery?.state === 'verified' ? delivery.worker : undefined;
  }

  /**
   * Workers the seller's outstanding worker requests may still credit: every
   * recipient of one awaiting its answer, and the worker of one answered whose
   * cost is not yet fully signed. A failed one, and one that owes nothing (an
   * answer priced at zero, or paid in full), credits no one.
   */
  reservedWorkers(sellerPeerId: string): Set<string> {
    const workers = new Set<string>();
    for (const delivery of this._deliveries.values()) {
      if (delivery.sellerPeerId !== sellerPeerId || delivery.free) continue;
      if (delivery.state === 'pending') for (const worker of delivery.recipients) workers.add(worker);
      else if (delivery.worker && this._owed(delivery)) workers.add(delivery.worker.toLowerCase());
    }
    return workers;
  }

  /** Whether a paid request to `sellerPeerId`'s workers is still awaiting its answer, or owes its worker. */
  hasOutstanding(sellerPeerId: string): boolean {
    for (const delivery of this._deliveries.values()) {
      if (delivery.sellerPeerId !== sellerPeerId || delivery.free) continue;
      if (delivery.state === 'pending' || this._owed(delivery)) return true;
    }
    return false;
  }

  /** A request was encrypted for these pool workers; it is pending until recordDelivery. */
  recordAttribution(sellerPeerId: string, requestId: string, workers: string | readonly string[], free = false): void {
    this._workerSellers.add(sellerPeerId);
    this._poolSellerRequests.get(sellerPeerId)?.delete(requestId);
    const recipients = (typeof workers === 'string' ? [workers] : [...workers]).map((w) => w.toLowerCase());
    // A retry on other workers starts over; NeedAuths already waiting keep waiting.
    const delivery = this.get(sellerPeerId, requestId);
    if (delivery) {
      delivery.recipients = recipients;
      delivery.free = free;
      delete delivery.worker;
      delivery.state = 'pending';
      delete delivery.usage;
      this._index(delivery);
      return;
    }
    if ((this._forgotten.get(sellerPeerId)?.size ?? 0) >= MAX_FORGOTTEN_WORKER_REQUESTS) {
      throw buyerFault(
        `[BuyerPayment] Too many unpaid colony-pool requests to ${sellerPeerId.slice(0, 12)}...; refusing further worker requests to it`,
        'buyer-session-state',
      );
    }
    const sellerVerifiedPaid = this._verifiedPaid.get(sellerPeerId);
    if ((sellerVerifiedPaid?.size ?? 0) >= MAX_OWED_WORKER_REQUESTS && this._countOwed(sellerPeerId, sellerVerifiedPaid!) >= MAX_OWED_WORKER_REQUESTS) {
      throw buyerFault(
        `[BuyerPayment] Too many partly paid colony-pool requests to ${sellerPeerId.slice(0, 12)}...; refusing further worker requests to it until the reserve grows`,
        'buyer-session-state',
      );
    }
    // Owed records don't take cache room: they are bounded per seller above.
    if (
      this._deliveries.size - this._verifiedPaidCount >= MAX_WORKER_DELIVERIES
      || this._deliveries.size - this._owedCount() >= MAX_WORKER_DELIVERIES
    ) this._evict();
    // The buyer is sending this id again: the new record gates its payment from here on.
    this._forgotten.get(sellerPeerId)?.delete(requestId);
    this._completed.get(sellerPeerId)?.delete(requestId);
    this._deliveries.set(deliveryKey(sellerPeerId, requestId), { sellerPeerId, requestId, recipients, state: 'pending', free, waiters: [] });
  }

  /**
   * The seller covered `requestId` from a free allowance: its verified answer
   * owes nothing, so it no longer counts toward the owed limit and can be
   * retired (as completed, so a later NeedAuth naming it is still refused).
   */
  markFree(sellerPeerId: string, requestId: string): void {
    const delivery = this.get(sellerPeerId, requestId);
    if (!delivery) return;
    delivery.free = true;
    this._index(delivery);
  }

  /**
   * Make room by retiring the oldest verified record that owes nothing (paid
   * in full, or free), else the oldest failed one. A verified record whose
   * cost is not fully signed, and a pending one (its answer may still come and
   * must be judged and credited), are never evicted: with nothing else to
   * retire, the new request is refused. Retiring never forgets it was a worker
   * request (see retire).
   */
  private _evict(): void {
    let failed: WorkerDelivery | undefined;
    for (const delivery of this._deliveries.values()) {
      if (delivery.state === 'verified') {
        if (this._owed(delivery)) continue;
        return this.retire(delivery.sellerPeerId, delivery.requestId);
      }
      if (delivery.state === 'failed') failed ??= delivery;
    }
    if (failed === undefined) {
      throw buyerFault('[BuyerPayment] Too many colony-pool requests are still awaiting their answers; retry once some finish', 'buyer-session-state');
    }
    this.retire(failed.sellerPeerId, failed.requestId);
  }

  /**
   * Drop a delivery record, keeping its id so a later NeedAuth naming it is
   * refused rather than validated as an ordinary request: a verified answer
   * joins the seller's completed set (it was paid, or was free), anything
   * else the forgotten set, which counts toward MAX_FORGOTTEN_WORKER_REQUESTS.
   */
  retire(sellerPeerId: string, requestId: string): void {
    const delivery = this.get(sellerPeerId, requestId);
    if (!delivery) return;
    const verified = delivery.state === 'verified';
    this._removeDelivery(delivery, !verified);
    const sets = verified ? this._completed : this._forgotten;
    let ids = sets.get(sellerPeerId);
    if (!ids) {
      ids = new Set();
      sets.set(sellerPeerId, ids);
    }
    ids.add(requestId);
    if (verified && ids.size > MAX_COMPLETED_WORKER_REQUESTS) {
      ids.delete(ids.values().next().value!);
    }
  }

  /**
   * The seller's channel ended and its request records went with it: its
   * answered worker requests can no longer be credited, so they stop holding
   * worker slots on the next channel. They are retired as completed, so a
   * NeedAuth for one is still refused.
   */
  retireAnswered(sellerPeerId: string): void {
    for (const delivery of [...this._deliveries.values()]) {
      if (delivery.sellerPeerId === sellerPeerId && delivery.state === 'verified') this.retire(sellerPeerId, delivery.requestId);
    }
  }

  /** The seller announces colony-pool workers (see BuyerPaymentManager.markWorkerSeller). */
  markSeller(sellerPeerId: string): void {
    this._workerSellers.add(sellerPeerId);
  }

  isWorkerSeller(sellerPeerId: string): boolean {
    return this._workerSellers.has(sellerPeerId);
  }

  /** The buyer sent a pool seller a request that is not encrypted to a worker (an ordinary provider of that seller). */
  trackPoolSellerRequest(sellerPeerId: string, requestId: string): void {
    this._workerSellers.add(sellerPeerId);
    // The buyer is sending this id again, now not to a worker: this attempt gates its payment
    // from here on (as recordAttribution does for a worker attempt).
    const delivery = this.get(sellerPeerId, requestId);
    if (delivery) this._removeDelivery(delivery, true);
    this._forgotten.get(sellerPeerId)?.delete(requestId);
    this._completed.get(sellerPeerId)?.delete(requestId);
    let ids = this._poolSellerRequests.get(sellerPeerId);
    if (!ids) {
      ids = new Set();
      this._poolSellerRequests.set(sellerPeerId, ids);
    }
    ids.delete(requestId);
    ids.add(requestId);
    if (ids.size > MAX_POOL_SELLER_REQUESTS) ids.delete(ids.values().next().value!);
  }

  /**
   * A pool seller's claim for a request the buyer cannot tie to anything it
   * sent that seller. Worker requests (live, forgotten or completed) are
   * judged by their own checks, so they are not untracked here.
   */
  isUntrackedPoolSellerClaim(sellerPeerId: string, requestId: string | undefined, delivery: WorkerDelivery | undefined): boolean {
    if (!this._workerSellers.has(sellerPeerId)) return false;
    if (requestId == null || requestId === '') return true;
    if (delivery) return false;
    if (this.isForgotten(sellerPeerId, requestId) || this.isCompleted(sellerPeerId, requestId)) return false;
    return !(this._poolSellerRequests.get(sellerPeerId)?.has(requestId) ?? false);
  }

  isForgotten(sellerPeerId: string, requestId: string | undefined): boolean {
    return requestId != null && (this._forgotten.get(sellerPeerId)?.has(requestId) ?? false);
  }

  isCompleted(sellerPeerId: string, requestId: string | undefined): boolean {
    return requestId != null && (this._completed.get(sellerPeerId)?.has(requestId) ?? false);
  }

  /**
   * The buyer checked the worker's sealed answer: `usage` is what the
   * answering `worker` authenticated, or null when it did not verify. An answer
   * from a worker the request was not encrypted for (or, with several
   * recipients, an unnamed one) counts as failed.
   */
  recordDelivery(sellerPeerId: string, requestId: string, usage: WorkerUsage | null, worker?: string | null): void {
    const delivery = this.get(sellerPeerId, requestId);
    if (!delivery) return;
    const answered = worker?.toLowerCase() ?? (delivery.recipients.length === 1 ? delivery.recipients[0] : undefined);
    if (usage && answered && delivery.recipients.includes(answered)) {
      this._settle(delivery, 'verified', usage, answered);
    } else {
      this._settle(delivery, 'failed');
    }
  }

  /** Drop a live record, failing it first when `fail` (which wakes whatever waits on it). */
  private _removeDelivery(delivery: WorkerDelivery, fail: boolean): void {
    if (fail) this._settle(delivery, 'failed');
    this._index(delivery, false);
    this._deliveries.delete(deliveryKey(delivery.sellerPeerId, delivery.requestId));
  }

  private _settle(delivery: WorkerDelivery, state: 'verified' | 'failed', usage?: WorkerUsage, worker?: string): void {
    delivery.state = state;
    if (usage) delivery.usage = usage;
    if (worker) delivery.worker = worker;
    this._index(delivery);
    const waiters = delivery.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /** The seller's delivery of the request once it is no longer pending (or the wait ran out); undefined for other requests. */
  async awaitDelivery(sellerPeerId: string, requestId: string, timeoutMs: number): Promise<WorkerDelivery | undefined> {
    const delivery = this.get(sellerPeerId, requestId);
    if (!delivery || delivery.state !== 'pending') return delivery;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const index = delivery.waiters.indexOf(done);
        if (index >= 0) delivery.waiters.splice(index, 1);
        resolve();
      }, timeoutMs);
      timer.unref?.();
      delivery.waiters.push(done);
    });
    return delivery;
  }
}
