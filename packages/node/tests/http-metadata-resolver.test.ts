import { EventEmitter } from 'node:events';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpMetadataResolver, MAX_METADATA_HTTP_RESPONSE_SIZE } from '../src/discovery/http-metadata-resolver.js';
import { METADATA_VERSION, METADATA_VERSION_HEADER, type PeerMetadata } from '../src/discovery/peer-metadata.js';

function buildMetadata(overrides?: Partial<PeerMetadata>): PeerMetadata {
  return {
    peerId: 'a'.repeat(40) as any,
    version: METADATA_VERSION,
    providers: [
      {
        provider: 'anthropic',
        services: ['claude-3-opus'],
        defaultPricing: {
          inputUsdPerMillion: 15,
          outputUsdPerMillion: 75,
        },
        maxConcurrency: 10,
        currentLoad: 0,
      },
    ],
    region: 'test',
    timestamp: Date.now(),
    signature: 'b'.repeat(128),
    ...overrides,
  };
}

type MockHttpResponse = {
  statusCode: number;
  headers?: http.IncomingHttpHeaders;
  body?: string | Buffer;
  chunks?: Array<string | Buffer>;
  onStats?: (stats: { destroyedBeforeBody: boolean; destroyed: boolean; chunksDelivered: number }) => void;
};

function stubHttpRequest(
  handler: (options: http.RequestOptions) => Promise<MockHttpResponse> | MockHttpResponse,
) {
  return vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
    const req = new EventEmitter() as http.ClientRequest;
    let destroyed = false;
    req.destroy = ((err?: Error) => {
      if (destroyed) return req;
      destroyed = true;
      if (err) queueMicrotask(() => req.emit('error', err));
      return req;
    }) as http.ClientRequest['destroy'];
    req.end = (() => {
      void Promise.resolve().then(() => handler(options)).then(
        (reply) => {
          if (destroyed) return;
          const res = new EventEmitter() as http.IncomingMessage;
          res.statusCode = reply.statusCode;
          res.headers = reply.headers ?? {};
          res.complete = false;
          let resDestroyed = false;
          res.destroy = (() => {
            resDestroyed = true;
            return res;
          }) as http.IncomingMessage['destroy'];
          req.emit('response', res);
          const destroyedBeforeBody = resDestroyed || destroyed;
          let chunksDelivered = 0;
          const payloads = reply.chunks ?? (reply.body !== undefined ? [reply.body] : []);
          for (const part of payloads) {
            if (resDestroyed || destroyed) break;
            const buf = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
            if (buf.byteLength > 0) {
              chunksDelivered += 1;
              res.emit('data', buf);
            }
          }
          reply.onStats?.({ destroyedBeforeBody, destroyed: resDestroyed || destroyed, chunksDelivered });
          if (resDestroyed || destroyed) return;
          res.complete = true;
          res.emit('end');
        },
        (err) => {
          if (!destroyed) req.emit('error', err instanceof Error ? err : new Error(String(err)));
        },
      );
      return req;
    }) as http.ClientRequest['end'];
    return req;
  }) as typeof http.request);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HttpMetadataResolver', () => {
  it('uses a bounded default response size', () => {
    expect(MAX_METADATA_HTTP_RESPONSE_SIZE).toBe(256 * 1024);
  });

  it('fetches metadata from the single endpoint regardless of announced version', async () => {
    const metadata = buildMetadata({ version: 11 });
    const requestMock = stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(metadata),
    }));

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
    });

    const resolved = await resolver.resolve({ host: '1.1.1.1', port: 6882 });

    expect(resolved).toEqual(expect.objectContaining({ version: 11 }));
    expect(requestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '1.1.1.1',
        port: 6882,
        path: '/metadata',
        method: 'GET',
        headers: expect.objectContaining({ [METADATA_VERSION_HEADER]: String(METADATA_VERSION) }),
      }),
    );
  });

  it('limits concurrent metadata fetches', async () => {
    let active = 0;
    let peak = 0;
    const releaseQueue: Array<() => void> = [];
    const requestMock = stubHttpRequest(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        releaseQueue.push(() => {
          active -= 1;
          resolve();
        });
      });
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildMetadata()),
      };
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      maxConcurrent: 2,
      failureCooldownMs: 0,
    });

    const pending = [
      resolver.resolve({ host: '1.1.1.1', port: 6882 }),
      resolver.resolve({ host: '1.1.1.2', port: 6882 }),
      resolver.resolve({ host: '1.1.1.3', port: 6882 }),
    ];

    await Promise.resolve();
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(peak).toBe(2);

    releaseQueue.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestMock).toHaveBeenCalledTimes(3);

    while (releaseQueue.length > 0) {
      releaseQueue.shift()?.();
    }
    const results = await Promise.all(pending);
    expect(results.every((result) => result !== null)).toBe(true);
  });

  it('rejects metadata exceeding the configured content length limit before reading body chunks', async () => {
    let observed = { destroyedBeforeBody: false, destroyed: false, chunksDelivered: -1 };
    // Actual body is valid JSON under the limit, so removing the header guard would parse and succeed.
    const smallValidJson = JSON.stringify({ peerId: 'a'.repeat(40), version: METADATA_VERSION, providers: [] });
    expect(Buffer.byteLength(smallValidJson)).toBeLessThan(100);

    stubHttpRequest(() => ({
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': '101',
      },
      body: smallValidJson,
      onStats: (stats) => { observed = stats; },
    }));

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      maxResponseBytes: 100,
    });

    await expect(resolver.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
    expect(observed.destroyedBeforeBody).toBe(true);
    expect(observed.chunksDelivered).toBe(0);
  });

  it('stops reading streamed metadata after the response limit before remaining chunks arrive', async () => {
    let observed = { destroyedBeforeBody: false, destroyed: false, chunksDelivered: -1 };
    // Valid JSON split into 4 chunks without Content-Length; removing the stream guard would parse and succeed.
    const validJson = JSON.stringify(buildMetadata());
    expect(Buffer.byteLength(validJson)).toBeGreaterThan(150);
    const chunks = [
      validJson.slice(0, 50),
      validJson.slice(50, 100),
      validJson.slice(100, 150),
      validJson.slice(150),
    ];

    stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      chunks,
      onStats: (stats) => { observed = stats; },
    }));

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      maxResponseBytes: 120,
    });

    await expect(resolver.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
    expect(observed.destroyedBeforeBody).toBe(false);
    expect(observed.destroyed).toBe(true);
    expect(observed.chunksDelivered).toBe(3);
  });

  it('decodes gzip, wrapped deflate, raw deflate, and brotli metadata responses and enforces the cap on decompressed bytes', async () => {
    const metadata = buildMetadata();
    const raw = Buffer.from(JSON.stringify(metadata), 'utf8');

    for (const [label, encoding, compressed] of [
      ['gzip', 'gzip', zlib.gzipSync(raw)],
      ['wrapped-deflate', 'deflate', zlib.deflateSync(raw)],
      ['raw-deflate', 'deflate', zlib.deflateRawSync(raw)],
      ['br', 'br', zlib.brotliCompressSync(raw)],
    ] as const) {
      stubHttpRequest(() => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': encoding },
        // Deliver 1-byte header + remainder to exercise multi-chunk header detection on deflate.
        chunks: [compressed.subarray(0, 1), compressed.subarray(1)],
      }));
      const resolver = new HttpMetadataResolver({ timeoutMs: 200, failureCooldownMs: 0 });
      const resolved = await resolver.resolve({ host: '1.1.1.1', port: 6882 });
      expect(resolved?.peerId, label).toBe(metadata.peerId);
      vi.restoreAllMocks();
    }

    // Zip-bomb check: compressed wire size is under maxResponseBytes, but decoded JSON exceeds it.
    const inflatedPayload = Buffer.from(JSON.stringify(buildMetadata({ displayName: 'x'.repeat(2_000) })), 'utf8');
    const bomb = zlib.gzipSync(inflatedPayload);
    expect(bomb.byteLength).toBeLessThan(500);
    expect(inflatedPayload.byteLength).toBeGreaterThan(500);

    stubHttpRequest(() => ({
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(bomb.byteLength),
      },
      body: bomb,
    }));
    const bounded = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 0,
      maxResponseBytes: 500,
    });
    await expect(bounded.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
  });

  it('decodes stacked content encodings in reverse order and isolates intermediate-size and stage-count limits', async () => {
    const metadata = buildMetadata();
    const raw = Buffer.from(JSON.stringify(metadata), 'utf8');

    // Valid 5-stage stacked response (matches encodings accepted by fetch).
    const fiveStage = zlib.brotliCompressSync(
      zlib.gzipSync(
        zlib.brotliCompressSync(
          zlib.deflateRawSync(
            zlib.gzipSync(raw),
          ),
        ),
      ),
    );
    stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'identity, gzip, deflate, br, gzip, br' },
      body: fiveStage,
    }));
    const resolver = new HttpMetadataResolver({ timeoutMs: 500, failureCooldownMs: 0 });
    expect((await resolver.resolve({ host: '1.1.1.1', port: 6882 }))?.peerId).toBe(metadata.peerId);
    vi.restoreAllMocks();

    // Isolated intermediate-stage size check: valid gzip with a 2KB RFC 1952 FCOMMENT wrapped in Brotli.
    // Wire size and final decoded JSON both fit under maxResponseBytes; ONLY the intermediate stage exceeds it.
    const baseGzip = zlib.gzipSync(raw);
    const header = Buffer.from(baseGzip.subarray(0, 10));
    header[3] = (header[3]! | 0x10); // RFC 1952 FCOMMENT flag
    const comment = Buffer.from(`${'a'.repeat(2_000)}\0`, 'ascii');
    const paddedGzip = Buffer.concat([header, comment, baseGzip.subarray(10)]);
    const wire = zlib.brotliCompressSync(paddedGzip);
    expect(zlib.gunzipSync(zlib.brotliDecompressSync(wire)).equals(raw)).toBe(true);
    expect(wire.byteLength).toBeLessThan(500);
    expect(raw.byteLength).toBeLessThan(500);
    expect(paddedGzip.byteLength).toBeGreaterThan(500);

    stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip, br' },
      body: wire,
    }));
    const bounded = new HttpMetadataResolver({ timeoutMs: 500, failureCooldownMs: 0, maxResponseBytes: 500 });
    await expect(bounded.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
    vi.restoreAllMocks();

    // Isolated stage-count limit: exact valid 8-stage control passes; exact valid 9-stage body fails.
    const wrapGzip = (input: Buffer, count: number): Buffer => {
      let buf = input;
      for (let i = 0; i < count; i += 1) buf = zlib.gzipSync(buf);
      return buf;
    };
    const eightStages = wrapGzip(raw, 8);
    stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': Array(8).fill('gzip').join(', ') },
      body: eightStages,
    }));
    expect((await resolver.resolve({ host: '1.1.1.1', port: 6882 }))?.peerId).toBe(metadata.peerId);
    vi.restoreAllMocks();

    const nineStages = wrapGzip(raw, 9);
    stubHttpRequest(() => ({
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-encoding': Array(9).fill('gzip').join(', ') },
      body: nineStages,
    }));
    await expect(resolver.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
  });

  it('normalizes internationalized hostnames to ASCII punycode before constructing HTTP requests', async () => {
    const metadata = buildMetadata();
    let seenHostHeader: string | undefined;
    const server = http.createServer((req, res) => {
      seenHostHeader = req.headers.host;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(metadata));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const lookupFn = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
      const resolver = new HttpMetadataResolver({
        timeoutMs: 500,
        failureCooldownMs: 0,
        allowPrivateAddresses: true,
        lookupFn,
      });

      const resolved = await resolver.resolve({ host: 'münchen.example', port });
      expect(resolved?.peerId).toBe(metadata.peerId);
      expect(lookupFn).toHaveBeenCalledWith('xn--mnchen-3ya.example', { all: true });
      expect(seenHostHeader).toBe(`xn--mnchen-3ya.example:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('accepts UTF-8 BOM-prefixed metadata JSON for plain and compressed responses', async () => {
    const metadata = buildMetadata();
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify(metadata), 'utf8'),
    ]);

    for (const [headers, body] of [
      [{ 'content-type': 'application/json' }, withBom],
      [{ 'content-type': 'application/json', 'content-encoding': 'gzip' }, zlib.gzipSync(withBom)],
    ] as const) {
      stubHttpRequest(() => ({ statusCode: 200, headers, body }));
      const resolver = new HttpMetadataResolver({ timeoutMs: 200, failureCooldownMs: 0 });
      const resolved = await resolver.resolve({ host: '1.1.1.1', port: 6882 });
      expect(resolved?.peerId).toBe(metadata.peerId);
      vi.restoreAllMocks();
    }
  });

  it('releases the concurrency slot immediately on HTTP 101 upgrades and silent closes before the timeout deadline', async () => {
    const metadata = buildMetadata();
    const upgradeServer = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      });
    });
    const okServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(metadata));
    });

    await new Promise<void>((resolve) => upgradeServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => okServer.listen(0, '127.0.0.1', resolve));
    const upgradePort = (upgradeServer.address() as net.AddressInfo).port;
    const okPort = (okServer.address() as net.AddressInfo).port;

    try {
      const startedAt = Date.now();
      const resolver = new HttpMetadataResolver({
        timeoutMs: 10_000,
        failureCooldownMs: 0,
        maxConcurrent: 1,
        allowPrivateAddresses: true,
      });

      const [upgraded, queued] = await Promise.all([
        resolver.resolve({ host: '127.0.0.1', port: upgradePort }),
        resolver.resolve({ host: '127.0.0.1', port: okPort }),
      ]);
      expect(upgraded).toBeNull();
      expect(queued?.peerId).toBe(metadata.peerId);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await new Promise<void>((resolve) => upgradeServer.close(() => resolve()));
      await new Promise<void>((resolve) => okServer.close(() => resolve()));
    }

    // With fake timers, verify both 'close' and 'upgrade' release the slot BEFORE advancing to the deadline.
    for (const event of ['close', 'upgrade'] as const) {
      vi.useFakeTimers();
      let secondStarted = false;
      let firstReq: EventEmitter | undefined;
      let socketDestroyed = false;

      vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
        const req = new EventEmitter() as http.ClientRequest;
        req.destroy = (() => req) as http.ClientRequest['destroy'];
        req.end = (() => {
          if (options.host === '1.1.1.1') {
            firstReq = req;
          } else {
            secondStarted = true;
            queueMicrotask(() => {
              const res = new EventEmitter() as http.IncomingMessage;
              res.statusCode = 200;
              res.headers = { 'content-type': 'application/json' };
              res.complete = true;
              res.destroy = (() => res) as http.IncomingMessage['destroy'];
              req.emit('response', res);
              res.emit('data', Buffer.from(JSON.stringify(metadata), 'utf8'));
              res.emit('end');
            });
          }
          return req;
        }) as http.ClientRequest['end'];
        return req;
      }) as typeof http.request);

      const resolver = new HttpMetadataResolver({ timeoutMs: 10_000, failureCooldownMs: 0, maxConcurrent: 1 });
      const firstPromise = resolver.resolve({ host: '1.1.1.1', port: 6882 });
      const secondPromise = resolver.resolve({ host: '1.1.1.2', port: 6882 });
      await Promise.resolve();
      expect(firstReq).toBeDefined();
      expect(secondStarted).toBe(false);

      if (event === 'close') {
        firstReq!.emit('close');
      } else {
        firstReq!.emit('upgrade', {} as http.IncomingMessage, { destroy: () => { socketDestroyed = true; } });
        expect(socketDestroyed).toBe(true);
      }

      // Flush microtasks WITHOUT advancing fake timers: queued fetch must start and finish before the 10s deadline.
      const [firstResult, secondResult] = await Promise.all([firstPromise, secondPromise]);
      expect(secondStarted).toBe(true);
      expect(firstResult).toBeNull();
      expect(secondResult?.peerId).toBe(metadata.peerId);
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('recovers from a hung request whose destroy() emits nothing when the timeout deadline fires', async () => {
    vi.useFakeTimers();
    const metadata = buildMetadata();
    let secondStarted = false;

    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
      const req = new EventEmitter() as http.ClientRequest;
      req.destroy = (() => req) as http.ClientRequest['destroy'];
      req.end = (() => {
        if (options.host === '1.1.1.2') {
          secondStarted = true;
          queueMicrotask(() => {
            const res = new EventEmitter() as http.IncomingMessage;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            res.complete = true;
            res.destroy = (() => res) as http.IncomingMessage['destroy'];
            req.emit('response', res);
            res.emit('data', Buffer.from(JSON.stringify(metadata), 'utf8'));
            res.emit('end');
          });
        }
        return req;
      }) as http.ClientRequest['end'];
      return req;
    }) as typeof http.request);

    const resolver = new HttpMetadataResolver({ timeoutMs: 5_000, failureCooldownMs: 0, maxConcurrent: 1 });
    const firstPromise = resolver.resolve({ host: '1.1.1.1', port: 6882 });
    const secondPromise = resolver.resolve({ host: '1.1.1.2', port: 6882 });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(secondStarted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const [timedOut, recovered] = await Promise.all([firstPromise, secondPromise]);
    expect(secondStarted).toBe(true);
    expect(timedOut).toBeNull();
    expect(recovered?.peerId).toBe(metadata.peerId);
  });

  it('releases the concurrency slot immediately when a response disconnects after headers and partial body', async () => {
    vi.useFakeTimers();
    const metadata = buildMetadata();
    let secondStarted = false;
    let firstRes: http.IncomingMessage | undefined;

    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions) => {
      const req = new EventEmitter() as http.ClientRequest;
      req.destroy = (() => req) as http.ClientRequest['destroy'];
      req.end = (() => {
        if (options.host === '1.1.1.1') {
          queueMicrotask(() => {
            const res = new EventEmitter() as http.IncomingMessage;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            res.complete = false;
            res.destroy = (() => res) as http.IncomingMessage['destroy'];
            firstRes = res;
            req.emit('response', res);
            res.emit('data', Buffer.from('{"peerId":', 'utf8'));
          });
        } else {
          secondStarted = true;
          queueMicrotask(() => {
            const res = new EventEmitter() as http.IncomingMessage;
            res.statusCode = 200;
            res.headers = { 'content-type': 'application/json' };
            res.complete = true;
            res.destroy = (() => res) as http.IncomingMessage['destroy'];
            req.emit('response', res);
            res.emit('data', Buffer.from(JSON.stringify(metadata), 'utf8'));
            res.emit('end');
          });
        }
        return req;
      }) as http.ClientRequest['end'];
      return req;
    }) as typeof http.request);

    const resolver = new HttpMetadataResolver({ timeoutMs: 10_000, failureCooldownMs: 0, maxConcurrent: 1 });
    const firstPromise = resolver.resolve({ host: '1.1.1.1', port: 6882 });
    const secondPromise = resolver.resolve({ host: '1.1.1.2', port: 6882 });

    await Promise.resolve();
    await Promise.resolve();
    expect(firstRes).toBeDefined();
    expect(secondStarted).toBe(false);

    // Truncated response closes without completing: queued lookup must run without advancing the 10s timeout.
    firstRes!.emit('close');
    const [truncated, recovered] = await Promise.all([firstPromise, secondPromise]);
    expect(secondStarted).toBe(true);
    expect(truncated).toBeNull();
    expect(recovered?.peerId).toBe(metadata.peerId);
  });

  it('honors configured Undici proxy and explicit proxyUrl while validating targets, NO_PROXY, redirects, and size caps', async () => {
    const metadata = buildMetadata();
    const proxyHits: Array<{ url: string | undefined; host: string | undefined; auth: string | undefined }> = [];
    let proxyMode: 'ok' | 'redirect' | 'oversized' = 'ok';

    const proxyServer = http.createServer((req, res) => {
      proxyHits.push({
        url: req.url,
        host: req.headers.host,
        auth: typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined,
      });
      if (proxyMode === 'redirect') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (proxyMode === 'oversized') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(buildMetadata({ displayName: 'x'.repeat(2_000) })));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(metadata));
    });
    const directServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(metadata));
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => directServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;
    const directPort = (directServer.address() as net.AddressInfo).port;

    const dispatcherKey = Symbol.for('undici.globalDispatcher.1');
    const prevDispatcher = (globalThis as Record<symbol, unknown>)[dispatcherKey];
    const fakeProxyAgent = {
      [Symbol('proxy agent options')]: { uri: `http://127.0.0.1:${proxyPort}/`, protocol: 'http:' },
      [Symbol('proxy headers')]: { 'proxy-authorization': 'Basic dGVzdDp0ZXN0' },
    };

    try {
      // (a) Global Undici ProxyAgent (as installed by system-proxy/node-hook.ts) routes via validated IP literal + original Host.
      (globalThis as Record<symbol, unknown>)[dispatcherKey] = fakeProxyAgent;
      const lookupFn = vi.fn(async (hostname: string) => {
        if (hostname === 'rebind.attacker.example') return [{ address: '127.0.0.1', family: 4 }];
        return [{ address: '198.51.100.20', family: 4 }];
      });
      const proxyResolver = new HttpMetadataResolver({
        timeoutMs: 500,
        failureCooldownMs: 0,
        maxResponseBytes: 512,
        lookupFn,
      });

      const resolved = await proxyResolver.resolve({ host: 'seller.example', port: 6882 });
      expect(resolved?.peerId).toBe(metadata.peerId);
      expect(proxyHits).toEqual([{
        url: 'http://198.51.100.20:6882/metadata',
        host: 'seller.example:6882',
        auth: 'Basic dGVzdDp0ZXN0',
      }]);

      // (b) Blocked literals and DNS-rebound targets are rejected BEFORE contacting the proxy.
      expect(await proxyResolver.resolve({ host: '169.254.169.254', port: 80 })).toBeNull();
      expect(await proxyResolver.resolve({ host: 'rebind.attacker.example', port: 6882 })).toBeNull();
      expect(proxyHits).toHaveLength(1);

      // (c) Redirects and oversized bodies returned via the proxy remain rejected fail-closed.
      proxyMode = 'redirect';
      expect(await proxyResolver.resolve({ host: 'seller.example', port: 6882 })).toBeNull();
      proxyMode = 'oversized';
      expect(await proxyResolver.resolve({ host: 'seller.example', port: 6882 })).toBeNull();

      // (d) Explicit proxyUrl honors NO_PROXY bypasses for matching hosts.
      (globalThis as Record<symbol, unknown>)[dispatcherKey] = prevDispatcher;
      proxyMode = 'ok';
      proxyHits.length = 0;
      const bypassResolver = new HttpMetadataResolver({
        timeoutMs: 500,
        failureCooldownMs: 0,
        allowPrivateAddresses: true,
        proxyUrl: `http://127.0.0.1:${proxyPort}`,
        noProxy: '127.0.0.1,.bypass.example',
        lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      const bypassed = await bypassResolver.resolve({ host: 'direct.bypass.example', port: directPort });
      expect(bypassed?.peerId).toBe(metadata.peerId);
      expect(proxyHits).toHaveLength(0);
    } finally {
      (globalThis as Record<symbol, unknown>)[dispatcherKey] = prevDispatcher;
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => directServer.close(() => resolve()));
    }
  });

  it('defeats 0-TTL DNS rebinding with a single atomic lookup per request', async () => {
    let lookupCalls = 0;
    const dialedIps: string[] = [];
    const metadata = buildMetadata();

    const rebindingLookup = vi.fn(async () => {
      lookupCalls += 1;
      if (lookupCalls === 1) return [{ address: '198.51.100.20', family: 4 }];
      return [{ address: '169.254.169.254', family: 4 }];
    });

    stubHttpRequest((options) => new Promise<MockHttpResponse>((resolve, reject) => {
      expect(options.lookup).toBeTypeOf('function');
      options.lookup!(String(options.host), { all: true }, (err, addresses) => {
        if (err) {
          reject(err);
          return;
        }
        const ips = Array.isArray(addresses)
          ? (addresses as LookupAddress[]).map((entry) => entry.address)
          : [String(addresses)];
        dialedIps.push(...ips);
        resolve({
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(metadata),
        });
      });
    }));

    const resolver = new HttpMetadataResolver({
      timeoutMs: 200,
      failureCooldownMs: 0,
      lookupFn: rebindingLookup,
    });

    const first = await resolver.resolve({ host: 'rebind.attacker.example', port: 6882 });
    expect(first?.peerId).toBe(metadata.peerId);
    expect(rebindingLookup).toHaveBeenCalledTimes(1);
    expect(dialedIps).toEqual(['198.51.100.20']);

    const second = await resolver.resolve({ host: 'rebind.attacker.example', port: 6882 });
    expect(second).toBeNull();
    expect(rebindingLookup).toHaveBeenCalledTimes(2);
    expect(dialedIps).toEqual(['198.51.100.20']);
  });

  it('does not put a throttled (429) endpoint into failure cooldown', async () => {
    let call = 0;
    const requestMock = stubHttpRequest(() => {
      call += 1;
      if (call === 1) {
        return {
          statusCode: 429,
          headers: { 'retry-after': '30' },
          body: '{"error":"too many requests"}',
        };
      }
      return {
        statusCode: 200,
        body: JSON.stringify(buildMetadata()),
      };
    });

    const resolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 60_000 });
    const peer = { host: '84.228.226.179', port: 6882 };

    expect(await resolver.resolve(peer)).toBeNull();
    expect(await resolver.resolve(peer)).not.toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('caches failed endpoints for the configured cooldown', async () => {
    const requestMock = stubHttpRequest(() => {
      throw new Error('network down');
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
    });
    const peer = { host: '84.228.226.179', port: 6882 };

    const first = await resolver.resolve(peer);
    const second = await resolver.resolve(peer);

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(1);
  });

  it('does not skip other ports for the same host after one port fails', async () => {
    const requestMock = stubHttpRequest(() => {
      throw new Error('network down');
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
    });

    // First call on a random ephemeral port fails.
    const first = await resolver.resolve({ host: '18.200.194.8', port: 57882 });
    // Second call on another port of the same host still attempts fetch.
    const second = await resolver.resolve({ host: '18.200.194.8', port: 6882 });

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('retries an endpoint after cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const metadata = buildMetadata();
    let call = 0;
    const requestMock = stubHttpRequest(() => {
      call += 1;
      if (call === 1) throw new Error('offline');
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(metadata),
      };
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 1_000,
    });
    const peer = { host: '147.236.231.105', port: 6882 };

    const first = await resolver.resolve(peer);
    const skipped = await resolver.resolve(peer);
    vi.setSystemTime(new Date('2026-01-01T00:00:01.001Z'));
    const retried = await resolver.resolve(peer);

    expect(first).toBeNull();
    expect(skipped).toBeNull();
    expect(retried).toEqual(expect.objectContaining({
      ...metadata,
      resolvedAtMs: new Date('2026-01-01T00:00:01.001Z').getTime(),
    }));
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('increases endpoint cooldown across consecutive failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const requestMock = stubHttpRequest(() => {
      throw new Error('offline');
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 1_000,
      maxFailureCooldownMs: 10_000,
    });
    const peer = { host: '147.236.231.105', port: 6882 };

    const first = await resolver.resolve(peer); // attempt #1, fail, cooldown=1s
    const firstCooldownSkip = await resolver.resolve(peer); // still in 1s window

    vi.setSystemTime(new Date('2026-01-01T00:00:01.001Z'));
    const second = await resolver.resolve(peer); // attempt #2, fail, cooldown=2s

    vi.setSystemTime(new Date('2026-01-01T00:00:02.500Z'));
    const secondCooldownSkip = await resolver.resolve(peer); // should still be cooling down

    vi.setSystemTime(new Date('2026-01-01T00:00:03.002Z'));
    const third = await resolver.resolve(peer); // attempt #3 allowed

    expect(first).toBeNull();
    expect(firstCooldownSkip).toBeNull();
    expect(second).toBeNull();
    expect(secondCooldownSkip).toBeNull();
    expect(third).toBeNull();
    expect(requestMock).toHaveBeenCalledTimes(3);
  });

  it('probes a failed endpoint before a long cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const metadata = buildMetadata();
    let call = 0;
    const requestMock = stubHttpRequest(() => {
      call += 1;
      if (call === 1) throw new Error('offline');
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(metadata),
      };
    });

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 10_000,
      maxFailureCooldownMs: 10_000,
      recoveryProbeIntervalMs: 2_000,
    });
    const peer = { host: '147.236.231.105', port: 6882 };

    const first = await resolver.resolve(peer);
    const skipped = await resolver.resolve(peer);
    vi.setSystemTime(new Date('2026-01-01T00:00:02.001Z'));
    const probed = await resolver.resolve(peer);

    expect(first).toBeNull();
    expect(skipped).toBeNull();
    expect(probed).toEqual(expect.objectContaining({
      ...metadata,
      resolvedAtMs: new Date('2026-01-01T00:00:02.001Z').getTime(),
    }));
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});
