export type CancelOutcome = { ok: true; released: boolean } | { ok: false; error: unknown };

/**
 * The wallet request this tab is approving. A wallet call may never settle (a lost prompt), so
 * cancelling releases the guard by request id, and a late answer for that id cannot release the
 * guard of a newer request. A cancel also holds back a prompt that has not opened yet until the
 * cancel's outcome is known.
 */
export class ApprovalGuard {
  /** The claimed request and its job (for watching it after a cancel), released together. */
  private claimed: { id: string; jobId?: string } | null = null;
  private readonly cancelled = new Set<string>();
  private readonly cancels = new Map<string, Promise<CancelOutcome>>();

  get current(): string | null {
    return this.claimed?.id ?? null;
  }

  get currentJob(): string | undefined {
    return this.claimed?.jobId;
  }

  /** Take the guard for `id`; false while another request is being approved. */
  claim(id: string, jobId?: string): boolean {
    if (this.claimed) return false;
    this.claimed = { id, jobId };
    return true;
  }

  /** Release the guard if `id` still holds it; true when it did. */
  release(id: string): boolean {
    if (this.claimed?.id !== id) return false;
    this.claimed = null;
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
   * so the server's state, not the cancel's outcome, decides; a cancel that lands while the server answers wins.
   */
  async readyToPrompt(id: string, isLive: () => Promise<boolean>): Promise<boolean> {
    await this.cancels.get(id);
    if (!this.holds(id)) return false;
    const live = await isLive();
    // A cancel can start and finish while the server's answer is on its way, so check again.
    return live && this.holds(id);
  }

  /** `id` is still claimed here and no cancel has started for it. */
  private holds(id: string): boolean {
    return this.claimed?.id === id && !this.cancelled.has(id);
  }
}
