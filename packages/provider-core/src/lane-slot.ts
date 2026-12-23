import type { ProviderSlot, SerializedHttpRequest } from '@antseed/node';
import type { LaneAdmission, PromptBoundaries, SellerLanes } from './seller-lanes.js';

/** Private to this module and enumerable on the request: a spread copy keeps it, and no codec, log or JSON has it. */
const SLOT = Symbol('antseed.lane-slot');
type MarkedRequest = SerializedHttpRequest & { [SLOT]?: LaneSlot };

/**
 * How long a slot stays held with no upstream call on it, such as during an agent's tool call. After that others may
 * have it, so a tool that never returns cannot hold it. The request's next call takes a slot back at once, over the
 * limit if need be: its buyer may already have the first part of the answer.
 */
export const SLOT_IDLE_MS = 30_000;

/** What the lanes know of the request a slot was given to. */
export interface LaneSlotRequest {
  buyer: string;
  service: string;
  /** Its prompt as it arrived, or null when it has none to remember. */
  prompt: PromptBoundaries | null;
  /** The warm-index key of that prompt at the upstream with this index. */
  warmKey: (upstream: number) => string;
}

/** A slot of the lanes, from its grant to its one release. Every upstream call of one request runs on it. */
export class LaneSlot implements ProviderSlot {
  readonly waitLeftMs: number;
  /** Whether the lanes count it as in use: not after `SLOT_IDLE_MS` without a call, until the next one. */
  private _held = true;
  private _released = false;
  /** Whether every upstream call so far ended in a complete 2xx answer; null before the first one. */
  private _succeeded: boolean | null = null;
  /** The upstream of the first complete answer: the one to the buyer's own prompt. */
  private _answeredBy: number | null = null;
  private _idle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly _lanes: SellerLanes,
    private _admission: Extract<LaneAdmission, { admitted: true }>,
    private readonly _request: LaneSlotRequest,
  ) {
    this.waitLeftMs = _admission.waitLeftMs;
    this._startIdle();
  }

  /** The slot `request` runs on, or null: none, one already released, or one given to another buyer or service. */
  static of(request: SerializedHttpRequest, lanes: SellerLanes, buyer: string, service: string): LaneSlot | null {
    const slot = (request as MarkedRequest)[SLOT];
    return slot && !slot._released && slot._lanes === lanes && slot._request.buyer === buyer && slot._request.service === service ? slot : null;
  }

  bind(request: SerializedHttpRequest): void {
    (request as MarkedRequest)[SLOT] = this;
  }

  /** An upstream call starts on the slot. */
  begin(): void {
    this._stopIdle();
    if (!this._held) {
      this._held = true;
      this._admission = this._lanes.resume({ ...this._request, warm: this._admission.warm, matchedTokens: 0 });
    }
    // The first answer was a good one: the agent goes on from it.
    this._remember();
    this._succeeded ??= true;
  }

  /** The upstream call ended. `upstream` answered it with a complete 2xx answer, or is null when none did. */
  end(upstream: number | null): void {
    if (upstream === null) this._succeeded = false;
    this._answeredBy ??= upstream;
    if (!this._released) this._startIdle();
  }

  release(failed = false): void {
    if (this._released) return;
    this._released = true;
    this._stopIdle();
    if (failed) this._succeeded = false;
    else this._remember();
    this._giveBack();
  }

  /** That upstream now caches the buyer's prompt. Recording it again only renews it. */
  private _remember(): void {
    if (this._answeredBy !== null) this._lanes.recordCompleted(this._request.warmKey(this._answeredBy), this._request.prompt);
  }

  private _giveBack(): void {
    if (!this._held) return;
    this._held = false;
    this._lanes.release(this._admission, this._succeeded ? 200 : undefined, this._succeeded !== null);
  }

  private _startIdle(): void {
    this._stopIdle();
    this._idle = setTimeout(() => {
      if (this._succeeded) this._succeeded = false;
      this._giveBack();
    }, SLOT_IDLE_MS);
    this._idle.unref?.();
  }

  private _stopIdle(): void {
    if (this._idle) clearTimeout(this._idle);
    this._idle = null;
  }
}
