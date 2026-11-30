export type CancelOutcome = { ok: true; released: boolean } | { ok: false; error: unknown };

/**
 * The wallet request this tab is approving. A wallet call may never settle (a lost prompt), so
 * cancelling releases the guard by request id, and a late answer for that id cannot release the
 * guard of a newer request. A cancel also holds back a prompt that has not opened yet until the
 * cancel's outcome is known.
 */
export class ApprovalGuard {
  private active: string | null = null;
  /** The job of the claimed request, for watching it after a cancel. */
  private activeJob: string | undefined;
  private readonly cancelled = new Set<string>();
  private readonly cancels = new Map<string, Promise<CancelOutcome>>();

  get current(): string | null {
    return this.active;
  }

  /** Take the guard for `id`; false while another request is being approved. */
  claim(id: string, jobId?: string): boolean {
    if (this.active) return false;
    this.active = id;
    this.activeJob = jobId;
    return true;
  }

  get currentJob(): string | undefined {
    return this.active ? this.activeJob : undefined;
  }

  /** Release the guard if `id` still holds it; true when it did. */
  release(id: string): boolean {
    if (this.active !== id) return false;
    this.active = null;
    return true;
  }

  /** `id` is gone without this tab's cancel (another tab cancelled it, or it expired): never prompt for it. */
  markCancelled(id: string): void {
    this.cancelled.add(id);
  }

  wasCancelled(id: string): boolean {
    return this.cancelled.has(id);
  }

  /**
   * Cancel `id` through `send`. It is marked cancelled first, so a racing `begin` waits for the
   * outcome instead of opening the wallet; a refused cancel unmarks it so that approval can go on.
   */
  cancel(id: string, send: () => Promise<unknown>): Promise<CancelOutcome> {
    this.cancelled.add(id);
    const outcome = send().then(
      (): CancelOutcome => ({ ok: true, released: this.release(id) }),
      (error: unknown): CancelOutcome => { this.cancelled.delete(id); return { ok: false, error }; },
    ).finally(() => { if (this.cancels.get(id) === outcome) this.cancels.delete(id); });
    this.cancels.set(id, outcome);
    return outcome;
  }

  /**
   * After `begin` returns: wait for a cancel in flight, then open the wallet only if `id` is still held
   * here and the server still has it open. A cancel whose answer was lost looks failed to this tab,
   * so the server's state, not the cancel's outcome, decides.
   */
  async readyToPrompt(id: string, isLive: () => Promise<boolean>): Promise<boolean> {
    await this.cancels.get(id);
    if (this.active !== id || this.cancelled.has(id)) return false;
    return isLive();
  }
}
