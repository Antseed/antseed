import { randomUUID } from 'node:crypto';
import { APPLE_MAC_PROOF, type PendingWorkerProof } from '@antseed/node/worker-e2e';
import type { WebSocket } from 'ws';
import { sendFrame, type PoolFrame } from './protocol.js';

/** The challenges one worker connection has yet to answer: the pool's own, and buyers' it relays. */
export class ProofRequests {
  private readonly pending = new Map<string, { resolve: (answer: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();

  /** Challenges waiting for one of the limited places, oldest first. */
  private readonly queued: Array<{ start: () => void; drop: (err: Error) => void; limit: number }> = [];

  constructor(private readonly ws: WebSocket) {}

  get size(): number {
    return this.pending.size;
  }

  /**
   * `ask`, with at most `limit` challenges at the worker at once: one more waits
   * for a place, for `timeoutMs` at most, behind no more than `maxQueued` others.
   */
  askInTurn(proof: Pick<PendingWorkerProof, 'type' | 'challenge'>, timeoutMs: number, limit: number, maxQueued: number, stalled?: () => boolean, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error('the buyer left'));
    if (this.pending.size < limit && this.queued.length === 0) return this.ask(proof, timeoutMs, stalled);
    if (this.queued.length >= maxQueued) return Promise.reject(new Error('too many challenges at once'));
    return new Promise((resolve, reject) => {
      const leave = (err: Error): void => {
        this.queued.splice(this.queued.indexOf(entry), 1);
        entry.drop(err);
      };
      const abort = (): void => leave(new Error('the buyer left'));
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const entry = {
        limit,
        start: () => {
          done();
          this.ask(proof, timeoutMs, stalled).then(resolve, reject);
        },
        drop: (err: Error) => {
          done();
          reject(err);
        },
      };
      const timer = setTimeout(() => leave(new Error('too many challenges at once')), timeoutMs);
      timer.unref();
      signal?.addEventListener('abort', abort, { once: true });
      this.queued.push(entry);
    });
  }

  /**
   * Sends a challenge to the worker and resolves with its answer, unverified:
   * a Mac answers an `attest` frame with its attestation, another worker a
   * `prove` frame with its machine's evidence. While `stalled` says the pool is
   * not reading the connection, the wait goes on.
   */
  ask(proof: Pick<PendingWorkerProof, 'type' | 'challenge'>, timeoutMs: number, stalled: () => boolean = () => false): Promise<unknown> {
    const nonce = proof.challenge['nonce'] ?? '';
    const mac = proof.type === APPLE_MAC_PROOF;
    const id = mac ? nonce : randomUUID();
    const frame: PoolFrame = mac ? { t: 'attest', nonce } : { t: 'prove', id, challenge: proof.challenge };
    return new Promise((resolve, reject) => {
      if (this.pending.has(id)) {
        reject(new Error('the same challenge is already waiting'));
        return;
      }
      const expire = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        if (stalled()) {
          entry.timer = setTimeout(expire, 1_000);
          entry.timer.unref();
          return;
        }
        this.pending.delete(id);
        reject(new Error('the worker did not answer the challenge in time'));
        this.next();
      };
      const timer = setTimeout(expire, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      if (!sendFrame(this.ws, frame)) this.settle(id, undefined);
    });
  }

  /** The worker's answer to challenge `id` (a Mac's: its nonce); without one it could not answer. */
  settle(id: string, answer: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (answer === undefined) entry.reject(new Error('the worker has no evidence'));
    else entry.resolve(answer);
    this.next();
  }

  private next(): void {
    const head = this.queued[0];
    if (head && this.pending.size < head.limit) this.queued.shift()!.start();
  }

  close(): void {
    for (const waiting of this.queued.splice(0)) waiting.drop(new Error('the worker has no evidence'));
    for (const id of [...this.pending.keys()]) this.settle(id, undefined);
  }
}
