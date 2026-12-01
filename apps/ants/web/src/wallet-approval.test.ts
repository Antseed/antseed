import { describe, expect, it } from 'vitest';
import { ApprovalGuard } from './wallet-approval';

describe('wallet approval guard', () => {
  it('lets a cancelled wallet call that never settles stop blocking the next request', async () => {
    const guard = new ApprovalGuard();
    expect(guard.claim('first')).toBe(true);
    // The wallet call for "first" never returns; a second request cannot prompt yet.
    expect(guard.claim('second')).toBe(false);
    // Cancelling "first" releases it, so the next action in the same tab can prompt.
    expect(await guard.cancel('first', async () => {})).toEqual({ ok: true, released: true });
    expect(guard.claim('second')).toBe(true);
    // A late answer for "first" must not release the newer request's guard.
    expect(guard.release('first')).toBe(false);
    expect(guard.current).toBe('second');
  });

  it('does not open the wallet when a cancel racing a slow begin succeeds', async () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    let acknowledge!: () => void;
    const cancelled = guard.cancel('first', () => new Promise<void>(resolve => { acknowledge = resolve; }));
    // `begin` returned while the cancel is still in flight: the prompt waits for its outcome.
    const ready = guard.readyToPrompt('first', async () => true);
    acknowledge();
    await cancelled;
    expect(await ready).toBe(false);
    expect(guard.wasCancelled('first')).toBe(true);
  });

  it('opens the wallet after a cancel racing a slow begin fails', async () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    let refuse!: (error: Error) => void;
    const cancelled = guard.cancel('first', () => new Promise<void>((_, reject) => { refuse = reject; }));
    const ready = guard.readyToPrompt('first', async () => true);
    refuse(new Error('Offline'));
    expect(await cancelled).toMatchObject({ ok: false });
    // The request is still live on the server, so its approval goes on instead of stranding it.
    expect(await ready).toBe(true);
    expect(guard.wasCancelled('first')).toBe(false);
  });

  it('never prompts for a request that disappeared', async () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    guard.markCancelled('first');
    expect(await guard.readyToPrompt('first', async () => true)).toBe(false);
  });

  it('does not open the wallet when the server applied a cancel whose answer was lost', async () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    // The server cancelled the request, but the response never arrived.
    const cancelled = guard.cancel('first', async () => { throw new Error('Failed to fetch'); });
    const ready = guard.readyToPrompt('first', async () => false);
    expect(await cancelled).toMatchObject({ ok: false });
    expect(await ready).toBe(false);
  });

  it('keeps the claimed request\'s job only while it is held', () => {
    const guard = new ApprovalGuard();
    guard.claim('first', 'job-1');
    expect(guard.currentJob).toBe('job-1');
    guard.release('first');
    expect(guard.currentJob).toBeUndefined();
  });

  it('does not open the wallet when a cancel finishes while the server still reports the request open', async () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    let answer!: (live: boolean) => void;
    // The server answered "open" before it processed the cancel, but that answer arrives last.
    const ready = guard.readyToPrompt('first', () => new Promise<boolean>(resolve => { answer = resolve; }));
    await Promise.resolve();
    expect(await guard.cancel('first', async () => {})).toEqual({ ok: true, released: true });
    answer(true);
    expect(await ready).toBe(false);
  });
});
