import { describe, expect, it, vi } from 'vitest';
import type { ChannelStore, EndedChannelNotice } from './channel-store.js';
import { CHANNEL_ENDED_RETRY_MIN_MS, EndedChannelDispatcher } from './ended-channel-dispatcher.js';

function fakeStore() {
  const removed: string[] = [];
  const deferred: Array<[string, number, number]> = [];
  const store = {
    removeEndedChannelNotice: (id: string) => { removed.push(id); },
    deferEndedChannelNotice: (id: string, failures: number, notBefore: number) => { deferred.push([id, failures, notBefore]); },
    getDueEndedChannelNotices: () => [] as EndedChannelNotice[],
  };
  return { store: store as unknown as ChannelStore, removed, deferred };
}

const notice = (sessionId: string, failures = 0): EndedChannelNotice => ({ sessionId, channelsAddress: null, failures });

describe('EndedChannelDispatcher', () => {
  it('runs one call per channel at a time and removes the notice once it succeeds', async () => {
    const { store, removed } = fakeStore();
    let finish!: () => void;
    const call = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const dispatcher = new EndedChannelDispatcher(store, call);
    dispatcher.enqueue(notice('a'));
    dispatcher.enqueue(notice('a'));
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    finish();
    await vi.waitFor(() => expect(removed).toEqual(['a']));
  });

  it('keeps a failed notice for later, backing off, and one the call asks to see again at that time', async () => {
    const { store, removed, deferred } = fakeStore();
    const dispatcher = new EndedChannelDispatcher(store, async (n) => {
      if (n.sessionId === 'fails') throw new Error('rpc down');
      return 1_234;
    });
    dispatcher.enqueue(notice('fails', 2));
    dispatcher.enqueue(notice('later'));
    await vi.waitFor(() => expect(deferred).toHaveLength(2));
    expect(deferred).toContainEqual(['later', 0, 1_234]);
    const failed = deferred.find(([id]) => id === 'fails')!;
    expect(failed[1]).toBe(3);
    expect(failed[2]).toBeGreaterThanOrEqual(Date.now() + 4 * CHANNEL_ENDED_RETRY_MIN_MS - 1_000);
    expect(removed).toEqual([]);
  });

  it('starts nothing once stopped, and leaves a call still running past the wait off the store', async () => {
    const { store, removed, deferred } = fakeStore();
    let finish!: () => void;
    const call = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const dispatcher = new EndedChannelDispatcher(store, call);
    dispatcher.enqueue(notice('slow'));
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    expect(await dispatcher.stop(10)).toBe(false);
    dispatcher.enqueue(notice('after'));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(call).toHaveBeenCalledOnce();
    expect(removed).toEqual([]);
    expect(deferred).toEqual([]);
  });
});
