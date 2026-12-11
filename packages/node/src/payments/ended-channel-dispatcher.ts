import { debugWarn } from '../utils/debug.js';
import type { ChannelStore, EndedChannelNotice } from './channel-store.js';

/** Wait before a failed channel-ended call is made again: doubles per failure up to the maximum. */
export const CHANNEL_ENDED_RETRY_MIN_MS = 60_000;
export const CHANNEL_ENDED_RETRY_MAX_MS = 60 * 60_000;
export const CHANNEL_ENDED_RETRY_BATCH = 20;

/**
 * Makes the channel-ended call for one stored notice. Throws or rejects when
 * it failed; returns a time (ms since the epoch) to be called again then.
 */
export type ChannelEndedCall = (notice: EndedChannelNotice) => Promise<void | number>;

/**
 * Delivers the ended-channel notices a channel store keeps: once when a
 * channel ends, again after a failure (backing off) or at the time a call
 * asked for, also after a restart, until a call succeeds. One call per
 * channel runs at a time. A notice stays stored until its call succeeds, so
 * the caller writes it with the channel's final status (`endChannelWithNotice`)
 * and only then enqueues it.
 */
export class EndedChannelDispatcher {
  /** Calls in flight, by channel. */
  private readonly inFlight = new Map<string, Promise<void>>();
  /**
   * `draining` starts no more calls; `stopped` also keeps the ones still
   * running from touching the channel store, which may be closed.
   */
  private state: 'running' | 'draining' | 'stopped' = 'running';

  constructor(private readonly store: ChannelStore, private readonly call: ChannelEndedCall) {}

  /** Make the call for `notice` now, unless one for its channel is running or the dispatcher is stopping. */
  enqueue(notice: EndedChannelNotice): void {
    const channelId = notice.sessionId;
    if (this.state !== 'running' || this.inFlight.has(channelId)) return;
    const delivery = this.deliver(notice)
      .catch((err: unknown) => {
        debugWarn(`[SellerPayment] Could not record the onChannelEnded outcome for ${channelId.slice(0, 18)}...: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        this.inFlight.delete(channelId);
      });
    this.inFlight.set(channelId, delivery);
  }

  /**
   * Make the calls that failed, or that a restart interrupted, again once
   * they are due: a batch per pass, read past the calls still running so they
   * never keep later notices waiting.
   */
  retryDue(): void {
    if (this.state !== 'running') return;
    const due = this.store.getDueEndedChannelNotices(Date.now(), CHANNEL_ENDED_RETRY_BATCH + this.inFlight.size);
    let started = 0;
    for (const notice of due) {
      if (started >= CHANNEL_ENDED_RETRY_BATCH) break;
      if (this.inFlight.has(notice.sessionId)) continue;
      started += 1;
      this.enqueue(notice);
    }
  }

  /**
   * For shutdown, before the channel store closes: start no more calls and
   * wait up to `timeoutMs` for the ones running. A call still running after
   * that leaves its notice stored for the next start and no longer touches
   * the store. Resolves to whether every call finished.
   */
  async stop(timeoutMs: number): Promise<boolean> {
    this.state = 'draining';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      Promise.all(this.inFlight.values()).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    this.state = 'stopped';
    return finished;
  }

  private async deliver(notice: EndedChannelNotice): Promise<void> {
    const channelId = notice.sessionId;
    try {
      // Never inside the caller's own channel bookkeeping.
      await Promise.resolve();
      const callAgainAt = await this.call(notice);
      if (typeof callAgainAt === 'number') {
        if (this.state !== 'stopped') this.store.deferEndedChannelNotice(channelId, 0, callAgainAt);
        return;
      }
    } catch (err) {
      // Stopped meanwhile: the notice stays as stored, and the next start tries it again.
      if (this.state === 'stopped') return;
      const failures = notice.failures + 1;
      const delayMs = Math.min(CHANNEL_ENDED_RETRY_MIN_MS * 2 ** (failures - 1), CHANNEL_ENDED_RETRY_MAX_MS);
      this.store.deferEndedChannelNotice(channelId, failures, Date.now() + delayMs);
      debugWarn(`[SellerPayment] onChannelEnded failed for ${channelId.slice(0, 18)}... (attempt ${failures}, next in ${Math.round(delayMs / 1000)}s): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (this.state !== 'stopped') this.store.removeEndedChannelNotice(channelId);
  }
}
