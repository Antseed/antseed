import { debugWarn } from './debug.js';

/** Failed deletes kept to be tried again. */
const MAX_WAITING = 1_000;
/** The most of them tried in one go, and when all are tried again, for as long as none goes through. */
const AT_ONCE = 50;
const RETRIES_MS = [250, 1_000, 4_000, 15_000, 60_000];

/** Deletes stored receipts, and tries those deletes again that fail, such as while the store is locked. */
export class ReceiptDrops {
  private readonly _delete: (requestId: string) => void;
  /** requestIds whose receipt is still to be dropped, the one tried last at the end. */
  private readonly _waiting = new Set<string>();
  private _timer: ReturnType<typeof setTimeout> | null = null;
  /** The next of RETRIES_MS. */
  private _retry = 0;

  constructor(deleteReceipt: (requestId: string) => void) {
    this._delete = deleteReceipt;
  }

  /** Drop this receipt, and the oldest of those that are left. */
  drop(requestId: string): void {
    for (const id of new Set([requestId, ...this._oldest(AT_ONCE - 1)])) this._try(id);
    this._retry = 0;
    this._tryLater();
  }

  /** Another receipt took the place of this one: there is nothing to drop any more. */
  forget(requestId: string): void {
    this._waiting.delete(requestId);
  }

  /** The next deletes to try, at most `count`. */
  private _oldest(count: number): string[] {
    const requestIds: string[] = [];
    for (const requestId of this._waiting) {
      if (requestIds.length >= count) break;
      requestIds.push(requestId);
    }
    return requestIds;
  }

  /** Try this delete, and return whether it went through. One that fails goes behind the others that are left. */
  private _try(requestId: string): boolean {
    this._waiting.delete(requestId);
    try {
      this._delete(requestId);
      return true;
    } catch (err) {
      debugWarn(`[BuyerRequest] Failed to drop the earlier ResponseAuth of ${requestId.slice(0, 8)}: ${err instanceof Error ? err.message : err}`);
      if (this._waiting.size < MAX_WAITING) this._waiting.add(requestId);
      return false;
    }
  }

  /** Try all deletes that are left again later. It ends once none went through for all of RETRIES_MS. */
  private _tryLater(): void {
    const delayMs = RETRIES_MS[this._retry];
    if (this._timer || this._waiting.size === 0 || delayMs === undefined) return;
    this._retry += 1;
    this._tryAfter(delayMs);
  }

  /**
   * After `delayMs`, try the `count` oldest deletes, by default all there are then: some at a time, so that other work goes
   * on in between. One that fails goes behind them, for the next round.
   */
  private _tryAfter(delayMs: number, count?: number): void {
    this._timer = setTimeout(() => {
      this._timer = null;
      const due = count ?? this._waiting.size;
      const requestIds = this._oldest(Math.min(due, AT_ONCE));
      for (const id of requestIds) if (this._try(id)) this._retry = 0;
      const left = due - requestIds.length;
      if (left > 0 && requestIds.length > 0) this._tryAfter(0, left);
      else this._tryLater();
    }, delayMs);
    // It keeps no process running.
    (this._timer as { unref?: () => void }).unref?.();
  }
}
