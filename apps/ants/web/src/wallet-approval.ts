/**
 * The wallet request this tab is approving. A wallet call may never settle (a lost prompt), so
 * cancelling releases the guard by request id, and a late answer for that id cannot release the
 * guard of a newer request. A cancel also stops a prompt that has not opened yet.
 */
export class ApprovalGuard {
  private active: string | null = null;
  private readonly cancelled = new Set<string>();

  get current(): string | null {
    return this.active;
  }

  /** Take the guard for `id`; false while another request is being approved. */
  claim(id: string): boolean {
    if (this.active) return false;
    this.active = id;
    return true;
  }

  /** Release the guard if `id` still holds it; true when it did. */
  release(id: string): boolean {
    if (this.active !== id) return false;
    this.active = null;
    return true;
  }

  /** Mark `id` cancelled before the cancel request is sent, so a racing `begin` cannot open the wallet. */
  cancelling(id: string): void {
    this.cancelled.add(id);
  }

  /** The server refused the cancel: the request is still live. */
  cancelFailed(id: string): void {
    this.cancelled.delete(id);
  }

  wasCancelled(id: string): boolean {
    return this.cancelled.has(id);
  }

  /** After `begin` returns: open the wallet only if this request still holds the guard and no cancel started. */
  mayPrompt(id: string): boolean {
    return this.active === id && !this.cancelled.has(id);
  }
}
