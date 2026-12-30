// The restarts the supervisor owes the nodes a fail point killed: at most one per node, and each can be cancelled.
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * `start(who, signal)` starts a node and stops early when `signal` aborts; `stopping()` says that the testbench is
 * shutting down, and then nothing is started any more. `onSettled(who, record)` runs once a restart ended: the crash's
 * `record` then has `restartedAt`, `restartCanceledAt` or `restartError`.
 */
export function createFailpointRestarts({ start, stopping = () => false, onSettled = () => {} }) {
  const pending = new Map();

  const run = async (who, record, signal) => {
    try {
      await sleep(record.restartDelayMs, undefined, { signal });
      if (stopping()) return;
      await start(who, signal);
      record.restartedAt = new Date().toISOString();
    } catch (error) {
      if (signal.aborted) record.restartCanceledAt = new Date().toISOString();
      else record.restartError = error.message;
    }
    onSettled(who, record);
  };

  return {
    /** Starts `who` again `record.restartDelayMs` from now. Never rejects: what went wrong is on the record. */
    schedule(who, record) {
      const abort = new AbortController();
      const done = run(who, record, abort.signal).finally(() => {
        if (pending.get(who)?.done === done) pending.delete(who);
      });
      pending.set(who, { abort, done });
      return done;
    },
    /** Resolves once no restart of `who` (or, without it, of any node) is in progress. */
    async done(who) {
      await Promise.all((who ? [pending.get(who)] : [...pending.values()]).map((restart) => restart?.done));
    },
    /**
     * Ends the restart of `who` where it is, in its delay or in the start itself, and resolves once nothing of it goes
     * on; false when there was none. A node that was already up stays up: the caller stops it.
     */
    async cancel(who) {
      const restart = pending.get(who);
      if (!restart) return false;
      restart.abort.abort(new Error(`The restart of ${who} was cancelled`));
      await restart.done;
      return true;
    },
  };
}
