import type { ProviderSlot, SerializedHttpRequest } from '@antseed/node';
import type { LaneAdmission, PromptBoundaries, SellerLanes } from './seller-lanes.js';

/** Private to this module and enumerable on the request: a spread copy keeps it, and no codec, log or JSON has it. */
const SLOT = Symbol('antseed.lane-slot');
type MarkedRequest = SerializedHttpRequest & { [SLOT]?: LaneSlot };

/**
 * How long a slot stays held with no upstream call on it, such as during an agent's tool call. A tool that takes
 * longer loses the slot, so one that never returns cannot hold it; its next call queues for a slot of its own.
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
  private _live = true;
  /** Whether every upstream call so far ended in a complete 2xx answer; null before the first one. */
  private _succeeded: boolean | null = null;
  private _remembered = false;
  private _idle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly _lanes: SellerLanes,
    private readonly _admission: Extract<LaneAdmission, { admitted: true }>,
    private readonly _request: LaneSlotRequest,
  ) {
    this.waitLeftMs = _admission.waitLeftMs;
    this._startIdle();
  }

  /** The slot `request` runs on, or null: none, one already released, or one given to another buyer or service. */
  static of(request: SerializedHttpRequest, lanes: SellerLanes, buyer: string, service: string): LaneSlot | null {
    const slot = (request as MarkedRequest)[SLOT];
    return slot?._live && slot._lanes === lanes && slot._request.buyer === buyer && slot._request.service === service ? slot : null;
  }

  bind(request: SerializedHttpRequest): void {
    (request as MarkedRequest)[SLOT] = this;
  }

  /** An upstream call starts on the slot. */
  begin(): void {
    this._stopIdle();
    this._succeeded ??= true;
  }

  /** The upstream call ended. `upstream` answered it with a complete 2xx answer, or is null when none did. */
  end(upstream: number | null): void {
    if (upstream === null) {
      this._succeeded = false;
    } else if (!this._remembered) {
      // The first answer is the one to the buyer's own prompt, which that upstream now caches.
      this._remembered = true;
      this._lanes.recordCompleted(this._request.warmKey(upstream), this._request.prompt);
    }
    if (this._live) this._startIdle();
  }

  release(): void {
    if (!this._live) return;
    this._live = false;
    this._stopIdle();
    this._lanes.release(this._admission, this._succeeded ? 200 : undefined, this._succeeded !== null);
  }

  private _startIdle(): void {
    this._stopIdle();
    this._idle = setTimeout(() => {
      if (this._succeeded) this._succeeded = false;
      this.release();
    }, SLOT_IDLE_MS);
    this._idle.unref?.();
  }

  private _stopIdle(): void {
    if (this._idle) clearTimeout(this._idle);
    this._idle = null;
  }
}
