/*
 * What `seller start` would refuse in a seller config, unit pricing included, by the rules of the installed plugins (the
 * registry's `knownModels`, `httpsOnly` and video plugins) and, where known, the seller's environment. Schema validation
 * (`validation.ts`) answers only whether the config itself is valid.
 */
import { hasExtendedTokenPricing, MAX_SERVICE_NAME_LENGTH, type ServiceUnitBillingModelsV1 } from '@antseed/node';
import { isSecureVideoBaseUrl, normalizeServiceModelMap, parseServiceAliasMap, parseServiceUnitBillingModelsJson, serviceAliasGroups, serviceAliasKey, UNIT_BILLING_MODELS_CONFIG_FIELD } from '@antseed/provider-core';
import { isColonyPool, knownUpstreamModels, lacksServiceTokenPrices, requiredUnitBillingProtocol, requiresHttpsBaseUrl, upstreamModelFormat, videoProviderName } from '../plugins/registry.js';
import type { SellerProviderConfig, SellerServiceConfig } from './types.js';

/**
 * A provider's services as `seller start` passes them to the plugin: it drops a disabled service before start, so
 * turning one on is what adds a problem.
 */
export function enabledServices(providerCfg: SellerProviderConfig): Record<string, SellerServiceConfig> {
  return Object.fromEntries(Object.entries(providerCfg.services ?? {}).filter(([, service]) => service.enabled !== false));
}

/** The services the config itself leaves unpriced, judged without any environment (see `sellerUnitPricingProblems`). */
export function configUnitPricingProblems(providers: Record<string, SellerProviderConfig>): string[] {
  return sellerUnitPricingProblems(providers, null);
}

/**
 * Every service of a plugin that needs unit pricing without it for that plugin's protocol, one line each: the seller
 * refuses to start with one. Pricing comes as at start (see `startingUnitPricing`). `env` is the seller's environment;
 * null when it can't be read (a dashboard beside a seller started elsewhere), and then a provider whose pricing would
 * come only from that environment is not judged.
 */
export function sellerUnitPricingProblems(providers: Record<string, SellerProviderConfig>, env: NodeJS.ProcessEnv | null = process.env): string[] {
  return unpricedServices(providers, env ? environmentUnitPricing(env) : null)
    .map(({ provider, service, protocol }) => `${provider}/${service} needs unit pricing for the ${protocol} protocol, or the seller refuses to start`);
}

type UnitPricingMap = ServiceUnitBillingModelsV1;

/** `ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON` from `env`, read as the plugin reads it (a map it would refuse prices nothing). */
export function environmentUnitPricing(env: NodeJS.ProcessEnv): UnitPricingMap {
  try {
    return parseServiceUnitBillingModelsJson(env[UNIT_BILLING_MODELS_CONFIG_FIELD.key]) ?? {};
  } catch {
    return {};
  }
}

export interface UnpricedService {
  provider: string;
  service: string;
  protocol: string;
}

export function unpricedServices(providers: Record<string, SellerProviderConfig>, envPricing: UnitPricingMap | null): UnpricedService[] {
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

export const ALIAS_MAP_KEY = 'ANTSEED_SERVICE_ALIAS_MAP_JSON';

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
      // Its models' IDs have an `@` (a Runware AIR), so a service named by one would read as `peer@service`; the plugin refuses it.
      if (upstreamModelFormat(plugin) && service.includes('@')) other(`${provider}/${service} contains "@", which buyers read as peer@service, so the seller refuses to start; rename it and set its upstream model`);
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
    const served = servedUpstreamModels(plugin);
    if (served) problems.push(...upstreamModelProblems(provider, enabled, served, env));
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
 * The enabled services with a cache-write price or context tiers whose plugin can't sell them, one line each: the seller
 * refuses to start with one.
 */
export function extendedPricingProblems(providers: Record<string, SellerProviderConfig>): string[] {
  return Object.entries(providers).flatMap(([provider, providerCfg]) => {
    const plugin = providerCfg.plugin?.trim() ?? '';
    if (!isColonyPool(plugin) && !lacksServiceTokenPrices(plugin)) return [];
    const why = isColonyPool(plugin) ? "a colony pool can't sell, since its workers are paid by flat prices" : "its plugin can't bill, since it has no token prices per service";
    return Object.entries(enabledServices(providerCfg)).filter(([, { pricing }]) => hasExtendedTokenPricing(pricing)).map(([service]) =>
      `${provider}/${service} has a cache-write price or context tiers, which ${why}: the seller refuses to start with it. Remove cacheWriteUsdPerMillion and contextTiers from its pricing.`);
  });
}

/**
 * The provider among `providers` that offers `service` (enabled) as a video service of the same plugin as `plugin`, if
 * any: the seller keys a video offer by its plugin's name, so it refuses to start that provider beside a second one.
 */
export function videoOfferedBy(providers: Record<string, SellerProviderConfig>, plugin: string, service: string): string | undefined {
  const name = videoProviderName(plugin);
  if (!name) return undefined;
  return Object.entries(providers).find(([, providerCfg]) => {
    const services = providerCfg.services ?? {};
    return Object.hasOwn(services, service) && services[service]!.enabled !== false && videoProviderName(providerCfg.plugin?.trim() ?? '') === name;
  })?.[0];
}

/** The upstream models a plugin starts on, when it checks them: its known models, or models of one form (a Runware AIR). */
interface ServedUpstreamModels {
  matches(id: string): boolean
  /** What to set instead, as "one of a, b" or "a Runware model ID (AIR), such as runware:108@1". */
  expected: string
}

function servedUpstreamModels(plugin: string): ServedUpstreamModels | undefined {
  const known = knownUpstreamModels(plugin);
  if (known) return { matches: (id) => known.includes(id), expected: `one of ${known.join(', ')}` };
  const format = upstreamModelFormat(plugin);
  return format && { matches: format.matches, expected: `${format.name}, such as ${format.example}` };
}

function upstreamModelProblems(provider: string, enabled: Record<string, SellerServiceConfig>, served: ServedUpstreamModels, env: NodeJS.ProcessEnv | null): SellerStartProblem[] {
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
    if (served.matches(upstream)) continue;
    // The plugin is left out of the text: respelling it (alias or package) is not a new problem.
    problems.push({ kind: 'unserved-model', text: `${provider}/${service} maps to ${upstream}, which its plugin does not serve, so the seller refuses to start; set its upstream model to ${served.expected}` });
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
