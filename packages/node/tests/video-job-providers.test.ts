import { describe, expect, it } from 'vitest';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { ResourceOwnershipStore, RETENTION_MS } from '../src/resources/resource-ownership-store.js';
import { VideoJobProviders } from '../src/resources/video-job-providers.js';

const provider = (name: string) => ({ name }) as Provider;

describe('VideoJobProviders', () => {
  it('remembers a job, delivered or not, as long as its owner is remembered', () => {
    let now = 1_000;
    const jobs = new VideoJobProviders(() => now);
    const [first, second] = [provider('first'), provider('second')];
    jobs.record('venice-video', 'job', first);
    now += RETENTION_MS / 2;
    jobs.record('fal-video', 'job', second);
    now += RETENTION_MS / 2;
    expect([jobs.get('venice-video', 'job'), jobs.get('venice-video', 'job'), jobs.get('fal-video', 'job')]).toEqual([first, first, second]);
    now += 1;
    expect(jobs.get('venice-video', 'job')).toBeUndefined();
    expect(jobs.get('fal-video', 'job')).toBe(second);
    expect(jobs.size).toBe(1);
  });

  it('forgets the oldest jobs above its limit', () => {
    const jobs = new VideoJobProviders(() => 1_000, 2);
    const maker = provider('maker');
    for (const id of ['a', 'b', 'c']) jobs.record('venice-video', id, maker);
    expect(['a', 'b', 'c'].map((id) => jobs.get('venice-video', id))).toEqual([undefined, maker, maker]);
    expect(jobs.size).toBe(2);
  });
});

describe('ResourceOwnershipStore', () => {
  it('saves no charge for a job another buyer already owns', () => {
    const store = new ResourceOwnershipStore(':memory:');
    const [owner, other] = ['b'.repeat(40), 'c'.repeat(40)];
    const charge = { channelId: 'channel', service: 'video', amount: 1n, billingUsage: {} as never };
    try {
      expect(store.recordAcceptedCreate('venice-video', 'free-job', owner)).toBe(true);
      expect(store.recordAcceptedCreate('venice-video', 'free-job', other, charge)).toBe(false);
      expect(store.getOwner('venice-video', 'free-job')).toBe(owner);
      expect(store.jobsForChannels(other, ['channel'])).toEqual([]);
    } finally { store.close(); }
  });
});
