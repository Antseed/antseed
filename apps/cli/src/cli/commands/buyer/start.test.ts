import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createDefaultConfig } from '../../../config/defaults.js';
import {
  buildBuyerBootstrapEntries,
  standaloneBuyerNodeOptions,
} from '../../../config/buyer-network.js';
import { resolveEffectiveBuyerConfig } from '../../../config/effective.js';
import {
  buildBuyerRuntimeOverridesFromFlags,
  buildRouterRuntimeEnvFromBuyerConfig,
  buyerToolHintLines,
  ignoreBrokenPipes,
  isCompatibleBuyerProxy,
  canReuseBuyerProxy,
  isSupervisedProcess,
  resolveBuyerRouterName,
} from './start.js';

async function withProbeServer(
  handler: RequestListener,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    await run(address.port);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('buyer start runtime overrides are runtime-only and win over env/config', () => {
  const config = createDefaultConfig();
  config.buyer.proxyPort = 7777;
  config.buyer.maxPricing.defaults.inputUsdPerMillion = 50;
  config.buyer.maxPricing.defaults.outputUsdPerMillion = 60;
  config.buyer.metadataFetchTimeoutMs = 1500;
  const beforeResolution = JSON.parse(JSON.stringify(config));

  const env = {
    ANTSEED_BUYER_MAX_INPUT_USD_PER_MILLION: '70',
    ANTSEED_BUYER_MAX_OUTPUT_USD_PER_MILLION: '80',
    ANTSEED_BUYER_METADATA_FETCH_TIMEOUT_MS: '2000',
  } as NodeJS.ProcessEnv;

  const overrides = buildBuyerRuntimeOverridesFromFlags({
    port: 9000,
    maxInputUsdPerMillion: 90,
    maxOutputUsdPerMillion: 95,
    metadataFetchTimeoutMs: 2500,
    disableMetadataV2Services: true,
  });

  const effective = resolveEffectiveBuyerConfig({
    config,
    env,
    buyerOverrides: overrides,
  });

  assert.equal(effective.proxyPort, 9000);
  assert.equal(effective.maxPricing.defaults.inputUsdPerMillion, 90);
  assert.equal(effective.maxPricing.defaults.outputUsdPerMillion, 95);
  assert.equal(effective.metadataFetchTimeoutMs, 2500);
  assert.equal(effective.disableMetadataV2Services, true);
  assert.deepEqual(config, beforeResolution);
});

test('buyer start rejects invalid metadata fetch timeout flag overrides', () => {
  const config = createDefaultConfig();

  const tooSmall = buildBuyerRuntimeOverridesFromFlags({ metadataFetchTimeoutMs: 0 });
  assert.throws(
    () => resolveEffectiveBuyerConfig({ config, buyerOverrides: tooSmall }),
    /buyer\.metadataFetchTimeoutMs must be an integer >= 100/,
  );

  const notANumber = buildBuyerRuntimeOverridesFromFlags({ metadataFetchTimeoutMs: Number.NaN });
  assert.throws(
    () => resolveEffectiveBuyerConfig({ config, buyerOverrides: notANumber }),
    /buyer\.metadataFetchTimeoutMs must be an integer >= 100/,
  );
});

test('buyer start maps effective buyer config into router runtime env keys', () => {
  const config = createDefaultConfig();
  config.buyer.minPeerReputation = 72;
  config.buyer.maxPricing.defaults.inputUsdPerMillion = 21;
  config.buyer.maxPricing.defaults.outputUsdPerMillion = 63;

  const runtimeEnv = buildRouterRuntimeEnvFromBuyerConfig(config.buyer);
  assert.equal(runtimeEnv['ANTSEED_MIN_REPUTATION'], '72');

  const parsed = JSON.parse(runtimeEnv['ANTSEED_MAX_PRICING_JSON'] ?? '{}') as {
    defaults?: { inputUsdPerMillion?: number; outputUsdPerMillion?: number };
  };
  assert.equal(parsed.defaults?.inputUsdPerMillion, 21);
  assert.equal(parsed.defaults?.outputUsdPerMillion, 63);
});

test('buyer start bootstrap entries use official nodes when config is empty and include local seeder first', () => {
  const entries = buildBuyerBootstrapEntries([], 6881);
  assert.equal(entries[0], '127.0.0.1:6881');
  assert.ok(entries.length > 1);
});

test('buyer start bootstrap entries respect explicit configured nodes', () => {
  const entries = buildBuyerBootstrapEntries(['10.0.0.2:6881'], 6889);
  assert.equal(entries[0], '127.0.0.1:6889');
  assert.deepEqual(entries.slice(1), ['10.0.0.2:6881']);
});

test('buyer start bootstrap entries leave official nodes and local seller out when noOfficialBootstrap is set', () => {
  assert.deepEqual(buildBuyerBootstrapEntries([], undefined, true), []);
  assert.deepEqual(buildBuyerBootstrapEntries([], 6881, true), []);
  assert.deepEqual(buildBuyerBootstrapEntries(['127.0.0.1:40000'], 6881, true), ['127.0.0.1:40000']);
});

test('standalone buyer node options isolate discovery, force ephemeral dhtPort, and guard private addresses', () => {
  const isolated = standaloneBuyerNodeOptions(
    {
      bootstrapNodes: ['127.0.0.1:16881'],
      dhtPort: 6881,
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      bindHost: '127.0.0.1',
    },
    '/tmp/standalone-buyer',
  );
  assert.deepEqual(isolated.bootstrapNodes, [{ host: '127.0.0.1', port: 16881 }]);
  assert.equal(isolated.dhtPort, 0);
  assert.equal(isolated.noOfficialBootstrap, true);
  assert.equal(isolated.allowPrivateIPs, true);
  assert.equal(isolated.allowPrivateAddresses, true);
  assert.equal(isolated.bindHost, '127.0.0.1');

  // Empty bootstrap list with noOfficialBootstrap must not pull official bootstrap nodes back in.
  const isolatedEmpty = standaloneBuyerNodeOptions(
    { bootstrapNodes: [], dhtPort: 6881, noOfficialBootstrap: true, allowPrivateIPs: true },
    '/tmp/standalone-buyer',
  );
  assert.deepEqual(isolatedEmpty.bootstrapNodes, []);
  assert.equal(isolatedEmpty.dhtPort, 0);
  assert.equal(isolatedEmpty.noOfficialBootstrap, true);
  assert.equal(isolatedEmpty.allowPrivateAddresses, true);

  // Custom public bootstrap nodes without explicit allowPrivateIPs keep private dialing blocked.
  const customPublic = standaloneBuyerNodeOptions(
    { bootstrapNodes: ['bootstrap.example:6881'], dhtPort: 6881, noOfficialBootstrap: true },
    '/tmp/standalone-buyer',
  );
  assert.deepEqual(customPublic.bootstrapNodes, [{ host: 'bootstrap.example', port: 6881 }]);
  assert.equal(customPublic.dhtPort, 0);
  assert.equal(customPublic.noOfficialBootstrap, true);
  assert.equal(customPublic.allowPrivateAddresses, false);

  // Default public config uses official bootstrap nodes, ephemeral DHT port, and keeps private dialing blocked.
  const publicDefault = standaloneBuyerNodeOptions({ bootstrapNodes: [], dhtPort: 6881 }, '/tmp/standalone-buyer');
  assert.ok((publicDefault.bootstrapNodes?.length ?? 0) > 0);
  assert.equal(publicDefault.dhtPort, 0);
  assert.equal(publicDefault.noOfficialBootstrap, undefined);
  assert.equal(publicDefault.allowPrivateAddresses, false);
});

test('buyer start defaults router name to local', () => {
  assert.equal(resolveBuyerRouterName({}), 'local');
  assert.equal(resolveBuyerRouterName({ router: 'claude-code' }), 'claude-code');
});

test('buyer start recognizes legacy proxies that only return no_peer_pinned', async () => {
  await withProbeServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'no_peer_pinned' } }));
  }, async (port) => {
    assert.equal(await isCompatibleBuyerProxy(port), true);
  });
});

test('buyer start recognizes current proxies by Antseed response header', async () => {
  await withProbeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': 'test' });
    res.end(JSON.stringify({ object: 'list', data: [] }));
  }, async (port) => {
    assert.equal(await isCompatibleBuyerProxy(port), true);
  });
});

test('buyer start never reuses a proxy when colony pool pins are set', async () => {
  await withProbeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-antseed-request-id': 'test' });
    res.end(JSON.stringify({ object: 'list', data: [] }));
  }, async (port) => {
    const inUse = new Error('listen EADDRINUSE');
    assert.equal(await canReuseBuyerProxy(inUse, port, undefined), true);
    assert.equal(await canReuseBuyerProxy(inUse, port, { ['ab'.repeat(20)]: { keys: [] } }), false);
    assert.equal(await canReuseBuyerProxy(inUse, port, {}), false);
  });
});

test('buyer restart is only offered with the explicit ANTSEED_SUPERVISED=1 opt-in', () => {
  assert.equal(isSupervisedProcess({}), false);
  // A desktop terminal running as a systemd user unit hands INVOCATION_ID to its shells: not a supervisor.
  assert.equal(isSupervisedProcess({ INVOCATION_ID: '0123456789abcdef0123456789abcdef' }), false);
  assert.equal(isSupervisedProcess({ ANTSEED_SUPERVISED: '1' }), true);
  assert.equal(isSupervisedProcess({ ANTSEED_SUPERVISED: ' 1 ' }), true);
  assert.equal(isSupervisedProcess({ ANTSEED_SUPERVISED: 'true' }), false);
});

test('a broken output pipe does not crash the buyer; other stream errors still throw', () => {
  const stream = new PassThrough();
  ignoreBrokenPipes([stream]);
  stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.throws(() => stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' })), /boom/);
});

test('buyerToolHintLines prints OPENAI_BASE_URL with /v1 and ANTHROPIC_BASE_URL without it', () => {
  assert.deepEqual(buyerToolHintLines('http://localhost:8377', []), [
    '  export ANTHROPIC_BASE_URL=http://localhost:8377',
    '  export OPENAI_BASE_URL=http://localhost:8377/v1',
  ]);
});

test('buyerToolHintLines keeps a custom --port', () => {
  assert.deepEqual(buyerToolHintLines('http://localhost:18377', []), [
    '  export ANTHROPIC_BASE_URL=http://localhost:18377',
    '  export OPENAI_BASE_URL=http://localhost:18377/v1',
  ]);
});

test('buyerToolHintLines gives plugin tool hints the base URL their variable expects', () => {
  assert.deepEqual(buyerToolHintLines('http://localhost:8377', [
    { name: 'Claude Code', envVar: 'ANTHROPIC_BASE_URL' },
    { name: 'Aider', envVar: 'OPENAI_API_BASE' },
    { name: 'Codex', envVar: 'OPENAI_BASE_URL' },
  ]), [
    '  export ANTHROPIC_BASE_URL=http://localhost:8377   # Claude Code',
    '  export OPENAI_API_BASE=http://localhost:8377/v1   # Aider',
    '  export OPENAI_BASE_URL=http://localhost:8377/v1   # Codex',
  ]);
});
