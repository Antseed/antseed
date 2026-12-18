import { EventEmitter } from 'node:events';
import type { LookupAddress } from 'node:dns';
import http from 'node:http';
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

  it('decodes gzip, deflate, and brotli metadata responses and enforces the cap on decompressed bytes', async () => {
    const metadata = buildMetadata();
    const raw = Buffer.from(JSON.stringify(metadata), 'utf8');

    for (const [encoding, compressed] of [
      ['gzip', zlib.gzipSync(raw)],
      ['deflate', zlib.deflateSync(raw)],
      ['br', zlib.brotliCompressSync(raw)],
    ] as const) {
      stubHttpRequest(() => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': encoding },
        body: compressed,
      }));
      const resolver = new HttpMetadataResolver({ timeoutMs: 200, failureCooldownMs: 0 });
      const resolved = await resolver.resolve({ host: '1.1.1.1', port: 6882 });
      expect(resolved?.peerId, encoding).toBe(metadata.peerId);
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
