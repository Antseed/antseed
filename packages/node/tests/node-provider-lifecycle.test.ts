import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import type { PeerAnnouncer } from '../src/discovery/announcer.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { ModelHealthChecker } from '../src/health/model-health-checker.js';
import { peerServiceUsesWorkerE2E, WORKER_E2E_CAPABILITY, workerE2EProviderCapability } from '@antseed/buyer-core/worker-e2e';

// No UPnP on the test machine's router.
vi.mock('../src/p2p/nat-traversal.js', () => ({
  NatTraversal: class {
    async mapPorts() { return { success: false, mappings: [] }; }
    async cleanup() {}
  },
}));

const dirs: string[] = [];
const nodes: AntseedNode[] = [];

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function provider(name: string, extra: Partial<Provider> = {}): Provider {
  return {
    name,
    services: [`${name}-model`],
    pricing: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
    maxConcurrency: 1,
    handleRequest: async () => { throw new Error('unused'); },
    getCapacity: () => ({ current: 0, max: 1 }),
    ...extra,
  } as Provider;
}

async function startSeller(providers: Provider[], announceProviderIds = false): Promise<AntseedNode> {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-provider-lifecycle-'));
  dirs.push(dataDir);
  const node = new AntseedNode({ role: 'seller', dataDir, bootstrapNodes: [], noOfficialBootstrap: true, dhtPort: 0, signalingPort: 0, announceProviderIds });
  nodes.push(node);
  for (const p of providers) node.registerProvider(p);
  await node.start();
  return node;
}

describe('seller providers', () => {
  it('publish valid metadata when two providers contribute the same capability', async () => {
    const shared = ['colony-pool-e2e.v2', 'colony-pool-e2e.v2.pool-a'];
    const node = await startSeller([
      provider('pool-a', { peerCapabilities: shared }),
      provider('pool-b', { peerCapabilities: ['colony-pool-e2e.v2', 'colony-pool-e2e.v2.pool-b'] }),
    ]);
    const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
    await announcer.refreshMetadata();
    const capabilities = announcer.getLatestMetadata()?.capabilities ?? [];
    expect(capabilities.filter((c) => c === 'colony-pool-e2e.v2')).toHaveLength(1);
    expect(capabilities).toEqual(expect.arrayContaining(['colony-pool-e2e.v2.pool-a', 'colony-pool-e2e.v2.pool-b']));
    expect(new Set(capabilities).size).toBe(capabilities.length);
  });

  it('sign the listing once when an account runs dry and all its services fail together, and at once for a single change', async () => {
    const services = Array.from({ length: 40 }, (_, i) => `image-${i}`);
    let funded = true;
    const images = provider('images', {
      services,
      serviceApiProtocols: Object.fromEntries(services.map((service) => [service, ['openai-images']])),
      checkUpstreamAccount: async () => (funded ? { status: 'available' } : { status: 'unavailable', reason: 'Balance $0.00', outOfCredit: true }),
    });
    const node = await startSeller([images]);
    const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
    const checker = new ModelHealthChecker({ targets: [{ provider: images }], failureThreshold: 1, onChange: () => node.refreshSellerMetadata() });
    await checker.runSweep();
    const refresh = vi.spyOn(announcer, 'refreshMetadata');
    const published = () => Object.values(announcer.getLatestMetadata()!.providers[0]!.serviceHealth ?? {}).map((health) => health.status);

    funded = false;
    await checker.runSweep();
    await Promise.all(refresh.mock.results.map((result) => result.value));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(published()).toEqual(services.map(() => 'failing'));

    // One service recovers while a refresh is still being signed: that change gets its own, right away.
    const earlier = node.refreshSellerMetadata();
    await Promise.resolve();
    checker.reportUpstreamResponse(images, 200, '{}', true, 'image-39');
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(3);
    await Promise.all([earlier, ...refresh.mock.results.map((result) => result.value)]);
    expect(published().filter((status) => status === 'healthy')).toHaveLength(1);
  });

  it('name a colony pool by its announced ID in its encryption capability, so buyers still encrypt to its workers', async () => {
    const node = await startSeller([
      provider('openai'),
      provider('colony-pool', { peerCapabilities: [WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')] }),
    ], true);
    const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
    await announcer.refreshMetadata();
    const metadata = announcer.getLatestMetadata()!;
    const [openai, pool] = metadata.providers.map((p) => p.provider);
    expect(pool).not.toBe('colony-pool');
    expect(metadata.capabilities).toContain(workerE2EProviderCapability(pool!));
    expect(metadata.capabilities).not.toContain(workerE2EProviderCapability('colony-pool'));
    // A buyer that resolves the pool's model to the announced ID encrypts it; the ordinary provider stays plaintext.
    const peer = { capabilities: metadata.capabilities } as Parameters<typeof peerServiceUsesWorkerE2E>[0];
    expect(peerServiceUsesWorkerE2E(peer, { routedProvider: pool })).toBe(true);
    expect(peerServiceUsesWorkerE2E(peer, { routedProvider: openai })).toBe(false);
    // Judged by the provider the request is sent under: an old pin the buyer replaced does not decide.
    expect(peerServiceUsesWorkerE2E(peer, { explicitProvider: 'old-pin', sentProvider: openai, routedProvider: openai })).toBe(false);
    expect(peerServiceUsesWorkerE2E(peer, { explicitProvider: pool, sentProvider: openai, routedProvider: openai })).toBe(true);
    expect(peerServiceUsesWorkerE2E(peer, { sentProvider: openai, routedProvider: pool })).toBe(true);
    expect(peerServiceUsesWorkerE2E(peer, { sentProvider: 'old-pin', routedProvider: openai })).toBe(true);
  });

  it('withdraw a colony pool\'s offers while no worker serves it, and offer them again once one does', async () => {
    const services: string[] = ['qwen'];
    const node = await startSeller([
      provider('openai'),
      provider('colony-pool', {
        services,
        serviceApiProtocols: { qwen: ['openai-chat-completions'] },
        peerCapabilities: [WORKER_E2E_CAPABILITY, workerE2EProviderCapability('colony-pool')],
      }),
    ]);
    const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
    const announced = async (): Promise<string[]> => {
      await announcer.refreshMetadata();
      return announcer.getLatestMetadata()!.providers.map((p) => p.provider);
    };
    expect(await announced()).toEqual(['openai', 'colony-pool']);
    // The last worker leaves: the pool empties its live list (an ordinary empty list would read as a wildcard).
    services.splice(0);
    expect(await announced()).toEqual(['openai']);
    services.push('qwen');
    expect(await announced()).toEqual(['openai', 'colony-pool']);
  });

  it('are stopped when the node stops, and a failing stop does not block the others', async () => {
    const stopA = vi.fn(async () => { throw new Error('busy'); });
    const stopB = vi.fn(async () => {});
    const node = await startSeller([provider('a', { stop: stopA }), provider('b', { stop: stopB }), provider('c')]);
    await node.stop();
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
  });
});
