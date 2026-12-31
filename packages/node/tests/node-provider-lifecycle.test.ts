import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntseedNode } from '../src/node.js';
import { PeerAnnouncer } from '../src/discovery/announcer.js';
import { DHTNode } from '../src/discovery/dht-node.js';
import { METADATA_VERSION } from '../src/discovery/peer-metadata.js';
import { DEFAULT_LOOKUP_CONFIG, PeerLookup } from '../src/discovery/peer-lookup.js';
import { ServicePerformanceTracker } from '../src/health/service-performance.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import { requestSentBilling } from '../src/index.js';
import type { SellerRequestHandler } from '../src/seller-request-handler.js';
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

  describe('are checked by the names buyers will see before the seller reports a start', () => {
    /** Not the node itself, so a start that wrongly succeeds does not print the node's key. */
    const start = async (providers: Provider[], announceProviderIds?: boolean) => { await startSeller(providers, announceProviderIds); return 'started'; };
    const named = (...names: string[]) => names.map((name) => provider(name, { services: ['test-model'] }));
    /** The provider names of the listing the first announcement publishes, without a refresh by the test. */
    const published = async (node: AntseedNode): Promise<string[]> => {
      const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
      return vi.waitFor(() => {
        const metadata = announcer.getLatestMetadata();
        if (!metadata) throw new Error('nothing published');
        return metadata.providers.map((p) => p.provider);
      }, { timeout: 5_000 });
    };

    it.each([[['OpenAI']], [['openai', 'openai']]])('starts and publishes %j', async (names) => {
      expect(await published(await startSeller(named(...names)))).toEqual(names);
    });

    it('refuses to start when two names differ only in letter case, and names both', async () => {
      await expect(start(named('openai', 'OpenAI'))).rejects.toThrow(
        /buyers could not match every name in its listing.*providers\[1\]\.provider: Provider name "OpenAI" differs from "openai" only in letter case or whitespace/,
      );
    });

    it('refuses to start with a service name buyers cannot match, and names it', async () => {
      await expect(start([provider('openai', { services: ['model-a', 'model-b '] })])).rejects.toThrow(
        /providers\[0\]\.services\[1\]: Service name "model-b " must not be empty/,
      );
    });

    it('refuses to start with a bad service name in what it would announce, and ignores one it would not', async () => {
      const prices = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const priced = { pricing: { defaults: prices, services: { 'model-b ': prices } } };
      await expect(start([provider('openai', { services: [], ...priced })])).rejects.toThrow(/providers\[0\]\.servicePricing: Service name "model-b " must not/);
      const described = { serviceApiProtocols: { 'model-b ': ['openai-chat-completions' as const] } };
      await expect(start([provider('openai', { services: [], ...described })])).rejects.toThrow(/providers\[0\]\.serviceApiProtocols: Service name "model-b " must not/);
      // The announcer drops entries for services a provider with a service list does not offer.
      for (const unlisted of [priced, described]) {
        expect(await published(await startSeller([provider('openai', unlisted)]))).toEqual(['openai']);
      }
    });

    it('ignores a bad name whose entry announces nothing, at the start and at every refresh', async () => {
      const empty = { serviceCategories: { 'model-b ': [' ', ''] }, serviceApiProtocols: { 'model-b ': [] }, serviceCapabilities: { 'model-b ': {} } };
      const node = await startSeller([
        provider('openai', { services: [], ...empty }),
        // A pool without workers is not announced, and with workers it lists their services.
        provider('colony-pool', { services: [], serviceCategories: { 'model-c ': ['chat'] }, peerCapabilities: [WORKER_E2E_CAPABILITY] }),
      ]);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      await node.refreshSellerMetadata();
      expect(await published(node)).toEqual(['openai']);
      expect(dropped).not.toHaveBeenCalled();
    });

    it('checks the measured performance it would announce too, before it opens storage or a port', async () => {
      // The tracker reports only listed services today, so a provider without a list has none: this stands in for one that does.
      const snapshot = vi.spyOn(ServicePerformanceTracker.prototype, 'snapshot').mockReturnValue({ ' model-a': { requests: 1, successRate: 1 } });
      const startDht = vi.spyOn(DHTNode.prototype, 'start');
      try {
        await expect(start([provider('openai', { services: [] })])).rejects.toThrow(/providers\[0\]\.servicePerformance: Service name " model-a" must not/);
        expect(startDht).not.toHaveBeenCalled();
        expect(existsSync(join(dirs.at(-1)!, 'metering.db'))).toBe(false);
      } finally {
        snapshot.mockRestore();
        startDht.mockRestore();
      }
    });

    it('starts when provider IDs replace names that differ only in letter case', async () => {
      const names = await published(await startSeller(named('openai', 'OpenAI'), true));
      expect(names).toHaveLength(2);
      expect(new Set(names).size).toBe(1);
    });

    it('refuses to start with provider IDs when two upstreams would share one ID at different prices', async () => {
      const priced = (name: string, usd: number) => provider(name, { services: ['test-model'], pricing: { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } });
      await expect(start([priced('openai', 1), priced('OpenAI', 100)], true)).rejects.toThrow(/sharing the name "OpenAI" offer "test-model" with different pricing/);
      // The ID hides a malformed name from buyers, but not from the seller.
      await expect(start([priced('openai', 1), priced(' openai ', 100)], true)).rejects.toThrow(/providers\[1\]\.provider: Provider name " openai " must not/);
    });

    it('starts when a description with a bad service name is empty, which is not announced', async () => {
      expect(await published(await startSeller([provider('openai', { services: [], serviceCategories: { ' model-a': [] } })]))).toEqual(['openai']);
    });

    it('leaves a bad service name added later out of the listing, says so once, and keeps the rest up to date', async () => {
      const added = ['pool-model'];
      const node = await startSeller([provider('honest', { services: ['good-model'] }), provider('pool', { services: added })]);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      expect(await published(node)).toEqual(['honest', 'pool']);
      const listed = async () => {
        await node.refreshSellerMetadata();
        const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
        return announcer.getLatestMetadata()!.providers.map((p) => [p.provider, p.services]);
      };
      added.push('bad-model ', 'm'.repeat(65));
      expect(await listed()).toEqual([['honest', ['good-model']], ['pool', ['pool-model']]]);
      expect(await listed()).toHaveLength(2);
      expect(dropped).toHaveBeenCalledOnce();
      expect(dropped.mock.calls[0]![0].message).toMatch(/pool: Service name "bad-model " must not.*; pool: Service name "m{65}" must not/);
      // An empty service list would announce every service, so a provider with no valid name is left out.
      added.splice(0, 1);
      expect(await listed()).toEqual([['honest', ['good-model']]]);
      added.splice(0, added.length, 'pool-model');
      expect(await listed()).toEqual([['honest', ['good-model']], ['pool', ['pool-model']]]);
    });

    it('drops invalid runtime serviceHealth names on wildcard providers without downgrading metadata version', async () => {
      const honest = provider('honest', {
        services: ['good-model'],
        serviceHealth: { 'good-model': { status: 'healthy', checkedAt: Date.now() } },
      });
      const wildcard = provider('wildcard', { services: [] });
      const node = await startSeller([honest, wildcard]);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
      await node.refreshSellerMetadata();
      const beforeVersion = announcer.getLatestMetadata()!.version;
      wildcard.serviceHealth = { 'bad-model ': { status: 'healthy', checkedAt: Date.now() } };
      await node.refreshSellerMetadata();
      const after = announcer.getLatestMetadata()!;
      expect(after.version).toBe(beforeVersion);
      expect(after.providers[0]!.serviceHealth?.['good-model']?.status).toBe('healthy');
      expect(after.providers[1]!.serviceHealth).toBeUndefined();
      expect(dropped).toHaveBeenCalledOnce();
    });

    it('keeps metadata refreshes working when a dynamic provider with a dormant invalid map entry empties its service list', async () => {
      const dynServices = ['dyn-model'];
      const node = await startSeller([
        provider('honest', { services: ['good-model'] }),
        provider('dyn', {
          services: dynServices,
          serviceApiProtocols: { 'dyn-model': ['openai-chat-completions'], 'bad-model ': ['openai-chat-completions'] },
        }),
      ]);
      const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
      await node.refreshSellerMetadata();
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      dynServices.splice(0);
      await expect(node.refreshSellerMetadata()).resolves.toBeUndefined();
      expect(announcer.getLatestMetadata()!.providers[1]!.serviceApiProtocols).toEqual({ 'dyn-model': ['openai-chat-completions'] });
      expect(dropped).toHaveBeenCalledOnce();
      expect(announcer.getLatestMetadata()!.providers.find((p) => p.provider === 'honest')?.services).toEqual(['good-model']);
    });

    it('offers only the providers registered before the start, so a later one cannot stop a refresh', async () => {
      const services = ['good-model'];
      const node = await startSeller([provider('honest', { services })]);
      expect(await published(node)).toEqual(['honest']);
      node.registerProvider(provider('two,names', { services: ['late-model'] }));
      node.registerProvider(provider('Honest', { services: ['good-model'] }));
      services.push('new-model');
      await node.refreshSellerMetadata();
      const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
      expect(_announcer.getLatestMetadata()!.providers.map((p) => [p.provider, p.services])).toEqual([['honest', ['good-model', 'new-model']]]);
      const ask = (model: string) => _sellerHandler.matchProvider({
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model })),
      })?.name;
      expect([ask('new-model'), ask('late-model')]).toEqual(['honest', undefined]);
    });

    it('leaves a provider renamed while it runs out of the listing, and keeps refreshing the others', async () => {
      const services = ['good-model'];
      const renamed = provider('openai') as { name: string } & Provider;
      const node = await startSeller([provider('honest', { services }), renamed]);
      expect(await published(node)).toEqual(['honest', 'openai']);
      const refreshed = async (name: string) => {
        renamed.name = name;
        services.push(`beside-${name}`.trim());
        await node.refreshSellerMetadata();
        return (node as unknown as { _announcer: PeerAnnouncer })._announcer.getLatestMetadata()!.providers.map((p) => [p.provider, p.services.length]);
      };
      expect(await refreshed('open,ai')).toEqual([['honest', 2]]);
      expect(await refreshed('Honest')).toEqual([]);
      expect(await refreshed('OpenAI')).toEqual([['honest', 4], ['OpenAI', 1]]);
    });

    it('classifies ended channels by the providers it started with', async () => {
      const contract = `0x${'44'.repeat(20)}`;
      const node = await startSeller([provider('openai')]);
      const internals = node as unknown as { _config: { sellerContract?: { sellerContract: string } }; _endedColonyPool(channel: { sessionId: string }): string | null };
      internals._config.sellerContract = { sellerContract: contract };
      node.registerProvider(provider('colony-pool', { peerCapabilities: [WORKER_E2E_CAPABILITY] }));
      expect(internals._endedColonyPool({ sessionId: `0x${'aa'.repeat(32)}` })).toBeNull();
    });

    it('neither announces nor serves a routing protocol once its one service of it changes, and keeps the rest', async () => {
      const services = ['route'];
      const router = provider('router', { services, serviceApiProtocols: { route: ['irp-suggest'], 'route ': ['irp-suggest'], other: ['irp-suggest'] } });
      const node = await startSeller([router, provider('openai', { services: ['model-a'] })]);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
      const rank = () => ({ requestId: 'r', method: 'POST', path: '/v1/routing/rank', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{}') });
      const read = async (...now: string[]) => {
        services.splice(0, services.length, ...now);
        await node.refreshSellerMetadata();
        return [_announcer.getLatestMetadata()!.providers.map((p) => p.provider), _sellerHandler.matchProvider(rank())?.name];
      };
      expect(await read('route')).toEqual([['router', 'openai'], 'router']);
      expect(dropped).not.toHaveBeenCalled();
      // The bad name comes first, where a request would have found it.
      expect(await read('route ', 'route')).toEqual([['openai'], undefined]);
      expect(await read('route', 'other')).toEqual([['openai'], undefined]);
      // Requests name no service, so one priced by the earlier listing would reach the replacement.
      expect(await read('other')).toEqual([['openai'], undefined]);
      expect(dropped.mock.calls[0]![0].message).toMatch(/irp-suggest requests are refused: a seller can offer one such service/);
      expect(await read('route')).toEqual([['router', 'openai'], 'router']);
      router.pricing.services = { route: { inputUsdPerMillion: 9, outputUsdPerMillion: 9 } };
      expect(await read('route')).toEqual([['openai'], undefined]);
    });

    it('refuses rankings while the listing leaves out the provider of its routing service, and resumes with it', async () => {
      const router = provider('alpha', { services: ['route'], serviceApiProtocols: { route: ['irp-suggest'] } }) as { name: string } & Provider;
      const node = await startSeller([router, provider('beta'), provider('good')]);
      const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
      const rank = () => ({ requestId: 'r', method: 'POST', path: '/v1/routing/rank', headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode('{}') });
      const named = async (name: string) => {
        router.name = name;
        await node.refreshSellerMetadata();
        return [_announcer.getLatestMetadata()!.providers.map((p) => p.provider), _sellerHandler.matchProvider(rank())?.name];
      };
      expect(await named('BETA')).toEqual([['good'], undefined]);
      expect(await named('alpha')).toEqual([['alpha', 'beta', 'good'], 'alpha']);
      // A name of its own is one buyers can tell apart.
      expect(await named('Gamma')).toEqual([['Gamma', 'beta', 'good'], 'Gamma']);
    });

    it.each([false, true])('leaves out providers that come to share a name on other terms while it runs, with provider IDs: %s', async (useIds) => {
      const at = (usd: number) => ({ defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } });
      const upstream = (name: string, usd: number, services = ['model-a']) => provider(name, { services, pricing: at(usd) }) as { name: string } & Provider;
      const [first, agreeing, other, apart] = [upstream('alpha', 1), upstream('alpha', 1), upstream('beta', 50), upstream('alpha', 9, ['model-b'])];
      const node = await startSeller([first, agreeing, other, apart, provider('good')], useIds);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      const listed = async (name: string) => {
        other.name = useIds ? name.toUpperCase() : name;
        await node.refreshSellerMetadata();
        await node.refreshSellerMetadata();
        return (node as unknown as { _announcer: PeerAnnouncer })._announcer.getLatestMetadata()!.providers.map((p) => [p.services[0], p.defaultPricing.inputUsdPerMillion]);
      };
      const all = [['model-a', 1], ['model-a', 1], ['model-a', 50], ['model-b', 9], ['good-model', 1]];
      expect(await listed('beta')).toEqual(all);
      expect(dropped).not.toHaveBeenCalled();
      expect(await listed('alpha')).toEqual([['model-b', 9], ['good-model', 1]]);
      expect(dropped).toHaveBeenCalledOnce();
      expect(dropped.mock.calls[0]![0].message).toMatch(/^Providers sharing the name "alpha" offer "model-a" with different pricing/i);
      expect(await listed('beta')).toEqual(all);
    });

    describe.each([false, true])('refuse requests by an earlier listing for a provider it now leaves out, with provider IDs: %s', (useIds) => {
      const upstream = (name: string, usd: number, services = ['model-a']) =>
        provider(name, { services, pricing: { defaults: { inputUsdPerMillion: usd, outputUsdPerMillion: usd } } }) as { name: string } & Provider;
      /** A seller, the names buyers read in its first listing, and what serves a request naming one of them. */
      const run = async (...providers: Provider[]) => {
        const node = await startSeller(providers, useIds);
        const names = await published(node);
        const { _sellerHandler } = node as unknown as { _sellerHandler: SellerRequestHandler };
        const request = (named?: string, model = 'model-a') => ({
          requestId: 'r', method: 'POST', path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json', ...(named ? { 'x-antseed-provider': named } : {}) },
          body: new TextEncoder().encode(JSON.stringify({ model })),
        });
        const ask = (named?: string, model?: string) => _sellerHandler.matchProvider(request(named, model));
        /** What a buyer that finds this listing would pay for the request, and to which provider. */
        const billed = async (named?: string, version = METADATA_VERSION) => {
          const listing = (node as unknown as { _announcer: PeerAnnouncer })._announcer.getMetadataForVersion(version)!;
          expect(listing.version).toBe(version);
          const dht = { lookup: async () => [{ host: '127.0.0.1', port: 6882 }] } as unknown as DHTNode;
          const buyer = Object.assign(new AntseedNode({ role: 'buyer' }), {
            _peerLookup: new PeerLookup({ ...DEFAULT_LOOKUP_CONFIG, dht, metadataResolver: { resolve: async () => listing } }),
            _startBackgroundPeerDiscoverySweep: () => {},
          });
          return requestSentBilling((await buyer.findPeer(listing.peerId))!, request(named));
        };
        return { node, names, billed, ask };
      };

      it('when it takes the name of a dearer one', async () => {
        const [dear, cheap] = [upstream('beta', 50), upstream('alpha', 1)];
        const { node, names: [beta, alpha], ask } = await run(dear, cheap);
        expect([ask(alpha), ask(beta)]).toEqual([cheap, dear]);
        for (const name of ['beta', 'BETA']) {
          cheap.name = name;
          // At once and after the refresh.
          expect([ask(alpha), ask(beta), ask()]).toEqual([undefined, undefined, undefined]);
          await node.refreshSellerMetadata();
          expect([ask(alpha), ask(beta), ask()]).toEqual([undefined, undefined, undefined]);
        }
        cheap.name = 'alpha';
        expect([ask(alpha), ask(beta)]).toEqual([cheap, dear]);
      });

      it('when a third one serves the model too, at a price of its own', async () => {
        const [third, first, second] = [upstream('gamma', 9), upstream('alpha', 1), upstream('beta', 50)];
        const { names: [gamma, alpha, beta], ask } = await run(third, first, second);
        second.name = 'alpha';
        expect([ask(alpha), ask(beta), ask(gamma), ask()]).toEqual([undefined, undefined, third, third]);
        // Two of one name are served while they agree on the price, and refused once they differ again.
        const { defaults } = second.pricing;
        second.pricing.defaults = first.pricing.defaults;
        expect([ask(alpha), ask(beta), ask(gamma)]).toEqual([first, undefined, third]);
        second.pricing.defaults = defaults;
        expect([ask(alpha), ask(gamma)]).toEqual([undefined, third]);
        second.name = 'beta';
        first.name = 'BAD,name';
        expect([ask(alpha), ask(beta), ask(gamma)]).toEqual([undefined, second, third]);
      });

      it('when it is renamed twice, or leaves another one of its name behind', async () => {
        const [third, renamed, other] = [upstream('gamma', 9), upstream('alpha', 1), upstream('alpha', 1, ['model-b'])];
        const { node, names: [, alpha], ask } = await run(third, renamed, other);
        renamed.name = 'delta';
        await node.refreshSellerMetadata();
        const delta = (node as unknown as { _announcer: PeerAnnouncer })._announcer.getLatestMetadata()!.providers[1]!.provider;
        renamed.name = 'epsilon';
        expect([ask(alpha), ask(delta), ask(alpha, 'model-b')]).toEqual([undefined, undefined, other]);
        // It stops offering a model that another one offers now.
        other.services.splice(0, 1, 'model-c');
        third.services.push('model-b');
        expect([ask(alpha, 'model-b'), ask(alpha, 'model-c')]).toEqual([undefined, other]);
      });

      it('but not those naming a provider that never offered the model, which another serves at its own price', async () => {
        const [first, other] = [upstream('alpha', 1), upstream('beta', 5, ['model-b'])];
        const { names: [, beta], ask } = await run(first, other);
        expect([ask(beta), ask('plugin-name')]).toEqual([first, first]);
      });

      it.each<[string, (named: Provider) => { maps: object; clear: () => void }]>([
        ['protocols', (named) => {
          named.serviceApiProtocols = { 'model-a': ['openai-chat-completions'] };
          return { maps: { serviceApiProtocols: { 'model-a': expect.anything() } }, clear: () => { delete named.serviceApiProtocols; } };
        }],
        ['categories', (named) => {
          named.serviceCategories = { 'model-a': ['chat'] };
          return { maps: { serviceCategories: { 'model-a': expect.anything() } }, clear: () => { delete named.serviceCategories; } };
        }],
        ['unit prices', (named) => {
          named.serviceUnitBillingModels = { 'model-a': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.01 }] } } };
          return { maps: { serviceUnitBillingModels: { 'model-a': expect.anything() } }, clear: () => { delete named.serviceUnitBillingModels; } };
        }],
      ])('when it only described the model by its %s, without a service list', async (_map, describeModel) => {
        const [wildcard, same, dear] = [upstream('alpha', 1, []), upstream('alpha', 1, ['model-q']), upstream('beta', 50, ['model-a', 'model-z'])];
        const { maps, clear } = describeModel(wildcard);
        const { node, names: [alpha], billed, ask } = await run(wildcard, same, dear);
        expect((node as unknown as { _announcer: PeerAnnouncer })._announcer.getLatestMetadata()!.providers[0]).toMatchObject({ services: [], ...maps });
        expect(await billed(alpha)).toMatchObject({ providers: [alpha], tokenPricing: { inputUsdPerMillion: 1 } });
        // Never served by it, so its price is no reason to send the request to the dearer one.
        expect(ask(alpha)).toBeUndefined();
        clear();
        wildcard.services.push('model-b');
        for (const name of ['alpha', 'bad,name']) {
          wildcard.name = name;
          expect(ask(alpha)).toBeUndefined();
          await node.refreshSellerMetadata();
          expect([ask(alpha), ask(alpha, 'model-q'), ask(alpha, 'model-z'), ask()]).toEqual([undefined, same, dear, dear]);
        }
      });

      it('but not when it only priced the model, without a service list, since buyers then pay the price of the one that serves it', async () => {
        const [wildcard, dear] = [upstream('alpha', 1, []), upstream('beta', 50)];
        wildcard.pricing.services = { 'model-a': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } };
        const { node, names: [alpha], billed, ask } = await run(wildcard, dear);
        expect((await billed(alpha))!.tokenPricing.inputUsdPerMillion).toBe(50);
        expect(ask(alpha)).toBe(dear);
        delete wildcard.pricing.services;
        await node.refreshSellerMetadata();
        expect(ask(alpha)).toBe(dear);
      });

      it('but only for models it listed, not one it had for a moment', async () => {
        const [first, other] = [upstream('alpha', 1, ['model-q']), upstream('beta', 5)];
        const { node, names: [alpha], ask } = await run(first, other);
        first.services.push('model-a');
        expect(ask(alpha, 'model-q')).toBe(first);
        first.services.pop();
        expect(ask(alpha)).toBe(other);
        await node.refreshSellerMetadata();
        expect(ask(alpha)).toBe(other);
      });

      it.each<[string, string[]]>([['listed', ['model-a']], ['only described', []]])('when a model it %s at the start goes before the first listing is out', async (_how, services) => {
        let answer = (_stats: object) => {};
        const read = vi.spyOn(PeerAnnouncer.prototype as unknown as { _onChainReputation(): Promise<object> }, '_onChainReputation')
          .mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        try {
          const [cheap, dear] = [upstream('AlPhA', 1, services), upstream('beta', 50)];
          cheap.serviceApiProtocols = { 'model-a': ['openai-chat-completions'] };
          const node = await startSeller([cheap, dear], useIds);
          const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
          expect(_announcer.getLatestMetadata()).toBeNull();
          // As a buyer names it by the listing of the seller's previous run.
          const ask = (model: string) => _sellerHandler.matchProvider({
            requestId: 'r', method: 'POST', path: '/v1/chat/completions',
            headers: { 'content-type': 'application/json', 'x-antseed-provider': _sellerHandler.announcedProviderName('AlPhA').toUpperCase() },
            body: new TextEncoder().encode(JSON.stringify({ model })),
          });
          cheap.serviceApiProtocols = {};
          cheap.services.splice(0, cheap.services.length, 'model-q');
          expect([ask('model-a'), ask('model-q')]).toEqual([undefined, cheap]);
          answer({});
          await published(node);
          expect([ask('model-a'), ask('model-q')]).toEqual([undefined, cheap]);
        } finally { read.mockRestore(); }
      });

      it.each<[string, Partial<Provider>, number[]]>([
        ['failed to initialize', { services: ['model-w'], healthCheckAvailable: false }, [12]],
        ['is a pool without workers', { services: [], peerCapabilities: [WORKER_E2E_CAPABILITY] }, [12, METADATA_VERSION]],
      ])('when what it described at the start goes before the first listing is out, and the first one of its name %s', async (_how, extra, sees) => {
        const sellers = () => {
          const first = provider('AlPhA', { ...extra, services: [...extra.services!] });
          const cheap = upstream('AlPhA', 1, []);
          cheap.serviceApiProtocols = { 'model-a': ['openai-chat-completions'] };
          return [first, cheap, upstream('beta', 50)] as const;
        };
        // The previous run: what its buyers still hold.
        const { names, billed } = await run(...sellers());
        for (const version of sees) expect((await billed(names[0]!.toUpperCase(), version))!.tokenPricing.inputUsdPerMillion, `v${version}`).toBe(1);
        let answer = (_stats: object) => {};
        const read = vi.spyOn(PeerAnnouncer.prototype as unknown as { _onChainReputation(): Promise<object> }, '_onChainReputation')
          .mockReturnValue(new Promise((resolve) => { answer = resolve; }));
        try {
          const [first, cheap, dear] = sellers();
          const node = await startSeller([first, cheap, dear], useIds);
          const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
          expect(_announcer.getLatestMetadata()).toBeNull();
          const ask = (model: string) => _sellerHandler.matchProvider({
            requestId: 'r', method: 'POST', path: '/v1/chat/completions',
            headers: { 'content-type': 'application/json', 'x-antseed-provider': _sellerHandler.announcedProviderName('AlPhA').toUpperCase() },
            body: new TextEncoder().encode(JSON.stringify({ model })),
          });
          if (first.services.length === 0) first.services.push('model-w');
          cheap.serviceApiProtocols = {};
          cheap.services.push('model-q');
          expect([ask('model-a'), ask('model-q')]).toEqual([undefined, cheap]);
          answer({});
          await published(node);
          expect([ask('model-a'), ask('model-q')]).toEqual([undefined, cheap]);
        } finally { read.mockRestore(); }
      });

      it('but not for a pool that has no workers at the start', async () => {
        const pool = provider('AlPhA', { services: [], serviceApiProtocols: { 'model-a': ['openai-chat-completions'] }, peerCapabilities: [WORKER_E2E_CAPABILITY] });
        const dear = upstream('beta', 50);
        const { _sellerHandler } = await startSeller([pool, dear], useIds) as unknown as { _sellerHandler: SellerRequestHandler };
        expect(_sellerHandler.matchProvider({
          requestId: 'r', method: 'POST', path: '/v1/chat/completions',
          headers: { 'content-type': 'application/json', 'x-antseed-provider': _sellerHandler.announcedProviderName('AlPhA').toUpperCase() },
          body: new TextEncoder().encode('{"model":"model-a"}'),
        })).toBe(dear);
      });

      it.each<[string, () => { cheap: ReturnType<typeof upstream>; sellers: Provider[]; sees: number[]; blind: number[] }]>([
        ['a protocol of the first one of its name', () => {
          const [speech, cheap] = [upstream('AlPhA', 1, ['model-q']), upstream('AlPhA', 1, [])];
          speech.serviceApiProtocols = { 'model-q': ['openai-audio-speech'] };
          return { cheap, sellers: [speech, cheap], sees: [12, 13, 14], blind: [15, METADATA_VERSION] };
        }],
        ['its failing health', () => {
          const [cheap, same] = [upstream('AlPhA', 1, []), upstream('AlPhA', 1, ['model-q'])];
          cheap.serviceHealth = { 'model-a': { status: 'failing' } } as unknown as Provider['serviceHealth'];
          return { cheap, sellers: [cheap, same], sees: [12], blind: [METADATA_VERSION] };
        }],
      ])('when only a listing of an older version offers the model there, without %s', async (_what, make) => {
        const { cheap, sellers, sees, blind } = make();
        const { node, names, billed, ask } = await run(...sellers, upstream('beta', 50));
        const alpha = names[0]!.toUpperCase();
        // Described only now, so what it offered at the start does not count.
        expect(ask(alpha)?.name).toBe('beta');
        cheap.serviceApiProtocols = { 'model-a': ['openai-chat-completions'] };
        await node.refreshSellerMetadata();
        for (const version of sees) expect((await billed(alpha, version))!.tokenPricing.inputUsdPerMillion, `v${version}`).toBe(1);
        for (const version of blind) expect((await billed(alpha, version))!.tokenPricing.inputUsdPerMillion, `v${version}`).toBe(50);
        expect(ask(alpha)).toBeUndefined();
        cheap.serviceApiProtocols = {};
        cheap.name = 'bad,name';
        await node.refreshSellerMetadata();
        expect(ask(alpha)).toBeUndefined();
      });
    });

    it('refuses a service whose name the listing leaves out', async () => {
      const services = ['good-model'];
      const node = await startSeller([provider('openai', { services })]);
      services.push('mod\u00e8le');
      const { _sellerHandler } = node as unknown as { _sellerHandler: SellerRequestHandler };
      const ask = (model: string) => _sellerHandler.matchProvider({
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model })),
      })?.name;
      expect([ask('good-model'), ask('mod\u00e8le')]).toEqual(['openai', undefined]);
    });

    it.each([false, true])('lists and controls for free only the services its listing holds, with provider IDs: %s', async (useIds) => {
      const services = ['good-model'];
      const handleControlRequest = vi.fn(async () => ({ requestId: 'r', statusCode: 200, headers: {}, body: new Uint8Array() }));
      const router = provider('router', { services: ['route'], serviceApiProtocols: { route: ['irp-suggest'] }, handleControlRequest });
      const node = await startSeller([provider('openai', { services, handleControlRequest }), router], useIds);
      type Answer = { statusCode: number; body: Uint8Array };
      const { _announcer, _sellerHandler } = node as unknown as {
        _announcer: PeerAnnouncer;
        _sellerHandler: { _handleModelsRequest(request: object): Answer; _handleProviderControl(request: object, buyer: string, address: null): Promise<Answer> };
      };
      const get = (path: string) => _sellerHandler._handleModelsRequest({ requestId: 'r', method: 'GET', path, headers: {}, body: new Uint8Array() });
      const offered = async () => {
        await node.refreshSellerMetadata();
        const listed = _announcer.getLatestMetadata()!.providers.flatMap((p) => p.services);
        const models = JSON.parse(new TextDecoder().decode(get('/v1/models').body)).data.map(({ id }: { id: string }) => id);
        const answers = [];
        for (const service of ['good-model', 'mod\u00e8le', 'route']) {
          const control = await _sellerHandler._handleProviderControl({
            requestId: 'r', method: 'POST', path: '/_antseed/provider/colony-pool/assign', headers: { 'content-type': 'application/json' },
            body: new TextEncoder().encode(JSON.stringify({ model: service })),
          }, 'b'.repeat(40), null);
          answers.push([get(`/v1/models/${encodeURIComponent(service)}`).statusCode, control.statusCode]);
        }
        return { listed, models, answers };
      };
      services.push('mod\u00e8le');
      expect(await offered()).toEqual({ listed: ['good-model', 'route'], models: ['good-model', 'route'], answers: [[200, 200], [404, 404], [200, 200]] });
      router.pricing.services = { route: { inputUsdPerMillion: 9, outputUsdPerMillion: 9 } };
      expect(await offered()).toEqual({ listed: ['good-model'], models: ['good-model'], answers: [[200, 200], [404, 404], [404, 404]] });
      expect(handleControlRequest).toHaveBeenCalledTimes(3);
    });

    it('leaves out a provider whose name turns bad while it runs, also behind a provider ID', async () => {
      const renamed = provider('openai') as { name: string } & Provider;
      const node = await startSeller([renamed, provider('good')], true);
      const dropped = vi.fn();
      node.on('listing:names-dropped', dropped);
      renamed.name = 'bad,name';
      await node.refreshSellerMetadata();
      await node.refreshSellerMetadata();
      expect((node as unknown as { _announcer: PeerAnnouncer })._announcer.getLatestMetadata()!.providers.map((p) => p.services)).toEqual([['good-model']]);
      expect(dropped.mock.calls.map(([{ message }]) => message)).toEqual([expect.stringMatching(/^Provider name "bad,name" must not/)]);
    });

    it('signs the price it charges for a service a provider adds while it runs', async () => {
      const at = (usd: number) => ({ inputUsdPerMillion: usd, outputUsdPerMillion: usd });
      const services = ['model-a'];
      const openai = provider('OpenAI', { services, pricing: { defaults: at(1) } });
      const node = await startSeller([openai]);
      services.push('model-new');
      openai.pricing.services = { 'model-new': at(50) };
      openai.serviceApiProtocols = { 'model-new': ['openai-chat-completions'] };
      await node.refreshSellerMetadata();
      const { _announcer, _sellerHandler } = node as unknown as { _announcer: PeerAnnouncer; _sellerHandler: SellerRequestHandler };
      const [announced] = _announcer.getLatestMetadata()!.providers;
      const request = {
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'model-new' })),
      };
      expect(announced!.services).toEqual(['model-a', 'model-new']);
      expect(announced!.servicePricing!['model-new']).toEqual(_sellerHandler.resolveProviderPricing(openai, request));
      expect(announced!.serviceApiProtocols).toEqual({ 'model-new': ['openai-chat-completions'] });
    });

    it('starts when a listed provider has an unannounced service pricing key that the announcer drops', async () => {
      const prices = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
      const node = await startSeller([
        provider('openai', {
          services: ['good-model'],
          pricing: { defaults: prices, services: { 'good-model': prices, 'model-b ': prices } },
        }),
      ]);
      const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
      await node.refreshSellerMetadata();
      expect(Object.keys(announcer.getLatestMetadata()!.providers[0]!.servicePricing ?? {})).toEqual(['good-model']);
    });
  });
});
