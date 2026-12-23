import { createHash } from 'node:crypto';

export type LaneRefusal = 'warm_full' | 'cold_full';

/**
 * Seller-side priority lanes: how a relay shares its concurrency slots between warm requests (a buyer's
 * continuation of a prompt this seller's upstream already caches) and cold ones.
 *
 * - Warm: this buyer's earlier completed prompts on this seller cover at least 2048 tokens and at least half of this
 *   prompt (cumulative message-boundary hashes, scoped by buyer peer id, kept for 5 minutes). A prompt of more than
 *   2048 items (system prompt, instructions and messages together) is not hashed and is cold.
 * - Effective limit (`C_eff`): starts at the announced limit. An upstream 429 or 503 cuts it to 85% of the slots in
 *   use, counting at least half of `C_eff` as in use (so a lone 429 on a quiet seller is not read as its ceiling),
 *   and to at least `min(2, announced)`. While at most one slot is free and requests wait or arrive, it rises by one
 *   for every 15 s since the last cut or raise, at most doubling at once, up to the announced limit; the new slots go
 *   to the waiters first, then to the arrival.
 * - Every request is admitted at once while `active < C_eff`.
 * - At `C_eff` a warm request waits in the warm queue (at most `max(4, C_eff)` waiters, up to 5 s), else it is
 *   refused (`warm_full`); a service at a limit of its own has at most `max(4, that limit)` of them. A buyer that
 *   already waits there gets a place, in the queue and among its service's, only while at least two stay free and it
 *   holds fewer than twice the free places, so one buyer's burst leaves room for other buyers.
 * - At `C_eff` a cold request passes a front door or is refused at once (`cold_full`). In order: the cold queue
 *   holds `max(4, C_eff)` (`hard_full`); its predicted wait is over 3 s with the queue empty, else over 2.4 s
 *   (`sojourn_full`); its buyer already waits there and the queue has too few free places left (`buyer_fair_cap`).
 *   Admitted, it waits up to 3 s.
 * - A freed slot: while both queues wait, warm and cold alternate 1:1; else whichever waits. Each queue is in turn
 *   order: a buyer that gets a slot goes to the back with everything it still has waiting. The slot goes to the
 *   buyer with the fewest slots in use, ties to the earliest turn; but once the earliest turn is 1 s old, it goes
 *   first. From then on each other buyer gets at most one slot before it, whoever finishes, returns or arrives.
 *   Waiters of a service at its own limit are skipped and keep their turn. Within a buyer, the oldest waiter past
 *   500 ms goes first, else the longest matched prefix (cold waiters have none: arrival order).
 * - The predicted cold wait comes from `mu`, the mean slot holding time of successful (2xx) requests, and
 *   `wShare`, the warm share of released slots, plus the time for the slots in use over `C_eff` to free.
 *
 * A request that gives its slot back unused may queue again, for what is left of its first wait. One that lost its slot
 * while it ran (`resume`) gets another at once, over the limit if need be: nothing else starts until the slots in use
 * are under the limit again.
 *
 * The warm check sees only what a request carries: a Responses request that continues with `previous_response_id`
 * sends only its new items and is cold, and `tools` are not part of a prompt's boundaries.
 */
const WARM_MIN_TOKENS = 2048;
const WARM_SHARE = 0.5;
const INDEX_MAX = 50_000;
/** The most items (system prompt, instructions and messages) of a prompt that is hashed; a longer one is cold. */
const MAX_PROMPT_ITEMS = 2048;
/**
 * Boundaries indexed per completed prompt: its first one past 2048 tokens and its last ones. A later turn extends
 * the whole prompt, so it matches near the end; one long conversation (or one huge request) cannot fill the index.
 */
const MAX_BOUNDARIES_PER_PROMPT = 16;
/** How long a completed prompt keeps a buyer's later prompts warm. */
const WARM_TTL_MS = 5 * 60_000;
const INCREASE_AFTER_MS = 15_000;
const WARM_HOLD_MS = 5000;
const COLD_HOLD_MS = 3000;
const COLD_ADMIT_MS = 2400;
const AGING_MS = 500;
/** After this long the earliest turn in a queue goes first, whatever slots its buyer holds. */
const TURN_MS = 1000;
/** Warm waiters served in a row before a cold waiter's turn. */
const W = 1;
const MU_INIT_MS = 2000;
const MU_MIN_MS = 400;
const MU_MAX_MS = 10_000;
/** A second upstream 429 or 503 this soon after the first also drops the warm queue. */
const UPSTREAM_BURST_WINDOW_MS = 3000;
const MAX_SERVICE_LIMIT_TIMESTAMPS = 1000;

export type LaneColdGate = 'hard_full' | 'sojourn_full' | 'buyer_fair_cap';

export interface LaneRequest {
  buyer: string;
  warm: boolean;
  matchedTokens: number;
  /** Lowercase service name, used to scope upstream overload shedding without affecting unrelated services. */
  service?: string;
}

export interface UpstreamStatusOptions {
  /** Lowercase service name of the failing request; when set, only waiters for that service are shed. */
  service?: string;
  /** Whether the failing upstream represents shared relay capacity (default true). */
  sharedCapacity?: boolean;
}

export type LaneAdmission =
  /** `waitLeftMs`: how much of the time it may wait in all is left, for a request that gives the slot back and queues again. */
  | { admitted: true; warm: boolean; heldMs: number; waitLeftMs: number; slot: number }
  | { admitted: false; refusal: LaneRefusal; heldMs: number }
  | { admitted: false; cancelled: true; heldMs: number };

/** A prompt as cumulative message-boundary hashes and the estimated tokens up to each boundary. */
export interface PromptBoundaries {
  hashes: string[];
  tokens: number[];
  promptTokens: number;
}

/** A rough token count: a quarter of the characters. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

/** A message as hashed: without `cache_control`, which clients move from message to message between turns. */
const messageText = (item: unknown): string =>
  JSON.stringify(item, (key, value: unknown) => (key === 'cache_control' ? undefined : value)) ?? '';

/**
 * A chat prompt's boundaries: the model, then each item (Anthropic `system`, the Responses API `instructions`, then
 * `messages`, or the Responses API `input`), hashed cumulatively, so a prompt that extends another shares all of
 * its boundaries. Null when the body is not a chat request, or has more than 2048 items.
 */
export function promptBoundaries(body: unknown): PromptBoundaries | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  // A request with server-side conversation history cannot be classified from visible items alone.
  if (record.previous_response_id != null || record.conversation != null) return null;
  const head: unknown[] = [];
  if (record.system !== undefined) head.push({ system: record.system });
  if (record.instructions !== undefined) head.push({ instructions: record.instructions });
  const turns: unknown[] = Array.isArray(record.messages) ? record.messages
    : Array.isArray(record.input) ? record.input
      : typeof record.input === 'string' ? [record.input]
        : [];
  const count = head.length + turns.length;
  if (count === 0 || count > MAX_PROMPT_ITEMS) return null;
  const model = (typeof record.model === 'string' && record.model) || (typeof record.service === 'string' ? record.service : '');
  const hashes: string[] = [];
  const tokens: number[] = [];
  let previous = createHash('sha256').update(`model:${model}`).digest('hex');
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    const text = messageText(i < head.length ? head[i] : turns[i - head.length]);
    total += tokensOf(text);
    previous = createHash('sha256').update(previous).update('\n').update(text).digest('hex');
    hashes.push(previous);
    tokens.push(total);
  }
  return { hashes, tokens, promptTokens: total };
}

const LANES_OFF = new Set(['', 'off', '0', 'false']);
const LANES_ON = new Set(['on', '1', 'true']);
let warnedLaneSetting = false;

/**
 * Whether a relay runs the lanes, from `ANTSEED_SELLER_LANES`: `on`, `1` or `true` runs them. Unset, `off`, `0` or
 * `false` keeps the plain concurrency limit, and so does any other value, which warns once.
 */
export function sellerLanesFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.ANTSEED_SELLER_LANES ?? '').trim().toLowerCase();
  if (LANES_ON.has(raw)) return true;
  if (!LANES_OFF.has(raw) && !warnedLaneSetting) {
    warnedLaneSetting = true;
    console.warn(`[seller-lanes] ANTSEED_SELLER_LANES=${JSON.stringify(raw)} is not on or off; the lanes stay off`);
  }
  return false;
}

interface Waiter {
  request: LaneRequest;
  at: number;
  /** The most it waits, ms. */
  holdMs: number;
  /** When it joined the back of the queue: on arrival, and again each time its buyer gets a slot from the queue. */
  turnAt: number;
  resolve: (admission: LaneAdmission) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup: (() => void) | null;
}

interface Slot {
  buyer: string;
  service: string;
  at: number;
  warm: boolean;
}

interface ServiceCapState {
  ceff: number;
  lastLimitAt: number;
  lastIncrease: number;
}

/** Elapsed time, never negative. */
const since = (now: number, then: number): number => Math.max(0, now - then);

export class SellerLanes {
  readonly announced: number;
  /** A monotonic clock, so a wall-clock step never reads as time passing or going back. */
  private readonly _now = (): number => performance.now();
  /** `${buyer}|${boundary hash}` -> when a completed prompt last had that boundary (insertion order is LRU order). */
  private readonly _index = new Map<string, number>();
  private _ceff: number;
  private _lastIncrease = -Infinity;
  private _lastUpstreamLimitAt = -Infinity;
  /** Lowercase service ('' for unnamed) -> last upstream 429/503 timestamp for burst detection. */
  private readonly _lastUpstreamLimitByService = new Map<string, number>();
  /** Per-service effective caps for service-scoped upstream 429/503s on multi-service relays. */
  private readonly _serviceCaps = new Map<string, ServiceCapState>();
  private readonly _slots = new Map<number, Slot>();
  private _nextSlot = 1;
  private readonly _activeByBuyer = new Map<string, number>();
  private readonly _activeByService = new Map<string, number>();
  private _mu = MU_INIT_MS;
  private _wShare = 0.5;
  private readonly _warmQueue: Waiter[] = [];
  private readonly _coldQueue: Waiter[] = [];
  private _consecutiveWarm = 0;
  private _closed = false;
  /**
   * Counters for the seller's log. `hard_full`, `sojourn_full` and `buyer_fair_cap` count the cold front door's
   * refusals by the check that failed; `refusedColdFull` counts every cold refusal (those plus cold-queue timeouts
   * and drops).
   */
  readonly stats = {
    warmArrivals: 0, coldArrivals: 0, admittedWarm: 0, admittedCold: 0,
    warmQueued: 0, warmQueueAdmitted: 0, warmQueueTimeouts: 0, coldQueued: 0, coldQueueAdmitted: 0, coldQueueTimeouts: 0,
    antiStarvation: 0, refusedWarmFull: 0, refusedColdFull: 0, queueDropped: 0,
    hard_full: 0, sojourn_full: 0, buyer_fair_cap: 0,
    ceffMin: 0, ceffDrops: 0, ceffRaises: 0,
  };

  constructor(announced: number) {
    this.announced = Number.isFinite(announced) ? Math.max(1, Math.floor(announced)) : 1;
    this._ceff = this.announced;
    this.stats.ceffMin = this._ceff;
  }

  /** Whether it was closed: nothing new starts. */
  get closed(): boolean { return this._closed; }
  get active(): number { return this._slots.size; }
  get queued(): number { return this._warmQueue.length + this._coldQueue.length; }
  /** The effective limit (`C_eff`). */
  get cap(): number { return this._ceff; }
  /** The effective limit for `service` (bounded by both global `C_eff` and any per-service cap). */
  serviceCap(service: string): number {
    const key = normalizeService(service);
    return Math.min(this._ceff, this._serviceCapOf(key));
  }
  /** The mean slot holding time of successful requests, ms. */
  get mu(): number { return this._mu; }
  /** The warm share of released slots. */
  get wShare(): number { return this._wShare; }

  describe(): string {
    return `cap=${this._ceff}/${this.announced} muMs=${Math.round(this._mu)} wShare=${this._wShare.toFixed(2)} active=${this.active} warmQueue=${this._warmQueue.length} coldQueue=${this._coldQueue.length}`;
  }

  /** Whether `buyer` sent this prompt's longest indexed prefix recently enough, and how many tokens it covers. */
  classify(buyer: string, prompt: PromptBoundaries | null): { warm: boolean; matchedTokens: number } {
    if (!prompt || !buyer) return { warm: false, matchedTokens: 0 };
    const now = this._now();
    for (let i = prompt.hashes.length - 1; i >= 0; i -= 1) {
      const matched = prompt.tokens[i]!;
      if (matched < WARM_MIN_TOKENS) break;
      const key = `${buyer}|${prompt.hashes[i]}`;
      const at = this._index.get(key);
      if (at === undefined) continue;
      if (since(now, at) >= WARM_TTL_MS) { this._index.delete(key); continue; }
      return { warm: matched >= WARM_SHARE * prompt.promptTokens, matchedTokens: matched };
    }
    return { warm: false, matchedTokens: 0 };
  }

  /** A completed (2xx) prompt: its boundaries are what this seller's upstream now caches for this buyer. */
  recordCompleted(buyer: string, prompt: PromptBoundaries | null): void {
    if (!prompt || !buyer) return;
    const now = this._now();
    const first = prompt.tokens.findIndex((tokens) => tokens >= WARM_MIN_TOKENS);
    if (first === -1) return;
    const touch = (i: number) => {
      const key = `${buyer}|${prompt.hashes[i]}`;
      this._index.delete(key);
      this._index.set(key, now);
    };
    touch(first);
    for (let i = Math.max(first + 1, prompt.hashes.length - (MAX_BOUNDARIES_PER_PROMPT - 1)); i < prompt.hashes.length; i += 1) touch(i);
    while (this._index.size > INDEX_MAX) {
      const oldest = this._index.keys().next().value;
      if (oldest === undefined) break;
      this._index.delete(oldest);
    }
  }

  /**
   * Admit, hold in a queue, or refuse. An admitted request must be `release`d with its admission. `waitMs` is what an
   * earlier admission of the same request left it to wait; with 0 it never queues.
   */
  acquire(request: LaneRequest, signal?: AbortSignal, waitMs = Infinity): LaneAdmission | Promise<LaneAdmission> {
    if (signal?.aborted) return { admitted: false, cancelled: true, heldMs: 0 };
    const now = this._now();
    const service = normalizeService(request.service);
    const normRequest = { ...request, service };
    const holdMs = Math.min(normRequest.warm ? WARM_HOLD_MS : COLD_HOLD_MS, waitMs);
    if (this._closed) return this._refuse(normRequest.warm, 0);
    this._raiseDue(service, now);
    if (normRequest.warm) this.stats.warmArrivals += 1;
    else this.stats.coldArrivals += 1;
    if (this._canAdmitService(service)) return this._admit(normRequest, now, holdMs);
    if (holdMs <= 0) return this._refuse(normRequest.warm, 0);
    if (normRequest.warm) {
      const hasPlace = (waiting: Waiter[], cap: number): boolean => {
        const free = Math.max(4, cap) - waiting.length;
        return free > 0 && passesBuyerFairCap(waiting.filter((w) => w.request.buyer === normRequest.buyer).length, free);
      };
      if (hasPlace(this._warmQueue, this._ceff) && (!this._serviceCaps.has(service)
        || hasPlace(this._warmQueue.filter((w) => w.request.service === service), this.serviceCap(service)))) {
        this.stats.warmQueued += 1;
        return this._enqueue(this._warmQueue, normRequest, now, holdMs, signal);
      }
      return this._refuse(true, 0);
    }
    const refusal = this._coldRefusal(normRequest.buyer, service);
    if (refusal) {
      this.stats[refusal] += 1;
      return this._refuse(false, 0);
    }
    this.stats.coldQueued += 1;
    return this._enqueue(this._coldQueue, normRequest, now, holdMs, signal);
  }

  /** A slot for a request that lost its own while it ran: at once, whatever the limit, so it is never refused midway. */
  resume(request: LaneRequest): Extract<LaneAdmission, { admitted: true }> {
    return this._admit(request, this._now(), 0);
  }

  /**
   * Whether `acquire` would refuse a cold request from `buyer` (for `service`, if named) at once right now, so a
   * seller can ask before it negotiates payment. It first gives a raise that is due to the waiters, as `acquire` does.
   */
  wouldRefuseCold(buyer: string, service?: string): boolean {
    const svc = normalizeService(service);
    this._raiseDue(svc, this._now());
    return this._closed || (!this._canAdmitService(svc) && this._coldRefusal(buyer, svc) !== null);
  }

  /**
   * A slot frees. `statusCode` is the final HTTP status sent to the buyer (undefined when the request failed
   * without one); only a 2xx updates `mu`, so fast errors never make the seller look faster than it is. `ran` is
   * false when the request never reached the upstream: then the slot only frees. Releasing the same admission twice
   * frees one slot.
   */
  release(admission: LaneAdmission | undefined, statusCode?: number, ran = true): void {
    if (!admission?.admitted) return;
    const held = this._slots.get(admission.slot);
    if (!held) return;
    this._slots.delete(admission.slot);
    const now = this._now();
    if (statusCode !== undefined && statusCode >= 200 && statusCode < 300) {
      this._mu = Math.min(MU_MAX_MS, Math.max(MU_MIN_MS, 0.8 * this._mu + 0.2 * since(now, held.at)));
    }
    if (ran) this._wShare = 0.9 * this._wShare + 0.1 * (held.warm ? 1 : 0);
    const left = (this._activeByBuyer.get(held.buyer) ?? 1) - 1;
    if (left > 0) this._activeByBuyer.set(held.buyer, left);
    else this._activeByBuyer.delete(held.buyer);
    if (held.service) {
      const svcLeft = (this._activeByService.get(held.service) ?? 1) - 1;
      if (svcLeft > 0) this._activeByService.set(held.service, svcLeft);
      else this._activeByService.delete(held.service);
    }
    // Waiters get a raise that is due as well as the freed slot, without waiting for a new arrival.
    if (this.queued > 0) {
      this._raise(now);
      if (this._serviceCaps.size > 0) {
        for (const svc of [...this._serviceCaps.keys()]) this._raiseService(svc, now);
      }
    }
    this._fill(now);
  }

  /**
   * The final upstream's status. A 429 or 503 drops queued cold requests for the affected service (or all cold
   * waiters when no service is named). When `sharedCapacity` is true, it cuts the shared effective limit; when
   * false for a named service, it cuts only that service's effective cap without throttling unrelated services.
   * A second one within 3 s drops the matching warm waiters too.
   */
  upstreamStatus(status: number, options?: UpstreamStatusOptions): void {
    if (status !== 429 && status !== 503) return;
    const now = this._now();
    const service = normalizeService(options?.service);
    const sharedCapacity = options?.sharedCapacity !== false;
    const prevLimitAt = this._lastUpstreamLimitByService.get(service) ?? -Infinity;
    const elapsed = now - prevLimitAt;
    const repeat = elapsed >= 0 && elapsed <= UPSTREAM_BURST_WINDOW_MS;
    this._lastUpstreamLimitByService.delete(service);
    this._lastUpstreamLimitByService.set(service, now);
    if (this._lastUpstreamLimitByService.size > MAX_SERVICE_LIMIT_TIMESTAMPS) {
      const oldest = this._lastUpstreamLimitByService.keys().next().value;
      if (oldest !== undefined) this._lastUpstreamLimitByService.delete(oldest);
    }
    if (sharedCapacity) {
      this._lastUpstreamLimitAt = now;
      const next = capAfterLimit(this.announced, this._ceff, this.active);
      if (next < this._ceff) {
        this._ceff = next;
        this.stats.ceffDrops += 1;
        this.stats.ceffMin = Math.min(this.stats.ceffMin, this._ceff);
      }
    } else if (service) {
      const state = this._serviceCaps.get(service) ?? { ceff: this.announced, lastLimitAt: -Infinity, lastIncrease: -Infinity };
      state.lastLimitAt = now;
      const next = capAfterLimit(this.announced, state.ceff, this._activeForService(service));
      if (next < state.ceff) {
        state.ceff = next;
        this.stats.ceffDrops += 1;
        this.stats.ceffMin = Math.min(this.stats.ceffMin, state.ceff);
      }
      if (state.ceff < this.announced) {
        this._serviceCaps.delete(service);
        this._serviceCaps.set(service, state);
        if (this._serviceCaps.size > MAX_SERVICE_LIMIT_TIMESTAMPS) {
          const oldest = this._serviceCaps.keys().next().value;
          if (oldest !== undefined) this._serviceCaps.delete(oldest);
        }
      }
    }
    this._drop(this._coldQueue, now, service);
    if (repeat) this._drop(this._warmQueue, now, service);
    this._noteEmpty();
  }

  /** Refuses every waiter and clears its timer; from then on no request gets a slot. */
  close(): void {
    this._closed = true;
    const now = this._now();
    this._drop(this._warmQueue, now);
    this._drop(this._coldQueue, now);
    this._noteEmpty();
  }

  /**
   * How many slots `C_eff` rises by now: one for every 15 s since the last cut or raise, at most doubling at once (so
   * a quiet hour does not send the whole announced limit to an upstream that took a fraction of it), up to the
   * announced limit, and only while at most one slot is free (the limit binds).
   */
  private _raiseBy(now: number): number {
    return slotsToRaise(this.announced, this._ceff, this.active, since(now, Math.max(this._lastUpstreamLimitAt, this._lastIncrease)));
  }

  private _serviceCapOf(service: string): number {
    return service ? (this._serviceCaps.get(service)?.ceff ?? this.announced) : this.announced;
  }

  private _activeForService(service: string): number {
    return service ? (this._activeByService.get(service) ?? 0) : this.active;
  }

  /** Whether `service` is under its own limit; one without a reduced limit always is. */
  private _serviceHasRoom(service = ''): boolean {
    return !this._serviceCaps.has(service) || this._activeForService(service) < this._serviceCapOf(service);
  }

  private _canAdmitService(service: string): boolean {
    return this.active < this._ceff && this._serviceHasRoom(service);
  }

  /**
   * The check that refuses a cold request that cannot start now, or null when it may wait. The relay-wide bound on
   * cold waiters holds whichever limit is full; then each full limit predicts the wait, from the waiters that
   * compete for its slots: not those another service's own limit holds back. Last, the buyer's share of the whole
   * cold queue, over all services.
   */
  private _coldRefusal(buyer: string, service: string): LaneColdGate | null {
    const places = Math.max(4, this._ceff) - this._coldQueue.length;
    if (places <= 0) return 'hard_full';
    const mine = this._coldQueue.filter((w) => w.request.buyer === buyer).length;
    return (this.active < this._ceff ? null : this._coldGate(buyer, this._ceff, this.active,
      (w) => w.request.service === service || this._serviceHasRoom(w.request.service)))
      ?? (this._serviceHasRoom(service) ? null : this._coldGate(buyer, this._serviceCapOf(service), this._activeForService(service),
        (w) => w.request.service === service))
      ?? (passesBuyerFairCap(mine, places) ? null : 'buyer_fair_cap');
  }

  private _raiseServiceBy(service: string, now: number): number {
    if (!service) return 0;
    const state = this._serviceCaps.get(service);
    if (!state) return 0;
    return slotsToRaise(
      this.announced,
      state.ceff,
      this._activeForService(service),
      since(now, Math.max(state.lastLimitAt, state.lastIncrease)),
    );
  }

  private _raiseService(service: string, now: number): void {
    const raise = this._raiseServiceBy(service, now);
    if (raise <= 0) return;
    const state = this._serviceCaps.get(service)!;
    state.ceff += raise;
    state.lastIncrease = now;
    this.stats.ceffRaises += raise;
    if (state.ceff >= this.announced) this._serviceCaps.delete(service);
    this._fill(now);
  }

  /** Raises the relay's limit and `service`'s own where a raise is due. */
  private _raiseDue(service: string, now: number): void {
    this._raise(now);
    if (service) this._raiseService(service, now);
  }

  /** Raises `C_eff` when a raise is due. The new slots are freed slots: the waiters get them first. */
  private _raise(now: number): void {
    const raise = this._raiseBy(now);
    if (raise <= 0) return;
    this._ceff += raise;
    this._lastIncrease = now;
    this.stats.ceffRaises += raise;
    this._fill(now);
  }

  /** Hands free slots to waiters. */
  private _fill(now: number): void {
    while (this.active < this._ceff) {
      const waiter = this._dequeue();
      if (!waiter) break;
      this._settle(waiter, this._admit(waiter.request, now, waiter.holdMs, since(now, waiter.at)));
    }
  }

  /** The cold front door of one limit (`cap`, with `active` slots in use). */
  private _coldGate(buyer: string, cap: number, active: number, competes: (w: Waiter) => boolean): LaneColdGate | null {
    const waiting = this._coldQueue.filter(competes);
    const mine = waiting.filter((w) => w.request.buyer === buyer).length;
    const slotMs = this._mu / Math.max(1, cap);
    const coldStepMs = slotMs / Math.max(1 / (W + 1), 1 - this._wShare);
    const qMax = Math.max(4, cap);
    const pos = waiting.length + 1;
    const warmAhead = Math.min(this._warmQueue.filter(competes).length, Math.max(0, W * pos - this._consecutiveWarm));
    // After a cut, the slots in use over the limit free before any waiter gets one.
    const drainMs = Math.max(0, active - cap) * (this._mu / Math.max(1, active));
    const predicted = drainMs + Math.max(pos * coldStepMs, (pos + warmAhead) * slotMs);
    if (waiting.length >= qMax) return 'hard_full';
    if (predicted > (waiting.length === 0 ? COLD_HOLD_MS : COLD_ADMIT_MS)) return 'sojourn_full';
    const qEff = Math.min(qMax, Math.max(1, Math.floor(COLD_ADMIT_MS / coldStepMs)));
    return passesBuyerFairCap(mine, qEff - waiting.length) ? null : 'buyer_fair_cap';
  }

  /** The waiter a freed slot (or a raised limit) goes to, or null. Warm and cold alternate 1:1 while both wait. */
  private _dequeue(): Waiter | null {
    const hasRoom = (w: Waiter): boolean => this._serviceHasRoom(w.request.service);
    const hasWarm = this._warmQueue.some(hasRoom);
    const hasCold = this._coldQueue.some(hasRoom);
    if (!hasWarm && !hasCold) return null;
    const warm = hasWarm && (!hasCold || this._consecutiveWarm < W);
    if (warm) this.stats.warmQueueAdmitted += 1;
    else this.stats.coldQueueAdmitted += 1;
    if (!warm && hasWarm) this.stats.antiStarvation += 1;
    this._consecutiveWarm = warm ? this._consecutiveWarm + 1 : 0;
    const waiter = this._pick(warm ? this._warmQueue : this._coldQueue, hasRoom);
    this._noteEmpty();
    return waiter;
  }

  /**
   * Takes the next waiter from a queue, which is in turn order: the earliest turn once it is `TURN_MS` old, else the
   * buyer with the fewest slots in use, ties to the earliest turn. The buyer's other waiters go to the back.
   */
  private _pick(queue: Waiter[], hasRoom: (waiter: Waiter) => boolean): Waiter {
    const now = this._now();
    const ready = queue.filter(hasRoom);
    const slots = (w: Waiter): number => this._activeByBuyer.get(w.request.buyer) ?? 0;
    const next = since(now, ready[0]!.turnAt) >= TURN_MS ? ready[0]!
      : ready.reduce((best, w) => (slots(w) < slots(best) ? w : best));
    const { buyer } = next.request;
    const waiter = !next.request.warm || since(now, next.at) >= AGING_MS ? next
      : ready.reduce((best, w) => (w.request.buyer === buyer && w.request.matchedTokens > best.request.matchedTokens ? w : best), next);
    const rest = queue.filter((w) => w !== waiter && w.request.buyer === buyer);
    for (const w of rest) w.turnAt = now;
    queue.splice(0, queue.length, ...queue.filter((w) => w.request.buyer !== buyer), ...rest);
    return waiter;
  }

  private _noteEmpty(): void {
    if (!this._coldQueue.length) this._consecutiveWarm = 0;
  }

  private _admit(request: LaneRequest, now: number, holdMs: number, heldMs = 0): Extract<LaneAdmission, { admitted: true }> {
    const service = normalizeService(request.service);
    this._activeByBuyer.set(request.buyer, (this._activeByBuyer.get(request.buyer) ?? 0) + 1);
    if (service) this._activeByService.set(service, (this._activeByService.get(service) ?? 0) + 1);
    if (request.warm) this.stats.admittedWarm += 1;
    else this.stats.admittedCold += 1;
    const slot = this._nextSlot;
    this._nextSlot += 1;
    this._slots.set(slot, { buyer: request.buyer, service, at: now, warm: request.warm });
    return { admitted: true, warm: request.warm, heldMs, waitLeftMs: Math.max(0, holdMs - heldMs), slot };
  }

  private _refuse(warm: boolean, heldMs: number): LaneAdmission {
    if (warm) this.stats.refusedWarmFull += 1;
    else this.stats.refusedColdFull += 1;
    return { admitted: false, refusal: warm ? 'warm_full' : 'cold_full', heldMs };
  }

  private _drop(queue: Waiter[], now: number, service = ''): void {
    const dropped: Waiter[] = [];
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const waiter = queue[i]!;
      if (service && waiter.request.service !== service) continue;
      queue.splice(i, 1);
      dropped.push(waiter);
    }
    for (let i = dropped.length - 1; i >= 0; i -= 1) {
      const waiter = dropped[i]!;
      this.stats.queueDropped += 1;
      this._settle(waiter, this._refuse(waiter.request.warm, since(now, waiter.at)));
    }
  }

  private _enqueue(
    queue: Waiter[],
    request: LaneRequest,
    now: number,
    holdMs: number,
    signal?: AbortSignal,
  ): Promise<LaneAdmission> {
    return new Promise<LaneAdmission>((resolve) => {
      const waiter: Waiter = { request, at: now, holdMs, turnAt: now, resolve, timer: null, cleanup: null };
      /** Takes the waiter out of its queue; false when it is no longer there. */
      const leave = (): boolean => {
        const index = queue.indexOf(waiter);
        if (index !== -1) queue.splice(index, 1);
        this._noteEmpty();
        return index !== -1;
      };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        if (!leave()) return;
        if (request.warm) this.stats.warmQueueTimeouts += 1;
        else this.stats.coldQueueTimeouts += 1;
        this._settle(waiter, this._refuse(request.warm, since(this._now(), waiter.at)));
      }, holdMs);
      // A waiter never keeps the process alive; it is settled on every path.
      waiter.timer.unref?.();
      if (signal) {
        const onAbort = () => {
          if (!leave()) return;
          this._settle(waiter, { admitted: false, cancelled: true, heldMs: since(this._now(), waiter.at) });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      queue.push(waiter);
    });
  }

  private _settle(waiter: Waiter, admission: LaneAdmission): void {
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = null;
    waiter.cleanup?.();
    waiter.cleanup = null;
    waiter.resolve(admission);
  }
}

/** Next working limit after an upstream 429/503: 85% of slots in use (counting at least half of cap). */
function capAfterLimit(announced: number, cap: number, active: number): number {
  const inUse = Math.max(active, Math.ceil(cap / 2));
  return Math.max(Math.min(2, announced), Math.floor(0.85 * inUse));
}

/** Slots a reduced limit can climb back after `elapsedMs` without a cut or raise, at most doubling at once. */
function slotsToRaise(announced: number, cap: number, active: number, elapsedMs: number): number {
  if (active < cap - 1 || cap >= announced) return 0;
  const steps = Math.floor(elapsedMs / INCREASE_AFTER_MS);
  return steps >= 1 ? Math.min(announced - cap, steps, Math.max(1, cap)) : 0;
}

/** Whether a buyer already holding `mine` waiters can take another when `free` places remain. */
function passesBuyerFairCap(mine: number, free: number): boolean {
  return mine === 0 || (free >= 2 && mine < 2 * free);
}

function normalizeService(service: string | undefined): string {
  return service ? service.trim().toLowerCase() : '';
}
