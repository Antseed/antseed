/**
 * Runs at most `maximum` tasks at once, the rest in arrival order. A finished task hands its slot straight to the
 * next waiting one, so a task arriving meanwhile cannot take it and push the count past the maximum.
 */
export class ConcurrencyLimiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly maximum: number) {
    if (!Number.isInteger(maximum) || maximum < 1) throw new Error('concurrency maximum must be an integer >= 1');
  }

  async run<T>(execute: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await execute();
    } finally {
      const waiter = this.waiters.shift();
      if (waiter) waiter();
      else this.active -= 1;
    }
  }

  private async acquire(): Promise<void> {
    if (this.active >= this.maximum) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      return;
    }
    this.active += 1;
  }
}
