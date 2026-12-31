import type { Provider } from '../interfaces/seller-provider.js';
import { RETENTION_MS } from './resource-ownership-store.js';

/** Most jobs remembered at once; above it the oldest go first. */
const MAX_JOBS = 10_000;

/**
 * The provider that accepted each video job since the start: the job is in its account, whatever it is
 * named or offers now. A job is remembered as long as its owner is, delivered or not, since a buyer may
 * download a video again. One forgotten earlier, over the limit, is looked up by its provider's name.
 */
export class VideoJobProviders {
  /** By protocol and job ID, oldest first. */
  private readonly _jobs = new Map<string, { provider: Provider; acceptedAt: number }>();

  constructor(private readonly _now: () => number = Date.now, private readonly _maxJobs = MAX_JOBS) {}

  record(protocol: string, resourceId: string, provider: Provider): void {
    const key = jobKey(protocol, resourceId);
    this._jobs.delete(key);
    this._jobs.set(key, { provider, acceptedAt: this._now() });
    this._prune();
  }

  get(protocol: string, resourceId: string): Provider | undefined {
    this._prune();
    return this._jobs.get(jobKey(protocol, resourceId))?.provider;
  }

  get size(): number {
    return this._jobs.size;
  }

  private _prune(): void {
    const cutoff = this._now() - RETENTION_MS;
    for (const [key, { acceptedAt }] of this._jobs) {
      if (acceptedAt >= cutoff && this._jobs.size <= this._maxJobs) return;
      this._jobs.delete(key);
    }
  }
}

/** A job ID is unique within its protocol, as in the ownership store. */
function jobKey(protocol: string, resourceId: string): string {
  return `${protocol}\u0000${resourceId}`;
}
