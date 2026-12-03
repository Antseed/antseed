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
    let received = 0;
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, receivedBytes: () => received },
      config,
    );
    keepalive.start();
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(250);
      received += 100_000;
    }
    expect(onDead).not.toHaveBeenCalled();
    expect(keepalive.missedPongs).toBe(0);
  });

  it('declares a peer dead when nothing arrives', () => {
    const onDead = vi.fn();
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, receivedBytes: () => 10_000_000 },
      config,
    );
    keepalive.start();
    vi.advanceTimersByTime(2_600);
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('leaves earlier misses counted when bytes arrive after a later ping', () => {
    const onDead = vi.fn();
    let received = 0;
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, receivedBytes: () => received },
      config,
    );
    keepalive.start();
    vi.advanceTimersByTime(1_600); // pings at 0 and 1000 time out with nothing received
    expect(keepalive.missedPongs).toBe(2);
    vi.advanceTimersByTime(800);
    received += 1_000; // bytes arrive after the ping at 2000, before its timeout
    vi.advanceTimersByTime(200);
    expect(keepalive.missedPongs).toBe(2);
    vi.advanceTimersByTime(1_000); // the ping at 3000 times out with nothing received
    expect(onDead).toHaveBeenCalledOnce();
  });

  it('counts bytes that arrive between a Pong timeout and the next Ping', () => {
    const onDead = vi.fn();
    let received = 0;
    const keepalive = new KeepaliveManager(
      { sendPing: () => {}, onDead, receivedBytes: () => received },
      config,
    );
    keepalive.start();
    // Each burst lands after a Pong timeout (at 500, 1500, ...) and before the next Ping.
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(700);
      received += 100_000;
      vi.advanceTimersByTime(300);
    }
    expect(onDead).not.toHaveBeenCalled();
    expect(keepalive.missedPongs).toBe(1); // only the first timeout, which came before any burst
  });
});
