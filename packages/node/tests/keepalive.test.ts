import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeepaliveManager } from '../src/p2p/keepalive.js';

const config = { pingIntervalMs: 1_000, pongTimeoutMs: 500, maxMissedPongs: 3 };

describe('KeepaliveManager', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('declares a silent peer dead after maxMissedPongs', () => {
    const onDead = vi.fn();
    const keepalive = new KeepaliveManager({ sendPing: () => {}, onDead }, config);
    keepalive.start();
    vi.advanceTimersByTime(2_400);
    expect(onDead).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('does not count a ping as missed when bytes arrived after it', () => {
    const onDead = vi.fn();
    const keepalive = new KeepaliveManager({ sendPing: () => {}, onDead }, config);
    keepalive.start();
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(250);
      keepalive.handleInbound();
    }
    expect(onDead).not.toHaveBeenCalled();
    expect(keepalive.missedPongs).toBe(0);
  });

  it('does not count a ping as missed when the peer read some of what was queued', () => {
    const onDead = vi.fn();
    let queued = 10_000_000;
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, queuedBytes: () => queued },
      config,
    );
    keepalive.start();
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(250);
      queued -= 100_000;
    }
    expect(onDead).not.toHaveBeenCalled();
  });

  it('declares a peer dead when its queue stops draining and nothing arrives', () => {
    const onDead = vi.fn();
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, queuedBytes: () => 10_000_000 },
      config,
    );
    keepalive.start();
    vi.advanceTimersByTime(2_600);
    expect(onDead).toHaveBeenCalledOnce();
  });
});
