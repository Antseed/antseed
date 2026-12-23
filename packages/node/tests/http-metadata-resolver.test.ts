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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HttpMetadataResolver', () => {
  it('uses a bounded default response size', () => {
    expect(MAX_METADATA_HTTP_RESPONSE_SIZE).toBe(256 * 1024);
  });

  it('fetches metadata from the single endpoint regardless of announced version', async () => {
    const metadata = buildMetadata({ version: 11 });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
    });

    const resolved = await resolver.resolve({ host: '1.1.1.1', port: 6882 });

    expect(resolved).toEqual(expect.objectContaining({ version: 11 }));
    expect(fetchMock).toHaveBeenCalledWith(
      'http://1.1.1.1:6882/metadata',
      expect.objectContaining({
        method: 'GET',
        redirect: 'manual',
        headers: { [METADATA_VERSION_HEADER]: String(METADATA_VERSION) },
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('asks for an older version when told to', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(buildMetadata({ version: 20 })), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await new HttpMetadataResolver({ metadataVersion: 20 }).resolve({ host: '1.1.1.1', port: 6882 });
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({ [METADATA_VERSION_HEADER]: '20' });
  });

  it('limits concurrent metadata fetches', async () => {
    let active = 0;
    let peak = 0;
    const releaseQueue: Array<() => void> = [];
    const fetchMock = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        releaseQueue.push(() => {
          active -= 1;
          resolve();
        });
      });
      return new Response(JSON.stringify(buildMetadata()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(peak).toBe(2);

    releaseQueue.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    while (releaseQueue.length > 0) {
      releaseQueue.shift()?.();
    }
    const results = await Promise.all(pending);
    expect(results.every((result) => result !== null)).toBe(true);
  });

  it('rejects metadata exceeding the configured content length limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(buildMetadata()), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-length': '101',
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      maxResponseBytes: 100,
    });

    await expect(resolver.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
  });

  it('stops reading streamed metadata after the response limit and cancels the reader', async () => {
    let cancelled = false;
    let pullCount = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        controller.enqueue(new Uint8Array(60).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      maxResponseBytes: 100,
    });

    await expect(resolver.resolve({ host: '1.1.1.1', port: 6882 })).resolves.toBeNull();
    expect(cancelled).toBe(true);
    expect(pullCount).toBeLessThanOrEqual(3);
  });

  it('refuses 3xx redirects and marks endpoint failure cooldown', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
    });
    const peer = { host: '203.0.113.20', port: 6882 };

    await expect(resolver.resolve(peer)).resolves.toBeNull();
    await expect(resolver.resolve(peer)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://203.0.113.20:6882/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('blocks private, loopback, link-local, CGNAT, special IPv6, localhost, and invalid endpoints before fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
    });

    const blockedEndpoints = [
      { host: '127.0.0.1', port: 6882 },
      { host: '10.0.0.5', port: 6882 },
      { host: '172.16.0.1', port: 6882 },
      { host: '192.168.1.10', port: 6882 },
      { host: '169.254.169.254', port: 6882 },
      { host: '100.64.0.1', port: 6882 },
      { host: '0.0.0.0', port: 6882 },
      { host: '0x7f000001', port: 6882 },
      { host: '2130706433', port: 6882 },
      { host: 'localhost', port: 6882 },
      { host: 'sub.localhost.', port: 6882 },
      { host: '::1', port: 6882 },
      { host: '[::1]', port: 6882 },
      { host: '::ffff:127.0.0.1', port: 6882 },
      { host: 'fc00::1', port: 6882 },
      { host: 'fe80::1', port: 6882 },
      { host: '64:ff9b:1::1', port: 6882 },
      { host: '2002:7f00:0001::1', port: 6882 },
      { host: '[example.com]', port: 6882 },
      { host: '[1.1.1.1]', port: 6882 },
      { host: '1.1.1.1/evil', port: 6882 },
      { host: 'user@1.1.1.1', port: 6882 },
      { host: '1.1.1.1?x=1', port: 6882 },
      { host: '1.1.\r\n1.1', port: 6882 },
      { host: '', port: 6882 },
      { host: '1.1.1.1', port: 0 },
      { host: '1.1.1.1', port: 70_000 },
    ];

    for (const endpoint of blockedEndpoints) {
      await expect(resolver.resolve(endpoint), `${endpoint.host}:${endpoint.port}`).resolves.toBeNull();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows private endpoints when allowPrivateAddresses is true and skips DNS guard', async () => {
    const metadata = buildMetadata();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const lookupFn = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      allowPrivateAddresses: true,
      lookupFn,
    });

    const resolved = await resolver.resolve({ host: '127.0.0.1', port: 6882 });
    expect(resolved).toEqual(expect.objectContaining({ peerId: metadata.peerId }));
    expect(lookupFn).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:6882/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('canonicalizes bracketed and unbracketed IPv6 hosts into the same URL and cooldown key', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
    });

    await expect(resolver.resolve({ host: '2001:4860:4860::8888', port: 6882 })).resolves.toBeNull();
    await expect(resolver.resolve({ host: '[2001:4860:4860::8888]', port: 6882 })).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://[2001:4860:4860::8888]:6882/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('rejects hostnames whose DNS answers include any private or loopback IP before calling fetch', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(buildMetadata()), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const lookupFn = vi.fn()
      .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
      .mockResolvedValueOnce([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.9', family: 4 },
      ])
      .mockResolvedValueOnce([{ address: '198.51.100.20', family: 4 }])
      .mockResolvedValueOnce([{ address: '2001:4860:4860::8888', family: 6 }]);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      lookupFn,
    });

    await expect(resolver.resolve({ host: 'rebind.seller.example', port: 6882 })).resolves.toBeNull();
    await expect(resolver.resolve({ host: 'mixed.seller.example', port: 6882 })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const ok = await resolver.resolve({ host: 'public.seller.example', port: 6882 });
    expect(ok).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://198.51.100.20:6882/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(lookupFn).toHaveBeenCalledTimes(3);

    const okV6 = await resolver.resolve({ host: 'public-v6.seller.example', port: 6882 });
    expect(okV6).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://[2001:4860:4860::8888]:6882/metadata',
      expect.objectContaining({ redirect: 'manual' }),
    );
    expect(lookupFn).toHaveBeenCalledTimes(4);
  });

  it('aborts stalled DNS at timeoutMs, releases the concurrency slot, and never calls fetch on late DNS resolution', async () => {
    vi.useFakeTimers();

    let resolveStalledDns!: (records: Array<{ address: string; family: number }>) => void;
    const lookupFn = vi.fn(() => new Promise<Array<{ address: string; family: number }>>((resolve) => {
      resolveStalledDns = resolve;
    }));
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(buildMetadata()), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      maxConcurrent: 1,
      lookupFn,
    });

    const stalledPromise = resolver.resolve({ host: 'stalled.seller.example', port: 6882 });
    const queuedPromise = resolver.resolve({ host: '1.1.1.1', port: 6882 });

    await vi.advanceTimersByTimeAsync(99);
    expect(fetchMock).not.toHaveBeenCalled();

    // At timeoutMs, the stalled DNS lookup times out and releases the single slot to the queued peer.
    await vi.advanceTimersByTimeAsync(2);
    await expect(stalledPromise).resolves.toBeNull();
    const queuedResult = await queuedPromise;
    expect(queuedResult).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://1.1.1.1:6882/metadata',
      expect.any(Object),
    );

    // Late DNS completion must never trigger a late fetch.
    resolveStalledDns([{ address: '93.184.216.34', family: 4 }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shares a single timeout deadline across DNS lookup and fetch', async () => {
    vi.useFakeTimers();

    const lookupFn = vi.fn(() => new Promise<Array<{ address: string; family: number }>>((resolve) => {
      setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 60);
    }));
    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => reject(capturedSignal!.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 0,
      lookupFn,
    });

    const pending = resolver.resolve({ host: 'slow-dns-slow-http.example', port: 6882 });

    await vi.advanceTimersByTimeAsync(60);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal?.aborted).toBe(false);

    // Only 40ms remain on the single 100ms deadline.
    await vi.advanceTimersByTimeAsync(39);
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(capturedSignal?.aborted).toBe(true);
    await expect(pending).resolves.toBeNull();
  });

  it('does not put a throttled (429) endpoint into failure cooldown', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":"too many requests"}', { status: 429, headers: { 'Retry-After': '30' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(buildMetadata()), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 60_000 });
    const peer = { host: '84.228.226.179', port: 6882 };

    expect(await resolver.resolve(peer)).toBeNull();
    expect(await resolver.resolve(peer)).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches failed endpoints for the configured cooldown', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
    });
    const peer = { host: '84.228.226.179', port: 6882 };

    const first = await resolver.resolve(peer);
    const second = await resolver.resolve(peer);

    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not skip other ports for the same host after one port fails', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries an endpoint after cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const metadata = buildMetadata();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(metadata), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('increases endpoint cooldown across consecutive failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);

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
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('probes a failed endpoint before a long cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const metadata = buildMetadata();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify(metadata), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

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
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores serverDateMs smuggled in the JSON body when no HTTP Date header is sent', async () => {
    const metadata = buildMetadata({ serverDateMs: 12345 });
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(metadata), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 0 });
    const resolved = await resolver.resolve({ host: '203.0.113.15', port: 6882 });

    expect(resolved).not.toBeNull();
    expect(resolved?.serverDateMs).toBeUndefined();
  });

  it('populates serverDateMs from a valid HTTP Date header and strips it when invalid', async () => {
    const validDate = 'Wed, 01 Jan 2026 00:00:00 GMT';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(buildMetadata({ serverDateMs: 999 })), {
          status: 200,
          headers: { 'content-type': 'application/json', date: validDate },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(buildMetadata({ serverDateMs: 999 })), {
          status: 200,
          headers: { 'content-type': 'application/json', date: 'not-a-date' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 0 });
    const withDate = await resolver.resolve({ host: '203.0.113.16', port: 6882 });
    const withBadDate = await resolver.resolve({ host: '203.0.113.17', port: 6882 });

    expect(withDate?.serverDateMs).toBe(Date.parse(validDate));
    expect(withBadDate?.serverDateMs).toBeUndefined();
  });

  it('rejects non-object JSON metadata payloads and cancels late responses after timeout', async () => {
    vi.useFakeTimers();

    const nonObjectFetch = vi.fn()
      .mockResolvedValueOnce(new Response('null', { status: 200 }))
      .mockResolvedValueOnce(new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', nonObjectFetch);
    const jsonResolver = new HttpMetadataResolver({ timeoutMs: 100, failureCooldownMs: 0 });
    await expect(jsonResolver.resolve({ host: '203.0.113.30', port: 6882 })).resolves.toBeNull();
    await expect(jsonResolver.resolve({ host: '203.0.113.31', port: 6882 })).resolves.toBeNull();

    // Late fetch resolution after timeout must cancel the late response body to avoid leaking sockets.
    let resolveLateFetch!: (res: Response) => void;
    let markBodyCancelled!: () => void;
    const bodyCancelled = new Promise<void>((resolve) => { markBodyCancelled = resolve; });
    const lateStream = new ReadableStream<Uint8Array>({
      cancel() {
        markBodyCancelled();
      },
    });
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveLateFetch = resolve;
    })));
    const timeoutResolver = new HttpMetadataResolver({ timeoutMs: 50, failureCooldownMs: 0 });
    const timedOut = timeoutResolver.resolve({ host: '203.0.113.32', port: 6882 });
    await vi.advanceTimersByTimeAsync(51);
    await expect(timedOut).resolves.toBeNull();

    resolveLateFetch(new Response(lateStream, { status: 200 }));
    await bodyCancelled;
  });

  it('backs off DNS-blocked hostnames via failure cooldown to avoid repeated DNS churn', async () => {
    const lookupFn = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const resolver = new HttpMetadataResolver({
      timeoutMs: 100,
      failureCooldownMs: 60_000,
      lookupFn,
    });
    const peer = { host: 'dns-blocked.seller.example', port: 6882 };

    await expect(resolver.resolve(peer)).resolves.toBeNull();
    await expect(resolver.resolve(peer)).resolves.toBeNull();
    expect(lookupFn).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('releases the concurrency slot promptly when body cancel() never settles on redirect, non-OK, or oversized responses', async () => {
    vi.useFakeTimers();
    const metadata = buildMetadata();
    const metadataJson = JSON.stringify(metadata);
    const maxResponseBytes = Buffer.byteLength(metadataJson, 'utf8') + 64;
    const makeNeverSettlingBody = () => {
      const cancelSpy = vi.fn(() => new Promise<void>(() => {}));
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(maxResponseBytes + 64).fill(0x78));
        },
        cancel: cancelSpy,
      });
      return { stream, cancelSpy };
    };
    const okResponse = (): Response => new Response(metadataJson, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

    const cases: Array<{ label: string; badResponse: () => { response: Response; cancelSpy: ReturnType<typeof vi.fn> } }> = [
      {
        label: 'redirect',
        badResponse: () => {
          const { stream, cancelSpy } = makeNeverSettlingBody();
          return {
            response: new Response(stream, {
              status: 302,
              headers: { location: 'http://127.0.0.1:80/secret' },
            }),
            cancelSpy,
          };
        },
      },
      {
        label: 'non-OK',
        badResponse: () => {
          const { stream, cancelSpy } = makeNeverSettlingBody();
          return { response: new Response(stream, { status: 503 }), cancelSpy };
        },
      },
      {
        label: 'oversized content-length',
        badResponse: () => {
          const { stream, cancelSpy } = makeNeverSettlingBody();
          return {
            response: new Response(stream, {
              status: 200,
              headers: { 'content-length': String(maxResponseBytes + 1000) },
            }),
            cancelSpy,
          };
        },
      },
      {
        label: 'oversized streamed body',
        badResponse: () => {
          const { stream, cancelSpy } = makeNeverSettlingBody();
          return {
            response: new Response(stream, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
            cancelSpy,
          };
        },
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i]!;
      const { response: badRes, cancelSpy } = testCase.badResponse();
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(badRes)
        .mockResolvedValueOnce(okResponse());
      vi.stubGlobal('fetch', fetchMock);

      const resolver = new HttpMetadataResolver({
        maxConcurrent: 1,
        timeoutMs: 50,
        failureCooldownMs: 0,
        maxResponseBytes,
      });

      let firstSettled = false;
      let secondResult: PeerMetadata | null | undefined;
      const firstPromise = resolver.resolve({ host: `203.0.113.${40 + i * 2}`, port: 6882 }).then((val) => {
        firstSettled = true;
        return val;
      });
      const secondPromise = resolver.resolve({ host: `203.0.113.${41 + i * 2}`, port: 6882 }).then((val) => {
        secondResult = val;
        return val;
      });

      // Advance strictly BEFORE the 50ms timeout deadline to prove slot release is immediate, not timeout-driven.
      await vi.advanceTimersByTimeAsync(10);
      expect(cancelSpy, `${testCase.label}: body cancel() must be invoked`).toHaveBeenCalledTimes(1);
      expect(firstSettled, `${testCase.label}: first lookup must settle before the 50ms deadline`).toBe(true);
      expect(secondResult, `${testCase.label}: queued lookup must acquire released slot and succeed before the 50ms deadline`).toEqual(
        expect.objectContaining({ peerId: metadata.peerId }),
      );
      await expect(firstPromise).resolves.toBeNull();
      await expect(secondPromise).resolves.toEqual(expect.objectContaining({ peerId: metadata.peerId }));
    }
  });
});
