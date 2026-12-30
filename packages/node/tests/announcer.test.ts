import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { PeerAnnouncer, type AnnouncerConfig } from '../src/discovery/announcer.js';
import {
  MAX_SERVICE_API_PROTOCOLS_PER_SERVICE,
  MAX_SERVICES_PER_PROVIDER,
  validateMetadata,
} from '../src/discovery/metadata-validator.js';
import { bytesToHex, hexToBytes, verifySignature } from '../src/p2p/identity.js';
import { encodeMetadataForSigning } from '../src/discovery/metadata-codec.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { toPeerId } from '../src/types/peer.js';
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
  CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1,
  CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
  CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
  CONNECTION_CAPABILITY_SIGNED_SDP_V1,
  CONNECTION_CAPABILITY_TCP_ENC_V1,
} from '../src/types/protocol.js';

/** Verifies the signature the way a buyer does: on the JSON it received, re-encoded. */
async function verifiesAsBuyer(metadata: PeerMetadata): Promise<boolean> {
  const received = JSON.parse(JSON.stringify(metadata)) as PeerMetadata;
  return verifySignature(received.peerId, hexToBytes(received.signature), encodeMetadataForSigning(received));
}

function makeBaseConfig(): AnnouncerConfig {
  const privateKey = randomBytes(32);
  const wallet = new Wallet('0x' + bytesToHex(privateKey));
  const peerId = toPeerId(wallet.address.slice(2).toLowerCase());

  const mockDht = {
    announce: vi.fn().mockResolvedValue(undefined),
  };

  const mockIdentity = {
    peerId,
    privateKey,
    wallet,
  };

  return {
    identity: mockIdentity,
    dht: mockDht as unknown as AnnouncerConfig['dht'],
    providers: [
      {
        provider: 'openai',
        services: ['gpt-4.1'],
        maxConcurrency: 5,
      },
    ],
    region: 'us',
    pricing: new Map([
      ['openai', { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }],
    ]),
    reannounceIntervalMs: 60_000,
    signalingPort: 0,
  };
}

describe('PeerAnnouncer provider availability', () => {
  it('omits unavailable providers and restores them when they recover', async () => {
    let available = true;
    const announcer = new PeerAnnouncer({
      ...makeBaseConfig(),
      providers: [{
        provider: 'openai',
        services: ['model-a'],
        maxConcurrency: 4,
        isAvailable: () => available,
      }],
    });

    await announcer.announce();
    expect(announcer.getLatestMetadata()?.providers.map((provider) => provider.provider)).toEqual(['openai']);

    available = false;
    await announcer.refreshMetadata();
    const unavailableMetadata = announcer.getLatestMetadata();
    expect(unavailableMetadata?.providers).toEqual([]);
    expect(validateMetadata(unavailableMetadata!)).toEqual([]);

    available = true;
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()?.providers.map((provider) => provider.provider)).toEqual(['openai']);
  });

  it('keeps a provider that became available while an announce awaited its on-chain stats', async () => {
    // A pool with no workers yet: not offered until its first worker joins.
    const services: string[] = [];
    let resolveStats!: (stats: { channelCount: number; ghostCount: number }) => void;
    const announcer = new PeerAnnouncer({
      ...makeBaseConfig(),
      providers: [{ provider: 'colony-pool', services, maxConcurrency: 4, isAvailable: () => services.length > 0 }],
      paymentsEnabled: true,
      stakingClient: { getAgentId: async () => 7 } as unknown as AnnouncerConfig['stakingClient'],
      channelsClient: { getAgentStats: () => new Promise((resolve) => { resolveStats = resolve; }) } as unknown as AnnouncerConfig['channelsClient'],
    });
    const slow = announcer.announce();
    await vi.waitFor(() => expect(resolveStats).toBeDefined());
    // The first worker joins while the reputation read is pending: the services listener refreshes.
    services.push('qwen');
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()?.providers.map((provider) => provider.provider)).toEqual(['colony-pool']);
    resolveStats({ channelCount: 3, ghostCount: 0 });
    await slow;
    const latest = announcer.getLatestMetadata();
    expect(latest?.providers.map((provider) => provider.provider)).toEqual(['colony-pool']);
    expect(latest?.onChainChannelCount).toBe(3);
  });
});

describe('PeerAnnouncer sellerContract', () => {
  it('publishes sellerContract in metadata as lowercase 40-hex', async () => {
    const base = makeBaseConfig();
    const proxy = '0x' + 'bb'.repeat(20);
    const announcer = new PeerAnnouncer({
      ...base,
      sellerContract: { sellerContract: proxy },
    });

    await announcer.announce();
    const meta = announcer.getLatestMetadata();
    expect(meta?.sellerContract).toBe('bb'.repeat(20));
  });

  it('omits sellerContract when not configured', async () => {
    const announcer = new PeerAnnouncer(makeBaseConfig());
    await announcer.announce();
    const meta = announcer.getLatestMetadata();
    expect(meta?.sellerContract).toBeUndefined();
  });
});

describe('PeerAnnouncer capabilities', () => {
  it('publishes response auth support in metadata', async () => {
    const announcer = new PeerAnnouncer(makeBaseConfig());
    await announcer.announce();
    const meta = announcer.getLatestMetadata();
    expect(meta?.capabilities).toEqual([
      CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
      CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
      CONNECTION_CAPABILITY_SIGNED_SDP_V1,
      CONNECTION_CAPABILITY_TCP_ENC_V1,
    ]);
  });

  it('publishes sweep relay support only when configured', async () => {
    const announcer = new PeerAnnouncer({
      ...makeBaseConfig(),
      relaysSweeps: true,
    });
    await announcer.announce();
    const meta = announcer.getLatestMetadata();
    expect(meta?.capabilities).toEqual([
      CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
      CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
      CONNECTION_CAPABILITY_SIGNED_SDP_V1,
      CONNECTION_CAPABILITY_TCP_ENC_V1,
      CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
      CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1,
    ]);
  });
});

describe('PeerAnnouncer capability limit', () => {
  it('still publishes a relaying seller whose capabilities already fill the list, leaving relayed transfers out', async () => {
    const extras = Array.from({ length: 11 }, (_, i) => `x-cap-${i}.v1`);
    const announcer = new PeerAnnouncer({ ...makeBaseConfig(), relaysSweeps: true, capabilities: extras });
    await announcer.announce();
    const capabilities = announcer.getLatestMetadata()?.capabilities;
    expect(capabilities).toHaveLength(16);
    expect(capabilities).toContain(CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1);
    expect(capabilities).not.toContain(CONNECTION_CAPABILITY_RELAYS_TRANSFERS_V1);
  });
});

describe('PeerAnnouncer configured capabilities', () => {
  it('drops repeats and built-in duplicates instead of publishing invalid metadata', async () => {
    const announcer = new PeerAnnouncer({
      ...makeBaseConfig(),
      capabilities: ['x-cap.v1', 'x-cap.v1', CONNECTION_CAPABILITY_TCP_ENC_V1],
    });
    await announcer.announce();
    expect(announcer.getLatestMetadata()?.capabilities).toEqual([
      CONNECTION_CAPABILITY_RESPONSE_AUTH_V1,
      CONNECTION_CAPABILITY_COOPERATIVE_CLOSE_V1,
      CONNECTION_CAPABILITY_SIGNED_SDP_V1,
      CONNECTION_CAPABILITY_TCP_ENC_V1,
      'x-cap.v1',
    ]);
  });
});

describe('PeerAnnouncer metadata versions', () => {
  it('announces current-version metadata carrying configured billing models', async () => {
    const base = makeBaseConfig();
    const announcer = new PeerAnnouncer({
      ...base,
      providers: [
        {
          provider: 'openai',
          services: ['gpt-image-1'],
          serviceApiProtocols: { 'gpt-image-1': ['openai-images'] },
          serviceUnitBillingModels: {
            'gpt-image-1': {
              'openai-images': {
                version: 1,
                components: [{ unit: 'output_images', priceUsd: 0.04 }],
              },
            },
          },
          serviceCapabilities: {
            'gpt-image-1': { inputs: ['text'] },
            'unlisted-service': { contextWindow: 1000 },
          },
          maxConcurrency: 5,
        },
      ],
    });

    await announcer.announce();

    const metadata = announcer.getLatestMetadata();
    expect(metadata?.version).toBe(METADATA_VERSION);
    expect(metadata?.providers[0]?.serviceUnitBillingModels?.['gpt-image-1']?.['openai-images']).toEqual({
      version: 1,
      components: [{ unit: 'output_images', priceUsd: 0.04 }],
    });
    // Capabilities for services outside providers[].services are dropped.
    expect(metadata?.providers[0]?.serviceCapabilities).toEqual({
      'gpt-image-1': { inputs: ['text'] },
    });
  });

  it('announces current-version metadata without billing models when none are configured', async () => {
    const announcer = new PeerAnnouncer(makeBaseConfig());
    await announcer.announce();

    const metadata = announcer.getLatestMetadata();
    expect(metadata?.version).toBe(METADATA_VERSION);
    expect(metadata?.providers[0]?.serviceUnitBillingModels).toBeUndefined();
  });

  it('signs a legacy v12 copy for buyers that do not ask for a version', async () => {
    const config = makeBaseConfig();
    config.providers[0]!.serviceCapabilities = { [config.providers[0]!.services[0]!]: { video: { durationsSeconds: [5] } } };
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();
    const legacy = announcer.getMetadataForVersion(undefined)!;
    expect(legacy.version).toBe(12);
    expect(await verifiesAsBuyer(legacy)).toBe(true);
    expect(announcer.getMetadataForVersion(METADATA_VERSION)?.version).toBe(METADATA_VERSION);
  });

  it('keeps serving v12 when the v13 document fails to sign', async () => {
    const config = makeBaseConfig();
    // An out-of-range timestamp makes only the v13 document invalid; v12 carries no health.
    config.providers[0]!.serviceHealth = () => ({ 'gpt-4.1': { status: 'healthy', checkedAt: 9e15 } });
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();
    expect(announcer.getMetadataForVersion(undefined)?.version).toBe(12);
    expect(announcer.getMetadataForVersion(METADATA_VERSION)?.version).toBe(12);
  });

  it('announces service health in v13 and leaves failing services out of v12', async () => {
    const config = makeBaseConfig();
    const services = ['model-a', 'model-b'];
    config.providers = [{
      provider: 'openai',
      services,
      serviceHealth: () => ({
        'model-a': { status: 'failing', reason: 'timeout', consecutiveFailures: 3, failingSince: 1_700_000_000_000, checkedAt: 1_700_000_100_000, source: 'probe' },
        'model-b': { status: 'healthy', checkedAt: 1_700_000_100_000, source: 'traffic' },
        'not-listed': { status: 'failing' },
      }),
      maxConcurrency: 5,
    }];
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();

    const current = announcer.getMetadataForVersion(13)!;
    expect(current.providers[0]!.services).toEqual(services);
    expect(Object.keys(current.providers[0]!.serviceHealth ?? {})).toEqual(['model-a', 'model-b']);
    expect(await verifiesAsBuyer(current)).toBe(true);

    const legacy = announcer.getMetadataForVersion(undefined)!;
    expect(legacy.providers[0]!.services).toEqual(['model-b']);
    expect(legacy.providers[0]!.serviceHealth).toBeUndefined();
    expect(await verifiesAsBuyer(legacy)).toBe(true);
  });

  it('keeps the health of a service named __proto__', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: ['__proto__', 'model-b'],
      serviceHealth: () => JSON.parse('{"__proto__": {"status": "failing", "reason": "timeout"}}'),
      maxConcurrency: 5,
    }];
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();

    expect(Object.keys(announcer.getMetadataForVersion(13)!.providers[0]!.serviceHealth ?? {})).toEqual(['__proto__']);
    expect(announcer.getMetadataForVersion(undefined)!.providers[0]!.services).toEqual(['model-b']);
  });
});

describe('PeerAnnouncer metadata limits', () => {
  it('accepts the maximum service catalog size', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: Array.from({ length: MAX_SERVICES_PER_PROVIDER }, (_, index) => `service-${index}`),
      maxConcurrency: 5,
    }];

    const announcer = new PeerAnnouncer(config);
    await expect(announcer.announce()).resolves.toBeUndefined();
    expect(announcer.getLatestMetadata()?.providers[0]?.services).toHaveLength(MAX_SERVICES_PER_PROVIDER);
  });

  it('rejects a seller catalog above the service limit', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: Array.from({ length: MAX_SERVICES_PER_PROVIDER + 1 }, (_, index) => `service-${index}`),
      maxConcurrency: 5,
    }];

    const announcer = new PeerAnnouncer(config);
    await expect(announcer.announce()).rejects.toThrow(
      `Service count ${MAX_SERVICES_PER_PROVIDER + 1} exceeds max ${MAX_SERVICES_PER_PROVIDER}`,
    );
  });

  it('rejects a seller service above the protocol limit', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: ['multi-protocol'],
      serviceApiProtocols: {
        'multi-protocol': [
          'anthropic-messages',
          'openai-chat-completions',
          'openai-completions',
          'openai-responses',
          'openai-images',
        ],
      },
      maxConcurrency: 5,
    }];

    const announcer = new PeerAnnouncer(config);
    await expect(announcer.announce()).rejects.toThrow(
      `Service API protocol count ${MAX_SERVICE_API_PROTOCOLS_PER_SERVICE + 1} exceeds max ${MAX_SERVICE_API_PROTOCOLS_PER_SERVICE}`,
    );
  });

  it('rejects an encoded seller announcement above the byte limit', async () => {
    const config = makeBaseConfig();
    const services = Array.from({ length: MAX_SERVICES_PER_PROVIDER }, (_, index) => `service-${index}`);
    const serviceCategories = Object.fromEntries(
      services.map((service, serviceIndex) => [
        service,
        Array.from({ length: 64 }, (_, categoryIndex) => `c-${serviceIndex}-${categoryIndex}`),
      ]),
    );
    config.providers = [{
      provider: 'openai',
      services,
      serviceCategories,
      maxConcurrency: 5,
    }];

    const announcer = new PeerAnnouncer(config);
    await expect(announcer.announce()).rejects.toThrow(/Encoded size \d+ exceeds max 131072/);
  });

  it('drops invalid service names from servicePricing and wildcard service maps instead of failing or downgrading', async () => {
    const cases: Array<[string, AnnouncerConfig['providers'][number]]> = [
      ['listed+servicePricing', {
        provider: 'pool',
        services: ['good', 'bad '],
        maxConcurrency: 2,
        pricing: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
          services: { good: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 }, 'bad ': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
        },
      }],
      ['wildcard+servicePricing', {
        provider: 'pool',
        services: [],
        maxConcurrency: 2,
        pricing: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
          services: { 'bad ': { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } },
        },
      }],
      ['wildcard+serviceCategories', { provider: 'pool', services: [], maxConcurrency: 2, serviceCategories: { 'bad ': ['chat'] } }],
      ['wildcard+serviceApiProtocols', { provider: 'pool', services: [], maxConcurrency: 2, serviceApiProtocols: { 'bad ': ['openai-chat-completions'] } }],
      ['wildcard+serviceUnitBillingModels', {
        provider: 'pool',
        services: [],
        maxConcurrency: 2,
        serviceUnitBillingModels: { 'bad ': { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.04 }] } } },
      }],
      ['wildcard+serviceCapabilities', { provider: 'pool', services: [], maxConcurrency: 2, serviceCapabilities: { 'bad ': { reasoning: true } } }],
      ['wildcard+serviceHealth', { provider: 'pool', services: [], maxConcurrency: 2, serviceHealth: () => ({ 'bad ': { status: 'healthy' } }) }],
      ['wildcard+servicePerformance', { provider: 'pool', services: [], maxConcurrency: 2, servicePerformance: () => ({ 'bad ': { requests: 1, successRate: 1 } }) }],
    ];
    for (const [label, poolProvider] of cases) {
      const dropped = vi.fn();
      const base = makeBaseConfig();
      const announcer = new PeerAnnouncer({
        ...base,
        providers: [
          { provider: 'honest', services: ['good-model'], maxConcurrency: 2 },
          poolProvider,
        ],
        pricing: new Map([
          ['honest', { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }],
          ['pool', { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }],
        ]),
        onNamesDropped: dropped,
      });
      await announcer.refreshMetadata();
      const latest = announcer.getLatestMetadata();
      expect(latest?.version, label).toBe(METADATA_VERSION);
      expect(latest?.providers.find((p) => p.provider === 'honest')?.services, label).toEqual(['good-model']);
      expect(JSON.stringify(latest), label).not.toContain('bad ');
      await announcer.refreshMetadata();
      expect(dropped, label).toHaveBeenCalledOnce();
      expect(dropped.mock.calls[0]![0], label).toMatch(/^pool: Service name "bad " must not [^;]*$/);
    }
  });

  it('refreshes the listing when the listener for dropped names throws', async () => {
    const dropped = vi.fn(() => { throw new Error('listener failed'); });
    const announcer = new PeerAnnouncer({
      ...makeBaseConfig(),
      providers: [{ provider: 'openai', services: ['model-a', 'bad '], maxConcurrency: 1 }],
      onNamesDropped: dropped,
    });
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()?.providers.map((p) => p.services)).toEqual([['model-a']]);
    await announcer.refreshMetadata();
    expect(dropped).toHaveBeenCalledOnce();
  });

  it('never signs a provider name buyers could confuse, and keeps refreshing the other providers', async () => {
    const cases: Array<[names: string[], kept: string[], warning: RegExp | null]> = [
      [['openai', 'OpenAI', 'honest'], ['honest'], /^Provider names "openai", "OpenAI" differ only in letter case or whitespace/],
      [['openai', 'openai ', 'honest'], ['honest'], /"openai " must not/],
      [['two,names', 'honest'], ['honest'], /^Provider name "two,names" must not/],
      [['caf\u00e9'], [], /^Provider name "caf\\u00e9" must not/],
      // Several upstreams may share one exact name.
      [['openai', 'openai'], ['openai', 'openai'], null],
    ];
    for (const [names, kept, warning] of cases) {
      const dropped = vi.fn();
      const announcer = new PeerAnnouncer({
        ...makeBaseConfig(), onNamesDropped: dropped, providers: names.map((provider) => ({ provider, services: ['model-a'], maxConcurrency: 1 })),
      });
      await announcer.refreshMetadata();
      await announcer.refreshMetadata();
      expect(announcer.getLatestMetadata()!.providers.map((p) => p.provider)).toEqual(kept);
      expect(announcer.getLatestMetadata()!.version).toBe(METADATA_VERSION);
      expect(dropped).toHaveBeenCalledTimes(warning ? 1 : 0);
      if (warning) expect(dropped.mock.calls[0]![0]).toMatch(warning);
    }
  });

  it('announces only the prices of services a provider with a service list offers', async () => {
    const price = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 };
    const announcer = new PeerAnnouncer({ ...makeBaseConfig(), providers: [
      { provider: 'listed', services: ['model-a'], maxConcurrency: 1, pricing: { defaults: price, services: { 'model-a': price, 'model-b': price } } },
      { provider: 'any', services: [], maxConcurrency: 1, pricing: { defaults: price, services: { 'model-b': price } } },
    ] });
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()!.providers.map((p) => p.servicePricing)).toEqual([{ 'model-a': price }, { 'model-b': price }]);
  });
});
