export type WalletResult = { id: string } & ({ hash: string } | { error: string });

export class WalletResultDelivery {
  private readonly results = new Map<string, WalletResult>();
  private readonly delivering = new Set<string>();
  private readonly cancelled = new Map<string, number>();

  constructor(private readonly send: (result: WalletResult) => Promise<unknown>, private readonly maxAgeMs = 30 * 60_000) {}

  enqueue(result: WalletResult): void {
    if (!this.results.has(result.id)) this.results.set(result.id, result);
  }

  /**
   * Results for cancelled requests are no longer the active request, so the poll never names them.
   * They are retried on every `deliverCancelled` call until acknowledged, refused (4xx), or `maxAgeMs` old.
   */
  markCancelled(id: string, now = Date.now()): void {
    if (!this.cancelled.has(id)) this.cancelled.set(id, now);
  }

  get hasCancelledResults(): boolean {
    for (const id of this.results.keys()) if (this.cancelled.has(id)) return true;
    return false;
  }

  async deliver(activeId: string | null): Promise<void> {
    if (!activeId || this.delivering.has(activeId)) return;
    const result = this.results.get(activeId);
    if (!result) return;
    this.delivering.add(activeId);
    try {
      await this.send(result);
      this.results.delete(activeId);
    } catch (error) {
      // The server refused it (for example, the request expired); retrying cannot help.
      if (this.cancelled.has(activeId) && isRefusal(error)) this.forget(activeId);
    } finally {
      this.delivering.delete(activeId);
    }
  }

  /**
   * A queued result whose request is no longer the server's active one (cancelled here or in another
   * tab, or expired) can only arrive late now: move it to the late-delivery retries.
   */
  retireInactive(activeId: string | null, now = Date.now()): void {
    for (const id of this.results.keys()) if (id !== activeId) this.markCancelled(id, now);
  }

  /** Retry every cancelled request's result until acknowledged, refused, or too old. */
  async deliverCancelled(now = Date.now()): Promise<void> {
    for (const [id, at] of this.cancelled) {
      if (now - at > this.maxAgeMs) { this.forget(id); continue; }
      await this.deliver(id);
    }
  }

  private forget(id: string): void {
    this.cancelled.delete(id);
    this.results.delete(id);
  }
}

function isRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500;
}
