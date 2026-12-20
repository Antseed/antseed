import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { PeerAnnouncer, type AnnouncerConfig } from '../src/discovery/announcer.js';
import {
  MAX_METADATA_SIZE,
  MAX_SERVICE_API_PROTOCOLS_PER_SERVICE,
  MAX_SERVICES_PER_PROVIDER,
  validateMetadata,
} from '../src/discovery/metadata-validator.js';
import { bytesToHex, hexToBytes, verifySignature } from '../src/p2p/identity.js';
import { decodeMetadata, encodeMetadata, encodeMetadataForSigning, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { METADATA_VERSION, type PeerMetadata } from '../src/discovery/peer-metadata.js';
import { toPeerId } from '../src/types/peer.js';
import {
  CONNECTION_CAPABILITY_RELAYS_SWEEPS_V1,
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
    ]);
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

describe('PeerAnnouncer service capabilities', () => {
  it('keeps the capabilities of a service named __proto__ in every served version, through the codec', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: ['__proto__', 'model-b'],
      serviceApiProtocols: JSON.parse('{"__proto__": ["openai-chat-completions"], "model-b": ["openai-chat-completions"]}'),
      serviceCapabilities: JSON.parse('{"__proto__": {"contextWindow": 131072, "maxOutputTokens": 8192}, "model-b": {"contextWindow": 32768}}'),
      maxConcurrency: 5,
    }];
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();

    for (const version of SERVED_METADATA_VERSIONS) {
      const served = announcer.getMetadataForVersion(version)!;
      expect(served.version, `v${version}`).toBe(version);
      for (const document of [served, decodeMetadata(encodeMetadata(served))]) {
        const capabilities = document.providers[0]!.serviceCapabilities ?? {};
        expect(Object.keys(capabilities), `v${version}`).toEqual(['__proto__', 'model-b']);
        expect(Object.hasOwn(capabilities, '__proto__'), `v${version}`).toBe(true);
        expect(capabilities['__proto__'], `v${version}`).toEqual({ contextWindow: 131072, maxOutputTokens: 8192 });
      }
      expect(await verifiesAsBuyer(served), `v${version}`).toBe(true);
    }
  });
});

describe('PeerAnnouncer token limits read from upstreams', () => {
  // A full catalog of long service names: it fits the metadata size cap with what the seller configured,
  // and grows past it once every service also carries the window and output cap read from its upstream.
  const services = Array.from({ length: MAX_SERVICES_PER_PROVIDER }, (_, index) => `service-${String(index).padStart(4, '0')}-`.padEnd(64, 'x'));
  const limits = { contextWindow: 131072, maxOutputTokens: 32768 };
  function largeCatalog(withInferred: boolean): AnnouncerConfig {
    const config = makeBaseConfig();
    const serviceCapabilities = Object.fromEntries(services.map((service) => [service, { ...limits }]));
    // Configured by the seller: reasoning fields, and one service's own window.
    serviceCapabilities[services[0]!] = { ...limits, reasoning: true, reasoningEfforts: ['low', 'high'], toolUse: true };
    serviceCapabilities[services[1]!] = { contextWindow: 64000, maxOutputTokens: 32768 };
    const inferredTokenLimits = Object.fromEntries(services.map((service) => [service, ['contextWindow', 'maxOutputTokens'] as const]));
    inferredTokenLimits[services[1]!] = ['maxOutputTokens'];
    config.providers = [{
      provider: 'openai',
      services,
      serviceApiProtocols: Object.fromEntries(services.map((service) => [service, ['openai-chat-completions']])),
      serviceCategories: Object.fromEntries(services.map((service, index) => [service, [`c${index}`.padEnd(8, 'y')]])),
      serviceCapabilities,
      ...(withInferred ? { inferredTokenLimits } : {}),
      maxConcurrency: 5,
    }];
    return config;
  }

  it('cannot announce the catalog when the same limits are configured', async () => {
    await expect(new PeerAnnouncer(largeCatalog(false)).announce()).rejects.toThrow(/Encoded size \d+ exceeds max 131072/);
  });

  it('announces the catalog without the inferred limits, keeping every service and configured capability', async () => {
    const announcer = new PeerAnnouncer(largeCatalog(true));
    await expect(announcer.announce()).resolves.toBeUndefined();

    for (const version of SERVED_METADATA_VERSIONS) {
      const served = announcer.getMetadataForVersion(version)!;
      expect(served.version, `v${version}`).toBe(version);
      expect(encodeMetadata(served).length, `v${version}`).toBeLessThanOrEqual(MAX_METADATA_SIZE);
      const provider = served.providers[0]!;
      expect(provider.services, `v${version}`).toEqual(services);
      // Versions before v19 do not carry reasoning efforts; every version keeps the rest of what the seller configured.
      expect(provider.serviceCapabilities, `v${version}`).toEqual({
        [services[0]!]: { reasoning: true, toolUse: true, ...(version >= 19 ? { reasoningEfforts: ['low', 'high'] } : {}) },
        [services[1]!]: { contextWindow: 64000 },
      });
      expect(await verifiesAsBuyer(served), `v${version}`).toBe(true);
    }
  });

  it('drops only token limits, even when an untyped caller names other fields as inferred', async () => {
    const config = largeCatalog(true);
    const provider = config.providers[0]!;
    // A JavaScript caller is not held to the type: these names must never drop what the seller configured.
    (provider.inferredTokenLimits as Record<string, readonly string[]>)[services[0]!] = ['contextWindow', 'maxOutputTokens', 'reasoning', 'reasoningEfforts', 'toolUse'];
    const announcer = new PeerAnnouncer(config);
    await expect(announcer.announce()).resolves.toBeUndefined();
    const served = announcer.getMetadataForVersion(Math.max(...SERVED_METADATA_VERSIONS))!;
    expect(served.providers[0]!.serviceCapabilities![services[0]!]).toEqual({ reasoning: true, reasoningEfforts: ['low', 'high'], toolUse: true });
  });

  it('keeps the inferred limits when the metadata fits with them', async () => {
    const config = makeBaseConfig();
    config.providers = [{
      provider: 'openai',
      services: ['model-a'],
      serviceCapabilities: { 'model-a': { ...limits } },
      inferredTokenLimits: { 'model-a': ['contextWindow', 'maxOutputTokens'] },
      maxConcurrency: 5,
    }];
    const announcer = new PeerAnnouncer(config);
    await announcer.announce();
    expect(announcer.getLatestMetadata()!.providers[0]!.serviceCapabilities).toEqual({ 'model-a': limits });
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
});
