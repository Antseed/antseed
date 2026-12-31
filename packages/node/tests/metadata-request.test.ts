import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpMetadataResolver, type HttpMetadataResolverConfig } from '../src/discovery/http-metadata-resolver.js';
import { fetchUnpooled } from '../src/discovery/unpooled-http.js';

const BODY = JSON.stringify({ peerId: 'a'.repeat(40) });
const OK = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A TCP server that never closes a connection itself, so an open one is one the resolver kept. */
async function serve(answer: (socket: net.Socket) => void, host = '127.0.0.1') {
  const open = new Set<net.Socket>();
  const seen = { connections: 0, request: '' };
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    seen.connections += 1;
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('end', () => socket.end());
    socket.on('error', () => {});
    socket.once('data', (chunk) => {
      seen.request = chunk.toString();
      answer(socket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  cleanups.push(() => {
    for (const socket of open) socket.destroy();
    server.close();
  });
  return { port: (server.address() as net.AddressInfo).port, open, seen };
}

function resolver(config: HttpMetadataResolverConfig = {}) {
  return new HttpMetadataResolver({ allowPrivateAddresses: true, failureCooldownMs: 0, timeoutMs: 2_000, ...config });
}

/** Writes `chunk` every `everyMs` until the connection closes. */
function repeat(socket: net.Socket, chunk: string, everyMs: number): void {
  const timer = setInterval(() => { if (socket.writable) socket.write(chunk); }, everyMs);
  socket.on('close', () => clearInterval(timer));
}

describe('metadata request', () => {
  it('keeps no connection to an address after its answer', async () => {
    const servers = await Promise.all(Array.from({ length: 5 }, () => serve((socket) => socket.write(OK))));
    const buyer = resolver();
    for (const { port } of servers) expect(await buyer.resolve({ host: '127.0.0.1', port })).not.toBeNull();
    await vi.waitFor(() => expect(servers.map(({ open }) => open.size)).toEqual([0, 0, 0, 0, 0]), { timeout: 1_000 });
    expect(servers.map(({ seen }) => seen.connections)).toEqual([1, 1, 1, 1, 1]);
  });

  it('asks an IPv6 address', async (ctx) => {
    const { port, seen } = await serve((socket) => socket.write(OK), '::1').catch((err: NodeJS.ErrnoException) => {
      // This host has no IPv6 loopback.
      if (err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT') ctx.skip();
      throw err;
    });
    expect(await resolver().resolve({ host: '::1', port })).not.toBeNull();
    expect(seen.request).toMatch(/^GET \/metadata HTTP\/1\.1\r\n/);
    expect(seen.request.toLowerCase()).toContain(`host: [::1]:${port}\r\n`);
  });

  it('connects to the checked address, not to a second lookup of the host name', async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      queueMicrotask(() => this.destroy(new Error('not dialed in a test')));
      return this;
    });
    const lookupFn = vi.fn(async () => [{ address: '198.51.100.20', family: 4 }]);
    expect(await resolver({ allowPrivateAddresses: false, lookupFn }).resolve({ host: 'seller.example', port: 6882 })).toBeNull();
    expect(lookupFn).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
    const target = [connect.mock.calls[0]![0]].flat()[0];
    expect(target).toMatchObject({ host: '198.51.100.20', port: 6882 });
  });

  it('uses no proxy', async () => {
    const seller = await serve((socket) => socket.write(OK));
    const proxy = await serve((socket) => socket.write(OK));
    const direct = http.globalAgent;
    cleanups.push(() => { http.globalAgent = direct; });
    // What NODE_USE_ENV_PROXY=1 sets up at start.
    http.globalAgent = new http.Agent({ proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxy.port}` } } as http.AgentOptions);
    await new Promise<void>((resolve, reject) => {
      http.get(`http://127.0.0.1:${seller.port}/`, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
    expect(proxy.seen.connections, 'the global agent uses the proxy').toBe(1);

    expect(await resolver().resolve({ host: '127.0.0.1', port: seller.port })).not.toBeNull();
    expect(proxy.seen.connections).toBe(1);
    expect(seller.seen.connections).toBe(1);
  });

  it('contacts no port that belongs to another protocol', async () => {
    const request = vi.spyOn(http, 'request').mockImplementation(() => { throw new Error('unexpected request'); });
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    for (const port of [22, 25, 6000, 6667, 10080]) {
      expect(await resolver().resolve({ host: '127.0.0.1', port })).toBeNull();
    }
    expect(request).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['body', `HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n`, ' '],
    ['headers', 'HTTP/1.1 200 OK\r\n', 'x: y\r\n'],
    ['interim answers', '', 'HTTP/1.1 103 Early Hints\r\n\r\n'],
  ])('ends slow %s at the time limit and closes the connection', async (_what, start, more) => {
    const { port, open } = await serve((socket) => {
      if (start) socket.write(start);
      repeat(socket, more, 20);
    });
    const startedAt = Date.now();
    expect(await resolver({ timeoutMs: 200 }).resolve({ host: '127.0.0.1', port })).toBeNull();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(190);
    expect(elapsed).toBeLessThan(1_500);
    await vi.waitFor(() => expect(open.size).toBe(0), { timeout: 1_000 });
  });

  it('stops reading an endless answer at the size limit and closes the connection', async () => {
    let sent = 0;
    const chunk = 'x'.repeat(16 * 1024);
    const { port, open } = await serve((socket) => {
      socket.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n');
      const more = (): void => {
        while (socket.writable) {
          sent += chunk.length;
          if (!socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`)) break;
        }
      };
      socket.on('drain', more);
      more();
    });
    const startedAt = Date.now();
    expect(await resolver({ timeoutMs: 10_000, maxResponseBytes: 64 * 1024 }).resolve({ host: '127.0.0.1', port })).toBeNull();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    await vi.waitFor(() => expect(open.size).toBe(0), { timeout: 1_000 });
    // The rest is what the two sockets buffer, not what was read.
    expect(sent).toBeLessThan(16 * 1024 * 1024);
  });

  it.each([
    ['a status outside 200-599', 'HTTP/1.1 999 Odd\r\nContent-Length: 100\r\n\r\n{'],
    ['a protocol switch', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\nother'],
    ['no content', 'HTTP/1.1 204 No Content\r\n\r\n'],
    ['bytes that are not HTTP', '\x16\x03\x01\x02\x00not http\r\n\r\n'],
    ['too many headers', `HTTP/1.1 200 OK\r\n${'x: y\r\n'.repeat(20_000)}\r\n`],
    ['two different lengths', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{}'],
    ['a compressed body nobody asked for', 'HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 2\r\n\r\n\x1f\x8b'],
  ])('answers null for %s, closes the connection and asks the next address', async (_what, answer) => {
    const odd = await serve((socket) => socket.write(answer, 'latin1'));
    const next = await serve((socket) => socket.write(OK));
    const buyer = resolver({ maxConcurrent: 1, timeoutMs: 3_000 });
    const startedAt = Date.now();
    const [refused, answered] = await Promise.all([odd, next].map(({ port }) => buyer.resolve({ host: '127.0.0.1', port })));
    expect(refused).toBeNull();
    expect(answered).not.toBeNull();
    expect(Date.now() - startedAt, 'the next address does not wait for the time limit').toBeLessThan(1_500);
    await vi.waitFor(() => expect(odd.open.size).toBe(0), { timeout: 1_500 });
  });

  it('rejects when the connection closes without an answer', async () => {
    const { port } = await serve((socket) => socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n'));
    const { signal } = new AbortController();
    await expect(fetchUnpooled(`http://127.0.0.1:${port}/metadata`, { headers: {}, signal })).rejects.toThrow('without an answer');
  });

  it('opens no connection when the signal is already aborted', async () => {
    const { port } = await serve((socket) => socket.write(OK));
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    const signal = AbortSignal.abort();
    await expect(fetchUnpooled(`http://127.0.0.1:${port}/metadata`, { headers: {}, signal })).rejects.toThrow('aborted');
    expect(connect).not.toHaveBeenCalled();
  });

  it('refuses port 0 and allows the default port', async () => {
    const request = vi.spyOn(http, 'request').mockImplementation(() => { throw new Error('requested'); });
    const { signal } = new AbortController();
    await expect(fetchUnpooled('http://127.0.0.1:0/metadata', { headers: {}, signal })).rejects.toThrow('refused port');
    expect(request).not.toHaveBeenCalled();
    for (const url of ['http://127.0.0.1/metadata', 'http://127.0.0.1:80/metadata']) {
      await expect(fetchUnpooled(url, { headers: {}, signal })).rejects.toThrow('requested');
    }
  });

  it.each([
    ['before the answer', ''],
    ['in the headers', 'HTTP/1.1 200 OK\r\nContent-'],
    ['in the body', 'HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"peerId":'],
    ['in the body of a refused answer', 'HTTP/1.1 503 Unavailable\r\nContent-Length: 100\r\n\r\n{'],
  ])('answers null when the peer breaks off %s', async (_what, start) => {
    for (const breakOff of [(s: net.Socket) => s.destroy(), (s: net.Socket) => s.resetAndDestroy()]) {
      const { port } = await serve((socket) => {
        if (start) socket.write(start);
        setTimeout(() => breakOff(socket), 20);
      });
      const startedAt = Date.now();
      expect(await resolver().resolve({ host: '127.0.0.1', port })).toBeNull();
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    }
  });
});
