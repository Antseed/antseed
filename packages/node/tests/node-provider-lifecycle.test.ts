import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import type { PeerAnnouncer } from '../src/discovery/announcer.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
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

  describe('are checked by name before the seller starts', () => {
    const named = (...names: string[]) => names.map((name) => provider(name, { services: ['model-a'] }));
    const published = async (providers: Provider[], ids = false) => {
      const announcer = ((await startSeller(providers, ids)) as unknown as { _announcer: PeerAnnouncer })._announcer;
      await announcer.refreshMetadata();
      return announcer.getLatestMetadata()?.providers.map((p) => p.provider);
    };
    /** Why the start fails. Nothing may be opened by then. */
    const refusal = async (providers: Provider[], ids = false) => {
      const message = await startSeller(providers, ids).then(() => 'started', (error: Error) => error.message);
      if (message !== 'started') expect(existsSync(join(dirs.at(-1)!, 'metering.db'))).toBe(false);
      return message;
    };

    it.each([[['OpenAI']], [['openai', 'openai']], [['My Provider', 'anthropic']]])('starts and announces %j', async (names) => {
      expect(await published(named(...names))).toEqual(names);
    });

    it.each([false, true])('refuses two spellings of one provider name (provider IDs announced: %s)', async (ids) => {
      expect(await refusal(named('openai', 'OpenAI'), ids)).toContain('providers[1].provider: Provider name "OpenAI" differs from "openai"');
      expect(await refusal(named('openai', ' openai '), ids)).toContain('providers[1].provider: Provider name " openai " differs from "openai"');
    });

    it('refuses a name buyers cannot match, also of a service it only prices or describes', async () => {
      const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      expect(await refusal(named('open,ai'))).toContain('providers[0].provider: Provider name "open,ai"');
      for (const bad of [{ services: ['model-a', 'model-b '] }, { pricing: { defaults: price, services: { 'model-b ': price } } },
        { services: [], serviceApiProtocols: { 'model-b ': ['openai-chat-completions' as const] } }]) {
        expect(await refusal([provider('openai', bad)])).toContain('providers[0].services: Service name "model-b "');
      }
    });

    it('starts when a name buyers never see is unusual', async () => {
      expect(await published(named('open,ai'), true)).toHaveLength(1);
      const unlisted = { services: ['model-a'], serviceApiProtocols: { 'model-b ': ['openai-chat-completions' as const] } };
      expect(await published([provider('openai', unlisted)])).toEqual(['openai']);
      // Any-service providers: the announcer leaves out an entry that describes nothing.
      for (const empty of [{ serviceApiProtocols: { 'model-b ': [] } }, { serviceCategories: { 'model-b ': [' '] } }, { serviceCapabilities: { 'model-b ': {} } }, { serviceUnitBillingModels: { 'model-b ': {} } }]) {
        expect(await published([provider('openai', { services: [], ...empty }), provider('anthropic')])).toEqual(['openai', 'anthropic']);
      }
    });

    it('does not announce a name buyers cannot match that a provider adds while it runs', async () => {
      const services = ['model-a'];
      const node = await startSeller([provider('openai', { services })]);
      const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
      await announcer.refreshMetadata();
      services.push('model-b ');
      await expect(announcer.refreshMetadata()).rejects.toThrow('Service name "model-b "');
    });
  });
});
