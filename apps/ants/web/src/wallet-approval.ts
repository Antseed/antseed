/**
 * The wallet request this tab is approving. A wallet call may never settle (a lost prompt), so
 * cancelling releases the guard by request id, and a late answer for that id cannot release the
 * guard of a newer request.
 */
export class ApprovalGuard {
  private active: string | null = null;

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
}
