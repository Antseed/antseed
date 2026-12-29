import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntAgentProvider } from '../../ant-agent/src/provider.js';
import { AntseedNode } from '../src/node.js';
import type { PeerAnnouncer } from '../src/discovery/announcer.js';
import { METADATA_VERSION } from '../src/discovery/peer-metadata.js';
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
  vi.restoreAllMocks();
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

async function startSeller(providers: Provider[], announceProviderIds = false, configuredCapabilities?: Provider['serviceCapabilities']): Promise<AntseedNode> {
  const dataDir = mkdtempSync(join(tmpdir(), 'antseed-provider-lifecycle-'));
  dirs.push(dataDir);
  const node = new AntseedNode({ role: 'seller', dataDir, bootstrapNodes: [], noOfficialBootstrap: true, dhtPort: 0, signalingPort: 0, announceProviderIds });
  nodes.push(node);
  for (const p of providers) node.registerProvider(p, { configuredCapabilities });
  await node.start();
  return node;
}

describe('seller providers', () => {
  it('leaves out capabilities the host filled, not configured ones, when the announcement is too large', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const services = Array.from({ length: 200 }, (_, index) => `service-${index}`);
    const forAll = <T>(value: T) => Object.fromEntries(services.map((service) => [service, value]));
    const reasoningEfforts = Array.from({ length: 16 }, (_, index) => `label-${index}`.padEnd(60, 'x'));
    const node = await startSeller(
      [provider('openai', { services, serviceCapabilities: forAll({ toolUse: true, reasoningEfforts }) })],
      true,
      forAll({ toolUse: true }),
    );
    const announcer = (node as unknown as { _announcer: PeerAnnouncer })._announcer;
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()?.version).toBe(METADATA_VERSION);
    expect(announcer.getLatestMetadata()?.providers[0]?.serviceCapabilities?.['service-7']).toEqual({ toolUse: true });
  });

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

  it('can\'t have a cache-write price or context tiers on a service an agent serves', async () => {
    const flat = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    const cacheWrite = { cacheWriteUsdPerMillion: 2 };
    const tiers = { contextTiers: [{ aboveInputTokens: 200_000, ...flat }] };
    const agent = { name: 'advisor', persona: 'You are an advisor.', guardrails: [], knowledge: [] };
    const assisted = (extra: object, agents: ConstructorParameters<typeof AntAgentProvider>[1] = agent) =>
      new AntAgentProvider(provider('p', { services: ['m'], pricing: { defaults: flat, services: { m: { ...flat, ...extra } } } }), agents);
    const refusal = (fields: string) => `The agent "advisor" serves "m", so remove ${fields} from the pricing of that service`;
    await expect(startSeller([assisted(cacheWrite)])).rejects.toThrow(refusal('cacheWriteUsdPerMillion'));
    await expect(startSeller([assisted(tiers)])).rejects.toThrow(refusal('contextTiers'));
    await expect(startSeller([assisted({ ...cacheWrite, ...tiers }, { '*': agent })])).rejects.toThrow(refusal('cacheWriteUsdPerMillion and contextTiers'));
    await expect(startSeller([assisted(cacheWrite, { m: agent })])).rejects.toThrow(refusal('cacheWriteUsdPerMillion'));
    await startSeller([assisted({ ...cacheWrite, ...tiers }, { other: agent })]);
    await startSeller([assisted({})]);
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
