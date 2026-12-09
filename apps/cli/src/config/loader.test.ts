import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_BUYER_MAX_STREAM_DURATION_MS,
  DEFAULT_BUYER_METADATA_FETCH_TIMEOUT_MS,
  DEFAULT_BUYER_PEER_REFRESH_INTERVAL_MS,
  DEFAULT_BUYER_REQUEST_TIMEOUT_MS,
} from './defaults.js';
import { configFromObject, loadConfig, saveConfig } from './loader.js';
import type { SellerProviderConfig } from './types.js';
import { createDefaultConfig } from './defaults.js';
import { deriveDisplayNameFromPeerId, shouldDeriveDisplayName } from './identity-display-name.js';

async function withTempConfig(contents: string, fn: (configPath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-cli-config-'));
  const configPath = join(dir, 'config.json');
  try {
    await writeFile(configPath, contents, 'utf-8');
    await fn(configPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('deriveDisplayNameFromPeerId returns deterministic peer-specific names', () => {
  const peerId = '1234567890abcdef1234567890abcdef12345678';

  assert.equal(deriveDisplayNameFromPeerId(peerId), deriveDisplayNameFromPeerId(peerId));
  assert.match(deriveDisplayNameFromPeerId(peerId), /^antseed-[a-z]+-[a-z]+-[0-9a-f]{4}$/);
  assert.notEqual(deriveDisplayNameFromPeerId(peerId), deriveDisplayNameFromPeerId('abcdef1234567890abcdef1234567890abcdef12'));
  assert.equal(shouldDeriveDisplayName('Antseed Node'), true);
  assert.equal(shouldDeriveDisplayName('custom seller'), false);
});

test('createDefaultConfig includes a Base mainnet crypto payment default', () => {
  const config = createDefaultConfig();

  assert.deepEqual(config.payments.crypto, { chainId: 'base-mainnet' });
  assert.equal(config.verifier?.referenceMaxConcurrentRequests, 4);
  assert.equal(config.verifier?.referenceMaxConcurrentRequestsPerModel, 3);
  assert.equal(config.verifier?.referenceMinimumProbeCount, 100);
  assert.equal(config.verifier?.referenceMaximumProbeCount, 500);
  assert.equal(config.verifier?.referenceProbeStep, 10);
  assert.equal(config.verifier?.referenceMinimumStatisticalPower, 0.9);
  assert.equal(config.verifier?.responseAuthWaitTimeoutMs, 35_000);
  assert.equal(config.verifier?.auditPeerTimeoutMs, 600_000);
  assert.deepEqual(config.verifier?.contrastSelection, {
    inputWeight: 0.9,
    maxPriceRatio: 0.3,
    maxModels: 3,
  });
});

test('loadConfig preserves the verification contract address', async () => {
  const verificationContractAddress = '0x' + '12'.repeat(20);
  await withTempConfig(
    JSON.stringify({
      payments: {
        crypto: {
          chainId: 'base-mainnet',
          verificationContractAddress,
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.payments.crypto?.verificationContractAddress, verificationContractAddress);
    },
  );
});

test('createDefaultConfig uses a higher seller concurrency default', () => {
  const config = createDefaultConfig();

  assert.equal(config.seller.maxConcurrentBuyers, 50);
});

test('createDefaultConfig includes shared model routing preferences', () => {
  const config = createDefaultConfig();

  assert.deepEqual(config.buyer.routingPreferences, {
    preferFreePeers: false,
    maxInputUsdPerMillion: 25,
    minTrustScore: 60,
    allowedPeerIds: [],
    blockedPeerIds: [],
  });
});

test('loadConfig merges partial model routing preferences with defaults', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        routingPreferences: {
          preferFreePeers: true,
          allowedPeerIds: ['0x' + 'a'.repeat(40)],
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.buyer.routingPreferences, {
        preferFreePeers: true,
        maxInputUsdPerMillion: 25,
        minTrustScore: 60,
        allowedPeerIds: ['0x' + 'a'.repeat(40)],
        blockedPeerIds: [],
      });
    },
  );
});

test('loadConfig rejects invalid model routing peer ids', async () => {
  await withTempConfig(
    JSON.stringify({ buyer: { routingPreferences: { blockedPeerIds: ['not-a-peer'] } } }),
    async (configPath) => {
      await assert.rejects(
        () => loadConfig(configPath),
        /buyer\.routingPreferences\.blockedPeerIds/,
      );
    },
  );
});

test('loadConfig keeps imageEditModel only on Venice openai and fal-image providers', async () => {
  const sellerWith = (plugin: string, baseUrl?: string) => JSON.stringify({
    seller: {
      providers: {
        images: {
          plugin,
          ...(baseUrl ? { baseUrl } : {}),
          services: { 'cover-art': { upstreamModel: 'qwen-image', imageEditModel: ' qwen-edit ' } },
        },
      },
    },
  });
  await withTempConfig(sellerWith('openai', 'https://api.venice.ai/api'), async (configPath) => {
    const config = await loadConfig(configPath);
    assert.equal(config.seller.providers['images']?.services['cover-art']?.imageEditModel, 'qwen-edit');
  });
  for (const [plugin, baseUrl] of [['openai', 'https://api.openai.com'], ['openai', undefined], ['anthropic', 'https://api.venice.ai/api']] as const) {
    await withTempConfig(sellerWith(plugin, baseUrl), async (configPath) => {
      await assert.rejects(
        () => loadConfig(configPath),
        /images\.services\.cover-art\.imageEditModel requires the fal-image plugin or the openai plugin with a Venice baseUrl/,
      );
    });
  }
});

test('loadConfig accepts the fal-image README configuration with an edit endpoint', async () => {
  const pricing = { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.06 }] } };
  for (const plugin of ['fal-image', '@antseed/provider-fal-image']) {
    await withTempConfig(JSON.stringify({
      seller: {
        providers: {
          'fal-images': {
            plugin,
            apiKeyEnv: 'FAL_API_KEY',
            services: { 'openai/gpt-image-2': { imageEditModel: 'openai/gpt-image-2/edit', categories: ['image', 'creative'], unitBillingModels: pricing } },
          },
        },
      },
    }), async (configPath) => {
      const config = await loadConfig(configPath);
      const service = config.seller.providers['fal-images']?.services['openai/gpt-image-2'];
      assert.equal(service?.imageEditModel, 'openai/gpt-image-2/edit');
    });
  }
});

test('loadConfig reads nested seller.providers[name].services[id] shape', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          anthropic: {
            plugin: 'anthropic',
            defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10 },
            services: {
              'claude-sonnet-4-5-20250929': {
                upstreamModel: 'claude-sonnet-4-5-20250929',
                categories: ['coding', 'chat'],
                pricing: {
                  inputUsdPerMillion: 12,
                  outputUsdPerMillion: 18,
                  cachedInputUsdPerMillion: 1.5,
                },
                capabilities: {
                  contextWindow: 200000,
                  inputs: ['text', 'image'],
                  toolUse: true,
                },
                unitBillingModels: {
                  'openai-images': {
                    version: 1,
                    components: [{ unit: 'output_images', priceUsd: 0.04 }],
                  },
                },
              },
            },
          },
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      const anthropic = config.seller.providers['anthropic'];
      assert.ok(anthropic);
      assert.equal(anthropic.defaults?.inputUsdPerMillion, 5);
      assert.equal(anthropic.defaults?.outputUsdPerMillion, 10);
      const service = anthropic.services['claude-sonnet-4-5-20250929'];
      assert.ok(service);
      assert.equal(service.upstreamModel, 'claude-sonnet-4-5-20250929');
      assert.deepEqual(service.categories, ['coding', 'chat']);
      assert.equal(service.pricing?.inputUsdPerMillion, 12);
      assert.equal(service.pricing?.outputUsdPerMillion, 18);
      assert.equal(service.pricing?.cachedInputUsdPerMillion, 1.5);
      assert.deepEqual(service.capabilities, {
        contextWindow: 200000,
        inputs: ['text', 'image'],
        toolUse: true,
      });
      assert.equal(service.unitBillingModels?.['openai-images']?.components[0]?.priceUsd, 0.04);
    }
  );
});

test('loadConfig rejects invalid per-service capabilities', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          openai: {
            plugin: 'openai',
            services: {
              'gpt-invalid': { capabilities: { contextWindow: -1 } },
            },
          },
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(() => loadConfig(configPath), /capabilities.*contextWindow must be a positive integer/);
    },
  );
});

test('loadConfig reads provider fallbackUpstreams', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          kimi: {
            plugin: 'openai',
            baseUrl: 'https://api.moonshot.example',
            services: { 'kimi-k3.1-pro': {}, 'kimi-k3': {} },
            fallbackUpstreams: [
              {
                baseUrl: 'https://openrouter.example/api',
                apiKeyEnv: 'OPENROUTER_API_KEY',
                services: { 'kimi-k3.1-pro': { upstreamModel: 'moonshotai/kimi-k3.1-pro' } },
              },
              { baseUrl: 'https://mirror.moonshot.example' },
            ],
          },
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.providers['kimi']?.fallbackUpstreams, [
        {
          baseUrl: 'https://openrouter.example/api',
          apiKeyEnv: 'OPENROUTER_API_KEY',
          services: { 'kimi-k3.1-pro': { upstreamModel: 'moonshotai/kimi-k3.1-pro' } },
        },
        { baseUrl: 'https://mirror.moonshot.example' },
      ]);
    },
  );
});

test('loadConfig rejects invalid fallbackUpstreams', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          kimi: {
            plugin: 'openai',
            services: { 'kimi-k3.1-pro': {} },
            fallbackUpstreams: [
              { services: { 'kimi-k3.1-pro': {} } },
              { baseUrl: 'https://openrouter.example/api', services: { 'glm-5': {} } },
            ],
          },
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        () => loadConfig(configPath),
        (err: Error) => {
          assert.match(err.message, /fallbackUpstreams\[0\]\.baseUrl must be an http\(s\) URL/);
          assert.match(err.message, /fallbackUpstreams\[1\]\.services\.glm-5 is not a service of this provider/);
          return true;
        },
      );
    },
  );
});

test('loadConfig treats legacy buyer minPeerReputation 50 as the new default', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        minPeerReputation: 50,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.minPeerReputation, 0);
    }
  );
});

test('loadConfig applies the default buyer peer refresh interval when missing', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        proxyPort: 9123,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.peerRefreshIntervalMs, DEFAULT_BUYER_PEER_REFRESH_INTERVAL_MS);
      assert.equal(config.buyer.metadataFetchTimeoutMs, DEFAULT_BUYER_METADATA_FETCH_TIMEOUT_MS);
      assert.equal(config.buyer.requestTimeoutMs, DEFAULT_BUYER_REQUEST_TIMEOUT_MS);
      assert.equal(config.buyer.maxStreamDurationMs, DEFAULT_BUYER_MAX_STREAM_DURATION_MS);
      assert.equal(config.buyer.maxVideoDownloads, undefined);
    }
  );
});

test('loadConfig preserves explicit buyer discovery and request timeouts', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        peerRefreshIntervalMs: 15_000,
        metadataFetchTimeoutMs: 2_500,
        requestTimeoutMs: 600_000,
        maxStreamDurationMs: 900_000,
        maxVideoDownloads: 12,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.peerRefreshIntervalMs, 15_000);
      assert.equal(config.buyer.metadataFetchTimeoutMs, 2_500);
      assert.equal(config.buyer.requestTimeoutMs, 600_000);
      assert.equal(config.buyer.maxStreamDurationMs, 900_000);
      assert.equal(config.buyer.maxVideoDownloads, 12);
    }
  );
});

test('loadConfig defaults and preserves buyer metadata v2 service opt-out setting', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        proxyPort: 9123,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.disableMetadataV2Services, false);
    }
  );

  await withTempConfig(
    JSON.stringify({
      buyer: {
        disableMetadataV2Services: true,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.disableMetadataV2Services, true);
    }
  );
});

test('loadConfig defaults buyer autoSweep on and preserves an explicit false', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        proxyPort: 9123,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.autoSweep, true);
    }
  );

  await withTempConfig(
    JSON.stringify({
      buyer: {
        autoSweep: false,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.autoSweep, false);
    }
  );
});

test('loadConfig rejects invalid buyer disableMetadataV2Services', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        disableMetadataV2Services: 'false',
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /buyer\.disableMetadataV2Services/
      );
    }
  );
});

test('loadConfig preserves buyer verification sampling settings', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        verification: {
          sampleRate: 1,
          maxSampleBytes: 1048576,
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.buyer.verification, {
        sampleRate: 1,
        maxSampleBytes: 1048576,
      });
    }
  );
});

test('loadConfig rejects invalid buyer verification sampleRate', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        verification: {
          sampleRate: 1.1,
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /buyer\.verification\.sampleRate/
      );
    }
  );
});

const REFERENCE_ENDPOINT = {
  baseUrl: 'https://reference.example/v1',
  sourceId: 'trusted-reference-v1',
  trust: 'trusted',
};

test('loadConfig preserves and validates verifier settings', async () => {
  await withTempConfig(JSON.stringify({
    verifier: {
      auditor: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      keystore: '~/.foundry/keystores/auditor',
      referencesDir: './refs',
      banksDir: './banks',
      evidenceDir: './evidence',
      probeRequestTimeoutMs: 90_000,
      responseAuthWaitTimeoutMs: 35_000,
      auditMaxConcurrentModels: 3,
      auditMaxConcurrentPeersPerModel: 4,
      auditMaxConcurrentBatches: 12,
      auditMaxConcurrentBatchesPerPeer: 2,
      auditConcurrencyPromotionLatencyMs: 30_000,
      auditPeerTimeoutMs: 123_456,
      contrastSelection: { inputWeight: 0.9, maxPriceRatio: 0.3, maxModels: 3 },
      referenceEndpoint: REFERENCE_ENDPOINT,
      models: {
        'gpt-6.2-sol': {
          referenceRoute: {
            type: 'antseed',
            service: 'gpt-6.2-sol-reference',
            peerId: '12'.repeat(20),
            pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
          },
          contrastModels: ['kimi-k3'],
          excludedDomains: ['medical'],
        },
        'kimi-k3': {
          contrastModels: ['gpt-6.2-sol'],
          referenceProvider: { order: ['Provider-A'] },
        },
      },
      referenceMaxRequestsPerBuild: 500,
      referenceBatchRetryCount: 2,
      referenceRetryBaseDelayMs: 250,
      referenceMaxNoProgressRounds: 2,
      referenceMaxConcurrentRequests: 2,
      referenceMaxConcurrentRequestsPerModel: 1,
      referenceMinimumProbeCount: 120,
      referenceMaximumProbeCount: 240,
      referenceProbeStep: 20,
      referenceMinimumStatisticalPower: 0.95,
    },
  }), async (configPath) => {
    const config = await loadConfig(configPath);
    assert.equal(config.verifier?.auditor, '0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    assert.equal(config.verifier?.keystore, '~/.foundry/keystores/auditor');
    assert.equal(config.verifier?.referencesDir, './refs');
    assert.equal(config.verifier?.banksDir, './banks');
    assert.equal(config.verifier?.responseAuthWaitTimeoutMs, 35_000);
    assert.equal(config.verifier?.auditMaxConcurrentModels, 3);
    assert.equal(config.verifier?.auditMaxConcurrentPeersPerModel, 4);
    assert.equal(config.verifier?.auditMaxConcurrentBatches, 12);
    assert.equal(config.verifier?.auditMaxConcurrentBatchesPerPeer, 2);
    assert.equal(config.verifier?.auditConcurrencyPromotionLatencyMs, 30_000);
    assert.equal(config.verifier?.auditPeerTimeoutMs, 123_456);
    assert.equal(config.verifier?.contrastSelection?.inputWeight, 0.9);
    assert.equal(config.verifier?.referenceEndpoint?.sourceId, 'trusted-reference-v1');
    assert.deepEqual(config.verifier?.models?.['gpt-6.2-sol']?.excludedDomains, ['medical']);
    assert.equal(config.verifier?.models?.['gpt-6.2-sol']?.referenceRoute?.service, 'gpt-6.2-sol-reference');
    assert.deepEqual(config.verifier?.models?.['kimi-k3']?.referenceProvider, { order: ['Provider-A'] });
    assert.equal(config.verifier?.referenceMaxRequestsPerBuild, 500);
    assert.equal(config.verifier?.referenceMinimumProbeCount, 120);
    assert.equal(config.verifier?.referenceMaximumProbeCount, 240);
    assert.equal(config.verifier?.referenceProbeStep, 20);
    assert.equal(config.verifier?.referenceMinimumStatisticalPower, 0.95);
  });
});

test('loadConfig accepts a verifier with only a reference endpoint', async () => {
  await withTempConfig(JSON.stringify({
    verifier: {
      contrastSelection: {
        catalogSource: 'openrouter', inputWeight: 0.9, maxPriceRatio: 0.3,
        maxModels: 3, minimumIntelligenceIndex: 30,
      },
      referenceEndpoint: {
        baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', sourceId: 'openrouter', trust: 'trusted',
      },
    },
  }), async (configPath) => {
    const config = await loadConfig(configPath);
    assert.equal(config.verifier?.contrastSelection?.catalogSource, 'openrouter');
    assert.equal(config.verifier?.contrastSelection?.minimumIntelligenceIndex, 30);
    assert.equal(config.verifier?.models, undefined);
  });
});

test('loadConfig accepts and ignores the retired verifier.diffConfirmationRuns', async () => {
  for (const diffConfirmationRuns of [0, 1]) {
    await withTempConfig(JSON.stringify({ verifier: { referenceEndpoint: REFERENCE_ENDPOINT, diffConfirmationRuns } }), async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.verifier?.closeCallExtensions, undefined);
    });
  }
});

test('loadConfig rejects model lists: the audited models are built in', async () => {
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: { ...REFERENCE_ENDPOINT, models: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } } },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /referenceEndpoint\.models is no longer supported/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: REFERENCE_ENDPOINT,
    models: { 'my-own-model': { excludedDomains: ['medical'] } },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /models\["?my-own-model"?\]? is not an audited model/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: REFERENCE_ENDPOINT,
    models: { 'kimi-k3': { upstreamModel: 'other/kimi' } },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /models\["kimi-k3"\]\.upstreamModel is not supported/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: REFERENCE_ENDPOINT,
    models: { 'kimi-k3': { enabled: false } },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /models\["kimi-k3"\]\.enabled is no longer supported/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: REFERENCE_ENDPOINT,
    models: { 'claude-opus-5.5': {}, 'claude-opus-5-5': {} },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /configures the same model/);
  });
  await withTempConfig(JSON.stringify({ verifier: { auditor: '0x1234' } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /verifier\.auditor must be a 0x-prefixed 20-byte address/);
  });
});

test('loadConfig accepts named reference upstreams and rejects unknown ones', async () => {
  const models = (upstream: unknown) => ({
    'claude-opus-5.5': { contrastModels: ['contrast'], upstream },
  });
  await withTempConfig(JSON.stringify({ verifier: {
    upstreams: {
      anthropic: { type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' },
    },
    referenceEndpoint: { baseUrl: 'https://openrouter.ai/api/v1', sourceId: 'openrouter', trust: 'trusted' },
    models: models({ name: 'anthropic', model: 'claude-opus-5.5' }),
  } }), async (configPath) => {
    const config = await loadConfig(configPath);
    assert.equal(config.verifier?.upstreams?.anthropic?.type, 'anthropic');
    assert.deepEqual(config.verifier?.models?.['claude-opus-5.5']?.upstream, { name: 'anthropic', model: 'claude-opus-5.5' });
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceEndpoint: { baseUrl: 'https://openrouter.ai/api/v1', sourceId: 'openrouter', trust: 'trusted' },
    models: models({ name: 'missing' }),
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /must name an entry in verifier\.upstreams/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    upstreams: { seller: { type: 'antseed', peerId: '12'.repeat(20) } },
    referenceEndpoint: { baseUrl: 'https://openrouter.ai/api/v1', sourceId: 'openrouter', trust: 'trusted' },
    models: models({ name: 'seller' }),
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /upstream\.pricing is required for an antseed upstream/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    upstreams: { native: { type: 'gemini', baseUrl: 'https://example.test' } },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /upstreams\.native\.type/);
  });
});

test('loadConfig rejects invalid verifier settings', async () => {
  const withModel = (settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ verifier: {
    referenceEndpoint: REFERENCE_ENDPOINT,
    models: { 'kimi-k3': { contrastModels: ['contrast'], ...settings } },
    ...extra,
  } });
  await withTempConfig(JSON.stringify({ verifier: { referenceBatchRetryCount: -1 } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /referenceBatchRetryCount/);
  });
  await withTempConfig(JSON.stringify({ verifier: { probesPerAudti: 24 } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /verifier\.probesPerAudti/);
  });
  await withTempConfig(JSON.stringify({ verifier: { referenceMinimumProbeCount: 105 } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /referenceMinimumProbeCount/);
  });
  for (const [referenceRoute, message] of [
    [{ type: 'direct', service: 'target', peerId: '12'.repeat(20), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }, /referenceRoute\.type/],
    [{ type: 'antseed', service: '', peerId: '12'.repeat(20), pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }, /referenceRoute\.service/],
    [{ type: 'antseed', service: 'target', peerId: 'bad', pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }, /referenceRoute\.peerId/],
    [{ type: 'antseed', service: 'target', peerId: '12'.repeat(20), pricing: { inputUsdPerMillion: -1, outputUsdPerMillion: 2 } }, /referenceRoute\.pricing\.inputUsdPerMillion/],
  ] as const) {
    await withTempConfig(withModel({ referenceRoute }), async (configPath) => {
      await assert.rejects(loadConfig(configPath), message);
    });
  }
  await withTempConfig(JSON.stringify({ verifier: {
    referenceMinimumProbeCount: 120,
    referenceMaximumProbeCount: 100,
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /must not exceed/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    referenceMinimumProbeCount: 100,
    referenceMaximumProbeCount: 150,
    referenceProbeStep: 20,
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /must divide/);
  });
  for (const power of [0, 1.01]) {
    await withTempConfig(JSON.stringify({ verifier: { referenceMinimumStatisticalPower: power } }), async (configPath) => {
      await assert.rejects(loadConfig(configPath), /referenceMinimumStatisticalPower/);
    });
  }
  await withTempConfig(JSON.stringify({ verifier: { contrastSelection: { inputWeight: 1.1 } } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /contrastSelection\.inputWeight/);
  });
  await withTempConfig(JSON.stringify({ verifier: {
    contrastSelection: { catalogSource: 'openrouter' },
    referenceEndpoint: {
      ...REFERENCE_ENDPOINT,
      contrastModelBank: { manual: {
        upstreamModel: 'provider/manual',
        pricing: { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.2 },
        capabilityRank: 10,
      } },
    },
  } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /must be omitted/);
  });
  await withTempConfig(withModel({ pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /pricing must be omitted when contrast models come from the OpenRouter catalog/);
  });
  await withTempConfig(withModel({ excludedDomains: ['medicine'] }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /excludedDomains\[0\].*canonical KBF domain/);
  });
  await withTempConfig(withModel({ excludedDomains: ['medical', 'medical'] }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /excludedDomains must not contain duplicates/);
  });
  for (const [referenceProvider, extra, message] of [
    [{ order: [] }, {}, /referenceProvider\.order must list at least one provider/],
    [{ order: ['A', 'a'] }, {}, /referenceProvider\.order must not contain duplicates/],
    [{ order: ['A'], allowFallbacks: true }, {}, /referenceProvider\.allowFallbacks is not supported/],
    [{ order: ['A'] }, { referenceRoute: {
      type: 'antseed', service: 'target', peerId: '12'.repeat(20),
      pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    } }, /referenceProvider must be omitted/],
  ] as const) {
    await withTempConfig(withModel({ referenceProvider, ...extra }), async (configPath) => {
      await assert.rejects(loadConfig(configPath), message);
    });
  }
  await withTempConfig(withModel({ contrastModels: ['a', 'b', 'c', 'd'] }), async (configPath) => {
    await assert.rejects(loadConfig(configPath), /contrastModels must contain at most 3 entries/);
  });
});

test('loadConfig rejects invalid buyer peerRefreshIntervalMs', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        peerRefreshIntervalMs: 999,
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /buyer\.peerRefreshIntervalMs/
      );
    }
  );
});

test('loadConfig rejects invalid buyer metadataFetchTimeoutMs', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        metadataFetchTimeoutMs: 99,
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /buyer\.metadataFetchTimeoutMs/
      );
    }
  );
});

test('loadConfig rejects invalid buyer request duration limits', async () => {
  await withTempConfig(
    JSON.stringify({ buyer: { requestTimeoutMs: 0, maxStreamDurationMs: -1 } }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /buyer\.requestTimeoutMs.*buyer\.maxStreamDurationMs/s,
      );
    },
  );
});

test('loadConfig rejects a buyer video download limit that is not a positive integer', async () => {
  for (const maxVideoDownloads of [0, 2.5, '6']) {
    await withTempConfig(
      JSON.stringify({ buyer: { maxVideoDownloads } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /buyer\.maxVideoDownloads must be an integer >= 1/);
      },
    );
  }
});

test('loadConfig preserves explicit non-default buyer minPeerReputation', async () => {
  await withTempConfig(
    JSON.stringify({
      buyer: {
        minPeerReputation: 42,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.buyer.minPeerReputation, 42);
    }
  );
});

test('loadConfig rejects incomplete service pricing', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          anthropic: {
            plugin: 'anthropic',
            services: {
              broken: {
                pricing: { inputUsdPerMillion: 12 },
              },
            },
          },
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.providers\.anthropic\.services\.broken\.pricing\.outputUsdPerMillion/
      );
    }
  );
});

test('loadConfig rejects invalid category tags', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          anthropic: {
            plugin: 'anthropic',
            services: {
              'claude-sonnet-4-5-20250929': {
                categories: ['Bad Value'],
              },
            },
          },
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.providers\.anthropic\.services\.claude-sonnet-4-5-20250929\.categories/
      );
    }
  );
});

test('loadConfig normalizes category tags (lowercase, dedupe)', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          openai: {
            plugin: 'openai',
            services: {
              'gpt-4': {
                categories: ['Chat', 'chat', 'Coding'],
              },
            },
          },
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(
        config.seller.providers['openai']?.services['gpt-4']?.categories,
        ['chat', 'coding']
      );
    }
  );
});

test('loadConfig drops seller provider entries without plugin', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        providers: {
          openai: {
            services: {
              'gpt-4': {},
            },
          },
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.providers['openai'], undefined);
    }
  );
});

test('loadConfig preserves seller publicAddress override', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        publicAddress: 'peer.example.com:6882',
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.publicAddress, 'peer.example.com:6882');
    }
  );
});

test('loadConfig preserves seller verifications.domains claims', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        verifications: {
          domains: [
            { domain: 'Example.COM', methods: ['https-well-known', 'dns-txt'] },
          ],
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.verifications, {
        domains: [
          { domain: 'example.com', methods: ['https-well-known', 'dns-txt'] },
        ],
      });
    }
  );
});

test('loadConfig rejects unknown domain verification methods instead of dropping them', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        verifications: {
          domains: [
            { domain: 'example.com', methods: ['dns-text'] },
          ],
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        loadConfig(configPath),
        /verifications\.domains\[0\]\.methods\[0\]/,
      );
    }
  );
});

test('loadConfig preserves seller verifications.github claims', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        verifications: {
          github: [
            { username: 'OctoCat' },
            { username: 'hubber', repository: 'Antseed-Proofs' },
          ],
        },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.verifications, {
        github: [
          { username: 'octocat' },
          { username: 'hubber', repository: 'antseed-proofs' },
        ],
      });
    }
  );
});

test('loadConfig rejects invalid github verification usernames', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        verifications: {
          github: [
            { username: '-invalid-' },
          ],
        },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        loadConfig(configPath),
        /verifications\.github\[0\]\.username/,
      );
    }
  );
});

test('loadConfig rejects empty seller verifications', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        verifications: { domains: [] },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        loadConfig(configPath),
        /verifications\.domains/,
      );
    }
  );
});

test('loadConfig preserves seller maxUploadBodyBytes setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        maxUploadBodyBytes: 134217728,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.maxUploadBodyBytes, 134217728);
    }
  );
});

test('loadConfig preserves seller maxInFlightRequestBytes setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        maxInFlightRequestBytes: 536870912,
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.maxInFlightRequestBytes, 536870912);
    }
  );
});

test('loadConfig preserves seller blockedBuyers and rejects malformed ones', async () => {
  const blockedBuyers = ['22'.repeat(20), `0x${'AB'.repeat(20)}`];
  await withTempConfig(
    JSON.stringify({ seller: { blockedBuyers } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.blockedBuyers, blockedBuyers);
    }
  );
  for (const invalid of ['22'.repeat(20), ['not-a-peer-id'], ['22'.repeat(19)], [42]]) {
    await withTempConfig(
      JSON.stringify({ seller: { blockedBuyers: invalid } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /seller\.blockedBuyers must be a list of buyer peer IDs/);
      }
    );
  }
});

test('loadConfig keeps seller metadataRequestsPerIpPerMinute 0 and rejects malformed values', async () => {
  await withTempConfig(
    JSON.stringify({ seller: { metadataRequestsPerIpPerMinute: 0 } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.metadataRequestsPerIpPerMinute, 0);
    }
  );
  for (const invalid of ['0', -1, 1.5, null]) {
    await withTempConfig(
      JSON.stringify({ seller: { metadataRequestsPerIpPerMinute: invalid } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /seller\.metadataRequestsPerIpPerMinute must be an integer >= 0/);
      }
    );
  }
});

test('loadConfig rejects invalid seller maxInFlightRequestBytes setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        maxInFlightRequestBytes: 123,
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.maxInFlightRequestBytes/
      );
    }
  );
});

test('loadConfig rejects invalid seller maxUploadBodyBytes setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        maxUploadBodyBytes: 123,
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.maxUploadBodyBytes/
      );
    }
  );
});

test('loadConfig preserves seller healthCheck setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        healthCheck: { enabled: false, intervalMs: 120_000, failureThreshold: 5 },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.healthCheck, { enabled: false, intervalMs: 120_000, failureThreshold: 5 });
    }
  );
});

test('loadConfig rejects invalid seller healthCheck intervalMs', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        healthCheck: { intervalMs: 5_000 },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.healthCheck\.intervalMs/
      );
    }
  );
});

test('loadConfig rejects invalid seller healthCheck failureThreshold', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        healthCheck: { failureThreshold: 0 },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.healthCheck\.failureThreshold/
      );
    }
  );
});

test('loadConfig preserves seller gasCheck setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        gasCheck: { enabled: false, intervalMs: 30_000, minBalanceEth: 0.0001 },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.gasCheck, { enabled: false, intervalMs: 30_000, minBalanceEth: 0.0001 });
    }
  );
});

test('loadConfig rejects invalid seller gasCheck intervalMs', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        gasCheck: { intervalMs: 1_000 },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.gasCheck\.intervalMs/
      );
    }
  );
});

test('loadConfig rejects invalid seller gasCheck minBalanceEth', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        gasCheck: { minBalanceEth: -1 },
      },
    }),
    async (configPath) => {
      await assert.rejects(
        async () => loadConfig(configPath),
        /seller\.gasCheck\.minBalanceEth/
      );
    }
  );
});

test('loadConfig preserves seller gasRefuel setting', async () => {
  const gasRefuel = { enabled: false, triggerBalanceEth: 0.001, swapUsdc: 20, maxUsdcPerDay: 50, slippageBps: 50 };
  await withTempConfig(
    JSON.stringify({ seller: { gasRefuel } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.gasRefuel, gasRefuel);
    }
  );
});

test('loadConfig rejects invalid seller gasRefuel values', async () => {
  for (const [gasRefuel, field] of [
    [{ enabled: 'no' }, 'enabled'],
    [{ triggerBalanceEth: 0 }, 'triggerBalanceEth'],
    [{ swapUsdc: 0.5 }, 'swapUsdc'],
    [{ maxUsdcPerDay: -1 }, 'maxUsdcPerDay'],
    [{ slippageBps: 5_000 }, 'slippageBps'],
    [false, ''],
    ['off', ''],
    [null, ''],
    [[], ''],
  ] as const) {
    await withTempConfig(
      JSON.stringify({ seller: { gasRefuel } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), new RegExp(field ? `seller\\.gasRefuel\\.${field}` : 'seller\\.gasRefuel must be an object'));
      }
    );
  }
});

test('loadConfig preserves seller freeUsage setting', async () => {
  await withTempConfig(
    JSON.stringify({ seller: { freeUsage: { recordBatchSize: 64, recordFlushIntervalMs: 900_000 } } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.freeUsage, { recordBatchSize: 64, recordFlushIntervalMs: 900_000 });
    }
  );
});

test('loadConfig preserves seller freeTier setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        freeTier: { maxRequestsPerAddress: 100, maxRequestsPerIp: 300, windowMs: 86_400_000 },
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.freeTier, { maxRequestsPerAddress: 100, maxRequestsPerIp: 300, windowMs: 86_400_000 });
    }
  );
});

test('loadConfig rejects invalid seller freeTier limits', async () => {
  for (const freeTier of [
    { maxRequestsPerAddress: 0 },
    { maxRequestsPerIp: 0 },
    { windowMs: 86_400_000 },
    { maxRequestsPerAddress: 10, windowMs: 999 },
  ]) {
    await withTempConfig(
      JSON.stringify({ seller: { freeTier } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /seller\.freeTier/);
      }
    );
  }
});

test('loadConfig preserves seller freeTier stake tiers, including the [] opt-out', async () => {
  for (const stakeTiers of [[{ minPower: 520_000, multiplier: 5 }, { minPower: 10_400_000, multiplier: 'unlimited' }], []]) {
    await withTempConfig(
      JSON.stringify({ seller: { freeTier: { maxRequestsPerAddress: 100, stakeTiers } } }),
      async (configPath) => {
        const config = await loadConfig(configPath);
        assert.deepEqual(config.seller.freeTier?.stakeTiers, stakeTiers);
      }
    );
  }
});

test('loadConfig rejects invalid seller freeTier stake tiers', async () => {
  for (const stakeTiers of [
    'unlimited',
    [{ minPower: 0, multiplier: 5 }],
    [{ minPower: 100, multiplier: 0 }],
    [{ minPower: 200, multiplier: 5 }, { minPower: 100, multiplier: 20 }],
    [{ minPower: 100, multiplier: 'unlimited' }, { minPower: 200, multiplier: 5 }],
  ]) {
    await withTempConfig(
      JSON.stringify({ seller: { freeTier: { maxRequestsPerAddress: 100, stakeTiers } } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /seller\.freeTier\.stakeTiers/);
      }
    );
  }
});

test('loadConfig preserves a service freeTier program and rejects invalid ones', async () => {
  const provider = (freeTier: unknown, plugin = 'openai') => ({ plugin, services: { 'free-model': { pricing: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, freeTier } } });
  const program = {
    maxRequestsPerAddress: 10,
    windowMs: 3_600_000,
    stakeTiers: [{ minPower: 520_000, multiplier: 5 }],
    stakersOnly: true,
    newBuyerMaxInputTokens: 32_000,
    newBuyerRequests: 5,
    movedConversations: 'refuse',
  };
  await withTempConfig(
    JSON.stringify({ seller: { providers: { openai: provider(program) } } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.seller.providers['openai']?.services['free-model']?.freeTier, program);
    }
  );
  for (const [freeTier, error] of [
    [{ stakersOnly: true }, /services\.free-model\.freeTier requires/],
    [{ maxRequestsPerAddress: 1, stakersOnly: 'yes' }, /freeTier\.stakersOnly must be a boolean/],
    [{ maxRequestsPerAddress: 1, stakeTiers: [], stakersOnly: true }, /freeTier\.stakersOnly requires at least one stake tier/],
    ['unlimited', /services\.free-model\.freeTier requires/],
    [{ maxRequestsPerIp: 1, newBuyerMaxInputTokens: 32_000 }, /freeTier\.newBuyerMaxInputTokens requires maxRequestsPerAddress/],
    [{ maxRequestsPerAddress: 1, newBuyerMaxInputTokens: '32k' }, /freeTier\.newBuyerMaxInputTokens must be a positive safe integer/],
    [{ maxRequestsPerAddress: 1, newBuyerRequests: 0 }, /freeTier\.newBuyerRequests must be a positive safe integer/],
    [{ maxRequestsPerAddress: 1, movedConversations: 'block' }, /freeTier\.movedConversations must be one of: refuse, log/],
    [{ maxRequestsPerAddress: Number.MAX_SAFE_INTEGER, maxRequestsPerIp: Number.MAX_SAFE_INTEGER }, /services\.free-model\.freeTier is too large to advertise/],
  ] as const) {
    await withTempConfig(
      JSON.stringify({ seller: { providers: { openai: provider(freeTier) } } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), error);
      }
    );
  }
  // One service id across providers needs one program.
  await withTempConfig(
    JSON.stringify({ seller: { providers: { a: provider({ maxRequestsPerAddress: 1 }), b: provider({ maxRequestsPerAddress: 2 }) } } }),
    async (configPath) => {
      await assert.rejects(async () => loadConfig(configPath), /differs from another provider's freeTier for service "free-model"/);
    }
  );
});

test('loadConfig preserves buyer freeTierDelegations and rejects malformed ones', async () => {
  const delegation = { staker: `0x${'aa'.repeat(20)}`, buyer: `0x${'11'.repeat(20)}`, expiresAt: 1_900_000_000, signature: `0x${'00'.repeat(65)}` }
  await withTempConfig(
    JSON.stringify({ buyer: { freeTierDelegations: [delegation] } }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.deepEqual(config.buyer.freeTierDelegations, [delegation]);
    }
  );
  for (const freeTierDelegations of [
    'nope',
    [{ ...delegation, staker: 'nope' }],
    [{ ...delegation, signature: '0x12' }],
    Array.from({ length: 9 }, (_, i) => ({ ...delegation, staker: `0x${i.toString(16).padStart(2, '0').repeat(20)}` })),
  ]) {
    await withTempConfig(
      JSON.stringify({ buyer: { freeTierDelegations } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /buyer\.freeTierDelegations/);
      }
    );
  }
});

test('loadConfig preserves seller restrictedCountries, including the [] opt-out', async () => {
  for (const restrictedCountries of [['IR', 'RU'], []]) {
    await withTempConfig(
      JSON.stringify({ seller: { restrictedCountries } }),
      async (configPath) => {
        const config = await loadConfig(configPath);
        assert.deepEqual(config.seller.restrictedCountries, restrictedCountries);
      }
    );
  }
});

test('loadConfig rejects invalid seller restrictedCountries', async () => {
  for (const restrictedCountries of ['IR', ['ir'], ['IRN'], [1]]) {
    await withTempConfig(
      JSON.stringify({ seller: { restrictedCountries } }),
      async (configPath) => {
        await assert.rejects(async () => loadConfig(configPath), /seller\.restrictedCountries/);
      }
    );
  }
});

test('loadConfig preserves seller agentDir setting', async () => {
  await withTempConfig(
    JSON.stringify({
      seller: {
        agentDir: '/etc/antseed/my-agent',
      },
    }),
    async (configPath) => {
      const config = await loadConfig(configPath);
      assert.equal(config.seller.agentDir, '/etc/antseed/my-agent');
    }
  );
});

test('buyer.verifier is read and validated like the rest of the config', () => {
  assert.deepEqual(configFromObject({ buyer: { verifier: { require: true, prefer: ['antseed-verifier'] } } }).buyer.verifier, { require: true, prefer: ['antseed-verifier'] });
  assert.equal(configFromObject({}).buyer.verifier, undefined);
  assert.throws(() => configFromObject({ buyer: { verifier: { enabled: false, require: true } } }), /buyer\.verifier\.enabled cannot be false/);
  assert.throws(() => configFromObject({ buyer: { verifier: { prefer: 'x' } } }), /buyer\.verifier\.prefer/);
});

test('seller.alerts survives a load and save, and a malformed one is refused', async () => {
  const alerts = { telegram: { chatId: '-100123', botTokenEnv: 'MY_TOKEN' }, webhook: { url: 'https://hooks.example/x' }, idleMinutes: 30, cooldownMinutes: 10, minSeverity: 'critical' };
  await withTempConfig(JSON.stringify({ seller: { alerts } }), async (configPath) => {
    const config = await loadConfig(configPath);
    config.seller.maxConcurrentBuyers = 7;
    await saveConfig(configPath, config);
    assert.deepEqual((await loadConfig(configPath)).seller.alerts, alerts);
  });
  assert.equal(configFromObject({ seller: { alerts: { telegram: { chatId: 42 } } } }).seller.alerts?.telegram?.chatId, 42, 'a numeric chat id is accepted');
  assert.throws(() => configFromObject({ seller: { alerts: { telegram: { chatId: true }, idleMinutes: '5', minSeverity: 'loud' } } }),
    /seller\.alerts\.telegram\.chatId[\s\S]*seller\.alerts\.idleMinutes[\s\S]*seller\.alerts\.minSeverity/);
});

test('loadConfig reads seller buyerLimits and rejects non-positive ones', async () => {
  const buyerLimits = { windowMinutes: 60, maxTokensPerBuyer: 40_000_000, newBuyers: { forHours: 72, maxTokensPerBuyer: 2_000_000, maxTokensTotal: 10_000_000 }, serviceWeights: { 'heavy-model': 10 } };
  await withTempConfig(JSON.stringify({ seller: { buyerLimits } }), async (configPath) => {
    assert.deepEqual((await loadConfig(configPath)).seller.buyerLimits, buyerLimits);
  });
  await withTempConfig(JSON.stringify({ seller: { buyerLimits: { maxTokensPerBuyer: 0, newBuyers: { maxTokensTotal: '5' }, serviceWeights: { 'heavy-model': -1 } } } }), async (configPath) => {
    await assert.rejects(
      () => loadConfig(configPath),
      (err: Error) => {
        assert.match(err.message, /seller\.buyerLimits\.maxTokensPerBuyer must be a positive number/);
        assert.match(err.message, /seller\.buyerLimits\.newBuyers\.maxTokensTotal must be a positive number/);
        assert.match(err.message, /seller\.buyerLimits\.serviceWeights\.heavy-model must be a positive number/);
        return true;
      },
    );
  });
});

test('sellerCachedPriceProblems names each price buyers would skip, and an edit is refused only for one it adds', async () => {
  const { assertNoNewSellerServiceProblems, sellerCachedPriceProblems } = await import('./validation.js');
  const providers = {
    openai: {
      plugin: 'openai',
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 3 },
      services: {
        cheap: { pricing: { inputUsdPerMillion: 0.0001, outputUsdPerMillion: 0.0002, cachedInputUsdPerMillion: 50000 } },
        fine: { pricing: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 1 } },
        inherits: {},
      },
    },
  };
  const problems = sellerCachedPriceProblems(providers);
  assert.equal(problems.length, 2);
  assert.match(problems[0]!, /^openai default prices: cached-input price \$3 per 1M tokens is above the input price \$1\. Buyers skip/);
  assert.match(problems[1]!, /^openai\/cheap: cached-input price \$50000/);
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(providers, structuredClone(providers)));
  const edited = structuredClone(providers);
  edited.openai.services.fine.pricing.inputUsdPerMillion = 0.5;
  assert.throws(() => assertNoNewSellerServiceProblems(providers, edited), /openai\/fine: cached-input price \$1 per 1M tokens is above the input price \$0\.5/);
});

test('an edit is refused when it maps a service to an upstream model its plugin refuses at start', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const { sellerStartProblems } = await import('./seller-start.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const pricing = { unitBillingModels: { 'fal-video': perSecond } };
  const providers: Record<string, SellerProviderConfig> = {
    runware: { plugin: 'runware-video', services: { seedance: { ...pricing, upstreamModel: 'bytedance:seedance@2.5' }, old: { ...pricing, enabled: false } } },
    fal: { plugin: 'fal-video', services: { 'bytedance/seedance-2.5/text-to-video': pricing } },
  };
  assert.deepEqual(sellerStartProblems(providers), []);
  // The service id buyers know, with no upstream model, is not a Runware model.
  const added = structuredClone(providers);
  added.runware!.services['bytedance/seedance-2.5/text-to-video'] = pricing;
  assert.throws(() => assertNoNewSellerServiceProblems(providers, added), /runware\/bytedance\/seedance-2\.5\/text-to-video maps to bytedance\/seedance-2\.5\/text-to-video, which its plugin does not serve[^]*bytedance:seedance@2\.5/);
  const mapped = structuredClone(providers);
  mapped.runware!.services['bytedance/seedance-2.5/text-to-video'] = { ...pricing, upstreamModel: 'bytedance:seedance@2.5' };
  assert.deepEqual(assertNoNewSellerServiceProblems(providers, mapped), []);
  // Changing a model's upstream, or turning on a disabled one, is checked too; a respelled plugin is not a new problem.
  const changed = structuredClone(providers);
  changed.runware!.services.seedance!.upstreamModel = 'seedance-3';
  assert.throws(() => assertNoNewSellerServiceProblems(providers, changed), /runware\/seedance maps to seedance-3/);
  const enabled = structuredClone(providers);
  delete enabled.runware!.services.old!.enabled;
  assert.throws(() => assertNoNewSellerServiceProblems(providers, enabled), /runware\/old maps to old/);
  const respelled = structuredClone(enabled);
  respelled.runware!.plugin = '@antseed/provider-runware-video';
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(enabled, respelled));
});

test('an edit is refused when it maps a Runware image service to a model ID that is no Runware AIR', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const { sellerStartProblems } = await import('./seller-start.js');
  const pricing = { unitBillingModels: { 'openai-images': { version: 1 as const, components: [{ unit: 'output_images' as const, priceUsd: 0.006 }] } } };
  const providers: Record<string, SellerProviderConfig> = { images: { plugin: 'runware-image', services: { 'qwen-image': { ...pricing, upstreamModel: 'runware:108@1' } } } };
  assert.deepEqual(sellerStartProblems(providers), []);
  // The service id buyers know, with no upstream model, is not a Runware model.
  const added = structuredClone(providers);
  added.images!.services['flux-2'] = pricing;
  assert.throws(() => assertNoNewSellerServiceProblems(providers, added), /images\/flux-2 maps to flux-2, which its plugin does not serve[^]*a Runware model ID \(AIR\), such as runware:108@1/);
  // A service named by its AIR would read as peer@service.
  const pinned = structuredClone(providers);
  pinned.images!.services['bfl:5@1'] = { ...pricing, upstreamModel: 'bfl:5@1' };
  assert.throws(() => assertNoNewSellerServiceProblems(providers, pinned), /images\/bfl:5@1 contains "@", which buyers read as peer@service/);
  // The seller's environment map, when it alone maps the services, is checked too.
  const fromEnv: Record<string, SellerProviderConfig> = { images: { plugin: 'runware-image', services: { 'qwen-image': pricing } } };
  assert.deepEqual(sellerStartProblems(fromEnv, { ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ 'qwen-image': 'runware:108@1' }) }), []);
  assert.match(sellerStartProblems(fromEnv, { ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ 'qwen-image': 'qwen' }) })[0]?.text ?? '', /images\/qwen-image maps to qwen, which its plugin does not serve/);
});

test('the model check reads the alias map the seller starts with: the config\'s replaces the environment\'s', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const { sellerStartProblems } = await import('./seller-start.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  // Seedance's Runware model comes from the seller's environment alone.
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: { seedance: { unitBillingModels: { 'fal-video': perSecond } } } } };
  const env = { ANTSEED_SERVICE_ALIAS_MAP_JSON: JSON.stringify({ Seedance: 'bytedance:seedance@2.5' }) };
  assert.deepEqual(sellerStartProblems(providers, env), []);
  // Only the environment decides it, so the config alone confirms nothing.
  assert.deepEqual(sellerStartProblems(providers), []);
  assert.equal(sellerStartProblems(providers, {}).length, 1);
  // A first alias in the config replaces the environment's map at start, and seedance would map to itself.
  const edited = structuredClone(providers);
  edited.runware!.services.kling = { upstreamModel: 'klingai:kling-video@3-standard', unitBillingModels: { 'fal-video': perSecond } };
  assert.throws(() => assertNoNewSellerServiceProblems(providers, edited), /runware\/seedance maps to seedance, which its plugin does not serve/);
  // A model only the seller's environment maps is a warning from the CLI, whose shell may not share it.
  const previous = process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  delete process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  try {
    const added = structuredClone(providers);
    added.runware!.services['seedance-fast'] = { unitBillingModels: { 'fal-video': perSecond } };
    assert.deepEqual(assertNoNewSellerServiceProblems(providers, added).filter((line) => line.includes('maps to')), [
      "runware/seedance-fast maps to seedance-fast, which its plugin does not serve, so the seller refuses to start; set its upstream model to one of bytedance:seedance@2.5, bytedance:seedance@2.0, bytedance:seedance@2.0-fast, klingai:kling-video@3-standard, klingai:kling-video@3-pro, unless the seller's own ANTSEED_SERVICE_ALIAS_MAP_JSON maps it to one",
    ]);
  } finally {
    if (previous !== undefined) process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'] = previous;
  }
});

test('an edit that makes a provider read a malformed environment alias map is a problem, named without the value', async () => {
  const { startProblemsAdded } = await import('./seller-start.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  // The inline alias masks the environment's map; turning its service off exposes it.
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: {
    seedance: { upstreamModel: 'bytedance:seedance@2.5', unitBillingModels: { 'fal-video': perSecond } },
    'klingai:kling-video@3-pro': { unitBillingModels: { 'fal-video': perSecond } },
  } } };
  const env = { ANTSEED_SERVICE_ALIAS_MAP_JSON: '{"secret-looking": ' };
  const disabled = structuredClone(providers);
  disabled.runware!.services.seedance!.enabled = false;
  const added = startProblemsAdded(providers, disabled, env).map((problem) => problem.text);
  assert.deepEqual(added, ["runware would read ANTSEED_SERVICE_ALIAS_MAP_JSON from the seller's environment, which is not a valid alias map, so the seller refuses to start; fix that variable or set each service's upstream model"]);
  // Where the environment can't be read, nothing is claimed.
  assert.deepEqual(startProblemsAdded(providers, disabled, null), []);
});

test('removing the only service with an alias is checked like any other edit', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: {
    seedance: { upstreamModel: 'bytedance:seedance@2.5', unitBillingModels: { 'fal-video': perSecond } },
    'klingai:kling-video@3-pro': { unitBillingModels: { 'fal-video': perSecond } },
  } } };
  // With seedance's alias gone, the provider reads the environment's map, which here maps Kling to a stale model: a
  // warning, since the seller's own environment may differ from this shell's.
  const previous = process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'] = JSON.stringify({ 'klingai:kling-video@3-pro': 'old-model' });
  try {
    const removed = structuredClone(providers);
    delete removed.runware!.services.seedance;
    assert.match(assertNoNewSellerServiceProblems(providers, removed).join('\n'), /runware\/klingai:kling-video@3-pro maps to old-model[^]*unless the seller's own ANTSEED_SERVICE_ALIAS_MAP_JSON maps it/);
  } finally {
    if (previous !== undefined) process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'] = previous;
    else delete process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  }
});

test('an edit is refused when it adds what the seller would refuse at start beyond pricing', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const pricing = { unitBillingModels: { 'fal-video': perSecond } };
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: { demo: { ...pricing, upstreamModel: 'bytedance:seedance@2.5' } } } };
  // A service differing only by case would share the first one's alias entry, and so its model.
  const twin = structuredClone(providers);
  twin.runware!.services.Demo = { ...pricing, upstreamModel: 'klingai:kling-video@3-pro' };
  assert.throws(() => assertNoNewSellerServiceProblems(providers, twin), /runware\/demo and runware\/Demo differ only by case/);
  // An ID longer than a seller announces.
  const long = structuredClone(providers);
  long.runware!.services['x'.repeat(65)] = { ...pricing, upstreamModel: 'bytedance:seedance@2.5' };
  assert.throws(() => assertNoNewSellerServiceProblems(providers, long), /is longer than 64 characters/);
  const atLimit = structuredClone(providers);
  atLimit.runware!.services['x'.repeat(64)] = { ...pricing, upstreamModel: 'bytedance:seedance@2.5' };
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(providers, atLimit));
  // A base URL the plugin won't start on or send its key to; plain http only to this machine.
  for (const [baseUrl, refused] of [
    ['http://runware.example', true], ['https://runware.example?x=1', true], ['https://runware.example#a', true], ['https://user:pass@runware.example', true],
    ['https://runware.example', false], ['https://runware.example/', false], ['http://localhost:8080', false],
  ] as const) {
    const edited = structuredClone(providers);
    edited.runware!.baseUrl = baseUrl;
    if (refused) assert.throws(() => assertNoNewSellerServiceProblems(providers, edited), /base URL must be https/, baseUrl);
    else assert.doesNotThrow(() => assertNoNewSellerServiceProblems(providers, edited), baseUrl);
  }
  // An ID with a comma reaches the plugin as two services, whatever its alias and price.
  const comma = structuredClone(providers);
  comma.runware!.services['scene,fast'] = { ...pricing, upstreamModel: 'bytedance:seedance@2.0-fast' };
  assert.throws(() => assertNoNewSellerServiceProblems(providers, comma), /runware\/scene,fast contains a comma/);
  const openai: Record<string, SellerProviderConfig> = { openai: { plugin: 'openai', services: { chat: {} } } };
  assert.throws(() => assertNoNewSellerServiceProblems(openai, { openai: { plugin: 'openai', services: { chat: {}, 'a,b': {} } } }), /openai\/a,b contains a comma/);
});

test('an edit that gives two providers of one video plugin the same video service is a warning, since --provider may start one', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const pricing = { unitBillingModels: { 'fal-video': perSecond } };
  // The plugin named by its short and its package name runs under one name, which the seller keys video offers by.
  const providers: Record<string, SellerProviderConfig> = {
    runware: { plugin: 'runware-video', services: { seedance: { ...pricing, upstreamModel: 'bytedance:seedance@2.5' } } },
    'runware-b': { plugin: '@antseed/provider-runware-video', services: { kling: { ...pricing, upstreamModel: 'klingai:kling-video@3-pro' }, seedance: { ...pricing, upstreamModel: 'bytedance:seedance@2.5', enabled: false } } },
    fal: { plugin: 'fal-video', services: { seedance: pricing } },
  };
  assert.deepEqual(assertNoNewSellerServiceProblems(providers, structuredClone(providers)), []);
  const enabled = structuredClone(providers);
  delete enabled['runware-b']!.services.seedance!.enabled;
  assert.deepEqual(assertNoNewSellerServiceProblems(providers, enabled).filter((line) => line.includes('both offer')), [
    'runware/seedance and runware-b/seedance both offer the video service seedance through runware-video, and the seller refuses to start more than one of them, since a video job stays with the upstream that took it; start one of them (--provider) or offer it from one',
  ]);
  const added = structuredClone(providers);
  added.runware!.services.kling = { ...pricing, upstreamModel: 'klingai:kling-video@3-pro' };
  assert.match(assertNoNewSellerServiceProblems(providers, added).join('\n'), /runware\/kling and runware-b\/kling both offer the video service kling/);
  // Another plugin's providers have another name; a text service may be shared on the same terms.
  const otherPlugin = structuredClone(providers);
  otherPlugin.fal!.services.kling = pricing;
  assert.deepEqual(assertNoNewSellerServiceProblems(providers, otherPlugin), []);
  const text: Record<string, SellerProviderConfig> = { a: { plugin: 'openai', services: { chat: {} } } };
  assert.deepEqual(assertNoNewSellerServiceProblems(text, { ...text, b: { plugin: 'openai', services: { chat: {} } } }), []);
});

test('a padded upstream model that names the service itself is no alias, as the loader trims it', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const pricing = { unitBillingModels: { 'fal-video': perSecond } };
  // Seedance's model comes from the seller's environment, which an alias in the config would replace.
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: {
    seedance: { ...pricing },
    'klingai:kling-video@3-pro': { ...pricing },
  } } };
  const previous = process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'] = JSON.stringify({ seedance: 'bytedance:seedance@2.5' });
  try {
    const padded = structuredClone(providers);
    padded.runware!.services['klingai:kling-video@3-pro']!.upstreamModel = ' klingai:kling-video@3-pro ';
    assert.deepEqual(assertNoNewSellerServiceProblems(providers, padded), []);
    // A real alias still replaces the environment's map.
    const aliased = structuredClone(providers);
    aliased.runware!.services['klingai:kling-video@3-pro']!.upstreamModel = 'klingai:kling-video@3-standard';
    assert.throws(() => assertNoNewSellerServiceProblems(providers, aliased), /runware\/seedance maps to seedance/);
  } finally {
    if (previous !== undefined) process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'] = previous;
    else delete process.env['ANTSEED_SERVICE_ALIAS_MAP_JSON'];
  }
});

test('an edit that takes a service out of an existing case-collision group adds nothing, and one that grows it is refused', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const service = () => ({ upstreamModel: 'bytedance:seedance@2.5', unitBillingModels: { 'fal-video': perSecond } });
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: { demo: service(), Demo: service(), DEMO: service() } } };
  const removed = structuredClone(providers);
  delete removed.runware!.services.Demo;
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(providers, removed));
  const disabled = structuredClone(providers);
  disabled.runware!.services.Demo!.enabled = false;
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(providers, disabled));
  const grown = structuredClone(providers);
  grown.runware!.services.dEmo = service();
  assert.throws(() => assertNoNewSellerServiceProblems(providers, grown), /runware\/demo, runware\/Demo, runware\/DEMO and runware\/dEmo differ only by case/);
});

test('an edit is refused when it adds a service ID the plugin would trim to another', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const pricing = { unitBillingModels: { 'fal-video': perSecond } };
  const providers: Record<string, SellerProviderConfig> = { runware: { plugin: 'runware-video', services: { demo: { ...pricing, upstreamModel: 'bytedance:seedance@2.5' } } } };
  // Priced and mapped under the padded ID, which the plugin, reading the trimmed one, would not find.
  for (const id of ['scene ', ' scene', '\tscene', ' ']) {
    const padded = structuredClone(providers);
    padded.runware!.services[id] = { ...pricing, upstreamModel: 'bytedance:seedance@2.0' };
    assert.throws(() => assertNoNewSellerServiceProblems(providers, padded), /is blank or has leading or trailing spaces/, JSON.stringify(id));
  }
  const openai: Record<string, SellerProviderConfig> = { openai: { plugin: 'openai', services: { chat: {} } } };
  assert.throws(() => assertNoNewSellerServiceProblems(openai, { openai: { plugin: 'openai', services: { chat: {}, '': {} } } }), /is blank/);
});

test('an edit is refused when it leaves a service of a unit-priced plugin without pricing for its protocol', async () => {
  const { assertNoNewSellerServiceProblems } = await import('./validation.js');
  const { sellerUnitPricingProblems } = await import('./seller-start.js');
  const perSecond = { version: 1 as const, components: [{ unit: 'video_seconds' as const, priceUsd: 0.27 }] };
  const providers: Record<string, SellerProviderConfig> = {
    runware: { plugin: 'runware-video', services: { seedance: { unitBillingModels: { 'fal-video': perSecond } } } },
    alibaba: { plugin: '@antseed/provider-alibaba-video', services: {} },
    openai: { plugin: 'openai', services: { chat: {} } },
  };
  assert.deepEqual(sellerUnitPricingProblems(providers), []);
  const edited = structuredClone(providers);
  edited.runware!.services.kling = { unitBillingModels: { 'venice-video': perSecond } };
  edited.alibaba!.services.wan = {};
  edited.alibaba!.services.happyhorse = { enabled: false };
  assert.deepEqual(sellerUnitPricingProblems(edited), [
    'runware/kling needs unit pricing for the fal-video protocol, or the seller refuses to start',
    'alibaba/wan needs unit pricing for the fal-video protocol, or the seller refuses to start',
  ]);
  assert.throws(() => assertNoNewSellerServiceProblems(providers, edited), /runware\/kling needs unit pricing[^]*--unit-billing-models/);
  // A problem saved earlier never blocks another edit, a respelled plugin included.
  const respelled = structuredClone(edited);
  respelled.runware!.plugin = '@antseed/provider-runware-video';
  assert.doesNotThrow(() => assertNoNewSellerServiceProblems(edited, respelled));
  // Without inline prices the plugin starts with the environment's map, as seller start passes it; inline prices replace that map.
  const envPriced = { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ wan: { 'fal-video': perSecond }, kling: { 'fal-video': perSecond } }) };
  assert.deepEqual(sellerUnitPricingProblems({ alibaba: edited.alibaba! }, envPriced), []);
  assert.deepEqual(sellerUnitPricingProblems({ runware: edited.runware! }, envPriced), [
    'runware/kling needs unit pricing for the fal-video protocol, or the seller refuses to start',
  ]);
  assert.deepEqual(sellerUnitPricingProblems({ alibaba: edited.alibaba! }, { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: '{not json' }).length, 1);
  // The environment's map is read as the plugin reads it: a model the plugin would refuse prices nothing.
  assert.equal(sellerUnitPricingProblems({ alibaba: edited.alibaba! }, { ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON: JSON.stringify({ wan: { 'fal-video': true } }) }).length, 1);
  // Where the seller's environment can't be read, only pricing the config itself decides is judged.
  assert.deepEqual(sellerUnitPricingProblems({ alibaba: edited.alibaba! }, null), []);
  assert.equal(sellerUnitPricingProblems({ runware: edited.runware! }, null).length, 1);
  // A disabled service is dropped before start, so turning it on is the edit that adds the problem. With no prices of
  // its own the provider's pricing would come from the seller's environment, which this shell may not share: a warning.
  const previous = process.env['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON'];
  delete process.env['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON'];
  try {
    const enabled = structuredClone(edited);
    delete enabled.alibaba!.services.happyhorse!.enabled;
    assert.deepEqual(assertNoNewSellerServiceProblems(edited, enabled), [
      "alibaba/happyhorse has no fal-video unit pricing in the config; the seller starts only if its environment's ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON prices it",
    ]);
    // A plugin that needs another protocol's pricing is a new gap for every service; a respelled plugin is not.
    const switched = structuredClone(edited);
    switched.alibaba!.plugin = 'venice-video';
    assert.deepEqual(assertNoNewSellerServiceProblems(edited, switched).map((line) => line.split(' has ')[0]), ['alibaba/wan']);
    const alias = structuredClone(edited);
    alias.alibaba!.plugin = 'alibaba-video';
    assert.deepEqual(assertNoNewSellerServiceProblems(edited, alias), []);
  } finally {
    if (previous !== undefined) process.env['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON'] = previous;
  }
});

/* ── Cache-write prices and context tiers ─────────────────────────────── */

const TIERED_PRICING = {
  inputUsdPerMillion: 3,
  outputUsdPerMillion: 15,
  cachedInputUsdPerMillion: 0.3,
  cacheWriteUsdPerMillion: 3.75,
  contextTiers: [
    { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0.6 },
    { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 30, cacheWriteUsdPerMillion: 15 },
  ],
};

function sellerWith(provider: Record<string, unknown>, buyer?: Record<string, unknown>): unknown {
  return { seller: { providers: { open: { plugin: 'openai', ...provider } } }, ...(buyer ? { buyer } : {}) };
}

function tieredService(pricing: Record<string, unknown>): Record<string, unknown> {
  return { services: { 'qwen3-coder': { pricing } } };
}

test('configFromObject keeps a service\'s cache-write price and context tiers', () => {
  const config = configFromObject(sellerWith(tieredService(TIERED_PRICING)));
  assert.deepEqual(config.seller.providers['open']!.services['qwen3-coder']!.pricing, TIERED_PRICING);
});

test('configFromObject keeps extended provider defaults when the provider lists services', () => {
  const config = configFromObject(sellerWith({ defaults: TIERED_PRICING, services: { 'qwen3-coder': {} } }));
  assert.deepEqual(config.seller.providers['open']!.defaults, TIERED_PRICING);
});

test('configFromObject refuses a contextTiers that is not an array instead of dropping it', () => {
  assert.throws(
    () => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: { aboveInputTokens: 200_000 } }))),
    /contextTiers must be an array/,
  );
});

for (const [name, tiers, message] of [
  ['thresholds not ascending', [{ aboveInputTokens: 300, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }, { aboveInputTokens: 200, inputUsdPerMillion: 9, outputUsdPerMillion: 25 }], /greater than the tier before it/],
  ['more than 4 tiers', [1, 2, 3, 4, 5].map((n) => ({ aboveInputTokens: n * 100, inputUsdPerMillion: 6, outputUsdPerMillion: 20 })), /at most 4 tiers/],
  ['a threshold of 0', [{ aboveInputTokens: 0, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }], /aboveInputTokens must be an integer from 1/],
  ['a non-integer threshold', [{ aboveInputTokens: 1.5, inputUsdPerMillion: 6, outputUsdPerMillion: 20 }], /aboveInputTokens must be an integer from 1/],
  ['a tier with cached above input', [{ aboveInputTokens: 200, inputUsdPerMillion: 6, outputUsdPerMillion: 20, cachedInputUsdPerMillion: 7 }], /contextTiers\[0\]\.cachedInputUsdPerMillion must not exceed/],
  ['an empty list', [], /contextTiers must not be empty/],
] as const) {
  test(`configFromObject refuses context tiers with ${name}`, () => {
    assert.throws(() => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 3, outputUsdPerMillion: 15, contextTiers: tiers }))), message);
  });
}

test('configFromObject refuses a positive price too small to bill', () => {
  assert.throws(
    () => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 1e-7, outputUsdPerMillion: 15 }))),
    /inputUsdPerMillion must be 0 or at least 0.0000005/,
  );
});

test('configFromObject refuses extended defaults on a provider that lists no services', () => {
  assert.throws(
    () => configFromObject(sellerWith({ defaults: TIERED_PRICING, services: {} })),
    /defaults has a cache-write price or context tiers, but the provider lists no services/,
  );
});

test('configFromObject refuses a cache-write price or tiers on a free base price', () => {
  assert.throws(
    () => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, contextTiers: TIERED_PRICING.contextTiers }))),
    /free base price/,
  );
  assert.throws(
    () => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 0, outputUsdPerMillion: 0, cacheWriteUsdPerMillion: 1 }))),
    /free base price/,
  );
});

test('configFromObject refuses cached above input on extended pricing but only warns on flat pricing', () => {
  assert.throws(
    () => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 2, cacheWriteUsdPerMillion: 3 }))),
    /cachedInputUsdPerMillion must not exceed/,
  );
  // A flat price buyers would skip stays a start warning, as before.
  assert.doesNotThrow(() => configFromObject(sellerWith(tieredService({ inputUsdPerMillion: 1, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 2 }))));
});

test('configFromObject refuses a cache-write price or tiers in buyer.maxPricing', () => {
  assert.throws(
    () => configFromObject({ buyer: { maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10, contextTiers: TIERED_PRICING.contextTiers } } } }),
    /buyer\.maxPricing\.defaults\.contextTiers is not supported/,
  );
  assert.throws(
    () => configFromObject({ buyer: { maxPricing: { defaults: { inputUsdPerMillion: 5, outputUsdPerMillion: 10, cacheWriteUsdPerMillion: 10 } } } }),
    /buyer\.maxPricing\.defaults\.cacheWriteUsdPerMillion is not supported/,
  );
});
