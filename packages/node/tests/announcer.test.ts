import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Wallet } from 'ethers';
import { PeerAnnouncer, type AnnouncerConfig } from '../src/discovery/announcer.js';
import {
  MAX_SERVICE_API_PROTOCOLS_PER_SERVICE,
  MAX_SERVICES_PER_PROVIDER,
  validateMetadata,
} from '../src/discovery/metadata-validator.js';
import { HttpMetadataResolver } from '../src/discovery/http-metadata-resolver.js';
import { ConnectionManager } from '../src/p2p/connection-manager.js';
import { bytesToHex, hexToBytes, verifySignature } from '../src/p2p/identity.js';
import { encodeMetadataForSigning, SERVED_METADATA_VERSIONS } from '../src/discovery/metadata-codec.js';
import { METADATA_VERSION, type PeerMetadata, type ServiceCapabilities, type ServiceTokenPricing } from '../src/discovery/peer-metadata.js';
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
});

describe('PeerAnnouncer capabilities filled from the upstream', () => {
  const services = Array.from({ length: 200 }, (_, index) => `service-${index}`);
  const forAll = (caps: ServiceCapabilities) => Object.fromEntries(services.map((service) => [service, caps]));
  const labels = (count: number) => Array.from({ length: count }, (_, index) => `label-${index}`.padEnd(60, 'x'));
  /** Too large for 200 services in every version that carries the field: all of them, or v19 on. */
  const largeInAll: ServiceCapabilities = { supportedParameters: Array.from({ length: 32 }, (_, index) => `param_${index}`.padEnd(32, 'x')) };
  const largeFromV19: ServiceCapabilities = { reasoningEfforts: labels(16) };

  function setUp(...providers: Array<Partial<AnnouncerConfig['providers'][number]>>) {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = makeBaseConfig();
    config.providers = providers.map((provider) => ({ provider: 'openai', services, maxConcurrency: 5, ...provider }));
    const sign = vi.spyOn(config.identity.wallet.signingKey, 'sign');
    const announcer = new PeerAnnouncer(config);
    const capabilities = (version: number, provider = 0) =>
      announcer.getMetadataForVersion(version)?.providers[provider]?.serviceCapabilities?.['service-7'];
    return { announcer, capabilities, signatures: () => sign.mock.calls.length, warnings: () => warn.mock.calls.map(([line]) => String(line)) };
  }

  /** What a buyer that understands metadata up to `version` downloads over HTTP. */
  async function readAsBuyer(announcer: PeerAnnouncer, version: number): Promise<PeerMetadata | null> {
    const manager = new ConnectionManager();
    try {
      manager.setMetadataProvider((requestedVersion) => announcer.getMetadataForVersion(requestedVersion));
      await manager.startListening({ peerId: 'a'.repeat(40) as never, host: '127.0.0.1', port: 0 });
      return await new HttpMetadataResolver({ allowPrivateAddresses: true, metadataVersion: version }).resolve({ host: '127.0.0.1', port: manager.getListeningPort()! });
    } finally {
      manager.closeAll();
      await manager.stopListening();
    }
  }

  afterEach(() => { vi.restoreAllMocks(); });

  it('leaves the filled fields out of every version that is too large with them, never a configured one', async () => {
    const { announcer, capabilities, warnings } = setUp({
      serviceCapabilities: forAll({ contextWindow: 8192, maxOutputTokens: 1024, ...largeInAll }),
      configuredCapabilities: forAll({ contextWindow: 8192 }),
    });
    await announcer.announce();
    for (const version of SERVED_METADATA_VERSIONS) {
      const served = announcer.getMetadataForVersion(version)!;
      expect(served.version).toBe(version);
      expect(validateMetadata(served)).toEqual([]);
      expect(await verifiesAsBuyer(served)).toBe(true);
      expect(capabilities(version)).toEqual({ contextWindow: 8192 });
    }
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/without the capabilities filled in from the upstreams.*v12, .*v22: .*Encoded size \d+ exceeds max 131072.* Offer fewer services/);
  });

  it('does not count a field or service without a value as configured', async () => {
    const { announcer, capabilities } = setUp({
      serviceCapabilities: forAll({ contextWindow: 8192, ...largeInAll }),
      configuredCapabilities: { ...forAll({ contextWindow: 8192, supportedParameters: undefined }), 'service-0': undefined as never },
    });
    await announcer.announce();
    expect(announcer.getLatestMetadata()?.version).toBe(METADATA_VERSION);
    expect(capabilities(METADATA_VERSION)).toEqual({ contextWindow: 8192 });
  });

  it('keeps the filled fields in the versions that fit with them', async () => {
    const { announcer, capabilities, warnings } = setUp({
      serviceCapabilities: forAll({ reasoning: true, ...largeFromV19 }),
      configuredCapabilities: {},
    });
    await announcer.announce();
    for (const version of SERVED_METADATA_VERSIONS) {
      expect(announcer.getMetadataForVersion(version)?.version).toBe(version);
      expect(capabilities(version)).toEqual(version < 19 ? { reasoning: true } : undefined);
    }
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).not.toMatch(/v18/);
  });

  it('announces everything, without a warning, while it fits', async () => {
    const { announcer, capabilities, warnings } = setUp({
      serviceCapabilities: forAll({ reasoning: true, reasoningEfforts: ['low', 'high'] }),
      configuredCapabilities: {},
    });
    await announcer.announce();
    expect(capabilities(METADATA_VERSION)).toEqual({ reasoning: true, reasoningEfforts: ['low', 'high'] });
    expect(warnings()).toEqual([]);
  });

  it('keeps a field for all providers of a name when one of them configured it, so they still agree', async () => {
    const same = { contextWindow: 8192, ...largeInAll };
    const { announcer, capabilities } = setUp(
      { provider: 'OpenAI', serviceCapabilities: forAll(same), configuredCapabilities: forAll({ contextWindow: 8192 }) },
      { serviceCapabilities: forAll(same), configuredCapabilities: {} },
      { provider: 'other', serviceCapabilities: forAll(same), configuredCapabilities: {} },
    );
    await announcer.announce();
    expect([0, 1, 2].map((provider) => capabilities(METADATA_VERSION, provider)))
      .toEqual([{ contextWindow: 8192 }, { contextWindow: 8192 }, undefined]);
  });

  it('follows a running seller over the limit and back, and warns once', async () => {
    let checked = false;
    const filled = { reasoningEfforts: labels(9) };
    const { announcer, capabilities, warnings } = setUp({
      serviceCapabilities: forAll(filled),
      configuredCapabilities: {},
      serviceHealth: () => (checked
        ? Object.fromEntries(services.map((service) => [service, { status: 'healthy' as const, checkedAt: 1_700_000_000_000 }]))
        : undefined),
      serviceCategories: Object.fromEntries(services.map((service) => [service, ['x'.repeat(32), 'y'.repeat(32)]])),
    });
    await announcer.announce();
    expect(capabilities(METADATA_VERSION)).toBeDefined();
    checked = true;
    await announcer.refreshMetadata();
    await announcer.refreshMetadata();
    expect(announcer.getLatestMetadata()?.version).toBe(METADATA_VERSION);
    expect(announcer.getLatestMetadata()?.providers[0]?.serviceHealth?.['service-7']?.status).toBe('healthy');
    expect(capabilities(METADATA_VERSION)).toBeUndefined();
    expect(warnings()).toHaveLength(1);
    checked = false;
    await announcer.refreshMetadata();
    expect(capabilities(METADATA_VERSION)).toBeDefined();
    checked = true;
    await announcer.refreshMetadata();
    expect(warnings()).toHaveLength(1);
  });

  it('publishes that every service is failing, although a failing entry is longer and the healthy listing just fits', async () => {
    const names = Array.from({ length: MAX_SERVICES_PER_PROVIDER }, (_, index) => `service-${index}`.padEnd(49, 'x'));
    const each = <T>(value: T) => Object.fromEntries(names.map((name) => [name, value]));
    const checked = { status: 'healthy' as const, checkedAt: 1_700_000_000_000, source: 'probe' as const };
    const failing = { ...checked, status: 'failing' as const, failingSince: 1_700_000_000_000, consecutiveFailures: 3, reason: 'upstream_error' as const, httpStatus: 503 };
    const window = each<ServiceCapabilities>({ contextWindow: 200_000 });
    for (const [configuredCapabilities, version] of [[{}, METADATA_VERSION], [window, 12]] as const) {
      let health: typeof checked | typeof failing = checked;
      const { announcer } = setUp({
        services: names,
        serviceCategories: each(['x'.repeat(32)]),
        serviceCapabilities: window,
        configuredCapabilities,
        serviceHealth: () => each(health),
      });
      await announcer.announce();
      expect(announcer.getMetadataForVersion(METADATA_VERSION)?.version).toBe(METADATA_VERSION);
      expect(announcer.getMetadataForVersion(METADATA_VERSION)?.providers[0]?.serviceCapabilities).toEqual(window);

      health = failing;
      await announcer.refreshMetadata();
      const received = await readAsBuyer(announcer, METADATA_VERSION);
      expect(received?.version).toBe(version);
      expect(await verifiesAsBuyer(received!)).toBe(true);
      // Without the filled windows it fits. Where nothing can go, v12 is left: it has no health and lists no failing service.
      expect(received?.providers.map((provider) => [provider.serviceHealth, provider.serviceCapabilities]))
        .toEqual(version === 12 ? [] : [[each(failing), undefined]]);
    }
  });

  it('serves the older version a buyer can read when a trimmed one is too large as JSON', async () => {
    const offer = (first: number) => {
      const names = Array.from({ length: MAX_SERVICES_PER_PROVIDER }, (_, index) => `model-${first + index}`.padEnd(18, 'x'));
      const each = <T>(value: T) => Object.fromEntries(names.map((name) => [name, value]));
      return {
        services: names,
        serviceApiProtocols: each(['openai-chat-completions' as const]),
        serviceCapabilities: each({ reasoning: true, reasoningEfforts: ['high'] }),
        configuredCapabilities: {},
        serviceHealth: () => each({ status: 'healthy' as const, checkedAt: 1_700_000_000_000, source: 'probe' as const }),
        pricing: {
          defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 1 },
          services: each({ inputUsdPerMillion: 1.25, outputUsdPerMillion: 2.75, cachedInputUsdPerMillion: 0.125 }),
        },
      };
    };
    const { announcer, warnings } = setUp(offer(1000), offer(2000));
    await announcer.announce();

    const received = await readAsBuyer(announcer, METADATA_VERSION);
    expect(received?.version).toBe(12);
    expect(validateMetadata(received!)).toEqual([]);
    expect(await verifiesAsBuyer(received!)).toBe(true);
    expect(received?.providers.map((provider) => provider.services.length)).toEqual([MAX_SERVICES_PER_PROVIDER, MAX_SERVICES_PER_PROVIDER]);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/not served, so buyers get an older version.*: v13, .*v22: .*JSON size \d+ exceeds max 262144.* Offer fewer services/);
  });

  it('serves every buyer a document it can download when only the JSON is too large with the filled fields', async () => {
    const offer = (prefix: string) => {
      const names = Array.from({ length: 450 }, (_, index) => `${prefix}-${String(index).padStart(6, '0')}`);
      const each = <T>(value: T) => Object.fromEntries(names.map((name) => [name, value]));
      const flat = { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5, cachedInputUsdPerMillion: 0.06 };
      return {
        services: names,
        serviceCategories: each(['chat', 'coding']),
        serviceApiProtocols: each(['openai-chat-completions' as const, 'openai-responses' as const]),
        serviceCapabilities: each({ toolUse: true, contextWindow: 262_144, maxOutputTokens: 65_536, quantization: 'fp8', reasoning: true, reasoningEfforts: ['high', 'low', 'medium'] }),
        configuredCapabilities: each({ toolUse: true }),
        pricing: { defaults: flat, services: each(flat) },
      };
    };
    const { announcer, warnings } = setUp(offer('a'), offer('b'));
    await announcer.announce();
    for (const version of SERVED_METADATA_VERSIONS) {
      const received = await readAsBuyer(announcer, version);
      expect(received?.version, `a buyer that reads v${version}`).toBe(version);
      expect(await verifiesAsBuyer(received!)).toBe(true);
      expect(received!.providers.map((provider) => provider.services.length)).toEqual([450, 450]);
      expect(received!.providers[0]!.serviceCapabilities!['a-000007']).toMatchObject({ toolUse: true });
    }
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/filled in from the upstreams.*v21, v22: JSON size \d+ exceeds max 262144 \(v22\)\. Offer fewer services/);
  });

  it('signs each served version once per refresh, and nothing that is too large', async () => {
    const trimmed = setUp({ serviceCapabilities: forAll(largeInAll), configuredCapabilities: {} });
    await trimmed.announcer.announce();
    await trimmed.announcer.refreshMetadata();
    expect(trimmed.signatures()).toBe(2 * SERVED_METADATA_VERSIONS.length);

    const partly = setUp({ serviceCapabilities: forAll(largeFromV19) });
    await partly.announcer.announce();
    expect(partly.signatures()).toBe(SERVED_METADATA_VERSIONS.filter((version) => version < 19).length);
  });

  it('warns once when configured fields keep a version from being served, and never drops them', async () => {
    const { announcer, warnings } = setUp({ serviceCapabilities: forAll(largeFromV19) });
    await announcer.announce();
    await announcer.refreshMetadata();
    expect(announcer.getMetadataForVersion(METADATA_VERSION)?.version).toBe(18);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/not served, so buyers get an older version.*: v19, v20, v21, v22: .* Offer fewer services/);
  });

  it('warns once when nothing can be announced', async () => {
    const { announcer, warnings } = setUp({
      serviceCapabilities: forAll({ maxOutputTokens: 1024, ...largeInAll }),
      configuredCapabilities: forAll(largeInAll),
    });
    await expect(announcer.announce()).rejects.toThrow(/Encoded size/);
    await expect(announcer.refreshMetadata()).rejects.toThrow(/Encoded size/);
    expect(announcer.getLatestMetadata()).toBeNull();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/listing couldn't be published.* Offer fewer services/);
  });

  it('keeps serving the last valid listing when a longer one can no longer be announced', async () => {
    // A colony pool changes its list in place when workers join or leave.
    const live = services.slice(0, 50);
    const { announcer, warnings } = setUp({ services: live, serviceCapabilities: forAll(largeInAll) });
    await announcer.announce();
    live.push(...services.slice(50));
    await expect(announcer.refreshMetadata()).rejects.toThrow(/Encoded size/);
    for (const version of [12, METADATA_VERSION]) {
      const received = await readAsBuyer(announcer, version);
      expect(received?.version).toBe(version);
      expect(received?.providers[0]?.services).toEqual(services.slice(0, 50));
      expect(await verifiesAsBuyer(received!)).toBe(true);
    }
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/listing couldn't be published.*may still get the previous one.*v12, .*v22: .* Offer fewer services/);

    live.splice(60);
    await announcer.refreshMetadata();
    expect((await readAsBuyer(announcer, METADATA_VERSION))?.providers[0]?.services).toHaveLength(60);
  });

  it('warns once when a version is first cut and once when it is first not served, however often that comes back', async () => {
    const live = forAll(largeFromV19);
    const configured: Record<string, ServiceCapabilities> = {};
    const { announcer, warnings } = setUp({ serviceCapabilities: live, configuredCapabilities: configured });
    const warningsWith = async (caps: ServiceCapabilities) => {
      Object.assign(live, forAll(caps));
      await announcer.refreshMetadata();
      return warnings().length;
    };
    expect(await warningsWith(largeFromV19)).toBe(1);
    expect(await warningsWith(largeInAll)).toBe(2);
    expect(await warningsWith(largeFromV19)).toBe(2);
    expect(await warningsWith(largeInAll)).toBe(2);
    // The same versions, now not served at all.
    Object.assign(configured, forAll(largeFromV19));
    expect(await warningsWith(largeFromV19)).toBe(3);
    expect(warnings()[2]).toMatch(/not served, so buyers get an older version.*: v19, v20, v21, v22: /);
    expect(await warningsWith(largeInAll)).toBe(3);
    // Everything fits in between, as for a seller that is over the limit only when it is busy.
    expect(await warningsWith({ reasoning: true })).toBe(3);
    expect(await warningsWith(largeInAll)).toBe(3);
  });

  it('does not speak of size when a filled value is the problem', async () => {
    const { announcer, capabilities, warnings } = setUp({
      serviceCapabilities: { ...forAll({ maxOutputTokens: 1024 }), 'service-8': { contextWindow: -1 } },
      configuredCapabilities: {},
    });
    await announcer.announce();
    expect(announcer.getLatestMetadata()?.version).toBe(METADATA_VERSION);
    expect(capabilities(METADATA_VERSION)).toBeUndefined();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/without the capabilities filled in from the upstreams.*contextWindow/);
    expect(warnings()[0]).not.toMatch(/fit|size|Offer fewer/);
  });

  it('gives no advice about size when something else is wrong', async () => {
    const { announcer, warnings } = setUp({ serviceCapabilities: forAll({ contextWindow: -1 }) });
    await expect(announcer.announce()).rejects.toThrow(/contextWindow/);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toMatch(/listing couldn't be published.*contextWindow/);
    expect(warnings()[0]).not.toMatch(/Offer fewer/);
  });

  describe('of services with cache-write prices and context tiers', () => {
    const tiered = (tiers: number): ServiceTokenPricing => {
      const level = { inputUsdPerMillion: 1, outputUsdPerMillion: 4, cachedInputUsdPerMillion: 0.25, cacheWriteUsdPerMillion: 1.25 };
      return { ...level, contextTiers: Array.from({ length: tiers }, (_, index) => ({ ...level, aboveInputTokens: (index + 1) * 100_000 })) };
    };
    const offer = (count: number, tiers: number, filled: ServiceCapabilities) => {
      const names = ['flat', ...Array.from({ length: count }, (_, index) => `service-${index}`)];
      const each = <T>(value: T) => Object.fromEntries(names.map((name) => [name, value]));
      const flat = { inputUsdPerMillion: 1, outputUsdPerMillion: 4 };
      return {
        services: names,
        pricing: { defaults: flat, services: { ...each(tiered(tiers)), flat } },
        serviceCapabilities: each({ maxPromptTokens: 100_000, ...filled }),
        configuredCapabilities: each({ maxPromptTokens: 100_000 }),
      };
    };

    it('sells them all by leaving out what the plugins filled, and no price or configured field', async () => {
      const { announcer, warnings } = setUp(offer(460, 2, { contextWindow: 262_144, maxOutputTokens: 65_536, quantization: 'fp8', reasoning: true, reasoningEfforts: ['high', 'low', 'medium'] }));
      await announcer.announce();
      const served = announcer.getMetadataForVersion(METADATA_VERSION)!;
      expect(served.version).toBe(METADATA_VERSION);
      expect(validateMetadata(served)).toEqual([]);
      expect(await verifiesAsBuyer(served)).toBe(true);
      const [provider] = served.providers;
      expect(provider!.services).toHaveLength(461);
      for (const service of provider!.services) {
        expect(provider!.servicePricing![service]).toEqual(service === 'flat' ? { inputUsdPerMillion: 1, outputUsdPerMillion: 4 } : tiered(2));
        expect(provider!.serviceCapabilities![service]).toEqual({ maxPromptTokens: 100_000 });
      }
      // The older versions have room: they carry the flat service alone, with everything.
      expect(announcer.getMetadataForVersion(21)!.providers[0]!.serviceCapabilities!['flat']).toMatchObject({ contextWindow: 262_144, quantization: 'fp8' });
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatch(/without the capabilities filled in from the upstreams.*: v22: .* Offer fewer services/);
    });

    it('warns once, in one line, when they do not fit without them either', async () => {
      const { announcer, warnings } = setUp(offer(450, 4, { contextWindow: 262_144 }));
      await announcer.announce();
      await announcer.refreshMetadata();
      expect(announcer.getMetadataForVersion(METADATA_VERSION)!.providers[0]!.services).toEqual(['flat']);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatch(/not served, so buyers get an older version.*: v22: .*exceeds max.* Offer fewer services/);
      expect(warnings()[0]).not.toMatch(/filled in from the upstreams|\n/);
    });

    it('warns in one line when some versions are cut and others not served', async () => {
      const { announcer, warnings } = setUp({
        ...offer(450, 4, {}),
        services: ['flat', ...Array.from({ length: 450 }, (_, index) => `service-${index}`)],
        serviceCapabilities: { flat: { maxPromptTokens: 100_000 } },
      }, { provider: 'other', serviceCapabilities: forAll(largeInAll), configuredCapabilities: {} });
      await announcer.announce();
      await announcer.refreshMetadata();
      expect(announcer.getMetadataForVersion(METADATA_VERSION)!.version).toBe(21);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toMatch(/not served, so buyers get an older version.*: v22: .*filled in from the upstreams.*: v12, .*v21: /);
      expect(warnings()[0]!.match(/Offer fewer services/g)).toHaveLength(1);
    });
  });

  it('does not warn again when only the size changes', async () => {
    let load = 1;
    const { announcer, warnings } = setUp({
      serviceCapabilities: forAll(largeFromV19),
      serviceHealth: () => Object.fromEntries(services.slice(0, load).map((service) => [service, { status: 'healthy' as const, checkedAt: 1_700_000_000_000 }])),
    });
    await announcer.announce();
    load = 100;
    await announcer.refreshMetadata();
    expect(warnings()).toHaveLength(1);
  });
});
