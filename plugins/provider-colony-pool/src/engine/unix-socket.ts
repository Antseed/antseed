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

/**
 * A loopback HTTP server that forwards every request to `socketPath` and its
 * response back, unread and unbuffered in both directions, so a streamed
 * answer stays streamed. The engine itself never opens a TCP port: only this
 * process does, on `127.0.0.1`, reachable from nowhere else. Checks the
 * socket's permissions once, before accepting any connection; a socket
 * replaced for a wider one after that is caught by the engine's own checks,
 * not this bridge's.
 */
export async function createUnixSocketHttpBridge(socketPath: string): Promise<UnixSocketHttpBridge> {
  assertOwnerOnlySocket(socketPath);
  return new Promise((resolve, reject) => {
    const server: Server = createServer((clientReq, clientRes) => {
      const upstream = httpRequest({
        socketPath,
        agent: false,
        path: clientReq.url,
        method: clientReq.method,
        headers: { ...clientReq.headers, host: 'localhost' },
      }, (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      });
      upstream.on('error', (err) => {
        if (!clientRes.headersSent) clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { message: `Could not reach the engine over its Unix socket: ${err.message}` } }));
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
