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
    return [...this.cancelled.keys()].some(id => this.results.has(id));
  }

  /** Send the queued result for `activeId`; returns it once acknowledged. */
  async deliver(activeId: string | null): Promise<WalletResult | null> {
    if (!activeId || this.delivering.has(activeId)) return null;
    const result = this.results.get(activeId);
    if (!result) return null;
    this.delivering.add(activeId);
    try {
      await this.send(result);
      this.results.delete(activeId);
      return result;
    } catch (error) {
      // The server refused it (for example, the request expired); retrying cannot help.
      if (this.cancelled.has(activeId) && isRefusal(error)) this.forget(activeId);
      return null;
    } finally {
      this.delivering.delete(activeId);
    }
  }

  /** Retry every cancelled request's result; returns the results acknowledged by this call. */
  async deliverCancelled(now = Date.now()): Promise<WalletResult[]> {
    const delivered: WalletResult[] = [];
    for (const [id, at] of this.cancelled) {
      if (now - at > this.maxAgeMs) { this.forget(id); continue; }
      const result = await this.deliver(id);
      if (result) delivered.push(result);
    }
    return delivered;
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
