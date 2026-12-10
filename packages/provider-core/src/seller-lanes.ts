import { createHash } from 'node:crypto';

/**
 * Seller-side priority lanes: how a relay shares its concurrency slots between warm requests (a buyer's
 * continuation of a prompt this seller's upstream already caches) and cold ones.
 *
 * - Warm: this buyer's earlier completed prompts on this seller cover at least 2048 tokens and at least half of this
 *   prompt (cumulative message-boundary hashes, scoped by buyer peer id, kept for 5 minutes).
 * - Effective limit (`C_eff`): starts at the announced limit. An upstream 429 or 503 cuts it to 85% of the slots in
 *   use, counting at least half of `C_eff` as in use (so a lone 429 on a quiet seller is not read as its ceiling),
 *   and to at least `min(2, announced)`. An arrival at `active >= C_eff - 1` raises it by one for every 15 s since
 *   the last cut or raise, up to the announced limit; the new slots go to the waiters first, then to the arrival.
 * - Every request is admitted at once while `active < C_eff`.
 * - At `C_eff` a warm request waits in the warm queue (at most `max(4, C_eff)` waiters, up to 5 s), else it is
 *   refused (`warm_full`).
 * - At `C_eff` a cold request passes a front door or is refused at once (`cold_full`). In order: the cold queue
 *   holds `max(4, C_eff)` (`hard_full`); its predicted wait is over 3 s with the queue empty, else over 2.4 s
 *   (`sojourn_full`); its buyer already waits there and the queue has too few free places left (`buyer_fair_cap`).
 *   Admitted, it waits up to 3 s.
 * - A freed slot: while both queues wait, warm and cold alternate 1:1; else whichever waits. The warm queue serves
 *   the buyer with the fewest warm-queue admissions since it last emptied, then the fewest slots in use, then the
 *   oldest waiter; within that buyer, the oldest waiter past 500 ms, else the longest matched prefix. The cold
 *   queue (`coldFairness: 'drr'`) serves the buyer with the fewest slots in use plus cold-queue admissions since it
 *   last emptied, ties to the oldest waiter, in arrival order within a buyer; `'fifo'` serves arrival order. A
 *   buyer new to a queue starts at the fewest admissions of the buyers already waiting there, so it shares the
 *   slots with them instead of taking every turn until it catches up.
 * - The predicted cold wait comes from `mu`, the mean slot holding time of successful (2xx) requests, and
 *   `wShare`, the warm share of released slots.
 *
 * A refusal is a 429 with `x-antseed-lane-refusal` and no `retry-after`: the slot is busy now, not for long.
 *
 * The warm check sees only what a request carries: a Responses request that continues with `previous_response_id`
 * sends only its new items and is cold, and `tools` are not part of a prompt's boundaries.
 */
export const LANE_REFUSAL_HEADER = 'x-antseed-lane-refusal';
/** The error code of a lane refusal. */
export const SELLER_BUSY_CODE = 'seller_busy';

const WARM_MIN_TOKENS = 2048;
const WARM_SHARE = 0.5;
const INDEX_MAX = 50_000;
/**
 * Boundaries indexed per completed prompt: its first one past 2048 tokens and its last ones. A later turn extends
 * the whole prompt, so it matches near the end; one long conversation (or one huge request) cannot fill the index.
 */
const MAX_BOUNDARIES_PER_PROMPT = 16;
const DEFAULT_TTL_MS = 5 * 60_000;
const INCREASE_AFTER_MS = 15_000;
const WARM_HOLD_MS = 5000;
const COLD_HOLD_MS = 3000;
const COLD_ADMIT_MS = 2400;
const AGING_MS = 500;
/** Warm waiters served in a row before a cold waiter's turn. */
const W = 1;
const MU_INIT_MS = 2000;
const MU_MIN_MS = 400;
const MU_MAX_MS = 10_000;
/** A second upstream 429 or 503 this soon after the first also drops the warm queue. */
const UPSTREAM_BURST_WINDOW_MS = 3000;

export type LaneRefusal = 'warm_full' | 'cold_full';
export type LaneColdGate = 'hard_full' | 'sojourn_full' | 'buyer_fair_cap';
export type LaneColdFairness = 'drr' | 'fifo';

export interface SellerLaneOptions {
  /** How the cold queue picks its next waiter. Default 'drr' (fair across buyers). */
  coldFairness?: LaneColdFairness;
  now?: () => number;
  /** How long a completed prompt keeps a buyer's later prompts warm. Default 5 minutes. */
  ttlMs?: number;
}

export interface LaneRequest {
  buyer: string;
  warm: boolean;
  matchedTokens: number;
}

export type LaneAdmission =
  | { admitted: true; warm: boolean; heldMs: number; slot: number }
  | { admitted: false; refusal: LaneRefusal; heldMs: number };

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
 * A chat prompt's boundaries: the model, then each message (Anthropic `system` first, then `messages`, or the
 * Responses API `input`), hashed cumulatively, so a prompt that extends another shares all of its boundaries.
 * Null when the body is not a chat request.
 */
export function promptBoundaries(body: unknown): PromptBoundaries | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const items: unknown[] = [];
  if (record.system !== undefined) items.push({ system: record.system });
  if (Array.isArray(record.messages)) items.push(...record.messages);
  else if (Array.isArray(record.input)) items.push(...record.input);
  else if (typeof record.input === 'string') items.push(record.input);
  if (items.length === 0) return null;
  const model = typeof record.model === 'string' ? record.model : typeof record.service === 'string' ? record.service : '';
  const hashes: string[] = [];
  const tokens: number[] = [];
  let previous = createHash('sha256').update(`model:${model}`).digest('hex');
  let total = 0;
  for (const item of items) {
    const text = messageText(item);
    total += tokensOf(text);
    previous = createHash('sha256').update(previous).update('\n').update(text).digest('hex');
    hashes.push(previous);
    tokens.push(total);
  }
  return { hashes, tokens, promptTokens: total };
}

const LANES_OFF = new Set(['off', '0', 'false']);
const LANES_ON = new Set(['', 'on', '1', 'true', 'drr']);
let warnedLaneSetting = false;

/**
 * The lanes a relay runs, from `ANTSEED_SELLER_LANES`: unset, `on`, `1`, `true` or `drr` runs them with a fair cold
 * queue, `fifo` with a first-come cold queue, and `off`, `0` or `false` gives null (the plain concurrency limit).
 * Any other value runs the default lanes and warns once.
 */
export function sellerLaneOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): SellerLaneOptions | null {
  const raw = (env.ANTSEED_SELLER_LANES ?? '').trim().toLowerCase();
  if (LANES_OFF.has(raw)) return null;
  if (raw === 'fifo') return { coldFairness: 'fifo' };
  if (!LANES_ON.has(raw) && !warnedLaneSetting) {
    warnedLaneSetting = true;
    console.warn(`[seller-lanes] ANTSEED_SELLER_LANES=${JSON.stringify(raw)} is not one of off, on or fifo; running the default lanes`);
  }
  return { coldFairness: 'drr' };
}

interface Waiter {
  request: LaneRequest;
  at: number;
  resolve: (admission: LaneAdmission) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Slot {
  buyer: string;
  at: number;
  warm: boolean;
}

export class SellerLanes {
  readonly announced: number;
  private readonly _coldFairness: LaneColdFairness;
  private readonly _now: () => number;
  private readonly _ttlMs: number;
  /** `${buyer}|${boundary hash}` -> when a completed prompt last had that boundary (insertion order is LRU order). */
  private readonly _index = new Map<string, number>();
  private _ceff: number;
  private _lastCut = -Infinity;
  private _lastIncrease = -Infinity;
  private _lastUpstreamLimitAt = -Infinity;
  private readonly _slots = new Map<number, Slot>();
  private _nextSlot = 1;
  private readonly _activeByBuyer = new Map<string, number>();
  private _mu = MU_INIT_MS;
  private _wShare = 0.5;
  private readonly _warmQueue: Waiter[] = [];
  private readonly _coldQueue: Waiter[] = [];
  /** Buyer -> warm-queue admissions since the warm queue last emptied. */
  private readonly _warmServed = new Map<string, number>();
  /** Buyer -> cold-queue admissions since the cold queue last emptied. */
  private readonly _coldServed = new Map<string, number>();
  private _consecutiveWarm = 0;
  /**
   * Counters for the seller's log. `hard_full`, `sojourn_full` and `buyer_fair_cap` count the cold front door's
   * refusals by the check that failed; `refusedColdFull` counts every cold refusal (those plus cold-queue timeouts
   * and drops). `coldGates`, `qEffSum` and `wShareSum` give the mean cold queue depth and `wShare` at the front door.
   */
  readonly stats = {
    warmArrivals: 0, coldArrivals: 0, admittedWarm: 0, admittedCold: 0,
    warmQueued: 0, warmQueueAdmitted: 0, warmQueueTimeouts: 0, coldQueued: 0, coldQueueAdmitted: 0, coldQueueTimeouts: 0,
    antiStarvation: 0, refusedWarmFull: 0, refusedColdFull: 0, queueDropped: 0,
    hard_full: 0, sojourn_full: 0, buyer_fair_cap: 0, coldGates: 0, qEffSum: 0, wShareSum: 0,
    ceffMin: 0, ceffDrops: 0, ceffRaises: 0,
  };

  constructor(announced: number, options: SellerLaneOptions = {}) {
    this.announced = Number.isFinite(announced) ? Math.max(1, Math.floor(announced)) : 1;
    this._coldFairness = options.coldFairness ?? 'drr';
    this._now = options.now ?? Date.now;
    this._ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this._ceff = this.announced;
    this.stats.ceffMin = this._ceff;
  }

  get active(): number { return this._slots.size; }
  get queued(): number { return this._warmQueue.length + this._coldQueue.length; }
  /** The effective limit (`C_eff`). */
  get cap(): number { return this._ceff; }
  /** The mean slot holding time of successful requests, ms. */
  get mu(): number { return this._mu; }
  /** The warm share of released slots. */
  get wShare(): number { return this._wShare; }
  get coldFairness(): LaneColdFairness { return this._coldFairness; }

  describe(): string {
    return `coldFairness=${this._coldFairness} cap=${this._ceff}/${this.announced} muMs=${Math.round(this._mu)} wShare=${this._wShare.toFixed(2)} active=${this.active} warmQueue=${this._warmQueue.length} coldQueue=${this._coldQueue.length}`;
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
      if (now - at >= this._ttlMs) { this._index.delete(key); continue; }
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
    const tail = Math.max(first + 1, prompt.hashes.length - (MAX_BOUNDARIES_PER_PROMPT - 1));
    for (const i of [first, ...Array.from({ length: prompt.hashes.length - tail }, (_, k) => tail + k)]) {
      const key = `${buyer}|${prompt.hashes[i]}`;
      this._index.delete(key);
      this._index.set(key, now);
    }
    while (this._index.size > INDEX_MAX) {
      const oldest = this._index.keys().next().value;
      if (oldest === undefined) break;
      this._index.delete(oldest);
    }
  }

  /** Admit, hold in a queue, or refuse. An admitted request must be `release`d with its admission. */
  acquire(request: LaneRequest): LaneAdmission | Promise<LaneAdmission> {
    const now = this._now();
    const raise = this._raiseBy(now);
    if (raise > 0) {
      this._ceff += raise;
      this._lastIncrease = now;
      this.stats.ceffRaises += raise;
      // The new slots are freed slots: the waiters first, then this arrival.
      while (this.active < this._ceff) {
        const waiter = this._dequeue();
        if (!waiter) break;
        this._settle(waiter, this._admit(waiter.request, now, now - waiter.at));
      }
    }
    if (request.warm) this.stats.warmArrivals += 1;
    else this.stats.coldArrivals += 1;
    if (this.active < this._ceff) return this._admit(request, now);
    if (request.warm) {
      if (this._warmQueue.length < Math.max(4, this._ceff)) {
        this.stats.warmQueued += 1;
        return this._enqueue(this._warmQueue, request, now, WARM_HOLD_MS);
      }
      return this._refuse(true, 0);
    }
    const { refusal, qEff } = this._evaluateColdGate(request.buyer);
    this.stats.coldGates += 1;
    this.stats.qEffSum += qEff;
    this.stats.wShareSum += this._wShare;
    if (refusal) {
      this.stats[refusal] += 1;
      return this._refuse(false, 0);
    }
    this.stats.coldQueued += 1;
    return this._enqueue(this._coldQueue, request, now, COLD_HOLD_MS);
  }

  /**
   * Whether a cold request from `buyer` would be refused at once right now. Read-only: it changes no state and no
   * counter, so a seller can ask before it negotiates payment.
   */
  wouldRefuseCold(buyer: string): boolean {
    if (this.active < this._ceff || this._raiseBy(this._now()) > 0) return false;
    return this._evaluateColdGate(buyer).refusal !== null;
  }

  /**
   * A slot frees. `statusCode` is the final HTTP status sent to the buyer (undefined when the request failed
   * without one); only a 2xx updates `mu`, so fast errors never make the seller look faster than it is. Releasing
   * the same admission twice frees one slot.
   */
  release(admission: LaneAdmission | undefined, statusCode?: number): void {
    if (!admission?.admitted) return;
    const held = this._slots.get(admission.slot);
    if (!held) return;
    this._slots.delete(admission.slot);
    const now = this._now();
    if (statusCode !== undefined && statusCode >= 200 && statusCode < 300) {
      this._mu = Math.min(MU_MAX_MS, Math.max(MU_MIN_MS, 0.8 * this._mu + 0.2 * (now - held.at)));
    }
    this._wShare = 0.9 * this._wShare + 0.1 * (held.warm ? 1 : 0);
    const left = (this._activeByBuyer.get(held.buyer) ?? 1) - 1;
    if (left > 0) this._activeByBuyer.set(held.buyer, left);
    else this._activeByBuyer.delete(held.buyer);
    if (this.active >= this._ceff) return;
    const waiter = this._dequeue();
    if (waiter) this._settle(waiter, this._admit(waiter.request, now, now - waiter.at));
  }

  /**
   * The final upstream's status. A 429 or 503 cuts the effective limit and drops the cold queue, whose waiters
   * would most likely meet the same answer. A second one within 3 s drops the warm queue too.
   */
  upstreamStatus(status: number): void {
    if (status !== 429 && status !== 503) return;
    const now = this._now();
    const repeat = now - this._lastUpstreamLimitAt <= UPSTREAM_BURST_WINDOW_MS;
    this._lastCut = now;
    this._lastUpstreamLimitAt = now;
    // At low occupancy a 429 says little about how many requests the upstream takes at once: count at least half
    // of the limit as in use. Near the limit (the usual case) this is 85% of the slots in use.
    const inUse = Math.max(this.active, Math.ceil(this._ceff / 2));
    const next = Math.max(Math.min(2, this.announced), Math.floor(0.85 * inUse));
    if (next < this._ceff) {
      this._ceff = next;
      this.stats.ceffDrops += 1;
      this.stats.ceffMin = Math.min(this.stats.ceffMin, this._ceff);
    }
    this._drop(this._coldQueue, now);
    if (repeat) this._drop(this._warmQueue, now);
    this._noteEmpty();
  }

  /** Refuses every waiter and clears its timer. */
  close(): void {
    const now = this._now();
    this._drop(this._warmQueue, now);
    this._drop(this._coldQueue, now);
    this._noteEmpty();
  }

  /**
   * How many slots an arrival raises `C_eff` by: one for every 15 s since the last cut or raise, up to the announced
   * limit, and only while at most one slot is free (the limit binds). A quiet hour restores the whole limit at once.
   */
  private _raiseBy(now: number): number {
    if (this.active < this._ceff - 1 || this._ceff >= this.announced) return 0;
    const steps = Math.floor((now - Math.max(this._lastCut, this._lastIncrease)) / INCREASE_AFTER_MS);
    return steps >= 1 ? Math.min(this.announced - this._ceff, steps) : 0;
  }

  /** The cold front door: the check that refuses a cold request from `buyer` (null admits it to the queue). */
  private _evaluateColdGate(buyer: string): { refusal: LaneColdGate | null; qEff: number } {
    const slotMs = this._mu / Math.max(1, this._ceff);
    const coldShare = Math.max(1 / (W + 1), 1 - this._wShare);
    const coldStepMs = slotMs / coldShare;
    const qMax = Math.max(4, this._ceff);
    const pos = this._coldQueue.length + 1;
    const warmAhead = Math.min(this._warmQueue.length, Math.max(0, W * pos - this._consecutiveWarm));
    const predicted = Math.max(pos * coldStepMs, (pos + warmAhead) * slotMs);
    const qEff = Math.min(qMax, Math.max(1, Math.floor(COLD_ADMIT_MS / coldStepMs)));
    if (this._coldQueue.length >= qMax) return { refusal: 'hard_full', qEff };
    if (predicted > (this._coldQueue.length === 0 ? COLD_HOLD_MS : COLD_ADMIT_MS)) return { refusal: 'sojourn_full', qEff };
    let mine = 0;
    for (const waiter of this._coldQueue) if (waiter.request.buyer === buyer) mine += 1;
    const free = qEff - this._coldQueue.length;
    if (mine > 0 && !(free >= 2 && mine < 2 * free)) return { refusal: 'buyer_fair_cap', qEff };
    return { refusal: null, qEff };
  }

  /** The waiter a freed slot (or a raised limit) goes to, or null. Warm and cold alternate 1:1 while both wait. */
  private _dequeue(): Waiter | null {
    let waiter: Waiter | null = null;
    if (this._warmQueue.length && (!this._coldQueue.length || this._consecutiveWarm < W)) {
      waiter = this._pickWarm();
      this.stats.warmQueueAdmitted += 1;
      this._consecutiveWarm += 1;
    } else if (this._coldQueue.length) {
      if (this._warmQueue.length) this.stats.antiStarvation += 1;
      waiter = this._coldFairness === 'drr' ? this._pickColdFair() : this._coldQueue.shift()!;
      this.stats.coldQueueAdmitted += 1;
      this._consecutiveWarm = 0;
    }
    this._noteEmpty();
    return waiter;
  }

  /** Fewest warm-queue admissions since it last emptied, then fewest slots in use, then oldest waiter. */
  private _pickWarm(): Waiter {
    const buyers = [...new Set(this._warmQueue.map((waiter) => waiter.request.buyer))];
    const servedOf = servedFrom(this._warmServed, buyers);
    // The queue is in arrival order, so a buyer's first waiter is its oldest.
    const oldestOf = (buyer: string) => this._warmQueue.find((waiter) => waiter.request.buyer === buyer)!.at;
    buyers.sort((a, b) => servedOf(a) - servedOf(b)
      || (this._activeByBuyer.get(a) ?? 0) - (this._activeByBuyer.get(b) ?? 0)
      || oldestOf(a) - oldestOf(b));
    const buyer = buyers[0]!;
    const mine = this._warmQueue.filter((waiter) => waiter.request.buyer === buyer);
    const now = this._now();
    const pick = mine.find((waiter) => now - waiter.at >= AGING_MS)
      ?? [...mine].sort((a, b) => b.request.matchedTokens - a.request.matchedTokens || a.at - b.at)[0]!;
    this._warmQueue.splice(this._warmQueue.indexOf(pick), 1);
    this._warmServed.set(buyer, servedOf(buyer) + 1);
    return pick;
  }

  /** Fewest slots in use plus cold-queue admissions, ties to the oldest waiter; arrival order within a buyer. */
  private _pickColdFair(): Waiter {
    const servedOf = servedFrom(this._coldServed, this._coldQueue.map((waiter) => waiter.request.buyer));
    let best = 0;
    let bestScore = Infinity;
    const seen = new Set<string>();
    for (let i = 0; i < this._coldQueue.length; i += 1) {
      const buyer = this._coldQueue[i]!.request.buyer;
      if (seen.has(buyer)) continue;
      seen.add(buyer);
      const score = (this._activeByBuyer.get(buyer) ?? 0) + servedOf(buyer);
      if (score < bestScore) { best = i; bestScore = score; }
    }
    const [waiter] = this._coldQueue.splice(best, 1);
    this._coldServed.set(waiter!.request.buyer, servedOf(waiter!.request.buyer) + 1);
    return waiter!;
  }

  private _noteEmpty(): void {
    if (!this._warmQueue.length) this._warmServed.clear();
    if (!this._coldQueue.length) {
      this._consecutiveWarm = 0;
      this._coldServed.clear();
    }
  }

  private _admit(request: LaneRequest, now: number, heldMs = 0): LaneAdmission {
    this._activeByBuyer.set(request.buyer, (this._activeByBuyer.get(request.buyer) ?? 0) + 1);
    if (request.warm) this.stats.admittedWarm += 1;
    else this.stats.admittedCold += 1;
    const slot = this._nextSlot;
    this._nextSlot += 1;
    this._slots.set(slot, { buyer: request.buyer, at: now, warm: request.warm });
    return { admitted: true, warm: request.warm, heldMs, slot };
  }

  private _refuse(warm: boolean, heldMs: number): LaneAdmission {
    if (warm) this.stats.refusedWarmFull += 1;
    else this.stats.refusedColdFull += 1;
    return { admitted: false, refusal: warm ? 'warm_full' : 'cold_full', heldMs };
  }

  private _drop(queue: Waiter[], now: number): void {
    for (const waiter of queue.splice(0)) {
      this.stats.queueDropped += 1;
      this._settle(waiter, this._refuse(waiter.request.warm, now - waiter.at));
    }
  }

  private _enqueue(queue: Waiter[], request: LaneRequest, now: number, holdMs: number): Promise<LaneAdmission> {
    return new Promise<LaneAdmission>((resolve) => {
      const waiter: Waiter = { request, at: now, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        const index = queue.indexOf(waiter);
        if (index === -1) return;
        queue.splice(index, 1);
        if (request.warm) this.stats.warmQueueTimeouts += 1;
        else this.stats.coldQueueTimeouts += 1;
        this._noteEmpty();
        this._settle(waiter, this._refuse(request.warm, this._now() - waiter.at));
      }, holdMs);
      // A waiter never keeps the process alive; it is settled on every path.
      waiter.timer.unref?.();
      queue.push(waiter);
    });
  }

  private _settle(waiter: Waiter, admission: LaneAdmission): void {
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = null;
    waiter.resolve(admission);
  }
}

/**
 * A queue's admission count per buyer. A buyer with none yet starts at the fewest of the waiting buyers that have
 * one (0 when none has), so a newcomer to a long-busy queue does not take every turn until it catches up.
 */
function servedFrom(served: Map<string, number>, waiting: Iterable<string>): (buyer: string) => number {
  let floor = Infinity;
  for (const buyer of waiting) {
    const count = served.get(buyer);
    if (count !== undefined && count < floor) floor = count;
  }
  const start = floor === Infinity ? 0 : floor;
  return (buyer) => served.get(buyer) ?? start;
}
