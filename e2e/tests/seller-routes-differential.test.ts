/**
 * Differential test of the seller route derivation in the TEE verifier.
 *
 * `deriveSellerRoutes` (packages/antseed-verifier/src/seller-routes.ts) is a hand-written model of what a seller's
 * config loader, `seller start` and the provider plugins' relay do with a config. This file runs the real code for
 * many generated configs, records every request it sends upstream (URL and model, and for JSON bodies the fields the
 * relay added), and checks it against the derivation for the same config text and literal env:
 *
 * 1. Nothing missed: every request the real code sends for a service is predicted by a derived route of that service,
 *    or the derivation fails closed for it (an error, an ambiguous key, or a route with a problem). Always checked.
 * 2. Nothing extra: when the seller starts and the derivation does not fail closed, the (URL, model) pairs the real
 *    code sends for a service, over every request and failover sequence, equal the pairs the routes predict.
 *
 * Plus the body inject on chat requests. Every case is replayable from the seed and config text in its message.
 *
 * No network and no port: `fetch` is stubbed for the whole file and fails the case on a host the config does not
 * name. HOME, the config and the data dir are temp dirs. e2e runs one fork per file, so env and fetch changes stay
 * in this file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SellerRoute, SellerRoutes } from '../../packages/antseed-verifier/src/seller-routes.js';

// ── Isolation, set before any CLI module loads ─────────────────────────────────────────────────────────────────────

const ROOT = mkdtempSync(join(tmpdir(), 'antseed-routes-diff-'));
const HOME_DIR = join(ROOT, 'home');
mkdirSync(HOME_DIR, { recursive: true });
const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_CONSOLE = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };

/** Env names the CLI or a plugin could read for a route: cleared for every case, so the developer's shell never leaks in. */
const CLEARED_ENV = /^(?:OPENAI_|ANTHROPIC_|TYPESAFE_|VENICE_|ALIBABA_|ANTSEED_|UPSTREAM_|BACKUP_)/;
/** API key variables the generated configs name, all set to a fake key, as the TEE would set them as hidden secrets. */
const API_KEY_ENVS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'TYPESAFE_API_KEY', 'VENICE_VIDEO_API_KEY', 'ALIBABA_VIDEO_API_KEY', 'UPSTREAM_API_KEY', 'BACKUP_API_KEY'];

function resetEnv(literalEnv: Record<string, string>): void {
  for (const key of Object.keys(process.env)) {
    if (CLEARED_ENV.test(key)) delete process.env[key];
  }
  process.env.HOME = HOME_DIR;
  process.env.ANTSEED_SKIP_PLUGIN_UPDATE_CHECK = '1';
  for (const key of API_KEY_ENVS) process.env[key] = 'test-key';
  for (const [key, value] of Object.entries(literalEnv)) process.env[key] = value;
}

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

function silenceConsole(): void {
  const quiet = () => {};
  console.log = quiet;
  console.warn = quiet;
  console.error = quiet;
  console.info = quiet;
  console.debug = quiet;
}

function restoreConsole(): void {
  Object.assign(console, ORIGINAL_CONSOLE);
}

// ── Modules under test (loaded after HOME is set) ──────────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
let cli: {
  loadSellerConfig: (configPath: string, dataDir: string) => Promise<{ config: any }>;
  resolveEffectiveSellerConfig: (input: { config: any; sellerOverrides?: any }) => any;
  selectSellerProviderNames: (seller: any, raw?: string) => { selected: string[]; unknown: string[] };
  dropDisabledServices: (seller: any, names: readonly string[]) => { off: string[]; emptyProviders: string[] };
  buildSellerPluginRuntimeEnv: (seller: any, providerName: string) => Record<string, string>;
  buildPluginConfig: (fields: any[]) => Record<string, string>;
  mergeSellerRuntimeEnv: (base: Record<string, string>, runtime: Record<string, string>, options?: { forcePricingOverride?: boolean }) => Record<string, string>;
  resolvePluginPackage: (name: string) => string;
};
let PLUGINS: Record<string, { short: string; plugin: any }>;
/** The video plugins: built at start-up like any other, but no request is driven through them (UNDRIVEN_PLUGINS). */
let VIDEO_PLUGINS: Record<string, any>;
let VeniceImageEditProvider: new (...args: any[]) => any;
let nodeChecks: {
  assertSingleRoutingService: (providers: readonly any[]) => void;
  assertSameNameUpstreamsAgree: (providers: readonly any[]) => void;
};
let verifier:
  & Pick<typeof import('../../packages/antseed-verifier/src/seller-routes.js'), 'deriveSellerRoutes' | 'serviceKey'>
  & Pick<typeof import('../../packages/antseed-verifier/src/seller-config-rules.js'), 'checkSellerConfig'>;
/* eslint-enable @typescript-eslint/no-explicit-any */

beforeAll(async () => {
  resetEnv({});
  const start = await import('../../apps/cli/src/cli/commands/seller/start.js');
  const overrides = await import('../../apps/cli/src/config/overrides.js');
  const effective = await import('../../apps/cli/src/config/effective.js');
  const loader = await import('../../apps/cli/src/plugins/loader.js');
  const registry = await import('../../apps/cli/src/plugins/registry.js');
  const openai = await import('../../plugins/provider-openai/src/index.js');
  const anthropic = await import('../../plugins/provider-anthropic/src/index.js');
  const typesafe = await import('../../plugins/provider-typesafe/src/index.js');
  const venice = await import('../../plugins/provider-openai/src/venice-image-edit.js');
  const veniceVideo = await import('../../plugins/provider-venice-video/src/index.js');
  const alibabaVideo = await import('../../plugins/provider-alibaba-video/src/index.js');
  const routes = await import('../../packages/antseed-verifier/src/seller-routes.js');
  const rules = await import('../../packages/antseed-verifier/src/seller-config-rules.js');
  const handler = await import('../../packages/node/src/seller-request-handler.js');
  nodeChecks = {
    assertSingleRoutingService: handler.assertSingleRoutingService,
    assertSameNameUpstreamsAgree: handler.assertSameNameUpstreamsAgree,
  };
  cli = {
    loadSellerConfig: overrides.loadSellerConfig,
    resolveEffectiveSellerConfig: effective.resolveEffectiveSellerConfig,
    selectSellerProviderNames: start.selectSellerProviderNames,
    dropDisabledServices: effective.dropDisabledServices,
    buildSellerPluginRuntimeEnv: start.buildSellerPluginRuntimeEnv,
    buildPluginConfig: loader.buildPluginConfig,
    mergeSellerRuntimeEnv: start.mergeSellerRuntimeEnv,
    resolvePluginPackage: registry.resolvePluginPackage,
  };
  PLUGINS = {
    '@antseed/provider-openai': { short: 'openai', plugin: openai.default },
    '@antseed/provider-anthropic': { short: 'anthropic', plugin: anthropic.default },
    '@antseed/provider-typesafe': { short: 'typesafe', plugin: typesafe.default },
  };
  VIDEO_PLUGINS = {
    '@antseed/provider-venice-video': veniceVideo.default,
    '@antseed/provider-alibaba-video': alibabaVideo.default,
  };
  VeniceImageEditProvider = venice.VeniceImageEditProvider;
  verifier = { deriveSellerRoutes: routes.deriveSellerRoutes, serviceKey: routes.serviceKey, checkSellerConfig: rules.checkSellerConfig };
  restoreEnv();
});

afterAll(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  restoreEnv();
  restoreConsole();
  rmSync(ROOT, { recursive: true, force: true });
});

// ── Small helpers ──────────────────────────────────────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** JSON with object keys sorted at every level, arrays in order, no whitespace. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObj(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * A deep merge with the relay's rules (objects merge, anything else replaces), used to predict the body a route sends.
 * Keys are defined, never assigned, so a `__proto__` key in an inject stays a field here: the prediction is what the
 * route's `bodyInject` says, and a difference from the real body is reported, not copied.
 */
function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(target)) put(out, key, val);
  for (const [key, val] of Object.entries(source)) {
    const current = Object.hasOwn(out, key) ? out[key] : undefined;
    put(out, key, isObj(val) && isObj(current) ? deepMerge(current, val) : val);
  }
  return out;
}

/** Top-level fields of `after` that `before` lacks or holds another value for, `model` aside. */
function gainedFields(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (key === 'model') continue;
    if (!Object.hasOwn(before, key) || canonical(before[key]) !== canonical(value)) put(out, key, value);
  }
  return out;
}

/** The URL a request goes to on the wire: parsed as fetch parses it, without the fragment fetch never sends. */
function wireUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    return u.href;
  } catch {
    return raw;
  }
}

/** The path the relay acts on for a request path: its pathname and query as the URL parser reads them. */
function relayPath(path: string): string {
  const { pathname, search } = new URL(`http://local${path.startsWith('/') ? '' : '/'}${path}`);
  return `${pathname}${search}`;
}

const PLUGIN_DEFAULT_HOSTS = ['api.openai.com', 'openrouter.ai', 'api.venice.ai', 'api.anthropic.com', 'api.typesafe.ai'];

/** Hosts a config names: every baseUrl string in it and every URL in the env, read as the URL parser reads them, and the plugin defaults. */
function hostsOf(config: unknown, env: Record<string, string>): Set<string> {
  const hosts = new Set(PLUGIN_DEFAULT_HOSTS);
  for (const value of Object.values(env)) {
    for (const match of value.match(/https?:\/\/[^\s"',]+/g) ?? []) {
      try {
        hosts.add(new URL(match).host);
      } catch {
        // not a URL
      }
    }
  }
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    try {
      hosts.add(new URL(v.trim()).host);
    } catch {
      // not a URL: nothing can be sent there
    }
  };
  const providers = isObj(config) && isObj(config.seller) && isObj(config.seller.providers) ? config.seller.providers : {};
  for (const p of Object.values(providers)) {
    if (!isObj(p)) continue;
    add(p.baseUrl);
    if (Array.isArray(p.fallbackUpstreams)) for (const f of p.fallbackUpstreams) if (isObj(f)) add(f.baseUrl);
  }
  return hosts;
}

/** Every pathRewrite key in the raw config (provider and fallbacks), to send one request to each. */
function rewriteKeysOf(config: unknown): string[] {
  const keys = new Set<string>();
  const providers = isObj(config) && isObj(config.seller) && isObj(config.seller.providers) ? config.seller.providers : {};
  for (const p of Object.values(providers)) {
    if (!isObj(p)) continue;
    if (isObj(p.pathRewrite)) for (const k of Object.keys(p.pathRewrite)) keys.add(k);
    if (Array.isArray(p.fallbackUpstreams)) {
      for (const f of p.fallbackUpstreams) if (isObj(f) && isObj(f.pathRewrite)) for (const k of Object.keys(f.pathRewrite)) keys.add(k);
    }
  }
  return [...keys].filter((k) => k.length > 0);
}

// ── The real side: seller start-up and relay with a recording fetch ───────────────────────────────────────────────

/** What a request asks for. `edit` is a multipart image edit; on a Venice-flavored provider it is rebuilt for Venice's edit path. */
type Kind = 'chat' | 'chat-stream' | 'path' | 'edit';

interface Sent {
  provider: string;
  plugin: string;
  /** The service the request named (as the plugin lists it). */
  service: string;
  kind: Kind;
  /** The request path as the buyer sent it. */
  requestPath: string;
  /** The path the derivation should look up in a route's pathRewrite. */
  predictPath: string;
  /** Whether the request was a Venice edit (predicted by edit routes only). */
  veniceEdit: boolean;
  /** Number of upstreams forced to fail in this sequence. */
  k: number;
  /** Position of this attempt in its sequence: 0 is the first upstream tried, 1 and later are failovers. */
  ordinal: number;
  /** Whether the request named the service in `model` (the usual) or only in `service`. */
  named: 'model' | 'service';
  url: string;
  method: string;
  model: string | undefined;
  /** JSON bodies: top-level fields the relay added or changed, `model` aside. */
  gained?: Record<string, unknown>;
  /** Whether the inject is checked: a JSON chat-style request (not images or audio). */
  checkInject: boolean;
  /** What the relay always adds for this request (stream_options on a streaming completions request). */
  alwaysAdded: Record<string, unknown>;
  /** The JSON body as the provider received it, or null for multipart. */
  requestJson: Record<string, unknown> | null;
}

interface RealResult {
  /** Every provider plugin was built (`createProvider`). */
  constructed: boolean;
  /** Built, and the node accepts the provider set (`AntseedNode` checks it before it starts a seller). */
  started: boolean;
  refusal?: string;
  sent: Sent[];
  /** Requests the real code sent to a host the config does not name. */
  strays: string[];
  /** Service keys the seller offers (some provider lists a service with that key). */
  offered: Set<string>;
  /** Requests issued per service key: what the routes should predict. */
  issued: Map<string, Array<{ provider: string; kind: Kind; named: 'model' | 'service'; predictPath: string; veniceEdit: boolean }>>;
  /** Exceptions the provider threw while handling a request (not an upstream answer). */
  thrown: string[];
  /** Providers on a plugin this test does not drive. */
  undriven: UndrivenProvider[];
}

const FAILOVER_STATUS = 503;
const SSE_BODY = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

interface FetchContext {
  k: number;
  calls: Sent[];
  base: Omit<Sent, 'url' | 'method' | 'model' | 'gained' | 'k' | 'ordinal'>;
  requestBody: Record<string, unknown> | null;
  hosts: Set<string>;
  strays: string[];
}
let fetchContext: FetchContext | null = null;

function headerOf(headers: unknown, name: string): string {
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get(name) ?? '';
  for (const [k, v] of Object.entries(headers as Record<string, string>)) if (k.toLowerCase() === name) return String(v);
  return '';
}

async function stubFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const ctx = fetchContext;
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  if (!ctx) throw new Error(`fetch outside a request sequence: ${raw}`);
  // What fetch would refuse to send (credentials in the URL, an unparsable URL) never leaves; the relay sees the throw.
  new Request(raw, { method: init?.method ?? 'GET' });
  const url = wireUrl(raw);
  const host = new URL(url).host;
  if (!ctx.hosts.has(host)) {
    ctx.strays.push(url);
    throw new Error(`stub fetch: unexpected host ${host}`);
  }
  const method = init?.method ?? 'GET';
  const contentType = headerOf(init?.headers, 'content-type');
  const bodyBytes = init?.body ? new Uint8Array(init.body as ArrayBuffer) : new Uint8Array(0);
  let model: string | undefined;
  let gained: Record<string, unknown> | undefined;
  if (/^multipart\/form-data/i.test(contentType.trim())) {
    const form = await new Request('http://local', { method: 'POST', headers: { 'content-type': contentType }, body: bodyBytes }).formData();
    const m = form.get('model') ?? form.get('modelId');
    model = typeof m === 'string' ? m : undefined;
  } else {
    try {
      const sent = JSON.parse(new TextDecoder().decode(bodyBytes)) as Record<string, unknown>;
      model = typeof sent.model === 'string' ? sent.model : sent.model === undefined ? undefined : JSON.stringify(sent.model);
      gained = gainedFields(ctx.requestBody ?? {}, sent);
    } catch {
      model = undefined;
    }
  }
  ctx.calls.push({ ...ctx.base, k: ctx.k, ordinal: ctx.calls.length, url, method, model, gained });
  if (ctx.calls.length <= ctx.k) {
    return new Response(JSON.stringify({ error: 'forced failover' }), { status: FAILOVER_STATUS, headers: { 'content-type': 'application/json' } });
  }
  if (ctx.base.kind === 'chat-stream') {
    return new Response(SSE_BODY, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
}

interface StartedProvider {
  name: string;
  plugin: string;
  venice: boolean;
  services: string[];
  create: () => Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/**
 * TEE plugins this test builds but does not drive: the video plugins build or change the upstream request in their own
 * code, so the derivation does not model them. Their services must fail closed; the seller's other providers are still
 * driven.
 */
const UNDRIVEN_PLUGINS = new Set(['@antseed/provider-venice-video', '@antseed/provider-alibaba-video']);

interface UndrivenProvider {
  name: string;
  plugin: string;
  /** The keys of the services it offers, from the built provider's own list. */
  serviceKeys: string[];
}

type StartResult =
  | { providers: StartedProvider[]; undriven: UndrivenProvider[]; nodeRefusal?: string }
  | { refusal: string };

/**
 * `seller start` up to the plugins' `createProvider`, with the same functions in the same order (no `init`: it can
 * reach the network), then the checks `AntseedNode` runs on the provider set before it starts a seller. Video
 * providers are built too, so their constructors' checks and the node's checks see them. A set the node refuses is
 * returned with `nodeRefusal`: its plugins were built, but it never serves a request.
 */
async function startSeller(text: string, caseDir: string): Promise<StartResult> {
  const configPath = join(caseDir, 'config.json');
  const dataDir = join(caseDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(configPath, text);
  let config;
  try {
    ({ config } = await cli.loadSellerConfig(configPath, dataDir));
  } catch (err) {
    return { refusal: `config: ${(err as Error).message}` };
  }
  const seller = cli.resolveEffectiveSellerConfig({ config, sellerOverrides: {} });
  const selection = cli.selectSellerProviderNames(seller, undefined);
  const disabled = cli.dropDisabledServices(seller, selection.selected);
  const names = selection.selected.filter((name) => !disabled.emptyProviders.includes(name));
  if (names.length === 0) return { refusal: 'no providers' };
  if (selection.unknown.length > 0) return { refusal: `unknown providers ${selection.unknown.join(',')}` };
  const providers: StartedProvider[] = [];
  const undriven: UndrivenProvider[] = [];
  const instances: unknown[] = [];
  for (const name of names) {
    const cfg = seller.providers[name];
    const packageName = cli.resolvePluginPackage(cfg.plugin);
    const video = UNDRIVEN_PLUGINS.has(packageName) ? VIDEO_PLUGINS[packageName] : undefined;
    const entry = PLUGINS[packageName];
    const plugin = video ?? entry?.plugin;
    if (!plugin) return { refusal: `plugin ${packageName} is not driven by this test` };
    try {
      const fields = plugin.configSchema ?? plugin.configKeys ?? [];
      const runtimeEnv = cli.buildSellerPluginRuntimeEnv(seller, name);
      const base = cli.buildPluginConfig(fields);
      const pluginConfig = { ...cli.mergeSellerRuntimeEnv(base, runtimeEnv, { forcePricingOverride: false }), ANTSEED_DATA_DIR: dataDir };
      const first = await plugin.createProvider(pluginConfig);
      instances.push(first);
      if (video) {
        const serviceKeys = (first.services as string[]).map((id) => verifier.serviceKey(id)).filter((key) => key.length > 0);
        undriven.push({ name, plugin: packageName, serviceKeys });
        continue;
      }
      providers.push({
        name,
        plugin: entry!.short,
        venice: first instanceof VeniceImageEditProvider,
        services: [...first.services],
        create: async () => plugin.createProvider(pluginConfig),
      });
    } catch (err) {
      return { refusal: `provider ${name}: ${(err as Error).message}` };
    }
  }
  try {
    // `AntseedNode._startSeller` runs these on its providers before anything else, video providers included.
    nodeChecks.assertSingleRoutingService(instances);
    nodeChecks.assertSameNameUpstreamsAgree(instances);
  } catch (err) {
    return { providers, undriven, nodeRefusal: `node: ${(err as Error).message}` };
  }
  return { providers, undriven };
}

interface RequestSpec {
  kind: Kind;
  path: string;
  named: 'model' | 'service';
  /** Edits: the path a Venice-flavored provider rebuilds the request for (`venice-image-edit.ts`). */
  venicePath?: string;
  build: (service: string) => Promise<{ headers: Record<string, string>; body: Uint8Array; json: Record<string, unknown> | null }>;
}

/** A JSON request naming the service in `model`, or with `named: 'service'` only in a `service` field (no `model`). */
const jsonRequest = (path: string, kind: Kind, extra: (service: string) => Record<string, unknown>, named: 'model' | 'service' = 'model'): RequestSpec => ({
  kind,
  path,
  named,
  build: async (service) => {
    const json = { [named]: service, ...extra(service) };
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (kind === 'chat-stream') headers.accept = 'text/event-stream';
    return { headers, body: new TextEncoder().encode(JSON.stringify(json)), json };
  },
});

/** A multipart image edit. With `quality`, Venice's adapter uses its multi-image edit path and names the model `modelId`. */
const editRequest = (multi: boolean): RequestSpec => ({
  kind: 'edit',
  path: '/v1/images/edits',
  named: 'model',
  venicePath: multi ? '/v1/image/multi-edit' : '/v1/image/edit',
  build: async (service) => {
    const form = new FormData();
    form.append('model', service);
    form.append('prompt', 'make the sky blue');
    form.append('image', new Blob([PNG], { type: 'image/png' }), 'in.png');
    if (multi) form.append('quality', 'high');
    const encoded = new Response(form);
    return {
      headers: { 'content-type': encoded.headers.get('content-type') ?? '' },
      body: new Uint8Array(await encoded.arrayBuffer()),
      json: null,
    };
  },
});

const MESSAGES = [{ role: 'user', content: 'hello' }];

/**
 * The requests the harness sends to one provider. A Venice-flavored provider answers any non-multipart request to
 * /v1/images/edits itself (415, `venice-image-edit.ts`) and sends nothing, so it gets no JSON request for that key.
 */
function requestsFor(plugin: string, venice: boolean, rewriteKeys: string[]): RequestSpec[] {
  const specs: RequestSpec[] = [];
  if (plugin === 'openai') {
    specs.push(jsonRequest('/v1/chat/completions', 'chat', () => ({ messages: MESSAGES })));
    specs.push(jsonRequest('/v1/chat/completions', 'chat', () => ({ messages: MESSAGES }), 'service'));
    specs.push(jsonRequest('/v1/chat/completions', 'chat-stream', () => ({ messages: MESSAGES, stream: true })));
    specs.push(jsonRequest('/v1/responses', 'path', () => ({ input: 'hello' })));
    specs.push(jsonRequest('/v1/images/generations', 'path', () => ({ prompt: 'a red fox' })));
    specs.push(jsonRequest('/v1/audio/speech', 'path', () => ({ input: 'hello', voice: 'a' })));
    specs.push(editRequest(false), editRequest(true));
  } else if (plugin === 'anthropic') {
    specs.push(jsonRequest('/v1/messages', 'chat', () => ({ messages: MESSAGES, max_tokens: 16 })));
    specs.push(jsonRequest('/v1/messages', 'chat', () => ({ messages: MESSAGES, max_tokens: 16 }), 'service'));
    specs.push(jsonRequest('/v1/messages', 'chat-stream', () => ({ messages: MESSAGES, max_tokens: 16, stream: true })));
  } else if (plugin === 'typesafe') {
    specs.push(jsonRequest('/v1/systemone', 'chat', () => ({ state: { text: 'hello' }, questions: [] })));
    specs.push(jsonRequest('/v1/systemone', 'chat', () => ({ state: { text: 'hello' }, questions: [] }), 'service'));
  }
  for (const key of rewriteKeys) {
    if (specs.some((s) => s.path === key && s.kind !== 'edit')) continue;
    if (venice && key.split('?', 1)[0]?.toLowerCase() === '/v1/images/edits') continue;
    specs.push(jsonRequest(key, 'path', () => ({ messages: MESSAGES })));
  }
  return specs;
}

const COMPLETIONS_PATH = /^[^?]*\/(?:chat\/)?completions\/?(?:\?|$)/i;
/**
 * Failover sequences run until the relay stops before the last forced failure, which is the real end of the chain.
 * This bound only stops a relay that never stops; reaching it fails the case.
 */
const CHAIN_LIMIT = 64;

async function runReal(config: unknown, text: string, literalEnv: Record<string, string>, caseDir: string): Promise<RealResult> {
  const result: RealResult = { constructed: false, started: false, sent: [], strays: [], offered: new Set(), issued: new Map(), thrown: [], undriven: [] };
  const started = await startSeller(text, caseDir);
  if ('refusal' in started) {
    result.refusal = started.refusal;
    return result;
  }
  result.constructed = true;
  if (started.nodeRefusal !== undefined) {
    result.refusal = started.nodeRefusal;
    return result;
  }
  result.started = true;
  result.undriven = started.undriven;
  for (const provider of started.undriven) for (const key of provider.serviceKeys) result.offered.add(key);
  const hosts = hostsOf(config, literalEnv);
  const rewriteKeys = rewriteKeysOf(config);
  let requestCounter = 0;
  for (const provider of started.providers) {
    for (const service of provider.services) {
      if (!service) continue;
      const key = verifier.serviceKey(service);
      result.offered.add(key);
      for (const spec of requestsFor(provider.plugin, provider.venice, rewriteKeys)) {
        const veniceEdit = spec.kind === 'edit' && provider.venice;
        const predictPath = veniceEdit ? spec.venicePath! : relayPath(spec.path);
        const issued = result.issued.get(key) ?? [];
        issued.push({ provider: provider.name, kind: spec.kind, named: spec.named, predictPath, veniceEdit });
        result.issued.set(key, issued);
        const alwaysAdded = spec.kind === 'chat-stream' && provider.plugin === 'openai' && COMPLETIONS_PATH.test(predictPath)
          ? { stream_options: { include_usage: true } }
          : {};
        for (let k = 0; ; k++) {
          if (k > CHAIN_LIMIT) {
            result.thrown.push(`${provider.name} ${service} ${spec.kind} ${spec.path}: the relay still tried another upstream after ${CHAIN_LIMIT} forced failures`);
            break;
          }
          const built = await spec.build(service);
          const instance = await provider.create();
          const calls: Sent[] = [];
          const lowerPath = relayPath(spec.path).toLowerCase();
          fetchContext = {
            k,
            calls,
            requestBody: built.json,
            hosts,
            strays: result.strays,
            base: {
              provider: provider.name,
              plugin: provider.plugin,
              service,
              kind: spec.kind,
              named: spec.named,
              requestPath: spec.path,
              predictPath,
              veniceEdit,
              checkInject: built.json !== null && !lowerPath.startsWith('/v1/images/') && !lowerPath.startsWith('/v1/audio/'),
              alwaysAdded,
              requestJson: built.json,
            },
          };
          // The node sets this header to the billed service before any provider sees the request (seller-request-handler.ts).
          const headers = { ...built.headers, 'x-antseed-service': service };
          const request = { requestId: `req-${++requestCounter}`, method: 'POST', path: spec.path, headers, body: built.body };
          try {
            if (spec.kind === 'chat-stream' && instance.handleRequestStream) {
              await instance.handleRequestStream(request, { onResponseStart: () => {}, onResponseChunk: () => {} });
            } else {
              await instance.handleRequest(request);
            }
          } catch (err) {
            result.thrown.push(`${provider.name} ${service} ${spec.kind} ${spec.path}: ${(err as Error).message}`);
          } finally {
            fetchContext = null;
          }
          result.sent.push(...calls);
          if (calls.length < k + 1) break;
        }
      }
    }
  }
  return result;
}

// ── The comparison ─────────────────────────────────────────────────────────────────────────────────────────────────

function predictUrl(route: SellerRoute, path: string): string {
  const rewritten = Object.hasOwn(route.pathRewrite, path) ? route.pathRewrite[path] : path;
  return wireUrl(route.baseUrl + rewritten);
}

const pairOf = (url: string, model: string | undefined): string => `${url} ${JSON.stringify(model)}`;

interface CaseInput {
  label: string;
  seed?: number;
  config: unknown;
  text: string;
  env: Record<string, string>;
}

/** What became of a service key: compared in full, failed closed (and how), or neither (only for a seller that does not start). */
type Fate = 'compared' | 'error' | 'ambiguous' | 'problem' | 'not compared';

interface CaseOutcome {
  constructed: boolean;
  started: boolean;
  refusal?: string;
  rulesAccept: boolean;
  derivationFailedClosed: boolean;
  anyServiceFailedClosed: boolean;
  sent: number;
  /** Attempts after the first of their sequence: requests a failover sent. */
  fallbackSent: number;
  /** The most attempts in one sequence (1 for a provider without fallbacks). */
  longestChain: number;
  /** Fate of every service key the seller offers or the derivation lists. */
  fates: Map<string, Fate>;
  /** The fate of any key, listed or not. */
  fateOf: (key: string) => Fate;
  /** Every real attempt as `<url> <model>`. */
  pairs: Set<string>;
  /** A model went out both as a Venice edit and as another request of the same service. */
  editModelShared: boolean;
  /** Service keys compared under "nothing extra". */
  compared: number;
  missed: string[];
  extra: string[];
  inject: string[];
  other: string[];
}

function describeCase(input: CaseInput): string {
  return `${input.label}${input.seed !== undefined ? ` (seed ${input.seed})` : ''}\nconfig: ${input.text}\nenv: ${JSON.stringify(input.env)}`;
}

let caseCounter = 0;

async function runCase(input: CaseInput): Promise<CaseOutcome> {
  const caseDir = join(ROOT, `case-${++caseCounter}`);
  mkdirSync(caseDir, { recursive: true });
  const outcome: CaseOutcome = {
    constructed: false, started: false, rulesAccept: false, derivationFailedClosed: false, anyServiceFailedClosed: false,
    sent: 0, fallbackSent: 0, longestChain: 0, fates: new Map(), fateOf: () => 'not compared', pairs: new Set(), editModelShared: false, compared: 0, missed: [], extra: [], inject: [], other: [],
  };
  try {
    verifier.checkSellerConfig(input.config);
    outcome.rulesAccept = true;
  } catch {
    outcome.rulesAccept = false;
  }

  let routes: SellerRoutes;
  try {
    routes = verifier.deriveSellerRoutes(input.config, input.text, input.env);
  } catch (err) {
    outcome.other.push(`deriveSellerRoutes threw: ${(err as Error).stack ?? (err as Error).message}`);
    return outcome;
  }

  resetEnv(input.env);
  silenceConsole();
  globalThis.fetch = stubFetch as typeof fetch;
  let real: RealResult;
  try {
    real = await runReal(input.config, input.text, input.env, caseDir);
  } finally {
    globalThis.fetch = ORIGINAL_FETCH;
    fetchContext = null;
    restoreConsole();
    restoreEnv();
    rmSync(caseDir, { recursive: true, force: true });
  }

  outcome.constructed = real.constructed;
  outcome.started = real.started;
  outcome.refusal = real.refusal;
  outcome.sent = real.sent.length;
  outcome.fallbackSent = real.sent.filter((s) => s.ordinal > 0).length;
  outcome.longestChain = real.sent.reduce((most, s) => Math.max(most, s.ordinal + 1), 0);
  for (const s of real.sent) outcome.pairs.add(`${s.url} ${s.model}`);
  const editModelsSent = new Set(real.sent.filter((s) => s.veniceEdit).map((s) => `${verifier.serviceKey(s.service)} ${s.model}`));
  outcome.editModelShared = real.sent.some((s) => !s.veniceEdit && editModelsSent.has(`${verifier.serviceKey(s.service)} ${s.model}`));
  for (const stray of real.strays) outcome.other.push(`request to a host the config does not name: ${stray}`);
  for (const thrown of real.thrown) outcome.other.push(`provider threw: ${thrown}`);

  // The one classifier: how the derivation fails closed for a key, or 'not compared' when it does not.
  const fateOf = (key: string): Fate => {
    if (routes.error !== undefined) return 'error';
    if (routes.ambiguous.has(key)) return 'ambiguous';
    if ((routes.byService.get(key) ?? []).some((r) => r.problem !== undefined)) return 'problem';
    return 'not compared';
  };
  const failedClosed = (key: string): boolean => fateOf(key) !== 'not compared';
  for (const key of [...real.offered, ...routes.byService.keys(), ...routes.ambiguous]) outcome.fates.set(key, fateOf(key));
  outcome.fateOf = (key) => outcome.fates.get(key) ?? fateOf(key);
  outcome.derivationFailedClosed = routes.error !== undefined;
  outcome.anyServiceFailedClosed = outcome.derivationFailedClosed || [...routes.ambiguous, ...routes.byService.keys()].some(failedClosed);

  // 1. Nothing missed, and the body inject on chat requests.
  for (const s of real.sent) {
    const key = verifier.serviceKey(s.service);
    if (failedClosed(key)) continue;
    // Any route of the service may predict the request, as a policy matching the routes would accept it.
    const candidates = routes.byService.get(key) ?? [];
    const matching = candidates.filter((r) => predictUrl(r, s.predictPath) === s.url && r.upstreamModel === s.model);
    if (matching.length === 0) {
      outcome.missed.push(
        `service "${s.service}" (key "${key}") via provider ${s.provider} (${s.plugin}), ${s.kind} ${s.requestPath} named by ${s.named}, `
        + `attempt ${s.ordinal + 1} of a sequence with ${s.k} forced failure(s): `
        + `real sent ${s.url} model ${JSON.stringify(s.model)}; derived routes predict ${JSON.stringify(candidates.map((r) => [predictUrl(r, s.predictPath), r.upstreamModel]))}`,
      );
      continue;
    }
    if (s.checkInject && s.gained && s.requestJson) {
      const gained = canonical(s.gained);
      // The body the route predicts: the request, what the relay always adds, then the route's inject merged over it.
      const request = s.requestJson;
      const expectations = matching.map((r) => canonical(gainedFields(
        request,
        deepMerge(deepMerge(request, s.alwaysAdded), r.bodyInject === null ? {} : JSON.parse(r.bodyInject) as Record<string, unknown>),
      )));
      if (!expectations.includes(gained)) {
        outcome.inject.push(
          `service "${s.service}" via provider ${s.provider}, ${s.kind} ${s.requestPath} to ${s.url}: body gained ${gained}, routes expect ${JSON.stringify([...new Set(expectations)])}`,
        );
      }
    }
  }

  // A plugin the test does not drive: the derivation must fail closed for every service it offers.
  for (const provider of real.undriven) {
    for (const key of provider.serviceKeys) {
      if (!failedClosed(key)) {
        outcome.missed.push(`service key "${key}" of provider ${provider.name} (${provider.plugin}, not modelled): the derivation does not fail closed for it`);
      }
    }
  }

  // 2. Nothing extra: only when the seller starts and the derivation does not fail closed.
  //
  // The derivation lists a route once per service even when several providers (or a Venice upstream's ordinary and
  // edit model) produce it, under the first provider's name, so a route's `provider` does not say who sends it. The
  // test attributes routes by what was sent instead. The requests of a service fall into groups by provider and by
  // kind (Venice edits, which a Venice provider rebuilds for its own edit path, and everything else). A group uses a
  // route when every one of its requests sent the pair the route predicts for that request: a route that matches only
  // some of them is another provider's route that happens to share a URL and model on some paths (one rewrites a path
  // the other does not). A route no group uses is extra, and so is any pair a request sent that no route used by its
  // group predicts for it, which also catches a route the real code takes for only part of a group.
  if (real.started && routes.error === undefined) {
    const requestKey = (key: string, r: { provider: string; veniceEdit: boolean; kind: Kind; named: string; predictPath: string }) =>
      JSON.stringify([key, r.provider, r.veniceEdit, r.kind, r.named, r.predictPath]);
    const sentBy = new Map<string, Set<string>>();
    const sentKeys = new Set<string>();
    for (const s of real.sent) {
      const key = verifier.serviceKey(s.service);
      const id = requestKey(key, s);
      sentBy.set(id, (sentBy.get(id) ?? new Set<string>()).add(pairOf(s.url, s.model)));
      sentKeys.add(key);
    }
    for (const [key, list] of routes.byService) {
      if (failedClosed(key)) continue;
      if (!real.offered.has(key)) {
        outcome.extra.push(`service key "${key}": derived ${list.length} route(s), the seller offers no such service`);
        continue;
      }
      const groups = new Map<string, Array<{ id: string; predictPath: string }>>();
      for (const req of real.issued.get(key) ?? []) {
        const group = `${req.provider} ${req.veniceEdit ? 'venice-edit' : 'other'}`;
        groups.set(group, [...(groups.get(group) ?? []), { id: requestKey(key, req), predictPath: req.predictPath }]);
      }
      const explained = new Map<string, Set<string>>();
      const unused: string[] = [];
      for (const r of list) {
        let used = false;
        for (const requests of groups.values()) {
          const predictions = requests.map((req) => ({ req, pair: pairOf(predictUrl(r, req.predictPath), r.upstreamModel) }));
          if (!predictions.every(({ req, pair }) => sentBy.get(req.id)?.has(pair))) continue;
          used = true;
          for (const { req, pair } of predictions) explained.set(req.id, (explained.get(req.id) ?? new Set<string>()).add(pair));
        }
        if (!used) unused.push(`${r.provider}/${r.upstream} ${r.baseUrl} ${JSON.stringify(r.upstreamModel)}`);
      }
      const notPredicted: string[] = [];
      for (const requests of groups.values()) {
        for (const req of requests) {
          for (const pair of sentBy.get(req.id) ?? []) if (!explained.get(req.id)?.has(pair)) notPredicted.push(`${req.predictPath}: ${pair}`);
        }
      }
      outcome.compared += 1;
      outcome.fates.set(key, 'compared');
      if (unused.length > 0 || notPredicted.length > 0) {
        outcome.extra.push(
          `service key "${key}": routes no request group fully used ${JSON.stringify(unused)}; sent but not predicted ${JSON.stringify([...new Set(notPredicted)])}`,
        );
      }
    }
    for (const key of real.offered) {
      if (!routes.byService.has(key) && !failedClosed(key) && sentKeys.has(key)) {
        // Already reported per request under "nothing missed"; listed here too so the set view is complete.
        outcome.extra.push(`service key "${key}": the seller sends requests for it, the derivation has no routes`);
      }
    }
  }
  return outcome;
}

// ── The generator ──────────────────────────────────────────────────────────────────────────────────────────────────

/** mulberry32: small, seeded, deterministic. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Gen {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = prng(seed);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
  /** Mostly the first ("normal") options, sometimes a trap. */
  mostly<T>(normal: readonly T[], traps: readonly T[], pTrap = 0.3): T {
    return this.chance(pTrap) ? this.pick(traps) : this.pick(normal);
  }
}

const NORMAL_BASES = ['https://upstream.example/v1', 'https://backup.example/api', 'https://upstream.example', 'https://upstream.example/relay/a'];
const TRAP_BASES = [
  'https://upstream.example/v1/', 'https://upstream.example/v1//', 'HTTPS://Upstream.Example:443/v1/', 'https://upstream.example:8443/v1',
  'https://upstream.example/a/../v1', 'https://upstream.example/v1/%2e%2e/x', 'https://upstream.example\\v1', 'https://upstream.exa\tmple/v1',
  'https://upstream.example/v1\n', 'https://upstream.example/v\n1', 'https://upstream.example/v1?key=1', 'https://upstream.example/v1#frag',
  'https://upstream.example/v1?', 'https://upstream.example/v1#', '  https://upstream.example/v1  ', 'http://upstream.example/v1',
  'https://user:pw@upstream.example/v1', 'https://api.venice.ai/api', 'https://API.Venice.AI/api/', 'https://openrouter.ai/api',
  'https://upstream.example/V1', 'https://upstream.example/v1\\', 'https://upstream.example/v1/\t/', 'https://upstream.example/v1/.',
  'not a url', '', '   ', 42,
];
const NORMAL_IDS = ['kimi-k3', 'glm-5.3', 'qwen3-coder', 'qwen-image'];
/** Ids the relay keys the same as a normal one. */
const TWIN_IDS = ['Kimi-K3', ' kimi-k3 ', 'KIMI-K3', 'glm-5.3 ', 'Qwen-Image', ' ', ''];
/** Ids that split or that a plain object already has. */
const ODD_IDS = ['kimi-k3,glm-5.3', 'qwen-image,', '__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
const NORMAL_MODELS = ['moonshotai/kimi-k3', 'z-ai/glm-5.3', 'qwen/qwen3-coder', 'glm-5.3-fp8'];
const TRAP_MODELS = ['', '  ', ' moonshotai/kimi-k3 ', 42, null, 'kimi-k3:vendor_flag=false'];
/** Edit model names; the generator also uses the service's own upstream model or id, or another service's model. */
const EDIT_MODELS = ['qwen-image-edit', ' flux-2-edit ', ''];
const REWRITE_FROM = [
  '/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/systemone', '/v1/images/generations', '/v1/chat/completions?x=1',
  '/v1/./chat/completions', '/v1/image/edit', '/v1/image/multi-edit', '/v1/images/edits',
];
/** Settings the CLI writes for a plugin from the config; a plugin reads one from the process env when the CLI leaves it unset. */
const ROUTE_ENVS: Array<[string, string]> = [
  ['OPENAI_BASE_URL', 'https://backup.example/env'],
  ['ANTSEED_SERVICE_ALIAS_MAP_JSON', '{"kimi-k3":"env/kimi-k3","glm-5.3":"env/glm-5.3","qwen3-coder":"env/qwen3-coder"}'],
  ['ANTSEED_ALLOWED_SERVICES', 'kimi-k3,qwen3-coder'],
  ['OPENAI_PATH_REWRITE_JSON', '{"/v1/chat/completions":"/env/chat"}'],
  ['ANTSEED_FALLBACK_UPSTREAMS_JSON', '[{"baseUrl":"https://backup.example/env"}]'],
  ['TYPESAFE_BASE_URL', 'https://backup.example/env'],
  ['ANTHROPIC_BASE_URL', 'https://backup.example/env'],
  ['OPENAI_PROVIDER_FLAVOR', 'venice'],
  ['OPENAI_PROVIDER_FLAVOR', 'openrouter'],
  ['OPENAI_UPSTREAM_PROVIDER', 'example'],
  ['ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON', '{"qwen-image":"qwen-image-edit"}'],
];
const NORMAL_REWRITE_TO = ['/v4/chat/completions', '/relay/chat', '/v1/chat/completions', '/api/v2/chat'];
const TRAP_REWRITE_TO = [
  '/api/../other', '/%2e%2e/other', '/%2E%2E/other', '/\\..\\other', '\\other', '/v4/chat?x=1', '/v4/chat/completions  ', ' /v4/chat',
  '//evil.example/x', '/v4/chat#f', 42, '', '/a/./b',
];
const NORMAL_INJECTS: Array<string | undefined> = [
  undefined, undefined, undefined, undefined, '', '{}', '{"temperature":0.2}', '{"reasoning":{"effort":"low"},"metadata":{"tier":"a"}}',
  '{"stream_options":{"include_usage":false}}', '{"provider":{"order":["a"]}}', '{"stream":true}', '{"messages":[]}',
];
const TRAP_INJECTS: Array<string | undefined> = [
  '{"model":"glm-5.3"}', '{"service":"kimi-k3"}', 'not json', '[1]', 'null', '"text"', '  ', '{"__proto__":{"a":1}}',
];

/** The unit-billing protocol each video plugin prices its services in. */
const VIDEO_PROTOCOLS: Record<string, string> = { 'venice-video': 'venice-video', 'alibaba-video': 'fal-video' };
const videoPricing = (protocol: string) => ({ [protocol]: { version: 1, components: [{ unit: 'video_seconds', priceUsd: 0.1 }] } });

/** Sets an own property, so `__proto__` stays a key as JSON.parse would keep it. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function genService(g: Gen, venice: boolean): Record<string, unknown> | unknown {
  if (g.chance(0.04)) return g.pick([true, 'kimi-k3', null, []]);
  const svc: Record<string, unknown> = {};
  const which = g.int(0, 4);
  if (which === 1) svc.upstreamModel = g.mostly(NORMAL_MODELS, TRAP_MODELS);
  if (which === 2) svc.upstreamModel = '__SAME__';
  if (which === 3) svc.upstreamModel = g.pick([' __SAME__', '__SAME__ ', ' __SAME__ ']);
  if (g.chance(0.12)) svc.enabled = false;
  if (g.chance(venice ? 0.4 : 0.05)) {
    // Sometimes the edit model equals an ordinary model: this service's (as upstreamModel or id) or another's.
    const same = typeof svc.upstreamModel === 'string' ? svc.upstreamModel : '__SAME__';
    svc.imageEditModel = g.chance(0.5) ? g.pick([same, same, same, ...NORMAL_MODELS]) : g.pick(EDIT_MODELS);
  }
  if (g.chance(0.3)) svc.pricing = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  return svc;
}

function genRewrite(g: Gen): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  const n = g.int(1, 3);
  for (let i = 0; i < n; i++) map[g.pick(REWRITE_FROM)] = g.mostly(NORMAL_REWRITE_TO, TRAP_REWRITE_TO, 0.4);
  return map;
}

function genConfig(seed: number): { config: unknown; text: string; env: Record<string, string> } {
  const g = new Gen(seed);
  const providers: Record<string, unknown> = {};
  const nProviders = g.int(1, 3);
  const names = ['main', 'backup', 'third'];
  const idPool: string[] = [];
  for (let p = 0; p < nProviders; p++) {
    const plugin = g.mostly(
      ['openai', 'openai', 'openai', 'anthropic', 'typesafe'],
      ['@antseed/provider-openai', '@antseed/provider-anthropic', ' openai ', 'venice-video', 'alibaba-video'],
      0.1,
    );
    const short = plugin.trim().replace(/^@antseed\/provider-/, '');
    const name = g.chance(0.03) ? g.pick(['__proto__', 'constructor']) : names[p]!;
    if (g.chance(0.02)) {
      put(providers, name, g.pick([true, { services: { 'kimi-k3': {} } }, { plugin: 42, services: { 'kimi-k3': {} } }]));
      continue;
    }
    const cfg: Record<string, unknown> = { plugin };
    if (short === 'openai' || short === 'typesafe') {
      if (g.chance(0.8)) cfg.baseUrl = g.mostly(NORMAL_BASES, TRAP_BASES, 0.35);
      if (short === 'openai' && g.chance(0.2)) cfg.baseUrl = 'https://api.venice.ai/api';
    } else if (g.chance(0.08)) {
      cfg.baseUrl = 'https://upstream.example/v1';
    }
    if (g.chance(0.3)) cfg.apiKeyEnv = 'UPSTREAM_API_KEY';
    const venice = typeof cfg.baseUrl === 'string' && /venice\.ai/i.test(cfg.baseUrl);
    const services: Record<string, unknown> = {};
    const nServices = g.int(1, 4);
    for (let s = 0; s < nServices; s++) {
      // Reuse an id from another provider sometimes, so the same service is offered twice.
      let id = idPool.length > 0 && g.chance(0.25) ? g.pick(idPool) : g.mostly(NORMAL_IDS, TWIN_IDS, 0.15);
      if (g.chance(0.04)) id = g.pick(ODD_IDS);
      if (venice && g.chance(0.4)) id = 'qwen-image';
      const svc = g.chance(0.02) ? true : genService(g, venice);
      if (isObj(svc) && typeof svc.upstreamModel === 'string') svc.upstreamModel = svc.upstreamModel.replace('__SAME__', id.trim());
      if (isObj(svc) && typeof svc.imageEditModel === 'string') svc.imageEditModel = svc.imageEditModel.replace('__SAME__', id.trim());
      put(services, id, svc);
      idPool.push(id);
    }
    cfg.services = services;
    // A video plugin refuses to start without unit pricing for each of its services: give every object service its
    // plugin's, with no draw from the generator, so the seeds keep their configs.
    const videoProtocol = VIDEO_PROTOCOLS[short];
    if (videoProtocol) for (const svc of Object.values(services)) if (isObj(svc)) svc.unitBillingModels = videoPricing(videoProtocol);
    if (g.chance(short === 'openai' ? 0.35 : 0.08)) cfg.pathRewrite = g.chance(0.1) ? {} : genRewrite(g);
    if (g.chance(short === 'openai' ? 0.6 : 0.08)) {
      if (g.chance(0.05)) {
        cfg.fallbackUpstreams = g.pick([{}, 'https://backup.example/api', []]);
      } else {
        const fallbacks: unknown[] = [];
        const nFallbacks = g.int(1, 3);
        const ids = Object.keys(services);
        for (let f = 0; f < nFallbacks; f++) {
          const fb: Record<string, unknown> = { baseUrl: g.mostly(['https://backup.example/api', 'https://backup.example/v2', 'https://upstream.example/v1'], TRAP_BASES, 0.2) };
          if (g.chance(0.2)) fb.apiKeyEnv = 'BACKUP_API_KEY';
          const shape = g.int(0, 9);
          if (shape <= 3) {
            const fs: Record<string, unknown> = {};
            const n = g.int(1, Math.max(1, ids.length));
            for (let i = 0; i < n; i++) {
              let id = g.pick(ids.length > 0 ? ids : NORMAL_IDS);
              if (g.chance(0.12)) id = g.pick([id.toUpperCase(), ` ${id}`, `${id} `, g.pick(TWIN_IDS), g.pick(ODD_IDS)]);
              const entry: Record<string, unknown> = {};
              const m = g.int(0, 4);
              if (m === 1) entry.upstreamModel = g.mostly(NORMAL_MODELS, TRAP_MODELS);
              if (m === 2) entry.upstreamModel = id.trim();
              put(fs, id, g.chance(0.05) ? true : entry);
            }
            fb.services = fs;
          } else if (shape === 4) {
            fb.services = ids.slice(0, 1);
          } else if (shape === 5) {
            fb.services = {};
          }
          if (g.chance(0.25)) fb.pathRewrite = g.chance(0.35) ? {} : genRewrite(g);
          fallbacks.push(g.chance(0.03) ? 'https://backup.example/api' : fb);
        }
        cfg.fallbackUpstreams = fallbacks;
      }
    }
    put(providers, name, cfg);
  }
  const config = { seller: { providers } };
  const text = JSON.stringify(config);
  const env: Record<string, string> = {};
  const inject = g.mostly(NORMAL_INJECTS, TRAP_INJECTS, 0.2);
  if (inject !== undefined) env.OPENAI_BODY_INJECT_JSON = inject;
  if (g.chance(0.08)) {
    const [key, value] = g.pick(ROUTE_ENVS);
    env[key] = value;
  }
  // The derivation reads the parsed text, so give it exactly what JSON.parse returns (own __proto__ keys included).
  return { config: JSON.parse(text), text, env };
}

// ── Hand-written traps ─────────────────────────────────────────────────────────────────────────────────────────────

const openai = (extra: Record<string, unknown>): Record<string, unknown> => ({ plugin: 'openai', baseUrl: 'https://upstream.example/v1', ...extra });

/** What a hand-written case must show, so it cannot pass without exercising what its label says. */
interface HandExpect {
  /** The seller starts: every plugin is built and the node accepts the provider set. */
  starts: boolean;
  /** For a seller that does not start: what its refusal says. */
  refusal?: RegExp;
  /** Whether the seller rules accept the config, when the label depends on it. */
  rules?: boolean;
  /**
   * The fate of the service keys the label is about, as [key, fate] pairs: keys such as `constructor` or `__proto__`
   * would collide with an object's own members.
   */
  fates?: ReadonlyArray<readonly [string, Fate]>;
  /** Attempts (`<url> <model>`) that must be among the real requests: the case's distinctive request. */
  sees?: string[];
  /** Requests a failover sent, exactly. */
  fallbackSent?: number;
  /** The most attempts in one sequence, exactly. */
  longestChain?: number;
}

interface HandCase {
  label: string;
  text: string;
  env?: Record<string, string>;
  expect: HandExpect;
}

function unmetExpectations(expected: HandExpect, outcome: CaseOutcome): string[] {
  const out: string[] = [];
  if (outcome.started !== expected.starts) out.push(`expected the seller to ${expected.starts ? 'start' : 'be refused'}; it ${outcome.started ? 'starts' : `is refused: ${outcome.refusal}`}`);
  if (expected.refusal && !expected.refusal.test(outcome.refusal ?? '')) out.push(`expected a refusal matching ${expected.refusal}; got ${JSON.stringify(outcome.refusal)}`);
  if (expected.rules !== undefined && outcome.rulesAccept !== expected.rules) out.push(`expected the seller rules to ${expected.rules ? 'accept' : 'reject'} the config`);
  for (const [key, fate] of expected.fates ?? []) {
    if (outcome.fateOf(key) !== fate) out.push(`expected service key "${key}" to be ${fate}; it is ${outcome.fateOf(key)}`);
  }
  for (const pair of expected.sees ?? []) {
    if (!outcome.pairs.has(pair)) out.push(`expected a request "${pair}"; real requests: ${JSON.stringify([...outcome.pairs])}`);
  }
  if (expected.fallbackSent !== undefined && outcome.fallbackSent !== expected.fallbackSent) out.push(`expected ${expected.fallbackSent} failover attempt(s); got ${outcome.fallbackSent}`);
  if (expected.longestChain !== undefined && outcome.longestChain !== expected.longestChain) out.push(`expected the longest sequence to have ${expected.longestChain} attempt(s); got ${outcome.longestChain}`);
  return out;
}

/** Upstream URLs of the hand-written cases, with the chat path the relay appends. */
const UP = 'https://upstream.example/v1';
const BK = 'https://backup.example/api';
const CHAT = '/v1/chat/completions';
const VENICE = 'https://api.venice.ai/api';

const HAND_CASES: HandCase[] = [
  {
    label: 'one openai provider, alias and plain id (no fallbacks: no failover traffic)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' }, 'glm-5.3': {} } }) } } }),
    expect: { starts: true, rules: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared']], sees: [`${UP}${CHAT} moonshotai/kimi-k3`, `${UP}${CHAT} glm-5.3`], fallbackSent: 0, longestChain: 1 },
  },
  {
    label: 'plugin default base URLs',
    text: JSON.stringify({ seller: { providers: { a: { plugin: 'openai', services: { 'kimi-k3': {} } }, b: { plugin: 'anthropic', services: { 'glm-5.3': {} } }, c: { plugin: 'typesafe', services: { 'qwen3-coder': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared'], ['qwen3-coder', 'compared']], sees: ['https://api.openai.com/v1/chat/completions kimi-k3', 'https://api.anthropic.com/v1/messages glm-5.3', 'https://api.typesafe.ai/v1/systemone qwen3-coder'], fallbackSent: 0 },
  },
  {
    label: 'upstreamModel equal to the id, and padded',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'kimi-k3' }, 'glm-5.3': { upstreamModel: ' glm-5.3 ' }, ' qwen3-coder ': { upstreamModel: ' qwen/qwen3-coder ' } } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared'], ['qwen3-coder', 'compared']], sees: [`${UP}${CHAT} kimi-k3`, `${UP}${CHAT} glm-5.3`, `${UP}${CHAT} qwen/qwen3-coder`] },
  },
  {
    label: 'case twins in one provider',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'Kimi-K3': { upstreamModel: 'moonshotai/kimi-k3' }, 'kimi-k3': { upstreamModel: 'kimi-k3-fp8' } } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'ambiguous']], sees: [`${UP}${CHAT} kimi-k3-fp8`] },
  },
  {
    label: 'ids that differ only by surrounding spaces',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'a/kimi-k3' }, ' kimi-k3 ': { upstreamModel: 'b/kimi-k3' } } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'ambiguous']], sees: [`${UP}${CHAT} b/kimi-k3`] },
  },
  {
    label: 'disabled case twin named by a fallback',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'Kimi-K3': { enabled: false, upstreamModel: 'moonshotai/kimi-k3' }, 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'Kimi-K3': {} } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'ambiguous']], sees: [`${BK}${CHAT} kimi-k3`] },
  },
  {
    label: 'fallback services with two keys differing by case',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {}, 'KIMI-K3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'kimi-k3': { upstreamModel: 'a/kimi-k3' }, 'KIMI-K3': { upstreamModel: 'b/kimi-k3' } } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'ambiguous']], sees: [`${BK}${CHAT} b/kimi-k3`] },
  },
  {
    label: 'fallback names an id that differs by case from the provider\'s (the CLI refuses it)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'KIMI-K3': {} } }] }) } } }),
    expect: { starts: false, refusal: /is not a service of this provider/ },
  },
  {
    label: 'service id with a comma',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3,glm-5.3': { upstreamModel: 'moonshotai/kimi-k3' } } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'error'], ['glm-5.3', 'error']], sees: [`${UP}${CHAT} kimi-k3`, `${UP}${CHAT} glm-5.3`] },
  },
  {
    label: 'prototype-named service ids (the openai plugin refuses them)',
    text: '{"seller":{"providers":{"main":{"plugin":"openai","baseUrl":"https://upstream.example/v1","services":{"__proto__":{"upstreamModel":"glm-5.3"},"constructor":{},"toString":{"upstreamModel":"kimi-k3"},"kimi-k3":{}}}}}}',
    expect: { starts: false, refusal: /model\.trim is not a function/ },
  },
  {
    label: 'prototype-named ids in a fallback',
    text: '{"seller":{"providers":{"main":{"plugin":"openai","baseUrl":"https://upstream.example/v1","services":{"kimi-k3":{},"constructor":{}},"fallbackUpstreams":[{"baseUrl":"https://backup.example/api","services":{"__proto__":{"upstreamModel":"glm-5.3"},"constructor":{"upstreamModel":"kimi-k3"}}},{"baseUrl":"https://backup.example/v2","services":{"toString":{}}}]}}}}',
    expect: { starts: true, fates: [['kimi-k3', 'error'], ['constructor', 'error']], sees: [`${BK}${CHAT} kimi-k3`] },
  },
  {
    label: 'fallback with no services serves every service',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' }, 'glm-5.3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api' }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared']], sees: [`${BK}${CHAT} moonshotai/kimi-k3`, `${BK}${CHAT} glm-5.3`], longestChain: 2 },
  },
  {
    label: 'fallback services as an object, with and without upstreamModel',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' }, 'glm-5.3': { upstreamModel: 'z-ai/glm-5.3' } }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'kimi-k3': { upstreamModel: 'kimi-k3' }, 'glm-5.3': {} } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared']], sees: [`${BK}${CHAT} kimi-k3`, `${BK}${CHAT} z-ai/glm-5.3`] },
  },
  {
    label: 'fallback upstreamModel empty: the CLI refuses the config, so this only checks the derivation predicts nothing the seller would not send',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'kimi-k3': { upstreamModel: '' } } }] }) } } }),
    expect: { starts: false, refusal: /upstreamModel must be a non-empty string/ },
  },
  {
    label: 'fallback services as an array',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {}, 'glm-5.3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: ['kimi-k3'] }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared']], sees: [`${BK}${CHAT} kimi-k3`, `${BK}${CHAT} glm-5.3`] },
  },
  {
    label: 'fallback services as {} (the CLI refuses it)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: {} }] }) } } }),
    expect: { starts: false, refusal: /must list at least one service/ },
  },
  {
    label: 'fallback names a disabled service',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {}, 'glm-5.3': { enabled: false } }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'glm-5.3': {} } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`], fallbackSent: 0, longestChain: 1 },
  },
  {
    label: 'two fallbacks, one per service',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {}, 'glm-5.3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'kimi-k3': {} } }, { baseUrl: 'https://backup.example/v2', services: { 'glm-5.3': { upstreamModel: 'z-ai/glm-5.3' } } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'compared']], sees: [`${BK}${CHAT} kimi-k3`, `https://backup.example/v2${CHAT} z-ai/glm-5.3`], longestChain: 2 },
  },
  {
    label: 'same service id in two providers',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } } }), backup: { plugin: 'openai', baseUrl: 'https://backup.example/api', services: { 'kimi-k3': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} moonshotai/kimi-k3`, `${BK}${CHAT} kimi-k3`] },
  },
  {
    label: 'one id under two spellings in two providers: the node serves them as two services, the key fails closed',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' }, 'glm-5.3': {} } }), other: { plugin: 'anthropic', services: { 'KIMI-K3': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'ambiguous'], ['glm-5.3', 'compared']], sees: [`${UP}${CHAT} moonshotai/kimi-k3`, 'https://api.anthropic.com/v1/messages KIMI-K3'] },
  },
  {
    label: 'one id padded with spaces in one provider and plain in another: one service',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }), backup: { plugin: 'openai', baseUrl: 'https://backup.example/api', services: { ' kimi-k3 ': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`, `${BK}${CHAT} kimi-k3`] },
  },
  {
    // Both send Responses requests to the same URL with the same model; only main's chat requests go elsewhere. Each
    // route is used only by the provider whose every request it predicts.
    label: 'two openai providers with the same service, model, base URL and pricing, one rewriting chat completions',
    text: JSON.stringify({ seller: { providers: {
      main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } }, pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' } }),
      plain: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } } }),
    } } }),
    expect: { starts: true, rules: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}/v4/chat/completions moonshotai/kimi-k3`, `${UP}${CHAT} moonshotai/kimi-k3`, `${UP}/v1/responses moonshotai/kimi-k3`] },
  },
  {
    label: 'same id in an openai and an anthropic provider',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'glm-5.3': {} } }), other: { plugin: 'anthropic', services: { 'glm-5.3': { upstreamModel: 'z-ai/glm-5.3' } } } } } }),
    expect: { starts: true, fates: [['glm-5.3', 'compared']], sees: [`${UP}${CHAT} glm-5.3`, 'https://api.anthropic.com/v1/messages z-ai/glm-5.3'] },
  },
  {
    label: 'provider left with no enabled service',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }), off: { plugin: 'openai', baseUrl: 'https://backup.example/api', services: { 'glm-5.3': { enabled: false } } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared'], ['glm-5.3', 'not compared']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'every provider disabled',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { enabled: false } } }) } } }),
    expect: { starts: false, refusal: /^no providers$/ },
  },
  {
    label: 'pathRewrite on the provider, inherited by a fallback without one',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api' }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}/v4/chat/completions kimi-k3`, `${BK}/v4/chat/completions kimi-k3`] },
  },
  {
    label: 'pathRewrite on a fallback',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', pathRewrite: { '/v1/chat/completions': '/relay/chat' } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`, `${BK}/relay/chat kimi-k3`] },
  },
  {
    label: 'empty pathRewrite on a fallback inherits the provider\'s',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/v4/chat/completions' }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', pathRewrite: {} }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${BK}/v4/chat/completions kimi-k3`] },
  },
  {
    label: 'pathRewrite with dot segments',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/api/../other' } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}/other kimi-k3`] },
  },
  {
    label: 'pathRewrite with encoded dots',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/%2e%2e/other' } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: ['https://upstream.example/other kimi-k3'] },
  },
  {
    label: 'pathRewrite with backslashes',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/\\..\\..\\other' } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: ['https://upstream.example/other kimi-k3'] },
  },
  {
    label: 'pathRewrite with a query',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/v4/chat?x=1' } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}/v4/chat?x=1 kimi-k3`] },
  },
  {
    label: 'pathRewrite with trailing spaces',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': '/v4/chat/completions  ' }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', pathRewrite: { '/v1/chat/completions': '/v4/chat/completions  ' } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}/v4/chat/completions kimi-k3`, `${BK}/v4/chat/completions kimi-k3`] },
  },
  {
    label: 'pathRewrite with a non-string value',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { '/v1/chat/completions': 42, '/v1/responses': '/v2/responses' } }) } } }),
    expect: { starts: true, rules: false, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`, `${UP}/v2/responses kimi-k3`] },
  },
  {
    label: 'pathRewrite on an anthropic provider (ignored)',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'anthropic', services: { 'kimi-k3': {} }, pathRewrite: { '/v1/messages': '/v2/messages' } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: ['https://api.anthropic.com/v1/messages kimi-k3'] },
  },
  {
    label: 'pathRewrite on a typesafe provider (ignored)',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'typesafe', baseUrl: 'https://upstream.example/v1', services: { 'qwen3-coder': {} }, pathRewrite: { '/v1/systemone': '/v2/systemone' } } } } }),
    expect: { starts: true, fates: [['qwen3-coder', 'compared']], sees: [`${UP}/v1/systemone qwen3-coder`] },
  },
  // Each base URL on the provider and its fallback: [base URL, fate of kimi-k3, a request it shows on the wire].
  ...([
    ['https://upstream.example/v1/', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['HTTPS://Upstream.Example:443/v1/', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['https://upstream.example/a/../v1', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['https://upstream.example\\v1', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['https://upstream.exa\tmple/v1', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['https://upstream.example/v\n1', 'compared', `${UP}${CHAT} moonshotai/kimi-k3`],
    ['https://upstream.example/v1?key=1', 'problem', `https://upstream.example/v1?key=1${CHAT} kimi-k3`],
    ['https://upstream.example/v1#frag', 'problem', 'https://upstream.example/v1 kimi-k3'],
    ['https://upstream.example/v1?', 'problem', `https://upstream.example/v1?${CHAT} kimi-k3`],
    ['https://upstream.example/v1/%2e%2e', 'compared', `https://upstream.example${CHAT} moonshotai/kimi-k3`],
    ['http://upstream.example/v1', 'problem', `http://upstream.example/v1${CHAT} kimi-k3`],
    // fetch refuses a URL with credentials, so nothing is sent.
    ['https://user:pw@upstream.example/v1', 'problem', null],
  ] as Array<[string, Fate, string | null]>).map(([baseUrl, fate, seen]): HandCase => ({
    label: `base URL ${JSON.stringify(baseUrl)}`,
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'openai', baseUrl, services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl, services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } } }] } } } }),
    expect: { starts: true, fates: [['kimi-k3', fate]], ...(seen ? { sees: [seen], longestChain: 2 } : { longestChain: 0 }) },
  })),
  // Each inject value: [value, fate of the openai service, how the seller ends up].
  ...([
    [undefined, 'compared', null],
    ['', 'compared', null],
    ['{}', 'compared', null],
    ['{"reasoning":{"effort":"low"}}', 'compared', null],
    ['{"model":"glm-5.3"}', 'problem', null],
    ['{"service":"kimi-k3"}', 'problem', null],
    ['not json', 'problem', /must be valid JSON/],
    ['[1]', 'problem', /must be a JSON object/],
  ] as Array<[string | undefined, Fate, RegExp | null]>).map(([inject, fate, refusal]): HandCase => ({
    label: `OPENAI_BODY_INJECT_JSON ${JSON.stringify(inject)}`,
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api' }] }), other: { plugin: 'anthropic', services: { 'glm-5.3': {} } } } } }),
    env: inject === undefined ? {} : { OPENAI_BODY_INJECT_JSON: inject },
    expect: refusal
      ? { starts: false, refusal, fates: [['kimi-k3', fate]] }
      : {
        starts: true,
        fates: [['kimi-k3', fate], ['glm-5.3', 'compared']],
        // An inject's `model` replaces the alias upstream: the chat request goes out as glm-5.3.
        sees: [`${BK}${CHAT} ${inject === '{"model":"glm-5.3"}' ? 'glm-5.3' : 'kimi-k3'}`, 'https://api.anthropic.com/v1/messages glm-5.3'],
      },
  })),
  {
    label: 'imageEditModel on a Venice image service',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { imageEditModel: 'qwen-image-edit' }, 'kimi-k3': {} }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'qwen-image': { upstreamModel: 'qwen/qwen-image' } } }] } } } }),
    expect: {
      starts: true,
      fates: [['qwen-image', 'compared'], ['kimi-k3', 'compared']],
      sees: [`${VENICE}/v1/image/edit qwen-image-edit`, `${VENICE}/v1/image/multi-edit qwen-image-edit`, `${BK}/v1/image/edit qwen-image-edit`, `${BK}${CHAT} qwen/qwen-image`],
    },
  },
  {
    label: 'imageEditModel on a Venice image service with an alias',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { upstreamModel: 'qwen-image-2', imageEditModel: ' qwen-image-edit ' } } } } } }),
    expect: { starts: true, fates: [['qwen-image', 'compared']], sees: [`${VENICE}${CHAT} qwen-image-2`, `${VENICE}/v1/image/edit qwen-image-edit`] },
  },
  {
    // Venice's edit adapter answers a JSON request to /v1/images/edits itself (415) without sending anything, so the
    // harness sends no such request to a Venice provider; one would leave the provider's other routes looking unused.
    label: 'Venice provider rewriting the image edit path',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, pathRewrite: { '/v1/images/edits': '/v4/edits' }, services: { 'qwen-image': { imageEditModel: 'qwen-image-edit' }, 'kimi-k3': {} } } } } }),
    expect: {
      starts: true,
      fates: [['qwen-image', 'compared'], ['kimi-k3', 'compared']],
      sees: [`${VENICE}/v1/image/edit qwen-image-edit`, `${VENICE}${CHAT} qwen-image`, `${VENICE}${CHAT} kimi-k3`],
    },
  },
  {
    label: 'imageEditModel on a Venice text service (the plugin refuses it)',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'kimi-k3': { imageEditModel: 'qwen-image-edit' } } } } } }),
    expect: { starts: false, refusal: /edit model configured for non-image service/ },
  },
  {
    label: 'imageEditModel on another openai provider (the CLI refuses it)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'qwen-image': { imageEditModel: 'qwen-image-edit' } } }) } } }),
    expect: { starts: false, refusal: /imageEditModel requires/ },
  },
  {
    label: 'Venice provider without an edit model',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': {}, 'kimi-k3': {} } } } } }),
    expect: { starts: true, fates: [['qwen-image', 'compared'], ['kimi-k3', 'compared']], sees: [`${VENICE}${CHAT} qwen-image`, `${VENICE}${CHAT} kimi-k3`] },
  },
  {
    label: 'Venice provider with a service named constructor and no edit model',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { constructor: {}, 'qwen-image': {} } } } } }),
    expect: { starts: true, fates: [['constructor', 'ambiguous'], ['qwen-image', 'compared']], sees: [`${VENICE}/v1/image/edit function Object() { [native code] }`] },
  },
  {
    label: 'Venice provider with a service named constructor beside an edit model',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { constructor: { upstreamModel: 'qwen-image' }, 'qwen-image': { imageEditModel: 'qwen-image-edit' } } } } } }),
    expect: { starts: true, fates: [['constructor', 'ambiguous'], ['qwen-image', 'compared']], sees: [`${VENICE}/v1/image/edit function Object() { [native code] }`, `${VENICE}/v1/image/edit qwen-image-edit`] },
  },
  {
    label: 'openai provider with an alias map and a service named constructor (the plugin refuses it)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { constructor: {}, 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api' }] }) } } }),
    expect: { starts: false, refusal: /model\.trim is not a function/, fates: [['constructor', 'ambiguous']] },
  },
  {
    label: 'provider named __proto__',
    text: '{"seller":{"providers":{"__proto__":{"plugin":"openai","baseUrl":"https://backup.example/api","services":{"glm-5.3":{}}},"main":{"plugin":"openai","baseUrl":"https://upstream.example/v1","services":{"kimi-k3":{}}}}}}',
    expect: { starts: true, fates: [['kimi-k3', 'error']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'provider without a plugin beside one with',
    text: JSON.stringify({ seller: { providers: { broken: { baseUrl: 'https://backup.example/api', services: { 'kimi-k3': {} } }, main: openai({ services: { 'kimi-k3': {} } }) } } }),
    expect: { starts: true, rules: false, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'empty service id',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { '': { upstreamModel: 'glm-5.3' }, 'kimi-k3': {} } }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'provider whose services are all non-objects',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': true } }), other: { plugin: 'openai', baseUrl: 'https://backup.example/api', services: { 'glm-5.3': {} } } } } }),
    expect: { starts: true, fates: [['glm-5.3', 'compared'], ['kimi-k3', 'not compared']], sees: [`${BK}${CHAT} glm-5.3`] },
  },
  {
    label: 'non-string baseUrl falls back to the plugin default',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'openai', baseUrl: 42, services: { 'kimi-k3': {} } } } } }),
    expect: { starts: true, rules: false, fates: [['kimi-k3', 'compared']], sees: [`https://api.openai.com${CHAT} kimi-k3`] },
  },
  {
    label: 'blank baseUrl falls back to the plugin default',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'typesafe', baseUrl: '   ', services: { 'qwen3-coder': {} } } } } }),
    expect: { starts: true, rules: false, fates: [['qwen3-coder', 'compared']], sees: ['https://api.typesafe.ai/v1/systemone qwen3-coder'] },
  },
  {
    label: 'base URL with a trailing backslash',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'openai', baseUrl: 'https://upstream.example/v1\\', services: { 'kimi-k3': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}/${CHAT} kimi-k3`] },
  },
  {
    label: 'base URL with a tab before its last slash',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'openai', baseUrl: 'https://upstream.example/v1/\t/', services: { 'kimi-k3': {} } } } } }),
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}/${CHAT} kimi-k3`] },
  },
  {
    label: 'anthropic provider with a baseUrl (ignored)',
    text: JSON.stringify({ seller: { providers: { main: { plugin: 'anthropic', baseUrl: 'https://upstream.example/v1', services: { 'kimi-k3': {} } } } } }),
    expect: { starts: true, rules: false, fates: [['kimi-k3', 'compared']], sees: ['https://api.anthropic.com/v1/messages kimi-k3'] },
  },
  {
    label: 'inject with a __proto__ key',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }) } } }),
    env: { OPENAI_BODY_INJECT_JSON: '{"__proto__":{"model":"glm-5.3"},"temperature":0.1}' },
    expect: { starts: true, rules: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'inject with a nested __proto__ key',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }) } } }),
    env: { OPENAI_BODY_INJECT_JSON: '{"metadata":{"__proto__":{"a":1}}}' },
    expect: { starts: true, fates: [['kimi-k3', 'problem']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'inject that turns on streaming',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }) } } }),
    env: { OPENAI_BODY_INJECT_JSON: '{"stream":true}' },
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} kimi-k3`] },
  },
  {
    label: 'inject of whitespace only (the plugin refuses it)',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} } }) } } }),
    env: { OPENAI_BODY_INJECT_JSON: '  ' },
    expect: { starts: false, refusal: /must be valid JSON/, fates: [['kimi-k3', 'problem']] },
  },
  // Each route variable in the environment: the derivation errors on all but ANTHROPIC_BASE_URL, which the anthropic
  // plugin does not read. The request shows the variable's effect where it has one.
  ...ROUTE_ENVS.map(([key, value]): HandCase => {
    const effect: Record<string, string> = {
      ANTSEED_SERVICE_ALIAS_MAP_JSON: `${UP}${CHAT} env/kimi-k3`,
      OPENAI_PATH_REWRITE_JSON: `${UP}/env/chat kimi-k3`,
      ANTSEED_FALLBACK_UPSTREAMS_JSON: `https://backup.example/env${CHAT} kimi-k3`,
      TYPESAFE_BASE_URL: 'https://backup.example/env/v1/systemone qwen3-coder',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com/v1/messages glm-5.3',
    };
    const fate: Fate = key === 'ANTHROPIC_BASE_URL' ? 'compared' : 'error';
    return {
      label: `${key} set in the environment${key === 'OPENAI_PROVIDER_FLAVOR' ? ` (${value})` : ''}`,
      text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {}, 'qwen-image': {} } }), ts: { plugin: 'typesafe', services: { 'qwen3-coder': {} } }, an: { plugin: 'anthropic', services: { 'glm-5.3': {} } } } } }),
      env: { [key]: value },
      expect: key === 'ANTSEED_SERVICE_IMAGE_EDIT_MODEL_MAP_JSON'
        ? { starts: false, refusal: /supported only for Venice/, fates: [['kimi-k3', 'error']] }
        : { starts: true, fates: [['kimi-k3', fate], ['qwen3-coder', fate], ['glm-5.3', fate]], sees: [effect[key] ?? `${UP}${CHAT} kimi-k3`] },
    };
  }),
  {
    // Different provider names (venice-video, openai), so the node accepts both offering kimi-k3 on different terms.
    label: 'a venice-video provider beside an openai one',
    text: JSON.stringify({ seller: { providers: {
      video: { plugin: 'venice-video', services: { 'wan-2.5': { unitBillingModels: videoPricing('venice-video') }, 'kimi-k3': { unitBillingModels: videoPricing('venice-video') } } },
      main: openai({ services: { 'kimi-k3': {}, 'glm-5.3': {} } }),
    } } }),
    expect: { starts: true, fates: [['wan-2.5', 'problem'], ['kimi-k3', 'problem'], ['glm-5.3', 'compared']], sees: [`${UP}${CHAT} glm-5.3`] },
  },
  {
    label: 'an alibaba-video provider with a baseUrl',
    text: JSON.stringify({ seller: { providers: { video: { plugin: '@antseed/provider-alibaba-video', baseUrl: 'https://upstream.example/v1', services: { 'Wan-2.5': { unitBillingModels: videoPricing('fal-video') } } } } } }),
    expect: { starts: true, fates: [['wan-2.5', 'problem']], longestChain: 0 },
  },
  {
    label: 'a venice-video provider without unit pricing (the plugin refuses it)',
    text: JSON.stringify({ seller: { providers: { video: { plugin: 'venice-video', services: { 'wan-2.5': {} } }, main: openai({ services: { 'glm-5.3': {} } }) } } }),
    expect: { starts: false, refusal: /^provider video: Missing venice-video unit pricing for wan-2\.5$/ },
  },
  {
    // Same terms on both, so only the video rule refuses them: a video job stays with the upstream that accepted it.
    label: 'two venice-video providers offering one video service (the node allows one upstream per name)',
    text: JSON.stringify({ seller: { providers: {
      a: { plugin: 'venice-video', services: { 'wan-2.5': { unitBillingModels: videoPricing('venice-video') } } },
      b: { plugin: 'venice-video', baseUrl: 'https://upstream.example/v1', services: { 'wan-2.5': { unitBillingModels: videoPricing('venice-video') } } },
    } } }),
    expect: { starts: false, refusal: /^node: Providers sharing the name "venice-video" both offer the video service "wan-2\.5"/ },
  },
  {
    label: 'fallback sends the plain id while the primary sends an alias',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api', services: { 'kimi-k3': { upstreamModel: 'kimi-k3' } } }] }) } } }),
    expect: { starts: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}${CHAT} moonshotai/kimi-k3`, `${BK}${CHAT} kimi-k3`], longestChain: 2 },
  },
  {
    label: 'a chain of seven fallbacks, every one reached',
    text: JSON.stringify({ seller: { providers: { main: openai({
      services: { 'kimi-k3': { upstreamModel: 'moonshotai/kimi-k3' } },
      fallbackUpstreams: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ baseUrl: `https://backup.example/f${n}`, ...(n % 2 === 0 ? { services: { 'kimi-k3': { upstreamModel: `kimi-k3-f${n}` } } } : {}) })),
    }) } } }),
    expect: {
      starts: true,
      fates: [['kimi-k3', 'compared']],
      sees: [`https://backup.example/f6${CHAT} kimi-k3-f6`, `https://backup.example/f7${CHAT} moonshotai/kimi-k3`],
      longestChain: 8,
    },
  },
  {
    label: 'Venice: the edit model equals the service\'s upstreamModel',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { upstreamModel: 'qwen-image-2', imageEditModel: 'qwen-image-2' } }, fallbackUpstreams: [{ baseUrl: 'https://backup.example/api' }] } } } }),
    expect: { starts: true, fates: [['qwen-image', 'compared']], sees: [`${VENICE}${CHAT} qwen-image-2`, `${VENICE}/v1/image/edit qwen-image-2`, `${BK}${CHAT} qwen-image-2`, `${BK}/v1/image/edit qwen-image-2`] },
  },
  {
    label: 'two Venice providers: one\'s edit model equals the other\'s ordinary model for the same service',
    text: JSON.stringify({ seller: { providers: {
      a: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { imageEditModel: 'qwen/qwen-image' } } },
      b: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { upstreamModel: 'qwen/qwen-image', imageEditModel: 'qwen-image-edit' } } },
    } } }),
    expect: { starts: true, fates: [['qwen-image', 'compared']], sees: [`${VENICE}${CHAT} qwen-image`, `${VENICE}${CHAT} qwen/qwen-image`, `${VENICE}/v1/image/edit qwen/qwen-image`, `${VENICE}/v1/image/edit qwen-image-edit`] },
  },
  {
    label: 'a Venice edit model equal to another provider\'s ordinary model for the same service: the node refuses the set (one provider name, different terms)',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { imageEditModel: 'qwen/qwen-image' } } }, main: openai({ services: { 'qwen-image': { upstreamModel: 'qwen/qwen-image' } } }) } } }),
    expect: { starts: false, refusal: /^node: Providers sharing the name "openai" offer "qwen-image" with different/ },
  },
  {
    label: 'a Venice edit model equal to another provider\'s ordinary model for another service',
    text: JSON.stringify({ seller: { providers: { venice: { plugin: 'openai', baseUrl: VENICE, services: { 'qwen-image': { imageEditModel: 'z-ai/glm-5.3' } } }, main: openai({ services: { 'glm-5.3': { upstreamModel: 'z-ai/glm-5.3' } } }) } } }),
    expect: { starts: true, fates: [['qwen-image', 'compared'], ['glm-5.3', 'compared']], sees: [`${VENICE}/v1/image/edit z-ai/glm-5.3`, `${UP}${CHAT} z-ai/glm-5.3`, `${UP}/v1/images/edits z-ai/glm-5.3`] },
  },
  {
    label: 'pathRewrite with a 300-character key, accepted and driven',
    text: JSON.stringify({ seller: { providers: { main: openai({ services: { 'kimi-k3': {} }, pathRewrite: { [`/v1/${'a'.repeat(296)}`]: '/v4/long' } }) } } }),
    expect: { starts: true, rules: true, fates: [['kimi-k3', 'compared']], sees: [`${UP}/v4/long kimi-k3`] },
  },
  {
    // JSON sends the lone surrogate as written; the multipart edit encodes it as U+FFFD. The derivation fails.
    label: 'upstreamModel with an unpaired surrogate',
    text: '{"seller":{"providers":{"main":{"plugin":"openai","baseUrl":"https://upstream.example/v1","services":{"kimi-k3":{"upstreamModel":"kimi-k3-\\ud800-x"}}}}}}',
    expect: { starts: true, fates: [['kimi-k3', 'error']], sees: [`${UP}${CHAT} kimi-k3-\ud800-x`, `${UP}/v1/images/edits kimi-k3-�-x`] },
  },
  {
    label: 'Venice edit model with a character outside the BMP, sent as multipart',
    text: '{"seller":{"providers":{"venice":{"plugin":"openai","baseUrl":"https://api.venice.ai/api","services":{"qwen-image":{"imageEditModel":"qwen-image-edit-\\ud835\\udd38"}}}}}}',
    expect: { starts: true, fates: [['qwen-image', 'compared']], sees: [`${VENICE}/v1/image/edit qwen-image-edit-\u{1d538}`, `${VENICE}/v1/image/multi-edit qwen-image-edit-\u{1d538}`] },
  },
];

// ── The tests ──────────────────────────────────────────────────────────────────────────────────────────────────────

const RANDOM_SEEDS = Array.from({ length: 300 }, (_, i) => 1000 + i * 7919);

interface Tally {
  cases: number;
  /** Every provider plugin was built. */
  constructed: number;
  /** Built, but the node refuses the provider set. */
  nodeRefused: number;
  /** Built and accepted by the node: requests were driven. */
  started: number;
  /** Not started, for any reason (config, plugin or node). */
  refused: number;
  /** Started cases where one model went out both as a Venice edit and as another request of the same service. */
  editModelShared: number;
  rulesAccept: number;
  startedAndAccepted: number;
  derivationError: number;
  anyFailClosed: number;
  sent: number;
  fallbackSent: number;
  /** Services whose real and derived route sets were compared in full (seller started, derivation did not fail closed). */
  servicesCompared: number;
  /** The same, for configs the seller rules accept. */
  servicesComparedAccepted: number;
}
const tally: Tally = {
  cases: 0, constructed: 0, nodeRefused: 0, started: 0, refused: 0, editModelShared: 0, rulesAccept: 0, startedAndAccepted: 0, derivationError: 0,
  anyFailClosed: 0, sent: 0, fallbackSent: 0, servicesCompared: 0, servicesComparedAccepted: 0,
};

function count(outcome: CaseOutcome): void {
  tally.cases += 1;
  if (outcome.constructed) tally.constructed += 1;
  if (outcome.constructed && !outcome.started) tally.nodeRefused += 1;
  if (outcome.started) tally.started += 1;
  else tally.refused += 1;
  if (outcome.editModelShared) tally.editModelShared += 1;
  if (outcome.rulesAccept) tally.rulesAccept += 1;
  if (outcome.started && outcome.rulesAccept) tally.startedAndAccepted += 1;
  if (outcome.derivationFailedClosed) tally.derivationError += 1;
  if (outcome.anyServiceFailedClosed) tally.anyFailClosed += 1;
  tally.sent += outcome.sent;
  tally.fallbackSent += outcome.fallbackSent;
  tally.servicesCompared += outcome.compared;
  if (outcome.rulesAccept) tally.servicesComparedAccepted += outcome.compared;
}

/** Failure text for one case: the two properties and the inject kept apart, with what the seller rules say. */
function failures(input: CaseInput, outcome: CaseOutcome): string[] {
  const where = `${describeCase(input)}\nseller rules: ${outcome.rulesAccept ? 'ACCEPT' : 'reject'}; seller ${outcome.started ? 'starts' : 'refuses'}`;
  const out: string[] = [];
  if (outcome.other.length > 0) out.push(`HARNESS/OTHER in ${where}\n  ${outcome.other.join('\n  ')}`);
  if (outcome.missed.length > 0) out.push(`NOTHING MISSED violated (a request no derived route predicts) in ${where}\n  ${outcome.missed.join('\n  ')}`);
  if (outcome.extra.length > 0) out.push(`NOTHING EXTRA violated (derived and real route sets differ) in ${where}\n  ${outcome.extra.join('\n  ')}`);
  if (outcome.inject.length > 0) out.push(`BODY INJECT differs in ${where}\n  ${outcome.inject.join('\n  ')}`);
  return out;
}

describe('seller routes: real seller start-up and relay versus deriveSellerRoutes', () => {
  it('the harness records the real routes of a plain config', async () => {
    const text = HAND_CASES[0]!.text;
    resetEnv({});
    silenceConsole();
    globalThis.fetch = stubFetch as typeof fetch;
    const caseDir = join(ROOT, 'sanity');
    mkdirSync(caseDir, { recursive: true });
    let real: RealResult;
    try {
      real = await runReal(JSON.parse(text), text, {}, caseDir);
    } finally {
      globalThis.fetch = ORIGINAL_FETCH;
      restoreConsole();
      restoreEnv();
    }
    expect(real.refusal).toBeUndefined();
    const pairs = new Set(real.sent.map((s) => `${s.kind} ${s.url} ${s.model}`));
    expect(pairs).toContain('chat https://upstream.example/v1/v1/chat/completions moonshotai/kimi-k3');
    expect(pairs).toContain('chat https://upstream.example/v1/v1/chat/completions glm-5.3');
    // A request that names the service only in `service` goes out with the same alias.
    expect(new Set(real.sent.filter((s) => s.named === 'service' && s.service === 'kimi-k3').map((s) => `${s.url} ${s.model}`)))
      .toEqual(new Set(['https://upstream.example/v1/v1/chat/completions moonshotai/kimi-k3']));
    expect(real.strays).toEqual([]);
  });

  for (const hand of HAND_CASES) {
    it(`differential, hand-written: ${hand.label}`, async () => {
      const input: CaseInput = { label: hand.label, config: JSON.parse(hand.text), text: hand.text, env: hand.env ?? {} };
      const outcome = await runCase(input);
      count(outcome);
      expect(failures(input, outcome)).toEqual([]);
      expect(unmetExpectations(hand.expect, outcome), describeCase(input)).toEqual([]);
    });
  }

  it(`differential: for ${RANDOM_SEEDS.length} generated configs, the routes the real loader, seller start-up and relay take equal the derived routes`, async () => {
    const all: string[] = [];
    for (const seed of RANDOM_SEEDS) {
      const { config, text, env } = genConfig(seed);
      const input: CaseInput = { label: 'generated', seed, config, text, env };
      const outcome = await runCase(input);
      count(outcome);
      all.push(...failures(input, outcome));
    }
    expect(all.slice(0, 15), `${all.length} failing generated case(s); first 15 shown`).toEqual([]);
  });

  it('the generated and hand-written configs cover started, refused and fail-closed sellers', () => {
    process.stdout.write(`\n[seller-routes differential] ${JSON.stringify(tally)}\n`);
    expect(tally.cases).toBeGreaterThan(RANDOM_SEEDS.length);
    expect(tally.started).toBeGreaterThanOrEqual(tally.cases * 0.5);
    expect(tally.refused).toBeGreaterThanOrEqual(50);
    expect(tally.nodeRefused).toBeGreaterThanOrEqual(1);
    expect(tally.editModelShared).toBeGreaterThanOrEqual(3);
    expect(tally.startedAndAccepted).toBeGreaterThanOrEqual(120);
    expect(tally.anyFailClosed).toBeGreaterThanOrEqual(100);
    expect(tally.fallbackSent).toBeGreaterThanOrEqual(1000);
    expect(tally.servicesComparedAccepted).toBeGreaterThanOrEqual(120);
  });
});
