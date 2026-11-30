import type {
  DomainVerificationConfig,
  DomainVerificationMethod,
  GithubVerificationConfig,
  HierarchicalPricingConfig,
  AntseedConfig,
  SellerFreeTierCLIConfig,
  SellerProviderConfig,
  SellerServiceConfig,
  TokenPricingUsdPerMillion,
} from './types.js';
import { FREE_TIER_MOVED_CONVERSATIONS_MODES, MAX_FREE_TIER_DELEGATIONS, MAX_SERVICE_NAME_LENGTH, SellerFreeTierLimiter, validateFreeTierStakeTiers, type ServiceUnitBillingModelsV1 } from '@antseed/node';
import { validateServiceMetadata } from './service-metadata.js';
import { parseHostPort } from './public-address.js';
import { appendVerifierConfigErrors } from '../verifier/config-schema.js';
import { sellerAlertsErrors } from './seller-alerts.js';
import { knownUpstreamModels, requiredUnitBillingProtocol, requiresHttpsBaseUrl, videoProviderName } from '../plugins/registry.js';
import { isSecureVideoBaseUrl, normalizeServiceModelMap, parseServiceAliasMap, serviceAliasGroups, serviceAliasKey, parseServiceUnitBillingModelsJson, UNIT_BILLING_MODELS_CONFIG_FIELD } from '@antseed/provider-core';

const BUYER_PEER_ID_PATTERN = /^(0x)?[0-9a-fA-F]{40}$/;

const SERVICE_CATEGORY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const MAX_PUBLIC_ADDRESS_LENGTH = 255;
const MAX_DOMAIN_VERIFICATION_CLAIMS = 5;
const MAX_DOMAIN_LENGTH = 253;
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_VERIFICATION_METHODS = new Set<DomainVerificationMethod>(['dns-txt', 'https-well-known']);
const MAX_GITHUB_VERIFICATION_CLAIMS = 5;
const MAX_GITHUB_USERNAME_LENGTH = 39;
const MAX_GITHUB_REPOSITORY_LENGTH = 100;
const GITHUB_USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const GITHUB_REPOSITORY_PATTERN = /^[a-z0-9._-]+$/;
const VERIFICATION_NAMESPACES = new Set(['domains', 'github']);
const MIN_SELLER_UPLOAD_BODY_BYTES = 1024 * 1024;
const MIN_BUYER_PEER_REFRESH_INTERVAL_MS = 1_000;
export const MIN_BUYER_METADATA_FETCH_TIMEOUT_MS = 100;
export const MIN_BUYER_MAX_STREAM_DURATION_MS = 1;
const PEER_ID_PATTERN = /^(?:0x)?[0-9a-f]{40}$/i;

function validatePricingLeaf(
  path: string,
  value: TokenPricingUsdPerMillion,
  errors: string[]
): void {
  if (!Number.isFinite(value.inputUsdPerMillion) || value.inputUsdPerMillion < 0) {
    errors.push(`${path}.inputUsdPerMillion must be a non-negative finite number`);
  }
  if (!Number.isFinite(value.outputUsdPerMillion) || value.outputUsdPerMillion < 0) {
    errors.push(`${path}.outputUsdPerMillion must be a non-negative finite number`);
  }
  if (value.cachedInputUsdPerMillion != null && (!Number.isFinite(value.cachedInputUsdPerMillion) || value.cachedInputUsdPerMillion < 0)) {
    errors.push(`${path}.cachedInputUsdPerMillion must be a non-negative finite number`);
  }
}

/**
 * Why buyers would skip this seller price, or null. A cached-input price above
 * the input price makes the whole offer invalid to a buyer (router-local), so
 * the model gets no requests.
 */
export function cachedPriceProblem(label: string, pricing: Partial<TokenPricingUsdPerMillion> | undefined): string | null {
  const cached = pricing?.cachedInputUsdPerMillion;
  const input = pricing?.inputUsdPerMillion;
  if (typeof cached !== 'number' || typeof input !== 'number' || !(cached > input)) return null;
  return `${label}: cached-input price $${cached} per 1M tokens is above the input price $${input}. `
    + 'Buyers skip an offer priced like this, so it gets no requests. '
    + 'Set the cached-input price at or below the input price, or leave it out to bill cached input at the input price.';
}

/** Every seller price buyers would skip, one line each (see `cachedPriceProblem`). */
export function sellerCachedPriceProblems(providers: Record<string, SellerProviderConfig>): string[] {
  const problems: string[] = [];
  for (const [providerName, providerCfg] of Object.entries(providers)) {
    const providerProblem = cachedPriceProblem(`${providerName} default prices`, providerCfg.defaults);
    if (providerProblem) problems.push(providerProblem);
    for (const [serviceId, serviceCfg] of Object.entries(providerCfg.services ?? {})) {
      const serviceProblem = cachedPriceProblem(`${providerName}/${serviceId}`, serviceCfg.pricing);
      if (serviceProblem) problems.push(serviceProblem);
    }
  }
  return problems;
}

/**
 * Every service of a plugin that needs unit pricing without it for that plugin's protocol, one line each: the seller
 * refuses to start with one. Pricing comes as at start (see `startingUnitPricing`). `env` is the seller's environment;
 * null when it can't be read (a dashboard beside a seller started elsewhere), and then a provider whose pricing would
 * come only from that environment is not judged.
 */
/** The services the config itself leaves unpriced, judged without any environment (see `sellerUnitPricingProblems`). */
export function configUnitPricingProblems(providers: Record<string, SellerProviderConfig>): string[] {
  return sellerUnitPricingProblems(providers, null);
}

export function sellerUnitPricingProblems(providers: Record<string, SellerProviderConfig>, env: NodeJS.ProcessEnv | null = process.env): string[] {
  return unpricedServices(providers, env ? environmentUnitPricing(env) : null)
    .map(({ provider, service, protocol }) => `${provider}/${service} needs unit pricing for the ${protocol} protocol, or the seller refuses to start`);
}

type UnitPricingMap = ServiceUnitBillingModelsV1;

/** `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON` from `env`, read as the plugin reads it (a map it would refuse prices nothing). */
function environmentUnitPricing(env: NodeJS.ProcessEnv): UnitPricingMap {
  try {
    return parseServiceUnitBillingModelsJson(env[UNIT_BILLING_MODELS_CONFIG_FIELD.key]) ?? {};
  } catch {
    return {};
  }
}

interface UnpricedService {
  provider: string;
  service: string;
  protocol: string;
}

/**
 * A provider's services as `seller start` passes them to the plugin: it drops a disabled service before start, so
 * turning one on is what adds a problem.
 */
function enabledServices(providerCfg: SellerProviderConfig): Record<string, SellerServiceConfig> {
  return Object.fromEntries(Object.entries(providerCfg.services ?? {}).filter(([, service]) => service.enabled !== false));
}

function unpricedServices(providers: Record<string, SellerProviderConfig>, envPricing: UnitPricingMap | null): UnpricedService[] {
  const unpriced: UnpricedService[] = [];
  for (const [provider, providerCfg] of Object.entries(providers)) {
    const protocol = requiredUnitBillingProtocol(providerCfg.plugin?.trim() ?? '');
    if (!protocol) continue;
    const enabled = enabledServices(providerCfg);
    const pricing = startingUnitPricing(enabled, envPricing);
    if (!pricing) continue;
    for (const service of Object.keys(enabled)) {
      if (!pricing[service]?.[protocol]) unpriced.push({ provider, service, protocol });
    }
  }
  return unpriced;
}

/** The services' own `unitBillingModels` by service id, as `seller start` passes them to the plugin. */
export function inlineUnitPricing(services: Record<string, SellerServiceConfig> | undefined): Record<string, NonNullable<SellerServiceConfig['unitBillingModels']>> {
  const pricing: Record<string, NonNullable<SellerServiceConfig['unitBillingModels']>> = {};
  for (const [serviceId, service] of Object.entries(services ?? {})) {
    if (service.unitBillingModels) pricing[serviceId] = service.unitBillingModels;
  }
  return pricing;
}

/**
 * The unit pricing a provider's plugin starts with: its services' own pricing when any has some, which replaces the
 * environment's map, and otherwise that map. Undefined when the pricing would come from an environment that can't be
 * read (`envPricing` null).
 */
function startingUnitPricing(enabled: Record<string, SellerServiceConfig>, envPricing: UnitPricingMap | null): UnitPricingMap | undefined {
  const inline = inlineUnitPricing(enabled);
  if (Object.keys(inline).length > 0) return inline;
  return envPricing ?? undefined;
}

const ALIAS_MAP_KEY = 'ANTSEED_SERVICE_ALIAS_MAP_JSON';

/**
 * The services' own `upstreamModel`s that differ from their id, by service id, as `seller start` passes them to the
 * plugin: trimmed first, as the config loader trims them, so a padded identity mapping is none.
 */
export function inlineServiceAliases(services: Record<string, SellerServiceConfig> | undefined): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const [serviceId, service] of Object.entries(services ?? {})) {
    const model = service.upstreamModel?.trim();
    if (model && model !== serviceId) aliases[serviceId] = model;
  }
  return aliases;
}

/**
 * The alias map a provider's plugin starts with, read as the plugin reads it (keys trimmed and lowercased): its enabled
 * services' own aliases, which replace the environment's whole `ANTSEED_SERVICE_ALIAS_MAP_JSON`, and otherwise that map.
 * `unknown` when it would come from an environment that can't be read (`env` null); `invalid` when from one whose map
 * the plugin refuses, so it would not start.
 */
function startingAliasMap(enabled: Record<string, SellerServiceConfig>, env: NodeJS.ProcessEnv | null): Record<string, string> | 'unknown' | 'invalid' {
  const inline = inlineServiceAliases(enabled);
  if (Object.keys(inline).length > 0) return normalizeServiceModelMap(inline, ALIAS_MAP_KEY) ?? {};
  if (!env) return 'unknown';
  try {
    return parseServiceAliasMap(env[ALIAS_MAP_KEY]) ?? {};
  } catch {
    return 'invalid';
  }
}

/**
 * Something `seller start` would refuse in a config. `unserved-model`: a service mapped to a model its plugin doesn't
 * serve, which the seller's own alias map may decide; `shared-video`: a video service several providers of one plugin
 * offer, refused only when more than one starts (`--provider` may start one); `other`: anything else. `group` names a
 * problem shared by several members (the providers of a shared offer, a provider's services that differ only by case),
 * so an edit that only takes members out of it adds nothing.
 */
export interface SellerStartProblem {
  kind: 'unserved-model' | 'shared-video' | 'other';
  text: string;
  group?: { key: string; members: readonly string[] };
}

/** `a`, `a and b`, or `a, b and c`. */
function listed(items: readonly string[]): string {
  return items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

/**
 * What the seller would refuse at start, beyond pricing, in the providers' enabled services (`seller start` drops a
 * disabled one, so turning it on is what adds the problem):
 * - a service ID longer than a seller announces, blank, with leading or trailing spaces (the plugin trims them, and then
 *   finds no price or alias under the ID) or with a comma (it splits the ID in two in the list the plugin gets);
 * - for a plugin that serves only the models it knows (`knownModels` in the registry): a service mapped, through the
 *   alias map it starts with, to another model; two services whose IDs differ only by case, which share one alias entry;
 *   an environment alias map the plugin can't read;
 * - for a plugin that sends its key to its base URL (`httpsOnly`): a base URL it can't start on or send its key to;
 * - one video service offered by two of `providers` with one video plugin: a video job stays with the upstream that took it.
 * With `env` null only what the config itself decides counts: a service mapped by the environment's alias map is left out.
 */
export function sellerStartProblems(providers: Record<string, SellerProviderConfig>, env: NodeJS.ProcessEnv | null = null): SellerStartProblem[] {
  const problems: SellerStartProblem[] = [];
  const other = (text: string) => problems.push({ kind: 'other', text });
  /** The providers offering each video service, by the plugin name the seller keys video offers by. */
  const videoOffers = new Map<string, { service: string; videoName: string; providers: string[] }>();
  for (const [provider, providerCfg] of Object.entries(providers)) {
    const plugin = providerCfg.plugin?.trim() ?? '';
    const videoName = videoProviderName(plugin);
    const enabled = enabledServices(providerCfg);
    for (const service of Object.keys(enabled)) {
      if (service.length > MAX_SERVICE_NAME_LENGTH) other(`${provider}/${service} is longer than ${MAX_SERVICE_NAME_LENGTH} characters, the most a seller announces`);
      if (service.trim() !== service || service === '') other(`${provider}/"${service}" is blank or has leading or trailing spaces, which its plugin drops, so it finds no price or upstream model under the ID; rename it`);
      if (service.includes(',')) other(`${provider}/${service} contains a comma, so its plugin would get it as two services (seller start passes them as a comma-separated list); rename it`);
      if (!videoName) continue;
      const key = `${videoName}\u0000${service}`;
      const offer = videoOffers.get(key) ?? { service, videoName, providers: [] };
      offer.providers.push(provider);
      videoOffers.set(key, offer);
    }
    const baseUrl = providerCfg.baseUrl?.trim();
    if (requiresHttpsBaseUrl(plugin) && baseUrl && !isSecureVideoBaseUrl(baseUrl)) {
      other(`${provider}'s base URL must be https (plain http only to this machine), without credentials, query or fragment, since its key and buyer media go there; the seller refuses to start otherwise`);
    }
    const known = knownUpstreamModels(plugin);
    if (known) problems.push(...upstreamModelProblems(provider, enabled, known, env));
  }
  for (const [key, { service, videoName, providers: offering }] of videoOffers) {
    if (offering.length < 2) continue;
    problems.push({
      kind: 'shared-video',
      group: { key: `offer\u0000${key}`, members: offering },
      text: `${listed(offering.map((provider) => `${provider}/${service}`))} ${offering.length === 2 ? 'both' : 'all'} offer the video service ${service} through ${videoName}, and the seller refuses to start more than one of them, since a video job stays with the upstream that took it; start one of them (--provider) or offer it from one`,
    });
  }
  return problems;
}

/**
 * The provider among `providers` that offers `service` (enabled) as a video service of the same plugin as `plugin`, if
 * any: the seller keys a video offer by its plugin's name, so it refuses to start that provider beside a second one.
 */
export function videoOfferedBy(providers: Record<string, SellerProviderConfig>, plugin: string, service: string): string | undefined {
  const name = videoProviderName(plugin);
  if (!name) return undefined;
  return Object.entries(providers).find(([, providerCfg]) => videoProviderName(providerCfg.plugin?.trim() ?? '') === name && Object.hasOwn(enabledServices(providerCfg), service))?.[0];
}

function upstreamModelProblems(provider: string, enabled: Record<string, SellerServiceConfig>, known: readonly string[], env: NodeJS.ProcessEnv | null): SellerStartProblem[] {
  const problems: SellerStartProblem[] = [];
  // The alias map is keyed case-blind: two such services would share one model, and the plugin refuses them.
  for (const twins of serviceAliasGroups(Object.keys(enabled))) {
    problems.push({
      kind: 'other',
      group: { key: `case\u0000${provider}\u0000${serviceAliasKey(twins[0]!)}`, members: twins },
      text: `${listed(twins.map((service) => `${provider}/${service}`))} differ only by case, so they would share one model alias and the seller refuses to start; rename ${twins.length === 2 ? 'one' : 'all but one'}`,
    });
  }
  const aliases = startingAliasMap(enabled, env);
  if (aliases === 'unknown') return problems;
  if (aliases === 'invalid') {
    // The value itself is left out: it is the seller's environment.
    if (Object.keys(enabled).length > 0) problems.push({ kind: 'other', text: `${provider} would read ${ALIAS_MAP_KEY} from the seller's environment, which is not a valid alias map, so the seller refuses to start; fix that variable or set each service's upstream model` });
    return problems;
  }
  for (const service of Object.keys(enabled)) {
    const upstream = aliases[serviceAliasKey(service)] ?? service;
    if (known.includes(upstream)) continue;
    // The plugin is left out of the text: respelling it (alias or package) is not a new problem.
    problems.push({ kind: 'unserved-model', text: `${provider}/${service} maps to ${upstream}, which its plugin does not serve, so the seller refuses to start; set its upstream model to one of ${known.join(', ')}` });
  }
  return problems;
}

/**
 * The problems `sellerStartProblems` finds after a seller config edit that it did not find before. A problem shared by a
 * group counts only when the edit adds a member to the group: one that only takes members out of it adds nothing.
 */
export function startProblemsAdded(
  before: Record<string, SellerProviderConfig>,
  after: Record<string, SellerProviderConfig>,
  env: NodeJS.ProcessEnv | null,
): SellerStartProblem[] {
  const earlier = sellerStartProblems(before, env);
  const membersBefore = new Map(earlier.flatMap((problem) => problem.group ? [[problem.group.key, new Set(problem.group.members)] as const] : []));
  const texts = new Set(earlier.map((problem) => problem.text));
  return sellerStartProblems(after, env).filter((problem) => {
    if (!problem.group) return !texts.has(problem.text);
    const before = membersBefore.get(problem.group.key);
    return !before || problem.group.members.some((member) => !before.has(member));
  });
}

/**
 * The problems `check` finds after a seller config edit that it did not find
 * before. Only problems the edit adds count, so a bad price saved earlier never
 * blocks changing something else.
 */
export function problemsAdded(
  check: (providers: Record<string, SellerProviderConfig>) => string[],
  before: Record<string, SellerProviderConfig>,
  after: Record<string, SellerProviderConfig>,
): string[] {
  return addedEntries(check(before), check(after), (problem) => problem);
}

/** The entries of `after` whose key no entry of `before` has. */
function addedEntries<T>(before: readonly T[], after: readonly T[], key: (entry: T) => string): T[] {
  const existing = new Set(before.map(key));
  return after.filter((entry) => !existing.has(key(entry)));
}

/**
 * Refuses a CLI seller config edit that adds a price buyers would skip, a service the config itself leaves unpriced
 * (its other services' prices replace the environment's), or anything else the seller would refuse to start on
 * (`sellerStartProblems`).
 * A service priced by neither the config nor this shell's environment may still be priced in the seller's own
 * environment, and two providers sharing a video service may each be started alone (`--provider`), so those are only
 * warnings; the returned lines are the warnings.
 */
export function assertNoNewSellerServiceProblems(before: Record<string, SellerProviderConfig>, after: Record<string, SellerProviderConfig>): string[] {
  const unpriced = problemsAdded(configUnitPricingProblems, before, after);
  const fromConfig = startProblemsAdded(before, after, null);
  const unserved = fromConfig.filter((problem) => problem.kind !== 'shared-video').map((problem) => problem.text);
  const lines = [
    ...unserved,
    ...problemsAdded(sellerCachedPriceProblems, before, after),
    ...unpriced,
    ...(unpriced.length > 0 ? ['Set it with `antseed config seller add-service --unit-billing-models`, or as `unitBillingModels` on the service.'] : []),
  ];
  if (lines.length > 0) throw new Error(lines.join('\n'));
  // By protocol too: a service whose plugin now needs another protocol's pricing is a new gap.
  const key = ({ provider, service, protocol }: UnpricedService) => `${provider}/${service}/${protocol}`;
  const envPricing = environmentUnitPricing(process.env);
  // A model this shell's alias map leaves unserved may still be mapped by the seller's own environment.
  const seen = new Set(fromConfig.map((problem) => problem.text));
  const unservedHere = startProblemsAdded(before, after, process.env)
    .filter((problem) => !seen.has(problem.text))
    .map(({ kind, text }) => kind === 'unserved-model' ? `${text}, unless the seller's own ${ALIAS_MAP_KEY} maps it to one` : `${text}, if the seller's own environment matches this shell's`);
  return [
    ...fromConfig.filter((problem) => problem.kind === 'shared-video').map((problem) => problem.text),
    ...unservedHere,
    ...addedEntries(unpricedServices(before, envPricing), unpricedServices(after, envPricing), key)
      .map((entry) => `${entry.provider}/${entry.service} has no ${entry.protocol} unit pricing in the config; the seller starts only if its environment's ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON prices it`),
  ];
}

function validateHierarchicalPricing(
  path: string,
  pricing: HierarchicalPricingConfig,
  errors: string[]
): void {
  validatePricingLeaf(`${path}.defaults`, pricing.defaults, errors);
}

function validateCategoryList(
  path: string,
  tags: string[] | undefined,
  errors: string[],
): void {
  if (!tags) return;
  if (!Array.isArray(tags) || tags.length === 0) {
    errors.push(`${path} must be a non-empty string array when provided`);
    return;
  }
  const seen = new Set<string>();
  for (let i = 0; i < tags.length; i += 1) {
    const rawTag = tags[i];
    if (typeof rawTag !== 'string') {
      errors.push(`${path}[${i}] must be a string`);
      continue;
    }
    const tag = rawTag.trim().toLowerCase();
    if (tag.length === 0) {
      errors.push(`${path}[${i}] must not be empty`);
      continue;
    }
    if (!SERVICE_CATEGORY_PATTERN.test(tag)) {
      errors.push(`${path}[${i}] must use lowercase letters, digits, or hyphen`);
    }
    if (seen.has(tag)) {
      errors.push(`${path}[${i}] is duplicated`);
    }
    seen.add(tag);
  }
}

function validateFallbackUpstreams(
  path: string,
  providerCfg: SellerProviderConfig,
  errors: string[],
): void {
  for (const [index, fallback] of (providerCfg.fallbackUpstreams ?? []).entries()) {
    const fallbackPath = `${path}[${index}]`;
    if (!/^https?:\/\//i.test(fallback.baseUrl) || !URL.canParse(fallback.baseUrl)) {
      errors.push(`${fallbackPath}.baseUrl must be an http(s) URL`);
    }
    if (fallback.apiKeyEnv !== undefined && fallback.apiKeyEnv.length === 0) {
      errors.push(`${fallbackPath}.apiKeyEnv must be a non-empty string when provided`);
    }
    if (fallback.services === undefined) continue;
    if (Object.keys(fallback.services).length === 0) {
      errors.push(`${fallbackPath}.services must list at least one service when provided`);
    }
    for (const [serviceId, serviceCfg] of Object.entries(fallback.services)) {
      if (!(serviceId in providerCfg.services)) {
        errors.push(`${fallbackPath}.services.${serviceId} is not a service of this provider`);
      }
      if (serviceCfg.upstreamModel !== undefined && serviceCfg.upstreamModel.length === 0) {
        errors.push(`${fallbackPath}.services.${serviceId}.upstreamModel must be a non-empty string when provided`);
      }
    }
  }
}

const OPENAI_PLUGINS = new Set(['openai', '@antseed/provider-openai']);
/** The fal image plugin maps each service to its fal edit endpoint. */
const FAL_IMAGE_PLUGINS = new Set(['fal-image', '@antseed/provider-fal-image']);

/** Venice image edits need the openai plugin pointed at Venice, which it detects from the base URL. */
function isVeniceOpenAiProvider(providerCfg: SellerProviderConfig): boolean {
  if (!OPENAI_PLUGINS.has(providerCfg.plugin?.trim())) return false;
  try {
    const host = new URL(providerCfg.baseUrl ?? '').hostname.toLowerCase();
    return host === 'venice.ai' || host.endsWith('.venice.ai');
  } catch {
    return false;
  }
}

function validateSellerProviders(
  path: string,
  providers: Record<string, SellerProviderConfig>,
  errors: string[],
): void {
  for (const [providerName, providerCfg] of Object.entries(providers)) {
    const providerPath = `${path}.${providerName}`;
    if (typeof providerCfg.plugin !== 'string' || providerCfg.plugin.trim().length === 0) {
      errors.push(`${providerPath}.plugin must be a non-empty string`);
    }
    if (providerCfg.defaults) {
      validatePricingLeaf(`${providerPath}.defaults`, providerCfg.defaults, errors);
    }
    if (providerCfg.baseUrl !== undefined) {
      try {
        // eslint-disable-next-line no-new
        new URL(providerCfg.baseUrl);
      } catch {
        errors.push(`${providerPath}.baseUrl must be a valid URL`);
      }
    }
    validateFallbackUpstreams(`${providerPath}.fallbackUpstreams`, providerCfg, errors);
    for (const [serviceId, serviceCfg] of Object.entries(providerCfg.services)) {
      const servicePath = `${providerPath}.services.${serviceId}`;
      if (serviceCfg.upstreamModel !== undefined && serviceCfg.upstreamModel.trim().length === 0) {
        errors.push(`${servicePath}.upstreamModel must be a non-empty string when provided`);
      }
      if (serviceCfg.imageEditModel !== undefined && serviceCfg.imageEditModel.trim().length === 0) {
        errors.push(`${servicePath}.imageEditModel must be a non-empty string when provided`);
      } else if (serviceCfg.imageEditModel !== undefined && !isVeniceOpenAiProvider(providerCfg) && !FAL_IMAGE_PLUGINS.has(providerCfg.plugin?.trim())) {
        errors.push(`${servicePath}.imageEditModel requires the fal-image plugin or the openai plugin with a Venice baseUrl (https://api.venice.ai/api)`);
      }
      if (serviceCfg.extraProtocols !== undefined && !OPENAI_PLUGINS.has(providerCfg.plugin?.trim())) {
        errors.push(`${servicePath}.extraProtocols requires the openai plugin`);
      }
      if (serviceCfg.pricing) {
        validatePricingLeaf(`${servicePath}.pricing`, serviceCfg.pricing, errors);
      }
      validateCategoryList(`${servicePath}.categories`, serviceCfg.categories, errors);
      errors.push(...validateServiceMetadata(servicePath, serviceCfg));
    }
  }
}

function parsePublicAddress(value: string): { host: string; port: number } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PUBLIC_ADDRESS_LENGTH) {
    return null;
  }
  return parseHostPort(trimmed);
}

function isValidDomainName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_DOMAIN_LENGTH) return false;
  if (value.includes('..') || value.endsWith('.')) return false;
  const labels = value.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_PATTERN.test(label));
}

function validateDomainVerification(
  path: string,
  claims: DomainVerificationConfig[] | undefined,
  errors: string[],
): void {
  if (claims === undefined) return;
  if (!Array.isArray(claims)) {
    errors.push(`${path} must be an array when provided`);
    return;
  }
  if (claims.length === 0) {
    errors.push(`${path} must be a non-empty array when provided`);
    return;
  }
  if (claims.length > MAX_DOMAIN_VERIFICATION_CLAIMS) {
    errors.push(`${path} must contain at most ${MAX_DOMAIN_VERIFICATION_CLAIMS} claims`);
  }
  const domains = new Set<string>();
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i];
    const claimPath = `${path}[${i}]`;
    const domain = typeof claim?.domain === 'string' ? claim.domain.trim().toLowerCase() : '';
    if (!isValidDomainName(domain)) {
      errors.push(`${claimPath}.domain must be a lower-case hostname with at least two labels`);
    } else if (domains.has(domain)) {
      errors.push(`${claimPath}.domain is duplicated`);
    }
    domains.add(domain);

    if (claim?.methods !== undefined) {
      if (!Array.isArray(claim.methods) || claim.methods.length === 0) {
        errors.push(`${claimPath}.methods must be a non-empty array when provided`);
      } else {
        const methods = new Set<string>();
        for (let j = 0; j < claim.methods.length; j += 1) {
          const method = claim.methods[j];
          if (typeof method !== 'string' || !DOMAIN_VERIFICATION_METHODS.has(method as DomainVerificationMethod)) {
            errors.push(`${claimPath}.methods[${j}] must be "dns-txt" or "https-well-known"`);
            continue;
          }
          if (methods.has(method)) {
            errors.push(`${claimPath}.methods[${j}] is duplicated`);
          }
          methods.add(method);
        }
      }
    }
  }
}

function validateGithubVerification(
  path: string,
  claims: GithubVerificationConfig[] | undefined,
  errors: string[],
): void {
  if (claims === undefined) return;
  if (!Array.isArray(claims)) {
    errors.push(`${path} must be an array when provided`);
    return;
  }
  if (claims.length === 0) {
    errors.push(`${path} must be a non-empty array when provided`);
    return;
  }
  if (claims.length > MAX_GITHUB_VERIFICATION_CLAIMS) {
    errors.push(`${path} must contain at most ${MAX_GITHUB_VERIFICATION_CLAIMS} claims`);
  }
  const seen = new Set<string>();
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i];
    const claimPath = `${path}[${i}]`;
    const username = typeof claim?.username === 'string' ? claim.username.trim().toLowerCase() : '';
    if (
      username.length === 0
      || username.length > MAX_GITHUB_USERNAME_LENGTH
      || username.includes('--')
      || !GITHUB_USERNAME_PATTERN.test(username)
    ) {
      errors.push(`${claimPath}.username must be a valid GitHub username`);
    }
    const rawRepository = claim?.repository;
    let repository = '';
    if (rawRepository !== undefined) {
      repository = typeof rawRepository === 'string' ? rawRepository.trim().toLowerCase() : '';
      if (
        repository.length === 0
        || repository.length > MAX_GITHUB_REPOSITORY_LENGTH
        || repository === '.'
        || repository === '..'
        || !GITHUB_REPOSITORY_PATTERN.test(repository)
      ) {
        errors.push(`${claimPath}.repository must be a valid GitHub repository name`);
      }
    }
    const key = `${username}/${repository}`;
    if (seen.has(key)) {
      errors.push(`${claimPath} is duplicated`);
    }
    seen.add(key);
  }
}

function validateVerifications(
  path: string,
  verifications: AntseedConfig['seller']['verifications'],
  errors: string[],
): void {
  if (verifications === undefined) return;
  if (!verifications || typeof verifications !== 'object' || Array.isArray(verifications)) {
    errors.push(`${path} must be an object when provided`);
    return;
  }
  validateDomainVerification(`${path}.domains`, verifications.domains, errors);
  validateGithubVerification(`${path}.github`, verifications.github, errors);
  const unknownKeys = Object.keys(verifications).filter((key) => !VERIFICATION_NAMESPACES.has(key));
  for (const key of unknownKeys) {
    errors.push(`${path}.${key} is not a supported verification namespace`);
  }
  if (verifications.domains === undefined && verifications.github === undefined && unknownKeys.length === 0) {
    errors.push(`${path} must include at least one verification namespace when provided`);
  }
}

function validateBuyerVerifier(
  path: string,
  verifier: AntseedConfig['buyer']['verifier'],
  errors: string[],
): void {
  if (verifier === undefined) return;
  if (!verifier || typeof verifier !== 'object' || Array.isArray(verifier)) {
    errors.push(`${path} must be an object when provided`);
    return;
  }
  for (const key of ['enabled', 'require'] as const) {
    if (verifier[key] !== undefined && typeof verifier[key] !== 'boolean') errors.push(`${path}.${key} must be a boolean`);
  }
  if (verifier.prefer !== undefined && (!Array.isArray(verifier.prefer) || verifier.prefer.some((id) => typeof id !== 'string' || id.trim() === ''))) {
    errors.push(`${path}.prefer must be a list of verifier ids`);
  }
  if (verifier.enabled === false && (verifier.require || (verifier.prefer?.length ?? 0) > 0)) {
    errors.push(`${path}.enabled cannot be false while require or prefer is set`);
  }
}

function validateBuyerVerification(
  path: string,
  verification: AntseedConfig['buyer']['verification'],
  errors: string[],
): void {
  if (verification === undefined) return;
  if (!verification || typeof verification !== 'object' || Array.isArray(verification)) {
    errors.push(`${path} must be an object when provided`);
    return;
  }
  if (
    verification.sampleRate !== undefined &&
    (!Number.isFinite(verification.sampleRate) || verification.sampleRate < 0 || verification.sampleRate > 1)
  ) {
    errors.push(`${path}.sampleRate must be a number in range 0-1`);
  }
  if (
    verification.maxSampleBytes !== undefined &&
    (!Number.isInteger(verification.maxSampleBytes) || verification.maxSampleBytes < 1)
  ) {
    errors.push(`${path}.maxSampleBytes must be an integer >= 1`);
  }
}

/**
 * Validate the full config and return all issues.
 */
export function validateConfig(config: AntseedConfig): string[] {
  const errors: string[] = [];

  validateSellerProviders('seller.providers', config.seller.providers, errors);
  validateHierarchicalPricing('buyer.maxPricing', config.buyer.maxPricing, errors);

  if (!Number.isFinite(config.buyer.minPeerReputation) || config.buyer.minPeerReputation < 0 || config.buyer.minPeerReputation > 100) {
    errors.push('buyer.minPeerReputation must be in range 0-100');
  }

  const routingPreferences = config.buyer.routingPreferences;
  if (typeof routingPreferences.preferFreePeers !== 'boolean') {
    errors.push('buyer.routingPreferences.preferFreePeers must be a boolean');
  }
  if (!Number.isFinite(routingPreferences.maxInputUsdPerMillion) || routingPreferences.maxInputUsdPerMillion < 0) {
    errors.push('buyer.routingPreferences.maxInputUsdPerMillion must be a non-negative finite number');
  }
  if (!Number.isFinite(routingPreferences.minTrustScore) || routingPreferences.minTrustScore < 0 || routingPreferences.minTrustScore > 100) {
    errors.push('buyer.routingPreferences.minTrustScore must be in range 0-100');
  }
  for (const key of ['allowedPeerIds', 'blockedPeerIds'] as const) {
    const peerIds = routingPreferences[key];
    if (!Array.isArray(peerIds) || peerIds.some((peerId) => typeof peerId !== 'string' || !PEER_ID_PATTERN.test(peerId.trim()))) {
      errors.push(`buyer.routingPreferences.${key} must contain only 40-character hex peer IDs`);
    }
  }

  if (!Number.isInteger(config.buyer.proxyPort) || config.buyer.proxyPort < 1 || config.buyer.proxyPort > 65535) {
    errors.push('buyer.proxyPort must be an integer in range 1-65535');
  }

  if (!Number.isInteger(config.buyer.peerRefreshIntervalMs) || config.buyer.peerRefreshIntervalMs < MIN_BUYER_PEER_REFRESH_INTERVAL_MS) {
    errors.push('buyer.peerRefreshIntervalMs must be an integer >= 1000');
  }

  if (!Number.isInteger(config.buyer.metadataFetchTimeoutMs) || config.buyer.metadataFetchTimeoutMs < MIN_BUYER_METADATA_FETCH_TIMEOUT_MS) {
    errors.push('buyer.metadataFetchTimeoutMs must be an integer >= 100');
  }

  if (!Number.isInteger(config.buyer.requestTimeoutMs) || config.buyer.requestTimeoutMs < 1) {
    errors.push('buyer.requestTimeoutMs must be an integer >= 1');
  }

  if (!Number.isInteger(config.buyer.maxStreamDurationMs) || config.buyer.maxStreamDurationMs < MIN_BUYER_MAX_STREAM_DURATION_MS) {
    errors.push('buyer.maxStreamDurationMs must be an integer >= 1');
  }

  if (config.buyer.maxVideoDownloads !== undefined && (!Number.isInteger(config.buyer.maxVideoDownloads) || config.buyer.maxVideoDownloads < 1)) {
    errors.push('buyer.maxVideoDownloads must be an integer >= 1');
  }

  if (typeof config.buyer.disableMetadataV2Services !== 'boolean') {
    errors.push('buyer.disableMetadataV2Services must be a boolean');
  }

  validateBuyerVerification('buyer.verification', config.buyer.verification, errors);
  validateBuyerVerifier('buyer.verifier', config.buyer.verifier, errors);
  validateFreeTierDelegations(config.buyer.freeTierDelegations, errors);

  if (!Number.isInteger(config.seller.maxConcurrentBuyers) || config.seller.maxConcurrentBuyers < 1) {
    errors.push('seller.maxConcurrentBuyers must be an integer >= 1');
  }

  if (!Number.isFinite(config.seller.reserveFloor) || config.seller.reserveFloor < 0) {
    errors.push('seller.reserveFloor must be a non-negative finite number');
  }

  if (
    config.seller.maxUploadBodyBytes !== undefined &&
    (!Number.isInteger(config.seller.maxUploadBodyBytes) || config.seller.maxUploadBodyBytes < MIN_SELLER_UPLOAD_BODY_BYTES)
  ) {
    errors.push('seller.maxUploadBodyBytes must be an integer >= 1048576');
  }

  if (
    config.seller.maxInFlightRequestBytes !== undefined &&
    (!Number.isInteger(config.seller.maxInFlightRequestBytes) || config.seller.maxInFlightRequestBytes < MIN_SELLER_UPLOAD_BODY_BYTES)
  ) {
    errors.push('seller.maxInFlightRequestBytes must be an integer >= 1048576');
  }

  const blockedBuyers: unknown = config.seller.blockedBuyers;
  if (
    blockedBuyers !== undefined &&
    (!Array.isArray(blockedBuyers) || blockedBuyers.some((id) => typeof id !== 'string' || !BUYER_PEER_ID_PATTERN.test(id.trim())))
  ) {
    errors.push('seller.blockedBuyers must be a list of buyer peer IDs (40 hex characters, with or without 0x)');
  }

  if (
    config.seller.maxInboundConnections !== undefined &&
    (!Number.isInteger(config.seller.maxInboundConnections) || config.seller.maxInboundConnections < 1)
  ) {
    errors.push('seller.maxInboundConnections must be an integer >= 1');
  }

  if (
    config.seller.maxInboundConnectionsPerIp !== undefined &&
    (!Number.isInteger(config.seller.maxInboundConnectionsPerIp) || config.seller.maxInboundConnectionsPerIp < 1)
  ) {
    errors.push('seller.maxInboundConnectionsPerIp must be an integer >= 1');
  }

  if (config.seller.announceProviderIds !== undefined && typeof config.seller.announceProviderIds !== 'boolean') {
    errors.push('seller.announceProviderIds must be a boolean');
  }

  if (
    config.seller.inboundIdleTimeoutMs !== undefined &&
    (!Number.isInteger(config.seller.inboundIdleTimeoutMs) || config.seller.inboundIdleTimeoutMs < 0)
  ) {
    errors.push('seller.inboundIdleTimeoutMs must be an integer >= 0');
  }

  if (config.seller.agentDir !== undefined) {
    if (typeof config.seller.agentDir === 'string') {
      if (config.seller.agentDir.trim().length === 0) {
        errors.push('seller.agentDir must be a non-empty string when provided');
      }
    } else {
      const map = config.seller.agentDir as Record<string, string>;
      if (Object.keys(map).length === 0) {
        errors.push('seller.agentDir map must have at least one entry when provided');
      }
      for (const [svc, dir] of Object.entries(map)) {
        if (typeof dir !== 'string' || dir.trim().length === 0) {
          errors.push(`seller.agentDir["${svc}"] must be a non-empty string`);
        }
      }
    }
  }

  validateNetworkConfig(config, errors);

  if (config.seller.publicAddress) {
    const raw = config.seller.publicAddress.trim();
    if (parsePublicAddress(raw) === null) {
      errors.push('seller.publicAddress must be in the form "host:port" with a valid port');
    }
  }

  if (config.seller.healthCheck !== undefined) {
    const healthCheck = config.seller.healthCheck;
    if (healthCheck.enabled !== undefined && typeof healthCheck.enabled !== 'boolean') {
      errors.push('seller.healthCheck.enabled must be a boolean');
    }
    if (
      healthCheck.intervalMs !== undefined &&
      (!Number.isInteger(healthCheck.intervalMs) || healthCheck.intervalMs < 60_000)
    ) {
      errors.push('seller.healthCheck.intervalMs must be an integer >= 60000 (1 minute)');
    }
    if (
      healthCheck.failureThreshold !== undefined &&
      (!Number.isInteger(healthCheck.failureThreshold) || healthCheck.failureThreshold < 1)
    ) {
      errors.push('seller.healthCheck.failureThreshold must be an integer >= 1');
    }
  }

  if (config.seller.gasCheck !== undefined) {
    const gasCheck = config.seller.gasCheck;
    if (gasCheck.enabled !== undefined && typeof gasCheck.enabled !== 'boolean') {
      errors.push('seller.gasCheck.enabled must be a boolean');
    }
    if (
      gasCheck.intervalMs !== undefined &&
      (!Number.isInteger(gasCheck.intervalMs) || gasCheck.intervalMs < 10_000)
    ) {
      errors.push('seller.gasCheck.intervalMs must be an integer >= 10000 (10 seconds)');
    }
    if (
      gasCheck.minBalanceEth !== undefined &&
      (typeof gasCheck.minBalanceEth !== 'number' || !Number.isFinite(gasCheck.minBalanceEth) || gasCheck.minBalanceEth < 0)
    ) {
      errors.push('seller.gasCheck.minBalanceEth must be a finite number >= 0');
    }
  }

  if (config.seller.gasRefuel !== undefined && (typeof config.seller.gasRefuel !== 'object' || config.seller.gasRefuel === null || Array.isArray(config.seller.gasRefuel))) {
    errors.push('seller.gasRefuel must be an object, e.g. { "enabled": false }');
  } else if (config.seller.gasRefuel !== undefined) {
    const gasRefuel = config.seller.gasRefuel;
    if (gasRefuel.enabled !== undefined && typeof gasRefuel.enabled !== 'boolean') {
      errors.push('seller.gasRefuel.enabled must be a boolean');
    }
    const positive = (value: number | undefined) => value === undefined || (typeof value === 'number' && Number.isFinite(value) && value > 0);
    if (!positive(gasRefuel.triggerBalanceEth)) errors.push('seller.gasRefuel.triggerBalanceEth must be a number > 0');
    if (!positive(gasRefuel.swapUsdc) || (gasRefuel.swapUsdc !== undefined && gasRefuel.swapUsdc < 1)) {
      errors.push('seller.gasRefuel.swapUsdc must be a number >= 1');
    }
    if (!positive(gasRefuel.maxUsdcPerDay)) errors.push('seller.gasRefuel.maxUsdcPerDay must be a number > 0');
    if (
      gasRefuel.slippageBps !== undefined &&
      (!Number.isInteger(gasRefuel.slippageBps) || gasRefuel.slippageBps < 1 || gasRefuel.slippageBps > 1_000)
    ) {
      errors.push('seller.gasRefuel.slippageBps must be an integer from 1 to 1000');
    }
  }

  if (config.seller.freeTier !== undefined) {
    validateFreeTierProgram('seller.freeTier', config.seller.freeTier, errors);
  }
  // Free-tier programs are keyed by announced service id, so one id needs one program.
  const serviceFreeTiers = new Map<string, string>();
  for (const [providerName, providerCfg] of Object.entries(config.seller.providers)) {
    for (const [serviceId, serviceCfg] of Object.entries(providerCfg.services)) {
      if (serviceCfg.freeTier === undefined) continue;
      const path = `seller.providers.${providerName}.services.${serviceId}.freeTier`;
      validateFreeTierProgram(path, serviceCfg.freeTier, errors, serviceId);
      const program = JSON.stringify(serviceCfg.freeTier);
      const previous = serviceFreeTiers.get(serviceId);
      if (previous !== undefined && previous !== program) {
        errors.push(`${path} differs from another provider's freeTier for service "${serviceId}"`);
      }
      serviceFreeTiers.set(serviceId, program);
    }
  }

  errors.push(...sellerAlertsErrors(config.seller.alerts));

  const restrictedCountries = config.seller.restrictedCountries;
  if (
    restrictedCountries !== undefined &&
    (!Array.isArray(restrictedCountries) || !restrictedCountries.every((code) => /^[A-Z]{2}$/.test(String(code))))
  ) {
    errors.push('seller.restrictedCountries must be an array of 2-letter uppercase ISO country codes');
  }

  errors.push(...sellerBuyerLimitsErrors(config.seller.buyerLimits));

  if (config.seller.freeUsage !== undefined) {
    const { recordBatchSize, recordFlushIntervalMs } = config.seller.freeUsage;
    if (recordBatchSize !== undefined && (!Number.isSafeInteger(recordBatchSize) || recordBatchSize < 1)) {
      errors.push('seller.freeUsage.recordBatchSize must be a positive safe integer');
    }
    if (recordFlushIntervalMs !== undefined && (!Number.isSafeInteger(recordFlushIntervalMs) || recordFlushIntervalMs < 1_000)) {
      errors.push('seller.freeUsage.recordFlushIntervalMs must be a safe integer >= 1000');
    }
  }

  validateVerifications('seller.verifications', config.seller.verifications, errors);

  appendVerifierConfigErrors('verifier', config.verifier, errors);

  if (config.relayer !== undefined) {
    if (config.relayer.enabled !== undefined && typeof config.relayer.enabled !== 'boolean') {
      errors.push('relayer.enabled must be a boolean');
    }
    if (config.relayer.minProfitBaseUnits !== undefined && !/^-?[0-9]+$/.test(config.relayer.minProfitBaseUnits)) {
      errors.push('relayer.minProfitBaseUnits must be an integer string (USDC base units, may be negative)');
    }
    if (config.relayer.maxInFlight !== undefined && (!Number.isInteger(config.relayer.maxInFlight) || config.relayer.maxInFlight < 1)) {
      errors.push('relayer.maxInFlight must be an integer >= 1');
    }
    if (config.relayer.maxPerPeerPerMinute !== undefined && (!Number.isInteger(config.relayer.maxPerPeerPerMinute) || config.relayer.maxPerPeerPerMinute < 1)) {
      errors.push('relayer.maxPerPeerPerMinute must be an integer >= 1');
    }
  }

  if (config.telemetry !== undefined) {
    if (typeof config.telemetry !== 'object' || config.telemetry === null || Array.isArray(config.telemetry)) {
      errors.push('telemetry must be an object');
    } else if (config.telemetry.enabled !== undefined && typeof config.telemetry.enabled !== 'boolean') {
      errors.push('telemetry.enabled must be a boolean');
    }
  }

  return errors;
}

/**
 * Assert that config is valid. Throws with all discovered violations.
 */
export function assertValidConfig(config: AntseedConfig): void {
  const errors = validateConfig(config);
  if (errors.length === 0) return;

  throw new Error(`Invalid config:\n- ${errors.join('\n- ')}`);
}

function validateNetworkConfig(config: AntseedConfig, errors: string[]): void {
  const network = config.network;
  for (const key of ['dhtPort', 'signalingPort'] as const) {
    const port = network[key];
    if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      errors.push(`network.${key} must be an integer in range 0-65535`);
    }
  }
  if (network.bindHost !== undefined && (typeof network.bindHost !== 'string' || network.bindHost.trim().length === 0)) {
    errors.push('network.bindHost must be a non-empty string');
  }
  for (const key of ['natTraversal', 'noOfficialBootstrap', 'allowPrivateIPs'] as const) {
    if (network[key] !== undefined && typeof network[key] !== 'boolean') {
      errors.push(`network.${key} must be a boolean`);
    }
  }
  if (network.dhtOperationTimeoutMs !== undefined && (!Number.isInteger(network.dhtOperationTimeoutMs) || network.dhtOperationTimeoutMs < 1)) {
    errors.push('network.dhtOperationTimeoutMs must be an integer >= 1');
  }
  const authDuration = config.payments.defaultAuthDurationSecs;
  if (authDuration !== undefined && (!Number.isInteger(authDuration) || authDuration < 1)) {
    errors.push('payments.defaultAuthDurationSecs must be an integer >= 1');
  }
}

function validateFreeTierDelegations(value: unknown, errors: string[]): void {
  if (value === undefined) return;
  const path = 'buyer.freeTierDelegations';
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array`);
    return;
  }
  const perBuyer = new Map<string, number>();
  value.forEach((entry, index) => {
    const at = `${path}[${index}]`;
    if (typeof entry !== 'object' || entry === null) {
      errors.push(`${at} must be an object`);
      return;
    }
    const { staker, buyer, expiresAt, signature } = entry as Record<string, unknown>;
    for (const [key, address] of [['staker', staker], ['buyer', buyer]] as const) {
      if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) errors.push(`${at}.${key} must be an address`);
    }
    if (!Number.isSafeInteger(expiresAt) || (expiresAt as number) < 1) errors.push(`${at}.expiresAt must be a Unix time in seconds`);
    if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) errors.push(`${at}.signature must be a 65-byte hex signature`);
    if (typeof buyer === 'string') perBuyer.set(buyer.toLowerCase(), (perBuyer.get(buyer.toLowerCase()) ?? 0) + 1);
  });
  for (const [buyer, count] of perBuyer) {
    if (count > MAX_FREE_TIER_DELEGATIONS) errors.push(`${path} has ${count} delegations for ${buyer}; at most ${MAX_FREE_TIER_DELEGATIONS} count`);
  }
}

function validateFreeTierProgram(path: string, freeTier: SellerFreeTierCLIConfig, errors: string[], serviceId?: string): void {
  const errorsBefore = errors.length;
  if (freeTier.maxRequestsPerAddress === undefined && freeTier.maxRequestsPerIp === undefined) {
    errors.push(`${path} requires maxRequestsPerAddress and/or maxRequestsPerIp`);
  }
  for (const key of ['maxRequestsPerAddress', 'maxRequestsPerIp'] as const) {
    const limit = freeTier[key];
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      errors.push(`${path}.${key} must be a positive safe integer`);
    }
  }
  if (
    freeTier.windowMs !== undefined &&
    (!Number.isSafeInteger(freeTier.windowMs) || freeTier.windowMs < 1_000)
  ) {
    errors.push(`${path}.windowMs must be a safe integer >= 1000`);
  }
  if (freeTier.stakeTiers !== undefined) {
    try {
      validateFreeTierStakeTiers(freeTier.stakeTiers, `${path}.stakeTiers`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (freeTier.stakersOnly !== undefined && typeof freeTier.stakersOnly !== 'boolean') {
    errors.push(`${path}.stakersOnly must be a boolean`);
  } else if (freeTier.stakersOnly && freeTier.stakeTiers?.length === 0) {
    errors.push(`${path}.stakersOnly requires at least one stake tier`);
  }
  for (const key of ['newBuyerMaxInputTokens', 'newBuyerRequests'] as const) {
    const value = freeTier[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      errors.push(`${path}.${key} must be a positive safe integer`);
    }
  }
  if (freeTier.newBuyerMaxInputTokens !== undefined && freeTier.maxRequestsPerAddress === undefined) {
    errors.push(`${path}.newBuyerMaxInputTokens requires maxRequestsPerAddress`);
  }
  if (freeTier.movedConversations !== undefined && !FREE_TIER_MOVED_CONVERSATIONS_MODES.includes(freeTier.movedConversations)) {
    errors.push(`${path}.movedConversations must be one of: ${FREE_TIER_MOVED_CONVERSATIONS_MODES.join(', ')}`);
  }
  if (errors.length > errorsBefore) return;
  // Otherwise valid limits can still be too long to advertise in peer metadata.
  try {
    new SellerFreeTierLimiter(serviceId === undefined ? freeTier : { services: { [serviceId]: freeTier } });
  } catch {
    errors.push(`${path} is too large to advertise in peer metadata: lower its limits or window`);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function sellerBuyerLimitsErrors(limits: unknown): string[] {
  if (limits === undefined) return [];
  if (!isRecord(limits)) return ['seller.buyerLimits must be an object'];
  const errors: string[] = [];
  const positive = (path: string, value: unknown): void => {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      errors.push(`${path} must be a positive number`);
    }
  };
  positive('seller.buyerLimits.windowMinutes', limits['windowMinutes']);
  positive('seller.buyerLimits.maxTokensPerBuyer', limits['maxTokensPerBuyer']);
  const newBuyers = limits['newBuyers'];
  if (newBuyers !== undefined) {
    if (!isRecord(newBuyers)) {
      errors.push('seller.buyerLimits.newBuyers must be an object');
    } else {
      positive('seller.buyerLimits.newBuyers.forHours', newBuyers['forHours']);
      positive('seller.buyerLimits.newBuyers.maxTokensPerBuyer', newBuyers['maxTokensPerBuyer']);
      positive('seller.buyerLimits.newBuyers.maxTokensTotal', newBuyers['maxTokensTotal']);
    }
  }
  const weights = limits['serviceWeights'];
  if (weights !== undefined) {
    if (!isRecord(weights)) errors.push('seller.buyerLimits.serviceWeights must be an object of service ids to weights');
    else for (const [service, weight] of Object.entries(weights)) positive(`seller.buyerLimits.serviceWeights.${service}`, weight);
  }
  return errors;
}
