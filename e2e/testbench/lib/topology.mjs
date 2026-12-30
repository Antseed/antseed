import { createHash } from 'node:crypto';
import { sanitizeConfig, stableStringify } from './config.mjs';

export const MAX_SELLERS = 8;
export const VIDEO_DOWNLOAD_HARD_MAX_BYTES = 0xFFFF_FFFF;
export const VIDEO_MOCK_MAX_DURATION_MS = 0xFFFF_FFFF;

export const isValidVideoDownloadBytes = (value) => Number.isInteger(value) && value >= 1 && value <= VIDEO_DOWNLOAD_HARD_MAX_BYTES;
export const isValidVideoDownloadCount = (value) => Number.isInteger(value) && value >= 1;
const SELLER_ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
export const TARGET_CAPABILITIES = {
  fork: new Set(['warpTime', 'sellerControl', 'mockControl', 'liveUpstream', 'desktop', 'buyerControl', 'buyerFaults', 'failpoints']),
  local: new Set(['warpTime', 'sellerControl', 'mockControl', 'liveUpstream', 'desktop', 'buyerControl', 'buyerFaults', 'failpoints', 'sourceContracts']),
  mainnet: new Set(['desktop', 'realFunds']),
};
/** How nodes run: `sdk` builds them from the SDK (the buyer inside the supervisor), `cli` runs real `antseed` CLI processes. */
export const TESTBENCH_MODES = new Set(['sdk', 'cli']);
/**
 * Capabilities a mode cannot offer whatever the target: fault hooks reach into an in-process buyer, and fail points
 * are armed by a preload in a node's own process, which can then be killed and restarted alone.
 */
const MODE_LACKS = { sdk: new Set(['failpoints']), cli: new Set(['buyerFaults']) };

export function assertMode(mode, label = 'mode') {
  if (!TESTBENCH_MODES.has(mode)) throw new Error(`${label} must be one of ${[...TESTBENCH_MODES].join(', ')}`);
  return mode;
}

/** The mode a run or `up` asks for: --mode, then the scenario topology, then sdk. */
export function requestedMode(override, topology) {
  return assertMode(override ?? topology?.mode ?? 'sdk');
}

function microsFromUsdc(value, label) {
  const text = String(value);
  if (!/^\d+(\.\d{1,6})?$/.test(text) || Number(text) <= 0 || Number(text) > 1000) throw new Error(`${label} must be a USDC amount between 0 and 1000`);
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
}

export { microsFromUsdc };

/**
 * Normalizes a topology (plain data) against the sanitized source config.
 * Each seller gets the source providers unless it brings its own (sanitized the same way).
 */
export function normalizeTopology(topology = {}, source, overrides = {}) {
  if (!topology || typeof topology !== 'object' || Array.isArray(topology)) throw new Error('topology must be an object');
  const sellersIn = topology.sellers ?? [{ id: 'seller' }];
  if (!Array.isArray(sellersIn) || sellersIn.length === 0) throw new Error('topology.sellers must list at least one seller');
  if (sellersIn.length > MAX_SELLERS) throw new Error(`At most ${MAX_SELLERS} sellers per testbench`);
  const ids = new Set();
  const sellers = sellersIn.map((seller, index) => {
    const id = seller.id ?? `seller-${index + 1}`;
    if (!SELLER_ID.test(id)) throw new Error(`Invalid seller id "${id}"`);
    if (ids.has(id)) throw new Error(`Duplicate seller id "${id}"`);
    ids.add(id);
    const providers = seller.providers
      ? sanitizeConfig({ seller: { providers: seller.providers } }).cleaned.seller.providers
      : structuredClone(source.seller.providers);
    for (const [providerName, provider] of Object.entries(providers)) {
      for (const [serviceId, service] of Object.entries(provider.services ?? {})) {
        if (service.freeTier !== undefined) service.freeTier = normalizeFreeTier(service.freeTier, `seller ${id} ${providerName}.${serviceId}.freeTier`);
      }
    }
    return {
      id, providers, mock: normalizeMock(seller.mock ?? {}, id),
      ...(seller.freeTier !== undefined ? { freeTier: normalizeFreeTier(seller.freeTier, `seller ${id} freeTier`) } : {}),
      ...(seller.env ? { env: normalizeEnv(seller.env, `seller ${id}`) } : {}),
      ...(seller.relaySweeps === true ? { relaySweeps: true } : {}),
    };
  });
  const relaySellers = sellers.filter((seller) => seller.relaySweeps);
  if (relaySellers.length && requestedMode(overrides.mode, topology) !== 'cli') {
    throw new Error(`Deposit-sweep relaying (seller ${relaySellers.map((seller) => seller.id).join(', ')}) needs mode cli: \`antseed seller start\` reads it from the seller config`);
  }
  const buyerIn = topology.buyer ?? {};
  const freeTierSellers = sellers.filter((seller) => seller.freeTier || Object.values(seller.providers).some((provider) => Object.values(provider.services ?? {}).some((service) => service.freeTier)));
  if (freeTierSellers.length && requestedMode(overrides.mode, topology) !== 'cli') {
    throw new Error(`Free-tier programs (seller ${freeTierSellers.map((seller) => seller.id).join(', ')}) need mode cli: \`antseed seller start\` reads them from the seller config`);
  }
  const depositUsdc = overrides.depositUsdc ?? buyerIn.depositUsdc ?? '10';
  const chainIn = topology.chain ?? {};
  const block = overrides.block ?? chainIn.block;
  const mode = requestedMode(overrides.mode, topology);
  const settlementIdleMs = topology.payments?.settlementIdleMs;
  // Sellers built on the SDK default to a 0.5 USDC minimum budget per request; `antseed seller start` uses 0.01.
  const minBudgetPerRequestUsdc = topology.payments?.minBudgetPerRequestUsdc;
  if (settlementIdleMs !== undefined && !(Number.isInteger(settlementIdleMs) && settlementIdleMs >= 1000 && settlementIdleMs <= 600_000)) throw new Error('payments.settlementIdleMs must be 1000-600000');
  if (block !== undefined && !(/^\d+$/.test(String(block)) && Number.isSafeInteger(Number(block)))) throw new Error('block must be a block number');
  const rpc = chainIn.rpc ?? 'direct';
  if (!RPC_PROFILES.has(rpc)) throw new Error(`chain.rpc must be one of ${[...RPC_PROFILES].join(', ')}`);
  // Base-like RPCs come with Base's 2 s blocks unless the topology says otherwise; direct RPCs keep Anvil's automine.
  const blockTimeSec = chainIn.blockTimeSec ?? (rpc === 'base' ? 2 : undefined);
  if (blockTimeSec !== undefined && !(Number.isInteger(blockTimeSec) && blockTimeSec >= 1 && blockTimeSec <= MAX_BLOCK_TIME_SEC)) throw new Error(`chain.blockTimeSec must be 1-${MAX_BLOCK_TIME_SEC}`);
  const contracts = overrides.contracts ?? chainIn.contracts ?? DEFAULT_CONTRACT_LAYOUT;
  if (!CONTRACT_LAYOUTS.includes(contracts)) throw new Error(`chain.contracts must be one of ${CONTRACT_LAYOUTS.join(', ')}`);
  const topUpThresholdBps = chainIn.topUpThresholdBps;
  if (topUpThresholdBps !== undefined && !(Number.isInteger(topUpThresholdBps) && topUpThresholdBps >= 1 && topUpThresholdBps <= 10_000)) throw new Error('chain.topUpThresholdBps must be 1-10000');
  // How often the buyer rediscovers sellers (the CLI default is 5 minutes; the testbench uses 1 minute unless set).
  const peerRefreshIntervalMs = buyerIn.peerRefreshIntervalMs;
  if (peerRefreshIntervalMs !== undefined && !(Number.isInteger(peerRefreshIntervalMs) && peerRefreshIntervalMs >= 1000 && peerRefreshIntervalMs <= 3_600_000)) throw new Error('buyer.peerRefreshIntervalMs must be 1000-3600000');
  const maxVideoDownloadBytes = buyerIn.maxVideoDownloadBytes;
  if (maxVideoDownloadBytes !== undefined && !isValidVideoDownloadBytes(maxVideoDownloadBytes)) {
    throw new Error(`buyer.maxVideoDownloadBytes must be an integer in range 1-${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`);
  }
  const maxVideoDownloads = buyerIn.maxVideoDownloads;
  if (maxVideoDownloads !== undefined && !isValidVideoDownloadCount(maxVideoDownloads)) {
    throw new Error('buyer.maxVideoDownloads must be a positive integer');
  }
  const caps = {};
  for (const key of ['maxReserveUsdc', 'maxPerRequestUsdc']) {
    if (buyerIn[key] !== undefined) caps[key.replace('Usdc', 'Micros')] = String(microsFromUsdc(buyerIn[key], `buyer.${key}`));
  }
  // `antseed buyer start` reads buyer.requestTimeoutMs from its config; the in-process buyer has no such setting here.
  const requestTimeoutMs = buyerIn.requestTimeoutMs;
  if (requestTimeoutMs !== undefined) {
    if (!(Number.isInteger(requestTimeoutMs) && requestTimeoutMs >= 1000 && requestTimeoutMs <= 600_000)) throw new Error('buyer.requestTimeoutMs must be 1000-600000');
    if (mode !== 'cli') throw new Error('buyer.requestTimeoutMs needs mode cli: `antseed buyer start` reads it from the buyer config');
  }
  if (topology.failpoints !== undefined && typeof topology.failpoints !== 'boolean') throw new Error('topology.failpoints must be true or false');
  if (topology.failpoints && mode !== 'cli') throw new Error('topology.failpoints needs mode cli: the fail point handler is preloaded into a node\'s own process');
  return {
    mode,
    ...(overrides.trees ? { trees: overrides.trees } : {}),
    // Left out unless set, so topologies (and their fingerprints) from before fail points read the same.
    ...(topology.failpoints ? { failpoints: true } : {}),
    sellers,
    buyer: {
      depositMicros: String(microsFromUsdc(depositUsdc, 'depositUsdc')),
      routingPreferences: { ...(source.buyer.routingPreferences ?? {}), ...(buyerIn.routingPreferences ?? {}) },
      ...(buyerIn.maxPricing ?? source.buyer.maxPricing ? { maxPricing: structuredClone(buyerIn.maxPricing ?? source.buyer.maxPricing) } : {}),
      ...caps,
      ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
      ...(peerRefreshIntervalMs !== undefined ? { peerRefreshIntervalMs } : {}),
      ...(maxVideoDownloadBytes !== undefined ? { maxVideoDownloadBytes } : {}),
      ...(maxVideoDownloads !== undefined ? { maxVideoDownloads } : {}),
      ...(buyerIn.env ? { env: normalizeEnv(buyerIn.env, 'buyer') } : {}),
    },
    chain: {
      ...(block !== undefined ? { block: Number(block) } : {}),
      rpc,
      // The default layout is left out, so topologies (and their fingerprints) from before the knob read the same.
      ...(contracts !== DEFAULT_CONTRACT_LAYOUT ? { contracts } : {}),
      ...(blockTimeSec !== undefined ? { blockTimeSec } : {}),
      ...(topUpThresholdBps !== undefined ? { topUpThresholdBps } : {}),
    },
    payments: {
      ...(settlementIdleMs !== undefined ? { settlementIdleMs } : {}),
      ...(minBudgetPerRequestUsdc !== undefined ? { minBudgetPerRequestMicros: String(microsFromUsdc(minBudgetPerRequestUsdc, 'payments.minBudgetPerRequestUsdc')) } : {}),
    },
  };
}

/**
 * Chain links between each testbench node and Anvil. `direct` talks to Anvil; `base` puts a proxy in front of
 * it per node that behaves like a public Base RPC (latency with a slow tail, 429s above a rate limit, reads a
 * block behind and missing receipts right after a transaction; see e2e/stress/rpc-proxy.mjs).
 */
export const RPC_PROFILES = new Set(['direct', 'base']);

const FREE_TIER_KEYS = new Set(['maxRequestsPerAddress', 'maxRequestsPerIp', 'windowMs', 'stakeTiers', 'stakersOnly']);

/**
 * A seller free-tier program, as `seller.freeTier` or a service's `freeTier` in the CLI config
 * (packages/node/src/payments/seller-free-tier-limiter.ts): request limits per buyer address and per IP over a
 * window, staked tiers `{ minPower (ANTS x epochs), multiplier (number or 'unlimited') }` and stakersOnly.
 */
export function normalizeFreeTier(freeTier, label = 'freeTier') {
  if (!freeTier || typeof freeTier !== 'object' || Array.isArray(freeTier)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(freeTier)) if (!FREE_TIER_KEYS.has(key)) throw new Error(`${label}.${key} is not a free-tier setting (${[...FREE_TIER_KEYS].join(', ')})`);
  for (const key of ['maxRequestsPerAddress', 'maxRequestsPerIp']) {
    if (freeTier[key] !== undefined && !(Number.isInteger(freeTier[key]) && freeTier[key] >= 0)) throw new Error(`${label}.${key} must be a non-negative integer`);
  }
  if (freeTier.windowMs !== undefined && !(Number.isInteger(freeTier.windowMs) && freeTier.windowMs >= 1000)) throw new Error(`${label}.windowMs must be at least 1000`);
  if (freeTier.stakersOnly !== undefined && typeof freeTier.stakersOnly !== 'boolean') throw new Error(`${label}.stakersOnly must be a boolean`);
  if (freeTier.stakeTiers !== undefined) {
    if (!Array.isArray(freeTier.stakeTiers)) throw new Error(`${label}.stakeTiers must be a list`);
    for (const tier of freeTier.stakeTiers) {
      if (!(Number.isInteger(tier?.minPower) && tier.minPower > 0) || !(tier.multiplier === 'unlimited' || (typeof tier.multiplier === 'number' && tier.multiplier > 1))) {
        throw new Error(`${label}.stakeTiers entries need minPower (a positive integer) and multiplier (above 1, or 'unlimited')`);
      }
    }
  }
  return structuredClone(freeTier);
}

/**
 * Contract layouts of the local chain (`chain.contracts`; a fork always has Base's). 'full' deploys the production
 * stack (payments, recognized-usage emissions and seller pools, free usage, verification); 'payments' only
 * script/Deploy.s.sol (registry, legacy staking and emissions, deposits, channels, stats, deposit relay).
 * See lib/local-deploy.mjs.
 */
export const CONTRACT_LAYOUTS = ['full', 'payments'];
export const DEFAULT_CONTRACT_LAYOUT = 'full';

/** Mock upstream usage: `fixed` answers 10 in + 8 out tokens instantly (exact costs); `load` sizes usage like real traffic. */
export const MOCK_USAGE_MODES = new Set(['fixed', 'load']);

/** The slowest the testbench chain may mine (chain.blockTimeSec, tb.setBlockTime). */
export const MAX_BLOCK_TIME_SEC = 30;

/** The longest a mock may hold one response (latencyMs, slowMs). */
export const MAX_MOCK_LATENCY_MS = 60_000;

const LOAD_MOCK_DEFAULTS = { latencyRangeMs: [50, 3000], outTokens: [100, 4000] };

function range(value, label, max) {
  if (!Array.isArray(value) || value.length !== 2 || !value.every((n) => Number.isInteger(n) && n >= 0 && n <= max) || value[0] > value[1]) {
    throw new Error(`${label} must be [min, max] integers within 0-${max}`);
  }
  return [value[0], value[1]];
}

function reasoningEfforts(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must map model ids to lists of levels`);
  const out = {};
  for (const [model, levels] of Object.entries(value)) {
    if (!Array.isArray(levels) || levels.length === 0 || !levels.every((level) => typeof level === 'string' && level.length > 0)) {
      throw new Error(`${label}.${model} must be a non-empty list of level names`);
    }
    out[model] = [...levels];
  }
  return out;
}

function rate(value, label) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error(`${label} must be a rate between 0 and 1`);
  return value;
}

const VIDEO_MOCK_STATUSES = new Set(['COMPLETED', 'FAILED']);
const VIDEO_MOCK_DELIVERY_MODES = new Set(['direct', 'download_url']);
const VIDEO_MOCK_RULES = new Map([
  ['bytes', {
    accepts: (value) => Number.isInteger(value) && value >= 64 && value <= VIDEO_DOWNLOAD_HARD_MAX_BYTES,
    expected: `an integer in range 64-${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`,
  }],
  ['durationMs', {
    accepts: (value) => value === null || (Number.isInteger(value) && value >= 1 && value <= VIDEO_MOCK_MAX_DURATION_MS),
    expected: `null or an integer in range 1-${VIDEO_MOCK_MAX_DURATION_MS}`,
  }],
  ['pollsBeforeComplete', {
    accepts: (value) => Number.isInteger(value) && value >= 0 && value <= 20,
    expected: 'an integer in range 0-20',
  }],
  ['status', {
    accepts: (value) => VIDEO_MOCK_STATUSES.has(value),
    expected: `one of ${[...VIDEO_MOCK_STATUSES].join(', ')}`,
  }],
  ['deliveryMode', {
    accepts: (value) => VIDEO_MOCK_DELIVERY_MODES.has(value),
    expected: `one of ${[...VIDEO_MOCK_DELIVERY_MODES].join(', ')}`,
  }],
  ['omitContentLength', {
    accepts: (value) => typeof value === 'boolean',
    expected: 'a boolean',
  }],
  ['cutAfterBytes', {
    accepts: (value) => value === null || (Number.isInteger(value) && value >= 1),
    expected: 'null or a positive integer',
  }],
]);

/** Validates a mock video configuration or live patch, returning only the keys present. */
export function normalizeMockVideo(video, label = 'mock.video') {
  if (!video || typeof video !== 'object' || Array.isArray(video)) throw new Error(`${label} must be an object`);
  const out = {};
  for (const [key, value] of Object.entries(video)) {
    const rule = VIDEO_MOCK_RULES.get(key);
    if (!rule) throw new Error(`${label}.${key} is not a mock video setting (${[...VIDEO_MOCK_RULES.keys()].join(', ')})`);
    if (value === undefined) continue;
    if (!rule.accepts(value)) throw new Error(`${label}.${key} must be ${rule.expected}`);
    out[key] = value;
  }
  return out;
}

/**
 * A seller's mock upstream: latency, usage mode and the fault rates it starts with (all but usage can change at run
 * time), and optionally `reasoningEfforts` (`{ model: ['low', ...] }`), the levels its `/v1/models` lists per model,
 * or `video` for Venice video mock behaviour.
 */
export function normalizeMock(mock, id) {
  const latencyMs = mock.latencyMs ?? 0;
  if (!Number.isInteger(latencyMs) || latencyMs < 0 || latencyMs > 60_000) throw new Error(`seller ${id} mock.latencyMs must be 0-60000`);
  const usage = mock.usage ?? 'fixed';
  if (!MOCK_USAGE_MODES.has(usage)) throw new Error(`seller ${id} mock.usage must be one of ${[...MOCK_USAGE_MODES].join(', ')}`);
  const normalized = { latencyMs, usage, fault500Rate: rate(mock.fault500Rate, `seller ${id} mock.fault500Rate`), disconnectRate: rate(mock.disconnectRate, `seller ${id} mock.disconnectRate`) };
  // Left out unless set, so topologies (and their fingerprints) from before the slow fault read the same.
  if (mock.slowRate !== undefined || mock.slowMs !== undefined) {
    normalized.slowRate = rate(mock.slowRate, `seller ${id} mock.slowRate`);
    normalized.slowMs = mock.slowMs ?? 0;
    if (!Number.isInteger(normalized.slowMs) || normalized.slowMs < 0 || normalized.slowMs > MAX_MOCK_LATENCY_MS) throw new Error(`seller ${id} mock.slowMs must be 0-${MAX_MOCK_LATENCY_MS}`);
  }
  if (usage === 'load') {
    normalized.latencyRangeMs = range(mock.latencyRangeMs ?? LOAD_MOCK_DEFAULTS.latencyRangeMs, `seller ${id} mock.latencyRangeMs`, 60_000);
    normalized.outTokens = range(mock.outTokens ?? LOAD_MOCK_DEFAULTS.outTokens, `seller ${id} mock.outTokens`, 100_000);
  } else if (mock.latencyRangeMs !== undefined || mock.outTokens !== undefined) {
    throw new Error(`seller ${id} mock.latencyRangeMs and mock.outTokens need mock.usage 'load'`);
  }
  // Left out when unset, so topologies (and their fingerprints) from before the option read the same.
  if (mock.reasoningEfforts !== undefined) normalized.reasoningEfforts = reasoningEfforts(mock.reasoningEfforts, `seller ${id} mock.reasoningEfforts`);
  if (mock.video !== undefined) normalized.video = normalizeMockVideo(mock.video, `seller ${id} mock.video`);
  return normalized;
}

/** Extra environment for a node. AntSeed switches only: HOME and the identity stay the testbench's. */
function normalizeEnv(env, label) {
  for (const [key, value] of Object.entries(env)) {
    if (!/^ANTSEED_[A-Z0-9_]+$/.test(key) || key === 'ANTSEED_IDENTITY_HEX' || typeof value !== 'string') throw new Error(`${label} env must map ANTSEED_* switches to strings (got ${key})`);
  }
  return { ...env };
}

/** Buyer routing preferences: config/topology values, but only our sellers and no trust floor. */
export function buyerRoutingPreferences(normalized, sellerPeerIds) {
  return {
    ...normalized.buyer.routingPreferences,
    minTrustScore: 0,
    allowedPeerIds: [...sellerPeerIds],
    blockedPeerIds: [],
  };
}

export function validateScenarioModule(mod, name) {
  const meta = mod.meta ?? {};
  if (typeof mod.run !== 'function') throw new Error(`Scenario ${name} must export async function run(tb)`);
  const targets = meta.targets ?? ['fork'];
  const requires = meta.requires ?? [];
  if (!Array.isArray(targets) || targets.length === 0) throw new Error(`Scenario ${name} meta.targets must be a non-empty array`);
  if (!Array.isArray(requires)) throw new Error(`Scenario ${name} meta.requires must be an array`);
  const budgets = mod.topology?.budgets ?? {};
  for (const [key, max] of Object.entries(budgets)) if (!(Number.isFinite(max) && max > 0)) throw new Error(`Scenario ${name} topology.budgets.${key} must be a positive number`);
  if (mod.failpointPlan !== undefined && typeof mod.failpointPlan !== 'function') throw new Error(`Scenario ${name} failpointPlan must be a function of the run seed`);
  if (meta.freshTestbench !== undefined && typeof meta.freshTestbench !== 'boolean') throw new Error(`Scenario ${name} meta.freshTestbench must be a boolean`);
  return { name, description: meta.description ?? '', targets, requires, ...(meta.freshTestbench ? { freshTestbench: true } : {}), topology: mod.topology, budgets, run: mod.run, ...(mod.failpointPlan ? { failpointPlan: mod.failpointPlan } : {}) };
}

export function assertScenarioSupported(scenario, target, mode = 'sdk') {
  if (!scenario.targets.includes(target)) throw new Error(`Scenario ${scenario.name} does not support target ${target} (supports ${scenario.targets.join(', ')})`);
  const capabilities = TARGET_CAPABILITIES[target];
  if (!capabilities) throw new Error(`Unknown target ${target}`);
  const missing = scenario.requires.filter((capability) => !capabilities.has(capability));
  if (missing.length) throw new Error(`Target ${target} lacks ${missing.join(', ')} required by ${scenario.name}`);
  const unavailable = scenario.requires.filter((capability) => MODE_LACKS[assertMode(mode)].has(capability));
  if (unavailable.length) throw new Error(`Mode ${mode} lacks ${unavailable.join(', ')} required by ${scenario.name}; run it with --mode ${mode === 'sdk' ? 'cli' : 'sdk'}`);
}

/**
 * Chain target for a run: an explicit --chain wins (and must match a running testbench), then the running
 * testbench's chain, then the scenario's first listed target.
 */
export function chooseTarget(scenario, { requested, running } = {}) {
  if (requested && running && requested !== running) throw new Error(`Testbench is running on chain ${running}, not ${requested}; run pnpm testbench down first or use --slot`);
  return requested ?? running ?? scenario.targets[0];
}

/**
 * Mode for a run, like chooseTarget: an explicit --mode wins (and must match a running testbench), then the running
 * testbench's mode, then the scenario topology's, then sdk.
 */
export function chooseMode(scenario, { requested, running } = {}) {
  if (requested && running && requested !== running) throw new Error(`Testbench is running in ${running} mode, not ${requested}; run pnpm testbench down first or use --slot`);
  return requestedMode(requested ?? running, scenario.topology);
}

/** Short, human-readable form of a topology for messages: sellers and models, chain link, contract layout and mode. */
export function topologySummary(normalized) {
  const sellers = normalized.sellers.map((seller) => `${seller.id}:${Object.entries(seller.providers).map(([name, p]) => `${name}=${Object.keys(p.services).sort().join('+')}`).sort().join(',')}${seller.mock?.usage === 'load' ? '~load' : ''}`).join('|');
  const layout = normalized.chain?.contracts ?? DEFAULT_CONTRACT_LAYOUT;
  const linked = `${normalized.chain?.rpc === 'base' ? `${sellers}#rpc=base` : sellers}${layout === DEFAULT_CONTRACT_LAYOUT ? '' : `#contracts=${layout}`}`;
  return normalized.mode === 'cli' ? `${linked}#mode=cli` : linked;
}

/**
 * Every setting of a normalized topology that changes what a testbench does (sellers, providers and pricing, mocks,
 * env, buyer deposit, caps and routing, chain and payment knobs, mode), as plain JSON. Budgets are scenario data that
 * only judge a run, so they are left out. A manifest from before modes reads as sdk.
 */
function reuseKey(normalized) {
  const { budgets, ...rest } = JSON.parse(JSON.stringify(normalized));
  return { ...rest, mode: rest.mode ?? 'sdk' };
}

/**
 * Two topologies are compatible only when every behavior-affecting setting matches; checked before reusing a running
 * testbench. The summary in front keeps it readable; the hash covers the rest.
 */
export function topologyFingerprint(normalized) {
  return `${topologySummary(normalized)}@${createHash('sha256').update(stableStringify(reuseKey(normalized))).digest('hex').slice(0, 16)}`;
}

/**
 * Effective topology of a running testbench for reuse checks: overlays the buyer video limits
 * applied at the buyer's most recent successful startup (`manifest.effectiveBuyerLimits`) onto
 * `manifest.topology` without mutating the recorded startup topology.
 */
export function effectiveManifestTopology(manifest) {
  const topology = manifest?.topology;
  const limits = manifest?.effectiveBuyerLimits;
  if (!topology || !limits || typeof limits !== 'object') return topology;
  const buyer = { ...topology.buyer };
  for (const key of ['maxVideoDownloadBytes', 'maxVideoDownloads']) {
    if (!Object.hasOwn(limits, key)) continue;
    if (limits[key] === null || limits[key] === undefined) delete buyer[key];
    else buyer[key] = limits[key];
  }
  return { ...topology, buyer };
}

/** Dotted paths of the settings that differ between two normalized topologies, for the reuse refusal (at most `limit`). */
export function topologyDifferences(a, b, limit = 6) {
  const out = [];
  const walk = (x, y, path) => {
    if (out.length >= limit) return;
    const objects = x && y && typeof x === 'object' && typeof y === 'object' && Array.isArray(x) === Array.isArray(y);
    if (!objects) {
      if (stableStringify(x) !== stableStringify(y)) out.push(path || '(topology)');
      return;
    }
    for (const key of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) walk(x[key], y[key], path ? `${path}.${key}` : key);
  };
  walk(reuseKey(a), reuseKey(b), '');
  return out;
}

/** The upstream a command asks for: a real provider only with --live. */
export function requestedUpstream(live) {
  return live ? 'live' : 'mock';
}

/**
 * A running testbench is reused only with the upstream this command asked for, like chain and mode: a command without
 * --live never sends traffic to a real provider, and --live never silently gets mocks.
 */
export function assertUpstreamReusable(running, requested, name = 'Testbench') {
  const current = running ?? 'mock';
  if (current === requested) return;
  const why = requested === 'mock' ? ' (this command has no --live)' : '';
  throw new Error(`${name} is running with a ${current} upstream, not ${requested}${why}; run pnpm testbench down first or use --slot`);
}
