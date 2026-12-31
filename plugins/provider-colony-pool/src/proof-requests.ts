import { randomUUID } from 'node:crypto';
import { APPLE_MAC_PROOF, type PendingWorkerProof } from '@antseed/node/worker-e2e';
import type { WebSocket } from 'ws';
import { sendFrame, type PoolFrame } from './protocol.js';

/** The challenges one worker connection has yet to answer: the pool's own, and buyers' it relays. */
export class ProofRequests {
  private readonly pending = new Map<string, { resolve: (answer: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly ws: WebSocket) {}

  get size(): number {
    return this.pending.size;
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
  }

  close(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, undefined);
  }
}
