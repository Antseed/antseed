import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { multicallRead } from '@antseed/node/payments';
import type { AntsContext } from './context.js';
import type { PoolView } from '../api-types.js';
import { AntscanIndexer, parseVerifications, VERIFICATIONS_TTL_MS } from './indexer.js';
import { attachVerification, loadV2Multipliers, poolVerification, verificationServiceUrl } from './pool-verification.js';

vi.mock('@antseed/node/payments', async original => ({ ...await original<object>(), multicallRead: vi.fn() }));

const HASH = `0x${'AB'.repeat(32)}`;

describe('parseVerifications', () => {
  const v2 = { policyActive: true, agents: new Map([[52894, 11_600]]) };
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
  beforeEach(() => { vi.mocked(multicallRead).mockReset(); });
  const REGISTRY = `0x${'0a'.repeat(20)}`;
  const verified = { baseUrl: 'https://scan', providers: new Map([7, 8].map(agentId => [agentId, { agentId, sameCount: 1, diffCount: 0, services: [] }])) };
  const context = (verificationRegistryAddress?: string) => ({
    chain: { verificationRegistryAddress }, requirePools: () => ({ provider: {} }),
  }) as unknown as AntsContext;
  /** Answers `policyActive` and `agentMultipliers` (by agent id; missing = failed read). */
  const answer = (active: boolean | null, sellers: Record<number, bigint>) => vi.mocked(multicallRead).mockImplementation(async (_provider, requests) =>
    requests.map(({ method, args }) => {
      if (method === 'policyActive') return active === null ? null : [active];
      const seller = sellers[args![0] as number];
      return seller === undefined ? null : [seller, 1n, false];
    }));
  const multiplier = async (agentId: number) =>
    poolVerification(agentId, verified, await loadV2Multipliers(context(REGISTRY), [7, 8]))!.pointsMultiplierBps;

  it('reads the policy flag and every agent from the registry in one multicall', async () => {
    answer(true, { 7: 4_000n, 8: 12_000n });
    expect(await loadV2Multipliers(context(REGISTRY), [7, 8, 7, 0])).toEqual({ policyActive: true, agents: new Map([[7, 4_000], [8, 12_000]]) });
    expect(multicallRead).toHaveBeenCalledTimes(1);
    expect(vi.mocked(multicallRead).mock.calls[0]![1].map(({ target, method, args }) => [target, method, args])).toEqual([
      [REGISTRY, 'policyActive', []], [REGISTRY, 'agentMultipliers', [7]], [REGISTRY, 'agentMultipliers', [8]],
    ]);
  });

  it('shows the seller multiplier only while the registry adjusts points', async () => {
    answer(true, { 7: 4_000n });
    expect(await multiplier(7)).toBe(4_000);
    expect(await multiplier(8)).toBeNull(); // this agent's read failed
    answer(false, { 7: 4_000n });
    expect(await multiplier(7)).toBeNull();
  });

  it('keeps the verdicts without a multiplier when the read fails', async () => {
    answer(null, { 7: 4_000n });
    expect(await loadV2Multipliers(context(REGISTRY), [7])).toBeNull();
    vi.mocked(multicallRead).mockRejectedValue(new Error('rpc down'));
    expect(await loadV2Multipliers(context(REGISTRY), [7])).toBeNull();
    expect(poolVerification(7, verified, null)).toMatchObject({ sameCount: 1, pointsMultiplierBps: null });
  });

  it('reads nothing without a registry', async () => {
    expect(await loadV2Multipliers(context(), [7])).toBeNull();
    expect(multicallRead).not.toHaveBeenCalled();
  });
});
