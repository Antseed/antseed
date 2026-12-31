import { statSync, type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

/** Owner-only: readable and writable by its owner alone (`0600`), no group or other access. */
const OWNER_ONLY_MODE = 0o600;

function isOwnerOnlySocket(stats: Stats): boolean {
  return stats.isSocket() && (stats.mode & 0o777) === OWNER_ONLY_MODE;
}

/**
 * Refuses to go on unless `path` is a socket owned and reachable by this
 * process's user alone (mode `0600`, no group or other bit): the engine is
 * trusted with decrypted prompts, so only this process may ever reach it,
 * even if its own permission check has a bug or the path was swapped for a
 * wider one before this read.
 */
export function assertOwnerOnlySocket(path: string): void {
  const stats = statSync(path);
  if (!stats.isSocket()) throw new Error(`${path} is not a Unix socket`);
  if (!isOwnerOnlySocket(stats)) {
    throw new Error(`Refusing Unix socket ${path}: its permissions are ${(stats.mode & 0o777).toString(8)}, not owner-only (0600)`);
  }
}

/**
 * Waits until `path` is a socket AND already owner-only (`0600`), so a caller
 * that just spawned the engine does not race the moment between its `bind()`
 * (which can leave the socket at a wider default mode very briefly) and
 * whatever later call narrows it to owner-only: checking the mode only once,
 * right after the socket inode first appears, can observe that still-wide
 * window and wrongly refuse an engine that was about to secure it correctly.
 * Throws once `timeoutMs` passes without both being true at once, or with the
 * signal's reason as soon as it aborts.
 */
export async function waitForOwnerOnlySocket(path: string, timeoutMs: number, { pollMs = 25, signal }: { pollMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      if (isOwnerOnlySocket(await stat(path))) return;
    } catch {
      // Not there yet.
    }
    if (Date.now() >= deadline) throw new Error(`No owner-only (0600) Unix socket appeared at ${path} within ${timeoutMs}ms`);
    // An abort ends the sleep early; the check at the top of the loop then throws its reason.
    await sleep(pollMs, undefined, { signal }).catch(() => {});
  }
}

/**
 * One HTTP request over `socketPath`, resolving with the response as it
 * arrives, so a streamed answer stays streamed. It connects to the socket
 * itself on a connection of its own: no proxy or dispatcher configured for
 * this process applies. A redirect is refused, never followed. Aborting
 * `signal` destroys the connection, before the response or during it, which is
 * how the engine learns that nobody waits for the answer any more.
 */
export async function requestOverUnixSocket(
  socketPath: string,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<IncomingMessage> {
  assertOwnerOnlySocket(socketPath);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      // No connection reuse: the engine may be replaced (a new process, a new socket) between two requests.
      agent: false,
      path: opts.path,
      method: opts.method ?? 'GET',
      headers: { host: 'localhost', ...opts.headers },
      signal: opts.signal,
    }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(new Error(`Refusing a redirect (${status}) from the engine`));
        return;
      }
      resolve(res);
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}
