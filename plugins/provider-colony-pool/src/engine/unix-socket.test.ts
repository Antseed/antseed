import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertOwnerOnlySocket,
  createUnixSocketHttpBridge,
  requestOverUnixSocket,
  waitForOwnerOnlySocket,
  waitForUnixSocket,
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

  describe('waitForUnixSocket', () => {
    it('resolves once a socket appears at the path', async () => {
      const socketPath = join(dir, 'late.sock');
      const timer = setTimeout(() => {
        serverOn(socketPath, (_req, res) => res.end('ok'));
        chmodSync(socketPath, 0o600);
      }, 30);
      await waitForUnixSocket(socketPath, 2_000, 5);
      clearTimeout(timer);
    });

    it('throws once the timeout passes without one', async () => {
      await expect(waitForUnixSocket(join(dir, 'never.sock'), 50, 10)).rejects.toThrow(/No Unix socket appeared/);
    });

    it('throws for a path that exists but is not a socket (an ordinary file)', async () => {
      const filePath = join(dir, 'not-a-socket');
      writeFileSync(filePath, 'x');
      await expect(waitForUnixSocket(filePath, 50, 10)).rejects.toThrow(/No Unix socket appeared/);
    });
  });

  describe('waitForOwnerOnlySocket', () => {
    it('resolves once the socket exists and is already owner-only', async () => {
      const socketPath = join(dir, 'already-owner-only.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o600);
      await waitForOwnerOnlySocket(socketPath, 2_000, 5);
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
      await waitForOwnerOnlySocket(socketPath, 2_000, 5);
    });

    it('throws once the timeout passes with the socket still not owner-only', async () => {
      const socketPath = join(dir, 'stays-wide.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o755);
      await expect(waitForOwnerOnlySocket(socketPath, 50, 10)).rejects.toThrow(/No owner-only \(0600\) Unix socket appeared/);
    });

    it('throws once the timeout passes without a socket at all', async () => {
      await expect(waitForOwnerOnlySocket(join(dir, 'never-appears.sock'), 50, 10)).rejects.toThrow(/No owner-only \(0600\) Unix socket appeared/);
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
    it('reads a JSON reply over the socket', async () => {
      const socketPath = join(dir, 'api.sock');
      serverOn(socketPath, (req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ path: req.url }));
      });
      chmodSync(socketPath, 0o600);
      const res = await requestOverUnixSocket(socketPath, { path: '/health' });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body.toString('utf-8'))).toEqual({ path: '/health' });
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

  describe('createUnixSocketHttpBridge', () => {
    it('forwards a request and a buffered reply through to a loopback HTTP origin', async () => {
      const socketPath = join(dir, 'bridged.sock');
      serverOn(socketPath, (req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ method: req.method, url: req.url }));
      });
      chmodSync(socketPath, 0o600);
      const bridge = await createUnixSocketHttpBridge(socketPath);
      try {
        const res = await fetch(`${bridge.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ method: 'POST', url: '/v1/chat/completions' });
      } finally {
        await bridge.close();
      }
    });

    it('forwards a streamed reply chunk by chunk, not buffered whole', async () => {
      const socketPath = join(dir, 'streamed.sock');
      serverOn(socketPath, (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => {
          res.write('data: two\n\n');
          res.end();
        }, 10);
      });
      chmodSync(socketPath, 0o600);
      const bridge = await createUnixSocketHttpBridge(socketPath);
      try {
        const res = await fetch(bridge.url);
        const text = await res.text();
        expect(text).toBe('data: one\n\ndata: two\n\n');
      } finally {
        await bridge.close();
      }
    });

    it('refuses to bridge a socket that is not owner-only', async () => {
      const socketPath = join(dir, 'bridge-wide-open.sock');
      serverOn(socketPath, (_req, res) => res.end());
      chmodSync(socketPath, 0o644);
      await expect(createUnixSocketHttpBridge(socketPath)).rejects.toThrow(/not owner-only/);
    });

    it('refuses a request without the required header before it reaches the engine, and strips it from one that is forwarded', async () => {
      const socketPath = join(dir, 'authed.sock');
      let sawHeader: string | string[] | undefined;
      serverOn(socketPath, (req, res) => {
        sawHeader = req.headers['x-bridge-token'];
        res.end('{}');
      });
      chmodSync(socketPath, 0o600);
      const bridge = await createUnixSocketHttpBridge(socketPath, { requiredHeader: { name: 'x-bridge-token', value: 'secret' } });
      try {
        const withoutHeader = await fetch(bridge.url);
        expect(withoutHeader.status).toBe(403);
        expect(sawHeader).toBeUndefined();

        const wrongValue = await fetch(bridge.url, { headers: { 'x-bridge-token': 'wrong' } });
        expect(wrongValue.status).toBe(403);
        expect(sawHeader).toBeUndefined();

        const withHeader = await fetch(bridge.url, { headers: { 'x-bridge-token': 'secret' } });
        expect(withHeader.status).toBe(200);
        expect(sawHeader).toBeUndefined(); // stripped before the engine ever saw it
      } finally {
        await bridge.close();
      }
    });

    it('destroys the upstream request when the downstream response closes before it finished', async () => {
      const socketPath = join(dir, 'cancel.sock');
      let upstreamClosed = false;
      serverOn(socketPath, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        req.on('close', () => { upstreamClosed = true; });
        // Never ends on its own: only the downstream side closing should end it.
      });
      chmodSync(socketPath, 0o600);
      const bridge = await createUnixSocketHttpBridge(socketPath);
      try {
        const controller = new AbortController();
        const res = await fetch(bridge.url, { signal: controller.signal });
        const reader = res.body!.getReader();
        await reader.read(); // the first chunk, so the connection is definitely established
        controller.abort();
        await reader.cancel().catch(() => {});
        await vi.waitFor(() => expect(upstreamClosed).toBe(true), { timeout: 2_000 });
      } finally {
        await bridge.close();
      }
    });
  });
});
