import { describe, expect, it } from 'vitest';
import { ApprovalGuard } from './wallet-approval';

describe('wallet approval guard', () => {
  it('lets a cancelled wallet call that never settles stop blocking the next request', () => {
    const guard = new ApprovalGuard();
    expect(guard.claim('first')).toBe(true);
    // The wallet call for "first" never returns; a second request cannot prompt yet.
    expect(guard.claim('second')).toBe(false);
    // Cancelling "first" releases it, so the next action in the same tab can prompt.
    expect(guard.release('first')).toBe(true);
    expect(guard.claim('second')).toBe(true);
    // A late answer for "first" must not release the newer request's guard.
    expect(guard.release('first')).toBe(false);
    expect(guard.current).toBe('second');
    expect(guard.release('second')).toBe(true);
    expect(guard.current).toBeNull();
  });

  it('does not open the wallet when a cancel races a slow begin', () => {
    const guard = new ApprovalGuard();
    guard.claim('first');
    // `begin` is still in flight when the user cancels.
    guard.cancelling('first');
    expect(guard.mayPrompt('first')).toBe(false);
    expect(guard.wasCancelled('first')).toBe(true);
    // A refused cancel leaves the request live, so its prompt may open.
    guard.cancelFailed('first');
    expect(guard.mayPrompt('first')).toBe(true);
    guard.release('first');
    expect(guard.mayPrompt('first')).toBe(false);
  });
});
