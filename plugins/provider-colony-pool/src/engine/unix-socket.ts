import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Owner-only: readable and writable by its owner alone (`0600`), no group or other access. */
const OWNER_ONLY_MODE = 0o600;

/**
 * Waits until `path` exists and is a socket, so a caller that just spawned the
 * engine does not race its own `bind()`. Throws once `timeoutMs` passes
 * without one.
 */
export async function waitForUnixSocket(path: string, timeoutMs: number, pollMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stats = await stat(path);
      if (stats.isSocket()) return;
    } catch {
      // Not there yet.
    }
    if (Date.now() >= deadline) throw new Error(`No Unix socket appeared at ${path} within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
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
  const mode = stats.mode & 0o777;
  if (mode !== OWNER_ONLY_MODE) {
    throw new Error(`Refusing Unix socket ${path}: its permissions are ${mode.toString(8)}, not owner-only (0600)`);
  }
}

/**
 * Waits until `path` is a socket AND already owner-only (`0600`), so a caller
 * that just spawned the engine does not race the moment between its `bind()`
 * (which can leave the socket at a wider default mode very briefly) and
 * whatever later call narrows it to owner-only: checking the mode only once,
 * right after the socket inode first appears, can observe that still-wide
 * window and wrongly refuse an engine that was about to secure it correctly.
 * Throws once `timeoutMs` passes without both being true at once.
 */
export async function waitForOwnerOnlySocket(path: string, timeoutMs: number, pollMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stats = await stat(path);
      if (stats.isSocket() && (stats.mode & 0o777) === OWNER_ONLY_MODE) return;
    } catch {
      // Not there yet.
    }
    if (Date.now() >= deadline) throw new Error(`No owner-only (0600) Unix socket appeared at ${path} within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export interface UnixSocketResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * One request over `socketPath`, buffered: for the small JSON the engine's
 * own control routes (`/health`, `/v1/models`) answer, never for a buyer's
 * chat request (the bridge below streams those instead of buffering them).
 */
export async function requestOverUnixSocket(
  socketPath: string,
  opts: { method?: string; path: string; headers?: Record<string, string>; timeoutMs?: number } = { path: '/' },
): Promise<UnixSocketResponse> {
  assertOwnerOnlySocket(socketPath);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      // No connection reuse: each probe is a one-off, and the engine may be
      // replaced (a new process, a new socket) between two of them.
      agent: false,
      path: opts.path,
      method: opts.method ?? 'GET',
      headers: { host: 'localhost', ...opts.headers },
      timeout: opts.timeoutMs ?? 10_000,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`Request to ${socketPath}${opts.path} timed out`)));
    req.on('error', reject);
    req.end();
  });
}

export interface UnixSocketHttpBridge {
  /** The bridge's own loopback origin, e.g. `http://127.0.0.1:51234`: feed this to a server that only takes an HTTP(S) base URL. */
  url: string;
  close(): Promise<void>;
}

export interface UnixSocketHttpBridgeOptions {
  /**
   * Required on every forwarded request, by exact name and value: binding to
   * `127.0.0.1` keeps the bridge off the network, but not off another local
   * user, who can still open a loopback connection to it and reach the
   * engine through it, bypassing the socket's own `0600` permissions. A
   * request without this header, or the wrong value, is refused before
   * anything reaches the engine.
   */
  requiredHeader?: { name: string; value: string };
}

/**
 * A loopback HTTP server that forwards every request to `socketPath` and its
 * response back, unread and unbuffered in both directions, so a streamed
 * answer stays streamed. The engine itself never opens a TCP port: only this
 * process does, on `127.0.0.1`. Checks the socket's permissions once, before
 * accepting any connection; a socket replaced for a wider one after that is
 * caught by the engine's own checks, not this bridge's. A downstream request
 * that closes early (the caller aborted, or its own caller did) destroys the
 * matching upstream request instead of leaving the engine to keep answering
 * work nobody is still waiting for.
 */
export async function createUnixSocketHttpBridge(socketPath: string, opts: UnixSocketHttpBridgeOptions = {}): Promise<UnixSocketHttpBridge> {
  assertOwnerOnlySocket(socketPath);
  const requiredHeaderName = opts.requiredHeader?.name.toLowerCase();
  return new Promise((resolve, reject) => {
    const server: Server = createServer((clientReq, clientRes) => {
      if (opts.requiredHeader && clientReq.headers[requiredHeaderName!] !== opts.requiredHeader.value) {
        clientRes.writeHead(403, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { message: 'Refusing an unauthenticated request to the local engine bridge' } }));
        return;
      }
      const forwardedHeaders: Record<string, string | string[] | undefined> = { ...clientReq.headers, host: 'localhost' };
      if (requiredHeaderName) delete forwardedHeaders[requiredHeaderName];
      const upstream = httpRequest({
        socketPath,
        agent: false,
        path: clientReq.url,
        method: clientReq.method,
        headers: forwardedHeaders,
      }, (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.on('error', () => clientRes.destroy());
        upstreamRes.pipe(clientRes);
      });
      upstream.on('error', (err) => {
        if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'application/json' });
        if (!clientRes.writableEnded) clientRes.end(JSON.stringify({ error: { message: `Could not reach the engine over its Unix socket: ${err.message}` } }));
      });
      // The downstream response closing before it finished writing means the
      // caller (or its own caller) went away: nothing is listening for the
      // engine's answer anymore, so the request to it is destroyed instead of
      // left running. Listeners are tied to this one request/response pair
      // and need no explicit removal: both are discarded together once done.
      clientRes.once('close', () => {
        if (!clientRes.writableEnded) upstream.destroy();
      });
      clientReq.pipe(upstream);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}
