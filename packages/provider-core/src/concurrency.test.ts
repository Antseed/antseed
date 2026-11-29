import { describe, expect, it } from 'vitest';
import { ConcurrencyLimiter } from './concurrency.js';

describe('ConcurrencyLimiter', () => {
  it('runs at most the maximum at once, in arrival order', async () => {
    const limiter = new ConcurrencyLimiter(2);
    let running = 0;
    let most = 0;
    const order: number[] = [];
    await Promise.all([0, 1, 2, 3, 4].map(n => limiter.run(async () => {
      running += 1; most = Math.max(most, running); order.push(n);
      await new Promise(resolve => setTimeout(resolve, 2));
      running -= 1;
    })));
    expect(most).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it('frees the slot when a task fails', async () => {
    const limiter = new ConcurrencyLimiter(1);
    await expect(limiter.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(limiter.run(async () => 'next')).resolves.toBe('next');
  });

  it('refuses a maximum below one', () => {
    expect(() => new ConcurrencyLimiter(0)).toThrow('integer >= 1');
  });
});
