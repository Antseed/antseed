import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AntsContext } from './context.js';
import type { PoolView } from '../api-types.js';
import { AntscanIndexer, parseVerifications, VERIFICATIONS_TTL_MS } from './indexer.js';
import { attachVerification, loadV2Multipliers, poolVerification, verificationServiceUrl } from './pool-verification.js';

const HASH = `0x${'AB'.repeat(32)}`;

describe('parseVerifications', () => {
  const raw = { verifications: { providers: [
    { agentId: '52894', verifiedCount: 10, diffCount: 1, services: [
      { service: 'model-a', serviceHash: HASH, verdict: 'SAME' },
      { service: 'model-b', serviceHash: `0x${'cd'.repeat(32)}`, verdict: 'DIFF' },
      { service: 'model-c', serviceHash: `0x${'ef'.repeat(32)}`, verdict: 'UNDETERMINED' },
      { service: 'broken', serviceHash: '0x12', verdict: 'DIFF' },
    ] },
    { agentId: '7', services: [{ service: 'x', serviceHash: HASH, verdict: 'diff' }] },
    { agentId: 'peer:abc', verifiedCount: 3 },
    { agentId: '0', verifiedCount: 3 },
  ] } };

  it('keys providers by agent id and keeps their counts and service verdicts', () => {
    const parsed = parseVerifications(raw, 'https://scan');
    expect([...parsed.providers.keys()]).toEqual([52894, 7]);
    expect(parsed.providers.get(52894)).toMatchObject({ sameCount: 10, diffCount: 1 });
    expect(parsed.providers.get(52894)!.services.map(s => s.service)).toEqual(['model-a', 'model-b', 'model-c']);
    expect(parsed.providers.get(52894)!.services[0]!.serviceHash).toBe(HASH.toLowerCase());
    // Without explorer counts, verdicts are counted from the services.
    expect(parsed.providers.get(7)).toMatchObject({ sameCount: 0, diffCount: 1 });
  });

  it('rejects a response without providers', () => {
    expect(() => parseVerifications({ verifications: {} }, 'https://scan')).toThrow();
    expect(() => parseVerifications(null, 'https://scan')).toThrow();
  });

  it('builds per-service links and omits sellers without a SAME or DIFF verdict', () => {
    const parsed = parseVerifications(raw, 'https://scan/');
    expect(verificationServiceUrl('https://scan/', 52894, HASH)).toBe(`https://scan/verification-service/52894~${HASH.toLowerCase()}`);
    const v2 = { policyActive: true, agents: new Map([[52894, 11_600]]) };
    expect(poolVerification(52894, parsed, v2)).toEqual({
      sameCount: 10, diffCount: 1, pointsMultiplierBps: 11_600,
      sameServices: [{ service: 'model-a', url: `https://scan/verification-service/52894~${HASH.toLowerCase()}` }],
      diffServices: [{ service: 'model-b', url: `https://scan/verification-service/52894~0x${'cd'.repeat(32)}` }],
    });
    expect(poolVerification(52894, parsed, null)?.pointsMultiplierBps).toBeNull();
    const empty = { baseUrl: 'https://scan', providers: new Map([[9, { agentId: 9, sameCount: 0, diffCount: 0, services: [] }]]) };
    expect(poolVerification(9, empty, v2)).toBeUndefined();
    expect(poolVerification(404, parsed, v2)).toBeUndefined();
  });

  it('leaves views untouched when the read failed', () => {
    const view = { agentId: 52894 } as PoolView;
    const v2 = { policyActive: true, agents: new Map([[52894, 11_600]]) };
    attachVerification([view], null, v2);
    expect(view.verification).toBeUndefined();
    attachVerification([view], parseVerifications(raw, 'https://scan'), v2);
    expect(view.verification?.pointsMultiplierBps).toBe(11_600);
  });
});

describe('AntscanIndexer.verifications', () => {
  afterEach(() => { vi.useRealTimers(); });
  const providers = [{ agentId: '1', verifiedCount: 2, diffCount: 0, services: [] }];
  const body = () => new Response(JSON.stringify({ providers }));

  it('reads once per TTL and survives wallet invalidation', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>().mockImplementation(async () => body());
    const indexer = new AntscanIndexer('https://scan', request);
    await indexer.verifications();
    indexer.invalidate();
    await indexer.verifications();
    expect(request).toHaveBeenCalledTimes(1);
    expect(String(request.mock.calls[0]![0])).toBe('https://scan/api/verifications/verdicts');
    vi.advanceTimersByTime(VERIFICATIONS_TTL_MS);
    await indexer.verifications();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('waits a minute before retrying a failed read', async () => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 400 })).mockImplementation(async () => body());
    const indexer = new AntscanIndexer('https://scan', request);
    await expect(indexer.verifications()).rejects.toThrow();
    await expect(indexer.verifications()).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect((await indexer.verifications()).providers.get(1)?.sameCount).toBe(2);
  });

  it('falls back to the full verification view where Antscan has no verdicts endpoint', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ verifications: { providers } })));
    const indexer = new AntscanIndexer('https://scan', request);
    expect((await indexer.verifications()).providers.get(1)?.sameCount).toBe(2);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual(['https://scan/api/verifications/verdicts', 'https://scan/api/views/verifications']);
  });
});

describe('verification registry multipliers', () => {
  const raw = { providers: [{ agentId: '7', verifiedCount: 1, diffCount: 0, services: [{ service: 'model-a', serviceHash: HASH, verdict: 'SAME' }] }] };
  const REGISTRY = `0x${'0a'.repeat(20)}`;
  const POLICY = `0x${'0b'.repeat(20)}`;
  const context = (chain: Record<string, unknown>, call: () => Promise<string>) => ({
    chain: { evmChainId: 8453, ...chain }, requirePools: () => ({ provider: { call } }),
  }) as unknown as AntsContext;
  const down = async () => { throw new Error('rpc down'); };

  it('takes the multiplier from the registry while the points policy is active', () => {
    const parsed = parseVerifications(raw, 'https://explorer.example');
    const v2 = { policyActive: true, agents: new Map([[7, 4_000]]) };
    expect(poolVerification(7, parsed, v2)!.pointsMultiplierBps).toBe(4_000);
    // An agent the registry read did not answer for shows none.
    expect(poolVerification(7, parsed, { ...v2, agents: new Map() })!.pointsMultiplierBps).toBeNull();
    // An inactive policy passes points through unchanged, so no multiplier is shown.
    expect(poolVerification(7, parsed, { ...v2, policyActive: false })!.pointsMultiplierBps).toBeNull();
  });

  it('keeps the verdicts without a multiplier when the read fails', async () => {
    const v2 = await loadV2Multipliers(context({ verificationRegistryAddress: REGISTRY, verificationPointsPolicyV2Address: POLICY }, down), [7]);
    expect(v2).toBeNull();
    expect(poolVerification(7, parseVerifications(raw, 'https://explorer.example'), v2)).toMatchObject({ sameCount: 1, pointsMultiplierBps: null });
  });

  it('reads nothing unless both contracts are configured', async () => {
    const call = vi.fn(down);
    expect(await loadV2Multipliers(context({}, call), [7])).toBeNull();
    expect(await loadV2Multipliers(context({ verificationRegistryAddress: REGISTRY }, call), [7])).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });
});
