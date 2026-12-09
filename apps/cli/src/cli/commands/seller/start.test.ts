import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('media runtime configuration maps each seller endpoint to its credentials and unit pricing, under the plugin\'s prefix', () => {
  for (const [plugin, prefix, protocol, unit] of [
    ['venice-video', 'VENICE_VIDEO', 'venice-video', 'video_seconds'],
    ['fal-video', 'FAL_VIDEO', 'fal-video', 'video_seconds'],
    ['alibaba-video', 'ALIBABA_VIDEO', 'fal-video', 'video_seconds'],
    ['runware-video', 'RUNWARE_VIDEO', 'fal-video', 'video_seconds'],
    ['runware-image', 'RUNWARE_IMAGE', 'openai-images', 'output_images'],
  ] as const) {
    const config = createDefaultConfig();
    config.seller.providers = { media: { plugin, baseUrl: 'https://seller.example.test', apiKeyEnv: 'TEST_MEDIA_KEY', services: { model: { unitBillingModels: { [protocol]: { version: 1, components: [{ unit, priceUsd: 0.1 }] } } } } } };
    const previous = process.env['TEST_MEDIA_KEY'];
    process.env['TEST_MEDIA_KEY'] = 'seller-key';
    try {
      const env = buildSellerPluginRuntimeEnv(config.seller, 'media');
      assert.equal(env[`${prefix}_BASE_URL`], 'https://seller.example.test', plugin);
      assert.equal(env[`${prefix}_API_KEY`], 'seller-key', plugin);
      assert.equal(JSON.parse(env['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON']!).model[protocol].components[0].unit, unit, plugin);
    } finally {
      if (previous === undefined) delete process.env['TEST_MEDIA_KEY'];
      else process.env['TEST_MEDIA_KEY'] = previous;
    }
  }
});
import { DEFAULT_MIN_SETTLE_DELTA_STR } from '@antseed/node/payments';
import { createDefaultConfig } from '../../../config/defaults.js';
import { resolveEffectiveSellerConfig } from '../../../config/effective.js';
import { requireCryptoConfig, resolveBaseFallbackRpcUrls, resolveBaseRpcUrlOverride } from '../../payment-utils.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  announcedPricedServices,
  assertSellerPrerequisites,
  probeRpcUrls,
  resolveSellerPaymentsAfterRpcProbe,
  buildSellerRuntimeOverridesFromFlags,
  buildSellerPluginRuntimeEnv,
  describeBaseRpc,
  getUnsupportedFallbackUpstreamsWarning,
  getImageEditUnitBillingWarning,
  getUnsupportedUnitBillingWarning,
  isPublicRpcUrl,
  mergeSellerRuntimeEnv,
  parseOptionalNonNegativeIntegerEnv,
  parseOptionalPositiveIntegerEnv,
  resolveMinSettleDelta,
  restartSupervisor,
  selectSellerProviderNames,
  summarizeUnreachableRpc,
} from './start.js';

test('seller runtime passes extraProtocols per service without changing the default', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    inference: { plugin: 'openai', services: {
      model: { upstreamModel: 'upstream-model', extraProtocols: ['openai-responses', 'anthropic-messages'] },
      'chat-only': {},
    } },
  };
  const env = buildSellerPluginRuntimeEnv(config.seller, 'inference');
  assert.deepEqual(JSON.parse(env['ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON'] ?? '{}'), {
    model: ['openai-responses', 'anthropic-messages'],
  });
  delete config.seller.providers.inference?.services.model?.extraProtocols;
  assert.equal(buildSellerPluginRuntimeEnv(config.seller, 'inference')['ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON'], undefined);
});

test('seller start runtime overrides are runtime-only and win over env/config', () => {
  const config = createDefaultConfig();
  config.seller.reserveFloor = 11;
  config.seller.providers = {
    anthropic: {
      plugin: 'anthropic',
      defaults: { inputUsdPerMillion: 12, outputUsdPerMillion: 18 },
      services: {},
    },
  };
  const beforeResolution = JSON.parse(JSON.stringify(config));

  const env = {
    ANTSEED_SELLER_INPUT_USD_PER_MILLION: '20',
  } as NodeJS.ProcessEnv;

  const overrides = buildSellerRuntimeOverridesFromFlags({
    reserve: 33,
    inputUsdPerMillion: 44,
    outputUsdPerMillion: 55,
  });

  const effective = resolveEffectiveSellerConfig({
    config,
    env,
    sellerOverrides: overrides,
  });

  assert.equal(effective.reserveFloor, 33);
  assert.equal(effective.providers.anthropic?.defaults?.inputUsdPerMillion, 44);
  assert.equal(effective.providers.anthropic?.defaults?.outputUsdPerMillion, 55);
  assert.deepEqual(config, beforeResolution);
});

test('buildSellerPluginRuntimeEnv translates unified config into flat ANTSEED_* keys', () => {
  const config = createDefaultConfig();
  config.seller.maxConcurrentBuyers = 17;
  config.seller.providers = {
    anthropic: {
      plugin: 'anthropic',
      defaults: {
        inputUsdPerMillion: 15,
        outputUsdPerMillion: 35,
        cachedInputUsdPerMillion: 1.5,
      },
      services: {
        'claude-sonnet-4-5-20250929': {
          upstreamModel: 'claude-sonnet-4-5-20250929',
          imageEditModel: 'qwen-edit',
          categories: ['coding', 'chat'],
          pricing: {
            inputUsdPerMillion: 18,
            outputUsdPerMillion: 42,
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
        'claude-opus-4-5': {
          upstreamModel: 'anthropic/claude-opus-4-5-20251117',
          categories: ['reasoning'],
        },
      },
    },
  };

  const runtimeEnv = buildSellerPluginRuntimeEnv(config.seller, 'anthropic');

  assert.equal(runtimeEnv['ANTSEED_INPUT_USD_PER_MILLION'], '15');
  assert.equal(runtimeEnv['ANTSEED_OUTPUT_USD_PER_MILLION'], '35');
  assert.equal(runtimeEnv['ANTSEED_CACHED_INPUT_USD_PER_MILLION'], '1.5');
  assert.equal(runtimeEnv['ANTSEED_MAX_CONCURRENCY'], '17');

  // ANTSEED_ALLOWED_SERVICES is derived from the services map keys.
  const allowed = (runtimeEnv['ANTSEED_ALLOWED_SERVICES'] ?? '').split(',').sort();
  assert.deepEqual(allowed, ['claude-opus-4-5', 'claude-sonnet-4-5-20250929']);

  const services = JSON.parse(runtimeEnv['ANTSEED_SERVICE_PRICING_JSON'] ?? '{}') as Record<string, {
    inputUsdPerMillion: number;
    outputUsdPerMillion: number;
  }>;
  assert.equal(services['claude-sonnet-4-5-20250929']?.inputUsdPerMillion, 18);
  assert.equal(services['claude-sonnet-4-5-20250929']?.outputUsdPerMillion, 42);
  assert.equal(services['claude-opus-4-5'], undefined);

  // Categories are intentionally NOT emitted as an env var — plugins don't
  // read them from env. The CLI writes them directly onto
  // `provider.serviceCategories` inside the seed action.
  assert.equal(runtimeEnv['ANTSEED_SERVICE_CATEGORIES_JSON'], undefined);

  const aliases = JSON.parse(runtimeEnv['ANTSEED_SERVICE_ALIAS_MAP_JSON'] ?? '{}') as Record<string, string>;
  assert.equal(aliases['claude-opus-4-5'], 'anthropic/claude-opus-4-5-20251117');
  // When upstream == serviceId, no alias entry is emitted.
  assert.equal(aliases['claude-sonnet-4-5-20250929'], undefined);

  const editModels = JSON.parse(runtimeEnv['ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON'] ?? '{}') as Record<string, string>;
  assert.equal(editModels['claude-sonnet-4-5-20250929'], 'qwen-edit');

  const capabilities = JSON.parse(runtimeEnv['ANTSEED_SERVICE_CAPABILITIES_JSON'] ?? '{}') as Record<string, unknown>;
  assert.deepEqual(capabilities['claude-sonnet-4-5-20250929'], {
    contextWindow: 200000,
    inputs: ['text', 'image'],
    toolUse: true,
  });

  const unitBillingModels = JSON.parse(runtimeEnv['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON'] ?? '{}') as Record<string, unknown>;
  assert.deepEqual(unitBillingModels['claude-sonnet-4-5-20250929'], {
    'openai-images': {
      version: 1,
      components: [{ unit: 'output_images', priceUsd: 0.04 }],
    },
  });
});

test('buildSellerPluginRuntimeEnv returns bare env when no provider is configured', () => {
  const config = createDefaultConfig();
  config.seller.maxConcurrentBuyers = 7;
  const runtimeEnv = buildSellerPluginRuntimeEnv(config.seller, 'openai');
  assert.equal(runtimeEnv['ANTSEED_INPUT_USD_PER_MILLION'], undefined);
  assert.equal(runtimeEnv['ANTSEED_OUTPUT_USD_PER_MILLION'], undefined);
  assert.equal(runtimeEnv['ANTSEED_ALLOWED_SERVICES'], undefined);
  assert.equal(runtimeEnv['ANTSEED_MAX_CONCURRENCY'], '7');
});

test('getUnsupportedUnitBillingWarning identifies plugins that ignore configured models', () => {
  const provider = {
    plugin: 'anthropic',
    services: {
      'claude-sonnet': {
        unitBillingModels: {
          'openai-images': {
            version: 1 as const,
            components: [{ unit: 'output_images' as const, priceUsd: 0.04 }],
          },
        },
      },
    },
  };

  assert.match(
    getUnsupportedUnitBillingWarning('anthropic', provider, []) ?? '',
    /Provider "anthropic".*ignores unitBillingModels.*claude-sonnet/,
  );
  assert.equal(
    getUnsupportedUnitBillingWarning('openai', provider, [{
      key: 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON',
      label: 'Unit billing',
      type: 'string',
    }]),
    undefined,
  );
});

test('getImageEditUnitBillingWarning identifies edit services without image pricing', () => {
  const provider = {
    plugin: 'openai',
    services: {
      unpriced: { imageEditModel: 'qwen-edit' },
      priced: {
        imageEditModel: 'flux-2-max-edit',
        unitBillingModels: {
          'openai-images': {
            version: 1 as const,
            components: [
              {
                unit: 'output_images' as const,
                priceUsd: 0.04,
              },
            ],
          },
        },
      },
      free: {
        imageEditModel: 'qwen-edit',
        unitBillingModels: {
          'openai-images': { version: 1 as const, components: [] },
        },
      },
    },
  };

  assert.match(
    getImageEditUnitBillingWarning('venice', provider) ?? '',
    /Provider "venice".*unpriced.*shared output_images price/,
  );
  assert.equal(
    getImageEditUnitBillingWarning('venice', {
      ...provider,
      services: {
        priced: provider.services.priced,
        free: provider.services.free,
      },
    }),
    undefined,
  );
});

test('buildSellerPluginRuntimeEnv sets OPENAI_BASE_URL from provider baseUrl', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    openai: {
      plugin: 'openai',
      baseUrl: 'https://api.together.ai',
      services: {
        'qwen3.5-9b': {},
      },
    },
  };
  const runtimeEnv = buildSellerPluginRuntimeEnv(config.seller, 'openai');
  assert.equal(runtimeEnv['OPENAI_BASE_URL'], 'https://api.together.ai');
});

test('buildSellerPluginRuntimeEnv sets LOCAL_LLM_BASE_URL for local LLM providers', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    local: {
      plugin: 'local-llm',
      baseUrl: 'http://192.168.1.100:11434',
      services: {
        'qwen3.5-9b': {},
      },
    },
  };
  const runtimeEnv = buildSellerPluginRuntimeEnv(config.seller, 'local');
  assert.equal(runtimeEnv['LOCAL_LLM_BASE_URL'], 'http://192.168.1.100:11434');
  assert.equal(runtimeEnv['OPENAI_BASE_URL'], undefined);
});

test('buildSellerPluginRuntimeEnv maps base URL and API key to TYPESAFE_* for the typesafe plugin', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    decisions: {
      plugin: 'typesafe',
      baseUrl: 'https://api.example.test',
      apiKeyEnv: 'TEST_DECISIONS_KEY',
      services: {
        'jev-latest': {},
      },
    },
  };
  process.env['TEST_DECISIONS_KEY'] = 'ts-key';
  try {
    const runtimeEnv = buildSellerPluginRuntimeEnv(config.seller, 'decisions');
    assert.equal(runtimeEnv['TYPESAFE_BASE_URL'], 'https://api.example.test');
    assert.equal(runtimeEnv['TYPESAFE_API_KEY'], 'ts-key');
    assert.equal(runtimeEnv['OPENAI_BASE_URL'], undefined);
    assert.equal(runtimeEnv['OPENAI_API_KEY'], undefined);
  } finally {
    delete process.env['TEST_DECISIONS_KEY'];
  }
});

test('buildSellerPluginRuntimeEnv maps apiKeyEnv to ANTHROPIC_API_KEY and baseUrl to OPENAI_RESPONSES_BASE_URL', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    claude: {
      plugin: 'anthropic',
      apiKeyEnv: 'TEST_CLAUDE_KEY',
      services: {
        'claude-sonnet-4-5': {},
      },
    },
    codex: {
      plugin: 'openai-responses',
      baseUrl: 'https://codex.example.test',
      services: {
        'gpt-5.4': {},
      },
    },
  };
  process.env['TEST_CLAUDE_KEY'] = 'sk-ant-test';
  try {
    const anthropicEnv = buildSellerPluginRuntimeEnv(config.seller, 'claude');
    assert.equal(anthropicEnv['ANTHROPIC_API_KEY'], 'sk-ant-test');
    assert.equal(anthropicEnv['OPENAI_API_KEY'], undefined);

    const responsesEnv = buildSellerPluginRuntimeEnv(config.seller, 'codex');
    assert.equal(responsesEnv['OPENAI_RESPONSES_BASE_URL'], 'https://codex.example.test');
    assert.equal(responsesEnv['OPENAI_BASE_URL'], undefined);
  } finally {
    delete process.env['TEST_CLAUDE_KEY'];
  }
});

test('assertSellerPrerequisites fails when no services are configured', async () => {
  const config = createDefaultConfig();
  const seller = config.seller;
  await assert.rejects(
    async () =>
      assertSellerPrerequisites({
        dataDir: '/tmp/no-identity-here',
        config,
        effectiveSeller: seller,
        providerNames: ['anthropic'],
        paymentsEnabled: false,
        runtimePricingOverride: false,
        skipChainChecks: true,
      }),
    /seller prerequisites not met/,
  );
});

test('assertSellerPrerequisites fails when pricing override has no providers to apply to', async () => {
  const config = createDefaultConfig();
  const seller = config.seller;
  await assert.rejects(
    async () =>
      assertSellerPrerequisites({
        dataDir: '/tmp/no-identity-here',
        config,
        effectiveSeller: seller,
        providerNames: ['anthropic'],
        paymentsEnabled: false,
        runtimePricingOverride: true,
        skipChainChecks: true,
      }),
    /seller prerequisites not met/,
  );
});

test('assertSellerPrerequisites passes when services are configured and chain checks are skipped', async () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    anthropic: {
      plugin: 'anthropic',
      defaults: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
      services: {
        'claude-sonnet-4-5-20250929': {
          pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
        },
      },
    },
  };
  await assertSellerPrerequisites({
    dataDir: '/tmp/no-identity-here',
    config,
    effectiveSeller: config.seller,
    providerNames: ['anthropic'],
    paymentsEnabled: false,
    runtimePricingOverride: false,
    skipChainChecks: true,
  });
});

test('assertSellerPrerequisites fails when any selected provider has no services', async () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    anthropic: {
      plugin: 'anthropic',
      services: {
        'claude-sonnet-4-5-20250929': {},
      },
    },
    together: {
      plugin: 'openai',
      services: {},
    },
  };

  await assert.rejects(
    async () =>
      assertSellerPrerequisites({
        dataDir: '/tmp/no-identity-here',
        config,
        effectiveSeller: config.seller,
        providerNames: ['anthropic', 'together'],
        paymentsEnabled: false,
        runtimePricingOverride: false,
        skipChainChecks: true,
      }),
    /seller prerequisites not met/,
  );
});

test('seller start merge keeps explicit pricing when runtime env also contains pricing and force override is off', () => {
  const merged = mergeSellerRuntimeEnv(
    {
      ANTSEED_INPUT_USD_PER_MILLION: '0.05',
      ANTSEED_OUTPUT_USD_PER_MILLION: '0.1',
    },
    {
      ANTSEED_INPUT_USD_PER_MILLION: '3',
      ANTSEED_OUTPUT_USD_PER_MILLION: '15',
      ANTSEED_MAX_CONCURRENCY: '10',
    },
  );

  assert.equal(merged['ANTSEED_INPUT_USD_PER_MILLION'], '0.05');
  assert.equal(merged['ANTSEED_OUTPUT_USD_PER_MILLION'], '0.1');
  assert.equal(merged['ANTSEED_MAX_CONCURRENCY'], '10');
});

test('parseOptionalPositiveIntegerEnv accepts positive integer env values', () => {
  assert.equal(parseOptionalPositiveIntegerEnv('134217728'), 134217728);
  assert.equal(parseOptionalPositiveIntegerEnv(' 134217728 '), 134217728);
  assert.equal(parseOptionalPositiveIntegerEnv('0'), undefined);
  assert.equal(parseOptionalPositiveIntegerEnv('123abc'), undefined);
  assert.equal(parseOptionalPositiveIntegerEnv('not-a-number'), undefined);
});

test('parseOptionalNonNegativeIntegerEnv accepts 0 and positive integer env values', () => {
  assert.equal(parseOptionalNonNegativeIntegerEnv('0'), 0);
  assert.equal(parseOptionalNonNegativeIntegerEnv(' 1800000 '), 1800000);
  assert.equal(parseOptionalNonNegativeIntegerEnv(undefined), undefined);
  assert.equal(parseOptionalNonNegativeIntegerEnv('-1'), undefined);
  assert.equal(parseOptionalNonNegativeIntegerEnv('30m'), undefined);
});

test('resolveMinSettleDelta parses --min-settle-delta exactly and rejects amounts it cannot represent', () => {
  assert.equal(resolveMinSettleDelta('0.002', undefined), '2000');
  assert.equal(resolveMinSettleDelta(' 1.5 ', '9'), '1500000');
  assert.equal(resolveMinSettleDelta('.5', undefined), '500000');
  // Without the flag the config's base-unit string applies, then the node default.
  assert.equal(resolveMinSettleDelta(undefined, '7000'), '7000');
  assert.equal(resolveMinSettleDelta(undefined, undefined), DEFAULT_MIN_SETTLE_DELTA_STR);
  // Excess precision is rejected rather than rounded, even below one base unit (rounded to 0, it
  // would settle every delta); trailing text, a decimal comma and exponent notation were read as
  // the number before them; a value that is not an amount fell back to the default without a word.
  for (const amount of ['0.0000004', '0.0025005', '5abc', '0,5', '1e3', 'abc']) {
    assert.throws(
      () => resolveMinSettleDelta(amount, undefined),
      /at most 6 decimals/,
      `should reject ${JSON.stringify(amount)}`,
    );
  }
  assert.throws(() => resolveMinSettleDelta('0', undefined), /^Error: Amount must be a positive number\.$/);
});

test('isPublicRpcUrl detects built-in public Base RPC endpoints', () => {
  assert.equal(isPublicRpcUrl('https://base.publicnode.com'), true);
  assert.equal(isPublicRpcUrl('https://base.drpc.org'), true);
  assert.equal(isPublicRpcUrl('https://base.llamarpc.com'), true);
  assert.equal(isPublicRpcUrl('https://mainnet.base.org'), true);
  assert.equal(isPublicRpcUrl('https://sepolia.base.org'), true);
});

test('isPublicRpcUrl matches host only and ignores invalid or dedicated RPC URLs', () => {
  assert.equal(isPublicRpcUrl('https://BASE.PUBLICNODE.COM/path'), true);
  assert.equal(isPublicRpcUrl('https://base.publicnode.com:443'), true);
  assert.equal(isPublicRpcUrl('https://rpc.example.com/base.publicnode.com'), false);
  assert.equal(isPublicRpcUrl('https://dedicated-base-rpc.example'), false);
  assert.equal(isPublicRpcUrl('not a url'), false);
});

test('seller start never prints the secret parts of the Base RPC URL', () => {
  const cases: Array<{ url: string; secrets: string[]; shown: string }> = [
    // A one-character key in the path.
    { url: 'https://lb.drpc.live/Z', secrets: ['Z'], shown: 'https://lb.drpc.live/…' },
    // A /v1/{chain}/{key} gateway path.
    { url: 'https://rpc.example.test/v1/base/path-secret-key', secrets: ['path-secret-key', '/v1/base'], shown: 'https://rpc.example.test/…' },
    // A key only in the query string.
    { url: 'https://base-rpc.example.test/?apikey=query-secret-key', secrets: ['query-secret-key', 'apikey'], shown: 'https://base-rpc.example.test/…' },
    // Credentials in the userinfo.
    { url: 'https://rpc-user-secret:rpc-pass-secret@base.example.test/', secrets: ['rpc-user-secret', 'rpc-pass-secret'], shown: 'https://base.example.test/…' },
    // Malformed input and a URL that is not http(s) show a fixed placeholder.
    { url: 'lb.drpc.live/malformed-secret', secrets: ['malformed-secret', 'drpc'], shown: '<invalid RPC URL>' },
    { url: 'not a url malformed-secret', secrets: ['malformed-secret'], shown: '<invalid RPC URL>' },
    { url: 'wss://host-secret.example.test/ws-secret', secrets: ['host-secret', 'ws-secret'], shown: '<invalid RPC URL>' },
  ];
  for (const { url, secrets, shown } of cases) {
    const output = describeBaseRpc(url, 'config/default').map((line) => stripVTControlCharacters(line)).join('\n');
    for (const secret of secrets) assert.ok(!output.includes(secret), `${JSON.stringify(secret)} leaked in: ${output}`);
    assert.equal(output, `  Base RPC URL: ${shown} (config/default)`);
  }
});

test('seller start still warns about a public Base RPC after masking', () => {
  const lines = describeBaseRpc('https://mainnet.base.org', 'runtime override').map((line) => stripVTControlCharacters(line));
  assert.equal(lines[0], '  Base RPC URL: https://mainnet.base.org (runtime override)');
  assert.match(lines[1] ?? '', /^ {2}Warning: using a public Base RPC\./);
  assert.equal(lines.length, 2);
});

test('resolveBaseRpcUrlOverride uses flag before ANTSEED_BASE_RPC_URL', () => {
  const env = {
    ANTSEED_BASE_RPC_URL: 'https://env-rpc.example',
  } as NodeJS.ProcessEnv;

  assert.equal(
    resolveBaseRpcUrlOverride({ flagValue: 'https://flag-rpc.example', env }),
    'https://flag-rpc.example',
  );
  assert.equal(
    resolveBaseRpcUrlOverride({ env }),
    'https://env-rpc.example',
  );
});

test('requireCryptoConfig applies ANTSEED_BASE_RPC_URL over config rpcUrl', () => {
  const config = createDefaultConfig();
  config.payments.crypto = {
    chainId: 'base-mainnet',
    rpcUrl: 'https://configured-rpc.example',
    depositsContractAddress: '0x0000000000000000000000000000000000000001',
    channelsContractAddress: '0x0000000000000000000000000000000000000002',
    usdcContractAddress: '0x0000000000000000000000000000000000000003',
  };

  const crypto = requireCryptoConfig(config, {
    env: { ANTSEED_BASE_RPC_URL: 'https://env-rpc.example' } as NodeJS.ProcessEnv,
  });

  assert.equal(crypto.rpcUrl, 'https://env-rpc.example');
});

test('seller start prepends unique runtime RPC fallbacks', () => {
  const primary = 'https://primary.example';
  const shared = 'https://shared.example';
  const configured = 'https://configured.example';
  const secret = 'https://fallback.example/v2/example-key';
  const chain = { rpcUrl: primary, fallbackRpcUrls: [shared, configured] };

  const fallbacks = resolveBaseFallbackRpcUrls(chain, {
    ANTSEED_BASE_FALLBACK_RPC_URLS: ` ${secret}, ${shared}, ${secret}, , ${primary} `,
  });

  assert.deepEqual(fallbacks, [secret, shared, configured]);
  assert.deepEqual(chain.fallbackRpcUrls, [shared, configured]);
});

test('seller start rejects invalid runtime RPC fallbacks without echoing them', () => {
  const chain = { rpcUrl: 'https://primary.example' };
  assert.throws(() => resolveBaseFallbackRpcUrls(chain, {
    ANTSEED_BASE_FALLBACK_RPC_URLS: 'invalid-example-key',
  }), { message: 'ANTSEED_BASE_FALLBACK_RPC_URLS must be a valid http(s) URL' });
});

test('seller start allows HTTP runtime RPC fallbacks only on loopback', () => {
  const chain = { rpcUrl: 'https://primary.example' };
  assert.throws(() => resolveBaseFallbackRpcUrls(chain, {
    ANTSEED_BASE_FALLBACK_RPC_URLS: 'http://fallback.example/v2/example-key',
  }), { message: 'ANTSEED_BASE_FALLBACK_RPC_URLS must use HTTPS except on loopback' });

  const loopback = ['http://localhost:8545', 'http://127.0.0.2:8545', 'http://[::1]:8545'];
  assert.deepEqual(resolveBaseFallbackRpcUrls(chain, {
    ANTSEED_BASE_FALLBACK_RPC_URLS: loopback.join(','),
  }), loopback);
});

test('selectSellerProviderNames defaults to all configured providers', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    anthropic: { plugin: 'anthropic', services: {} },
    together: { plugin: 'openai', services: {} },
  };

  const selection = selectSellerProviderNames(config.seller);

  assert.deepEqual(selection.selected, ['anthropic', 'together']);
  assert.deepEqual(selection.unknown, []);
  assert.equal(selection.chosen, false);
  assert.equal(selectSellerProviderNames(config.seller, '  ').chosen, false);
});

test('selectSellerProviderNames parses comma-separated provider filters and reports unknown names', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    anthropic: { plugin: 'anthropic', services: {} },
    together: { plugin: 'openai', services: {} },
  };

  const selection = selectSellerProviderNames(config.seller, 'together, missing');

  assert.deepEqual(selection.selected, ['together', 'missing']);
  assert.deepEqual(selection.unknown, ['missing']);
  assert.equal(selection.chosen, true);
});

test('buildSellerPluginRuntimeEnv resolves fallback upstream keys and model names', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    kimi: {
      plugin: 'openai',
      baseUrl: 'https://api.moonshot.example',
      services: { 'kimi-k3.1-pro': { upstreamModel: 'kimi-k3.1-pro' } },
      fallbackUpstreams: [
        {
          baseUrl: 'https://openrouter.example/api',
          apiKeyEnv: 'TEST_FALLBACK_KEY',
          services: { 'kimi-k3.1-pro': { upstreamModel: 'moonshotai/kimi-k3.1-pro' } },
        },
        { baseUrl: 'https://mirror.moonshot.example', pathRewrite: { '/v1/chat/completions': '/v2/chat/completions' } },
      ],
    },
  };
  const previous = process.env['TEST_FALLBACK_KEY'];
  process.env['TEST_FALLBACK_KEY'] = 'fallback-key';
  try {
    const env = buildSellerPluginRuntimeEnv(config.seller, 'kimi');
    assert.deepEqual(JSON.parse(env['ANTSEED_FALLBACK_UPSTREAMS_JSON']!), [
      {
        baseUrl: 'https://openrouter.example/api',
        apiKey: 'fallback-key',
        services: ['kimi-k3.1-pro'],
        serviceAliasMap: { 'kimi-k3.1-pro': 'moonshotai/kimi-k3.1-pro' },
      },
      { baseUrl: 'https://mirror.moonshot.example', pathRewrite: { '/v1/chat/completions': '/v2/chat/completions' } },
    ]);

    delete process.env['TEST_FALLBACK_KEY'];
    assert.throws(
      () => buildSellerPluginRuntimeEnv(config.seller, 'kimi'),
      /fallbackUpstreams\[0\] of provider "kimi" reads its API key from TEST_FALLBACK_KEY, which is not set/,
    );
  } finally {
    if (previous === undefined) delete process.env['TEST_FALLBACK_KEY'];
    else process.env['TEST_FALLBACK_KEY'] = previous;
  }
});

test('buildSellerPluginRuntimeEnv keeps a fallback model name equal to the service id', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    kimi: {
      plugin: 'openai',
      services: { 'kimi-k3.1-pro': { upstreamModel: 'moonshotai/kimi-k3.1-pro' } },
      fallbackUpstreams: [
        { baseUrl: 'https://api.moonshot.example', services: { 'kimi-k3.1-pro': { upstreamModel: 'kimi-k3.1-pro' } } },
      ],
    },
  };
  const env = buildSellerPluginRuntimeEnv(config.seller, 'kimi');
  assert.deepEqual(JSON.parse(env['ANTSEED_FALLBACK_UPSTREAMS_JSON']!), [
    {
      baseUrl: 'https://api.moonshot.example',
      services: ['kimi-k3.1-pro'],
      serviceAliasMap: { 'kimi-k3.1-pro': 'kimi-k3.1-pro' },
    },
  ]);
});

test('getUnsupportedFallbackUpstreamsWarning flags plugins without fallback support', () => {
  const providerConfig = {
    plugin: 'anthropic',
    services: {},
    fallbackUpstreams: [{ baseUrl: 'https://backup.example' }],
  };
  assert.match(
    getUnsupportedFallbackUpstreamsWarning('claude', providerConfig, [])!,
    /Provider "claude" \(anthropic\) ignores fallbackUpstreams/,
  );
  assert.equal(
    getUnsupportedFallbackUpstreamsWarning('kimi', providerConfig, [{ key: 'ANTSEED_FALLBACK_UPSTREAMS_JSON', label: '', type: 'string', required: false }]),
    undefined,
  );
  assert.equal(getUnsupportedFallbackUpstreamsWarning('kimi', { plugin: 'openai', services: {} }, []), undefined);
});

test('a restart from the dashboard is offered only when a supervisor will start the seller again', () => {
  assert.equal(restartSupervisor({ ANTSEED_SUPERVISED: '1' }, 4321), 'its supervisor')
  assert.equal(restartSupervisor({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, 1), 'Kubernetes')
  // A shell inside the pod (kubectl exec) is not the container's main process, so nothing would restart it.
  assert.equal(restartSupervisor({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }, 4321), null)
  // A terminal that inherited systemd's INVOCATION_ID is not supervised.
  assert.equal(restartSupervisor({ INVOCATION_ID: 'abc' }, 4321), null)
  assert.equal(restartSupervisor({ ANTSEED_SUPERVISED: '0', KUBERNETES_SERVICE_HOST: '10.0.0.1' }, 1), null)
})

/** A JSON-RPC endpoint that answers eth_chainId after `delaysMs[n]` on its n-th request (the last delay repeats). */
async function slowRpc(delaysMs: number[]): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let count = 0;
  const server: Server = createServer((req, res) => {
    const delay = delaysMs[Math.min(count, delaysMs.length - 1)]!;
    count += 1;
    req.resume();
    const timer = setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x2105' }));
    }, delay);
    res.on('close', () => clearTimeout(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => count,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

const fastProbe = { timeoutMs: 100, attempts: 3, retryDelayMs: 10 };

test('probeRpcUrls retries an RPC that is slow at first, instead of giving up after one timeout', async () => {
  const rpc = await slowRpc([300, 300, 0]);
  try {
    assert.equal(await probeRpcUrls([rpc.url], fastProbe), true);
    assert.equal(rpc.requests(), 3);
  } finally {
    await rpc.close();
  }
});

test('probeRpcUrls accepts an answer from a fallback RPC when the primary is too slow', async () => {
  const slow = await slowRpc([5_000]);
  const fallback = await slowRpc([0]);
  try {
    assert.equal(await probeRpcUrls([slow.url, fallback.url], fastProbe), true);
  } finally {
    await slow.close();
    await fallback.close();
  }
});

test('probeRpcUrls reports unreachable after every attempt times out', async () => {
  const rpc = await slowRpc([5_000]);
  try {
    const started = Date.now();
    assert.equal(await probeRpcUrls([rpc.url], fastProbe), false);
    assert.equal(rpc.requests(), 3);
    assert.ok(Date.now() - started < 2_000);
  } finally {
    await rpc.close();
  }
});

test('an unreachable RPC keeps payments on for a priced seller and turns them off only for a free one', async () => {
  const down = async () => false;
  const base = { paymentsEnabled: true, settlementEnv: null, rpcUrls: ['http://10.255.255.1:8545'], probe: down };
  assert.deepEqual(
    await resolveSellerPaymentsAfterRpcProbe({ ...base, pricedServiceIds: ['kimi-k2.6'] }),
    { paymentsEnabled: true, rpcReachable: false },
  );
  assert.deepEqual(
    await resolveSellerPaymentsAfterRpcProbe({ ...base, pricedServiceIds: [] }),
    { paymentsEnabled: false, rpcReachable: false },
  );
  // ANTSEED_ENABLE_SETTLEMENT decides on its own, without probing.
  let probed = false;
  const probe = async () => { probed = true; return false; };
  assert.deepEqual(
    await resolveSellerPaymentsAfterRpcProbe({ ...base, probe, settlementEnv: true, pricedServiceIds: ['kimi-k2.6'] }),
    { paymentsEnabled: true, rpcReachable: null },
  );
  assert.deepEqual(
    await resolveSellerPaymentsAfterRpcProbe({ ...base, probe, paymentsEnabled: false, settlementEnv: false, pricedServiceIds: ['kimi-k2.6'] }),
    { paymentsEnabled: false, rpcReachable: null },
  );
  assert.equal(probed, false);
  assert.deepEqual(
    await resolveSellerPaymentsAfterRpcProbe({ ...base, probe: async () => true, pricedServiceIds: [] }),
    { paymentsEnabled: true, rpcReachable: true },
  );
});

test('announcedPricedServices counts a price the plugin applies on its own', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    inference: { plugin: 'openai', services: { 'kimi-k2.6': { pricing: { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 } }, free: {} } },
    other: { plugin: 'openai', services: { 'plugin-default': {} } },
  };
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  assert.deepEqual(
    announcedPricedServices(config.seller, ['inference', 'other'], [
      { services: ['kimi-k2.6', 'free'], pricing: { defaults: zero, services: { 'kimi-k2.6': { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 }, free: zero } } },
      { services: ['plugin-default'], pricing: { defaults: { inputUsdPerMillion: 10, outputUsdPerMillion: 10 } } },
    ]).sort(),
    ['kimi-k2.6', 'plugin-default'],
  );
  assert.deepEqual(announcedPricedServices(config.seller, ['inference'], [{ services: ['free'], pricing: { defaults: zero } }]), ['kimi-k2.6']);
});

test('assertSellerPrerequisites refuses a priced seller whose RPC did not answer, unless chain checks are skipped', async () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    inference: { plugin: 'openai', services: { 'kimi-k2.6': { pricing: { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 } } } },
  };
  const input = {
    dataDir: '/tmp/no-identity-here',
    config,
    effectiveSeller: config.seller,
    providerNames: ['inference'],
    paymentsEnabled: true,
    runtimePricingOverride: false,
    skipChainChecks: false,
    unreachableRpc: { ...summarizeUnreachableRpc(['http://10.255.255.1:8545']), pricedServiceIds: ['kimi-k2.6'] },
  };
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    await assert.rejects(assertSellerPrerequisites(input), /seller prerequisites not met/);
  } finally {
    console.error = originalError;
  }
  const output = errors.join('\n');
  assert.match(output, /Base RPC unreachable/);
  assert.match(output, /http:\/\/10\.255\.255\.1:8545/);
  assert.match(output, /kimi-k2\.6/);
  assert.match(output, /ANTSEED_ENABLE_SETTLEMENT=false/);
  await assertSellerPrerequisites({ ...input, skipChainChecks: true });
});

async function capturePrerequisiteErrors(input: Parameters<typeof assertSellerPrerequisites>[0]): Promise<string> {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    await assert.rejects(assertSellerPrerequisites(input), /seller prerequisites not met/);
  } finally {
    console.error = originalError;
  }
  return stripVTControlCharacters(errors.join('\n'));
}

test('the unreachable-RPC prerequisite failure never prints the secret parts of the RPC URLs', async () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    inference: { plugin: 'openai', services: { 'kimi-k2.6': { pricing: { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 } } } },
  };
  const output = await capturePrerequisiteErrors({
    dataDir: '/tmp/no-identity-here',
    config,
    effectiveSeller: config.seller,
    providerNames: ['inference'],
    paymentsEnabled: true,
    runtimePricingOverride: false,
    skipChainChecks: false,
    unreachableRpc: {
      ...summarizeUnreachableRpc(['https://lb.drpc.live/primary-secret-key', 'https://rpc-user-secret:rpc-pass-secret@fallback.example.test/?apikey=fallback-secret-key']),
      pricedServiceIds: ['kimi-k2.6'],
    },
  });
  assert.match(output, /No answer from https:\/\/lb\.drpc\.live\/… and 1 fallback after/);
  for (const secret of ['primary-secret-key', 'rpc-user-secret', 'rpc-pass-secret', 'apikey', 'fallback-secret-key']) {
    assert.ok(!output.includes(secret), `${JSON.stringify(secret)} leaked in: ${output}`);
  }
});

test('seller startup omits fallback origins when all RPC probes fail', async (t) => {
  const config = createDefaultConfig();
  const pricedServiceIds = ['priced-model'];
  const rpcUrls = [
    'https://primary.example.test/v2/primary-key',
    'https://private-fallback-a.example.test/v2/example-key',
    'https://private-fallback-b.example.test/v2/example-key',
  ];
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const decision = await resolveSellerPaymentsAfterRpcProbe({
    paymentsEnabled: true, settlementEnv: null, rpcUrls, pricedServiceIds,
    probe: (urls) => probeRpcUrls(urls, { attempts: 1 }),
  });
  assert.deepEqual(decision, { paymentsEnabled: true, rpcReachable: false });
  assert.equal(fetch.mock.callCount(), rpcUrls.length);

  const output = await capturePrerequisiteErrors({
    dataDir: '/tmp/no-identity-here', config, effectiveSeller: config.seller, providerNames: [],
    paymentsEnabled: decision.paymentsEnabled, runtimePricingOverride: false, skipChainChecks: false,
    unreachableRpc: { ...summarizeUnreachableRpc(rpcUrls), pricedServiceIds },
  });
  assert.equal(output.includes('private-fallback-'), false);
  assert.match(output, /No answer from https:\/\/primary\.example\.test\/… and 2 fallbacks after/);
});

test('the on-chain readiness failure never prints the secret parts of the RPC URLs in the chain error', async (t) => {
  // An RPC that refuses every call, as one does when its key has expired.
  const server = createServer((_req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dataDir = await mkdtemp(join(tmpdir(), 'antseed-seller-prereq-'));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = createDefaultConfig();
  // One RPC, no fallbacks: ethers puts its URL (`info.requestUrl`) in the error message.
  config.payments.crypto = { ...config.payments.crypto!, chainId: 'base-local' };
  config.seller.providers = {
    inference: { plugin: 'openai', services: { 'kimi-k2.6': { pricing: { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2.5 } } } },
  };
  const output = await capturePrerequisiteErrors({
    dataDir,
    config,
    effectiveSeller: config.seller,
    providerNames: ['inference'],
    paymentsEnabled: true,
    runtimePricingOverride: false,
    skipChainChecks: false,
    rpcOverrides: { rpcUrl: `${origin}/v2/primary-secret-key?apikey=query-secret-key` },
  });
  assert.match(output, /On-chain readiness check failed[\s\S]*401 Unauthorized/);
  for (const secret of ['primary-secret-key', 'apikey', 'query-secret-key']) {
    assert.ok(!output.includes(secret), `${JSON.stringify(secret)} leaked in: ${output}`);
  }
});

test('a plugin unit price with zero token defaults and no config pricing keeps payments on and fails the prerequisites when the RPC is down', async () => {
  const config = createDefaultConfig();
  // provider-irp-router: zero token defaults, IRP_ROUTER_PRICE_USD as a completed_requests price, no pricing in config.
  config.seller.providers = { router: { plugin: 'irp-router', services: { 'irp-router': {} } } };
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  const pricedServiceIds = announcedPricedServices(config.seller, ['router'], [{
    services: ['irp-router'],
    pricing: { defaults: zero },
    serviceUnitBillingModels: { 'irp-router': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0.001 }] } } },
  }]);
  assert.deepEqual(pricedServiceIds, ['irp-router']);
  // The same plugin at $0 is free.
  assert.deepEqual(announcedPricedServices(config.seller, ['router'], [{
    services: ['irp-router'],
    pricing: { defaults: zero },
    serviceUnitBillingModels: { 'irp-router': { 'irp-suggest': { version: 1, components: [{ unit: 'completed_requests', priceUsd: 0 }] } } },
  }]), []);

  const rpcUrls = ['http://10.255.255.1:8545'];
  const decision = await resolveSellerPaymentsAfterRpcProbe({
    paymentsEnabled: true, settlementEnv: null, rpcUrls, pricedServiceIds, probe: async () => false,
  });
  assert.deepEqual(decision, { paymentsEnabled: true, rpcReachable: false });
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    await assert.rejects(assertSellerPrerequisites({
      dataDir: '/tmp/no-identity-here',
      config,
      effectiveSeller: config.seller,
      providerNames: ['router'],
      paymentsEnabled: decision.paymentsEnabled,
      runtimePricingOverride: false,
      skipChainChecks: false,
      unreachableRpc: { ...summarizeUnreachableRpc(rpcUrls), pricedServiceIds },
    }), /seller prerequisites not met/);
  } finally {
    console.error = originalError;
  }
  assert.match(errors.join('\n'), /Base RPC unreachable[\s\S]*irp-router/);
});

test('announcedPricedServices counts unit prices set in the seller config (image, video, speech)', () => {
  const config = createDefaultConfig();
  config.seller.providers = {
    media: {
      plugin: 'openai',
      services: {
        'qwen-image': { unitBillingModels: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0.02 }] } } },
        'free-image': { unitBillingModels: { 'openai-images': { version: 1, components: [{ unit: 'output_images', priceUsd: 0 }] } } },
      },
    },
  };
  const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0 };
  assert.deepEqual(
    announcedPricedServices(config.seller, ['media'], [{ services: ['qwen-image', 'free-image'], pricing: { defaults: zero } }]),
    ['qwen-image'],
  );
});

/* ── Cache-write prices and context tiers (D10, metadata v20) ─────────── */

import { tryComputeTokenCostUsdc, type Provider } from '@antseed/node';
import { getMetadataCodec } from '@antseed/node/discovery';
import { applyServicePricingExtensions, extendedMetadataSizeProblem } from './service-pricing-ext.js';

const TIERS = [
  { aboveInputTokens: 200_000, inputUsdPerMillion: 6, outputUsdPerMillion: 22.5, cachedInputUsdPerMillion: 0.6 },
  { aboveInputTokens: 1_000_000, inputUsdPerMillion: 12, outputUsdPerMillion: 30, cacheWriteUsdPerMillion: 15 },
];

/** A plugin on an older provider-core: its parser keeps the three flat prices only. */
function oldParserPricing(raw: string): NonNullable<Provider['pricing']['services']> {
  const parsed = JSON.parse(raw) as Record<string, { inputUsdPerMillion: number; outputUsdPerMillion: number; cachedInputUsdPerMillion?: number }>;
  return Object.fromEntries(Object.entries(parsed).map(([id, p]) => [id, {
    inputUsdPerMillion: p.inputUsdPerMillion,
    outputUsdPerMillion: p.outputUsdPerMillion,
    ...(p.cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion: p.cachedInputUsdPerMillion } : {}),
  }]));
}

function tieredSellerConfig() {
  const config = createDefaultConfig();
  config.seller.providers = {
    open: {
      plugin: 'openai',
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 },
      services: {
        'qwen3-coder': { pricing: { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, contextTiers: TIERS } },
        'glm-5': {},
        'kimi-k2': { pricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 } },
      },
    },
  };
  return config;
}

function stubProvider(services: string[], pricing: Provider['pricing']): Provider {
  return { name: 'open', services, pricing, maxConcurrency: 4 } as unknown as Provider;
}

test('buildSellerPluginRuntimeEnv sends extended pricing for every listed service that has it, and flat pricing as before', () => {
  const env = buildSellerPluginRuntimeEnv(tieredSellerConfig().seller, 'open');
  assert.deepEqual(JSON.parse(env['ANTSEED_SERVICE_PRICING_JSON']!), {
    'qwen3-coder': { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, contextTiers: TIERS },
    // Inherits extended defaults, so it gets an entry of its own (the wire carries them per service).
    'glm-5': { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 },
    'kimi-k2': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 },
  });
  assert.equal(env['ANTSEED_INPUT_USD_PER_MILLION'], '1');
});

test('the CLI writes cache-write prices and tiers onto a plugin whose parser drops them, and they bill', () => {
  const seller = tieredSellerConfig().seller;
  const env = buildSellerPluginRuntimeEnv(seller, 'open');
  const provider = stubProvider(['qwen3-coder', 'glm-5', 'kimi-k2'], {
    defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    services: oldParserPricing(env['ANTSEED_SERVICE_PRICING_JSON']!),
  });
  assert.deepEqual(applyServicePricingExtensions('open', seller.providers['open']!, provider), []);
  assert.deepEqual(provider.pricing.services!['qwen3-coder'], { inputUsdPerMillion: 3, outputUsdPerMillion: 15, cacheWriteUsdPerMillion: 3.75, contextTiers: TIERS });
  assert.deepEqual(provider.pricing.services!['glm-5'], { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 1.25 });
  assert.deepEqual(provider.pricing.services!['kimi-k2'], { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 });
  // Billed at the second tier: 300k fresh input at $6/M and 1k output at $22.5/M.
  assert.equal(tryComputeTokenCostUsdc({ freshInputTokens: 300_000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1_000 }, provider.pricing.services!['qwen3-coder']!), 1_822_500n);
  // Announced: the v20 document carries them and decodes back.
  const metadata = {
    peerId: 'a'.repeat(40), version: 20, region: 'unknown', timestamp: 1, signature: '0'.repeat(130),
    providers: [{ provider: 'open', services: provider.services, defaultPricing: provider.pricing.defaults, servicePricing: provider.pricing.services, maxConcurrency: 4, currentLoad: 0 }],
  };
  const codec = getMetadataCodec(20);
  const body = codec.encodeBody(metadata as never);
  const decoded = codec.decode(new Uint8Array([...body, ...new Uint8Array(65)]));
  // Prices travel as f32.
  const asF32 = (tier: object) => Object.fromEntries(Object.entries(tier as Record<string, number>).map(([key, value]) => [key, key === 'aboveInputTokens' ? value : Math.fround(value)]));
  assert.deepEqual(decoded.providers[0]!.servicePricing?.['qwen3-coder']?.contextTiers, TIERS.map(asF32));
});

test('the CLI removes extensions a plugin parsed for a service the config prices flat', () => {
  const seller = tieredSellerConfig().seller;
  const provider = stubProvider(['kimi-k2'], {
    defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    services: { 'kimi-k2': { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2, contextTiers: TIERS } },
  });
  seller.providers['open']!.services = { 'kimi-k2': seller.providers['open']!.services['kimi-k2']! };
  seller.providers['open']!.defaults = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  assert.deepEqual(applyServicePricingExtensions('open', seller.providers['open']!, provider), []);
  assert.deepEqual(provider.pricing.services!['kimi-k2'], { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 });
});

test('seller start fails when the plugin\'s pricing can\'t be written, or the plugin does not list the service', () => {
  const seller = tieredSellerConfig().seller;
  const frozen = stubProvider(['qwen3-coder', 'glm-5', 'kimi-k2'], Object.freeze({
    defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    services: Object.freeze({}),
  }) as Provider['pricing']);
  const problems = applyServicePricingExtensions('open', seller.providers['open']!, frozen);
  assert.ok(problems.some((problem) => /open\/qwen3-coder: the plugin's pricing is not writable/.test(problem)), problems.join('\n'));
  const unlisted = stubProvider(['kimi-k2'], { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } });
  assert.ok(applyServicePricingExtensions('open', seller.providers['open']!, unlisted)
    .some((problem) => /open\/qwen3-coder: .*does not list "qwen3-coder"/.test(problem)));
});

test('seller start fails when the v20 metadata with extended prices is over the size limit', () => {
  const tiers = [1, 2, 3, 4].map((n) => ({ aboveInputTokens: n * 100_000, inputUsdPerMillion: n + 1, outputUsdPerMillion: n + 2, cachedInputUsdPerMillion: 0.5, cacheWriteUsdPerMillion: n + 3 }));
  const providers = [0, 1, 2].map((p) => {
    const services = Array.from({ length: 500 }, (_, i) => `model-${p}-${i}-${'x'.repeat(48)}`);
    return { ...stubProvider(services, {
      defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
      services: Object.fromEntries(services.map((id) => [id, { inputUsdPerMillion: 1, outputUsdPerMillion: 2, cacheWriteUsdPerMillion: 2.5, contextTiers: tiers }])),
    }), name: `open-${p}` } as Provider;
  });
  assert.match(extendedMetadataSizeProblem(providers) ?? '', /above the 131072-byte limit/);
  // A seller well within the limit, or with no extended prices, passes.
  assert.equal(extendedMetadataSizeProblem(providers.slice(0, 1).map((provider) => ({ ...provider, services: provider.services.slice(0, 10), pricing: { defaults: provider.pricing.defaults, services: Object.fromEntries(Object.entries(provider.pricing.services!).slice(0, 10)) } }))), null);
  assert.equal(extendedMetadataSizeProblem([stubProvider(['kimi-k2'], { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 } })]), null);
  assert.match(extendedMetadataSizeProblem(providers) ?? '', /Service health and performance add more bytes at run time/);
});

test('extended metadata that cannot be encoded stops the seller with the encoder\'s reason', () => {
  const unencodable = stubProvider(['qwen3-coder'], {
    defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 2 },
    services: {
      // Six tiers, more than the format carries: the announcer could only serve v19 without this service.
      'qwen3-coder': {
        inputUsdPerMillion: 3,
        outputUsdPerMillion: 15,
        contextTiers: Array.from({ length: 6 }, (_tier, index) => ({ aboveInputTokens: (index + 1) * 1_000, inputUsdPerMillion: 6, outputUsdPerMillion: 20 })),
      },
    },
  });
  const problem = extendedMetadataSizeProblem([unencodable]);
  assert.ok(problem, 'an encoding failure is reported, never passed over');
  assert.match(problem!, /^The seller's metadata with cache-write and context-tier prices can't be encoded \(.+\), so buyers would not see those services/);
});
