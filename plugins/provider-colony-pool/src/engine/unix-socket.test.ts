import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertOwnerOnlySocket,
  requestOverUnixSocket,
  waitForOwnerOnlySocket,
} from './unix-socket.js';

describe('Unix socket plumbing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'colony-pool-unix-socket-'));
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function serverOn(socketPath: string, handler: Parameters<typeof createServer>[0]): Server {
    const server = createServer(handler);
    server.listen(socketPath);
    servers.push(server);
    return server;
  }

  describe('waitForOwnerOnlySocket', () => {
    it('resolves once the socket exists and is already owner-only', async () => {
      const socketPath = join(dir, 'already-owner-only.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o600);
      await waitForOwnerOnlySocket(socketPath, 2_000, { pollMs: 5 });
    });

    it('waits out a real race: the socket binds wide, then narrows to 0600 shortly after', async () => {
      // Reproduces the race directly: a bind() leaves a socket at a wider default mode for a
      // moment before a later call narrows it, same as the stand-in engine used in
      // tensorfold-driver.test.ts applies 0600 only in its listen callback. A caller that checked
      // the mode once, right as the inode first appeared, could observe the wide window and
      // wrongly refuse an engine that was about to secure it correctly.
      const socketPath = join(dir, 'narrows-late.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o755);
      setTimeout(() => chmodSync(socketPath, 0o600), 30);
      await waitForOwnerOnlySocket(socketPath, 2_000, { pollMs: 5 });
    });

    it('throws once the timeout passes with the socket still not owner-only', async () => {
      const socketPath = join(dir, 'stays-wide.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o755);
      await expect(waitForOwnerOnlySocket(socketPath, 50, { pollMs: 10 })).rejects.toThrow(/No owner-only \(0600\) Unix socket appeared/);
    });

    it('throws once the timeout passes without a socket at all', async () => {
      await expect(waitForOwnerOnlySocket(join(dir, 'never-appears.sock'), 50, { pollMs: 10 })).rejects.toThrow(/No owner-only \(0600\) Unix socket appeared/);
    });
  });

  describe('waitForOwnerOnlySocket abort', () => {
    it('rejects with the reason as soon as the signal aborts', async () => {
      const controller = new AbortController();
      const waiting = waitForOwnerOnlySocket(join(dir, 'aborted.sock'), 30_000, { pollMs: 10_000, signal: controller.signal });
      setTimeout(() => controller.abort(new Error('engine went away')), 20);
      await expect(waiting).rejects.toThrow('engine went away');
    });
  });

  describe('assertOwnerOnlySocket', () => {
    it('passes for a socket whose mode is exactly 0600', () => {
      const socketPath = join(dir, 'owner-only.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o600);
      expect(() => assertOwnerOnlySocket(socketPath)).not.toThrow();
    });

    it('refuses a socket a group or others can reach', () => {
      const socketPath = join(dir, 'too-open.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o666);
      expect(() => assertOwnerOnlySocket(socketPath)).toThrow(/not owner-only \(0600\)/);
    });

    it('refuses a socket other users can read even without writing it (0640)', () => {
      const socketPath = join(dir, 'group-readable.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o640);
      expect(() => assertOwnerOnlySocket(socketPath)).toThrow(/not owner-only \(0600\)/);
    });

    it('refuses a path that is not a socket at all', () => {
      const filePath = join(dir, 'plain-file');
      writeFileSync(filePath, 'x', { mode: 0o600 });
      expect(() => assertOwnerOnlySocket(filePath)).toThrow(/is not a Unix socket/);
    });
  });

  describe('requestOverUnixSocket', () => {
    async function text(res: IncomingMessage): Promise<string> {
      let out = '';
      for await (const chunk of res) out += String(chunk);
      return out;
    }

    /** An owner-only server on a fresh socket. */
    async function listen(name: string, handler: Parameters<typeof createServer>[0]): Promise<string> {
      const socketPath = join(dir, name);
      const server = serverOn(socketPath, handler);
      await new Promise((resolve) => server.once('listening', resolve));
      chmodSync(socketPath, 0o600);
      return socketPath;
    }

    it('sends the method, path and body, and streams the reply as it arrives', async () => {
      let second = (): void => {};
      let seen = '';
      const socketPath = await listen('api.sock', (req, res) => {
        req.on('data', (chunk) => { seen += `${req.method} ${req.url} ${String(chunk)}`; });
        req.on('end', () => {
          res.write('data: one\n\n');
          second = () => res.end('data: two\n\n');
        });
      });
      const res = await requestOverUnixSocket(socketPath, { method: 'POST', path: '/v1/chat/completions', headers: { 'content-length': '2' }, body: '{}' });
      const chunks = res[Symbol.asyncIterator]();
      expect(String((await chunks.next()).value)).toBe('data: one\n\n'); // before the reply ended
      second();
      expect(String((await chunks.next()).value)).toBe('data: two\n\n');
      expect(seen).toBe('POST /v1/chat/completions {}');
    });

    it('refuses a redirect and never follows it', async () => {
      const paths: string[] = [];
      const socketPath = await listen('redirect.sock', (req, res) => {
        paths.push(req.url ?? '');
        res.writeHead(307, { location: '/elsewhere' }).end();
      });
      await expect(requestOverUnixSocket(socketPath, { path: '/v1/chat/completions' })).rejects.toThrow(/Refusing a redirect \(307\)/);
      expect(paths).toEqual(['/v1/chat/completions']);
    });

    it('closes the connection when aborted before or during the reply', async () => {
      let closed = 0;
      const socketPath = await listen('cancel.sock', (req, res) => {
        res.once('close', () => { closed++; });
        if (req.url === '/stream') res.write('data: one\n\n');
      });
      const before = new AbortController();
      const waiting = requestOverUnixSocket(socketPath, { path: '/silent', signal: before.signal });
      const rejected = expect(waiting).rejects.toThrow(/abort/i);
      setTimeout(() => before.abort(), 30);
      await rejected;
      const during = new AbortController();
      const res = await requestOverUnixSocket(socketPath, { path: '/stream', signal: during.signal });
      const read = expect(text(res)).rejects.toThrow();
      setTimeout(() => during.abort(), 30);
      await read;
      await vi.waitFor(() => expect(closed).toBe(2));
    });

    it('fails a reply the engine cuts off, rather than ending it', async () => {
      const socketPath = await listen('cut.sock', (_req, res) => {
        res.write('data: one\n\n', () => res.destroy());
      });
      await expect(requestOverUnixSocket(socketPath, { path: '/' }).then(text)).rejects.toThrow();
    });

    it('refuses to talk to a socket that is not owner-only, before sending anything', async () => {
      const socketPath = join(dir, 'wide-open.sock');
      let hit = false;
      serverOn(socketPath, (_req, res) => { hit = true; res.end('{}'); });
      chmodSync(socketPath, 0o644);
      await expect(requestOverUnixSocket(socketPath, { path: '/health' })).rejects.toThrow(/not owner-only/);
      expect(hit).toBe(false);
    });
  });
});
