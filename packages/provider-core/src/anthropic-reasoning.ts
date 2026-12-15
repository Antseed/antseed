import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { asJsonObject } from './bounded-read.js';
import {
  ANTHROPIC_LISTING_PROTOCOLS,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  servicesAwaitingReasoning,
  type UpstreamReasoning,
  warnUnreadListing,
} from './upstream-reasoning.js';
import { fillTokenLimitCapabilities, servicesAwaitingTokenLimits, type UpstreamTokenLimits } from './upstream-token-limits.js';

/** The `output_config.effort` levels the Models API reports, in its own order of strength. */
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The most models one listing page returns (the API's own maximum). */
const MODELS_PAGE_LIMIT = 1000;
/** Pages read at most, so a listing that never ends cannot hold the start. */
const MAX_MODELS_PAGES = 5;
/** Lookups of models the listing does not name, at once. */
const LOOKUP_CONCURRENCY = 4;
/** The whole read (listing pages and lookups) ends by then, so it holds the start at most this long. */
export const ANTHROPIC_PROBE_DEADLINE_MS = 30_000;

/**
 * Reasoning levels of one model from Anthropic's Models API: the levels under
 * `capabilities.effort` whose `supported` is true, when `effort.supported` is
 * true. Only the levels the API documents are read, so an unknown key is never
 * announced. `reasoning` follows `capabilities.thinking.supported`. Null for any
 * other shape.
 */
export function anthropicModelReasoning(entry: unknown): UpstreamReasoning | null {
  const capabilities = asJsonObject(asJsonObject(entry)?.capabilities);
  const effort = asJsonObject(capabilities?.effort);
  if (!effort || effort.supported !== true) return null;
  const efforts = EFFORT_LEVELS.filter((level) => asJsonObject(effort[level])?.supported === true);
  return { efforts, reasons: asJsonObject(capabilities?.thinking)?.supported === true };
}

/**
 * Token limits of one model from Anthropic's Models API: `max_input_tokens` is the
 * context window and `max_tokens` the most a request's `max_tokens` may ask for.
 * Null for an entry that is not an object.
 */
export function anthropicModelTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  return model ? { contextWindow: model.max_input_tokens, maxOutputTokens: model.max_tokens } : null;
}

/**
 * Announce the effort lists of Messages services the seller did not list itself,
 * as {@link announceAnthropicCapabilities} does, and nothing else: no token limits,
 * and no read for a service that awaits only those. The testing-only Claude
 * subscription plugins use it.
 */
export async function announceAnthropicReasoning(
  baseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = ANTHROPIC_PROBE_DEADLINE_MS,
): Promise<void> {
  await announceFromModelsApi(baseUrl, headers, services, serviceApiProtocols, serviceCapabilities, upstreamModelOf, fetchImpl, deadlineMs, false);
}

/**
 * Announce the effort lists and token limits of Messages services the seller did
 * not set itself, from Anthropic's Models API (`GET /v1/models`, up to `MAX_MODELS_PAGES`
 * pages), read once at start with the relay's base URL, key and `anthropic-version`.
 * The listing names models by id, so a model those pages do not name (an alias such as
 * `claude-opus-4-5`) is looked up on its own (`GET /v1/models/{model_id}`, which
 * resolves an alias), a few at a time. The whole read ends after `deadlineMs`.
 * Only each model's effort levels, `max_input_tokens` and `max_tokens` are kept. A
 * service without a usable answer keeps its capabilities, and one log line names what
 * could not be read.
 */
export async function announceAnthropicCapabilities(
  baseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = ANTHROPIC_PROBE_DEADLINE_MS,
): Promise<void> {
  await announceFromModelsApi(baseUrl, headers, services, serviceApiProtocols, serviceCapabilities, upstreamModelOf, fetchImpl, deadlineMs, true);
}

async function announceFromModelsApi(
  baseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch,
  deadlineMs: number,
  withTokenLimits: boolean,
): Promise<void> {
  const awaitingReasoning = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, ANTHROPIC_LISTING_PROTOCOLS);
  const awaitingLimits = withTokenLimits
    ? servicesAwaitingTokenLimits(services, serviceApiProtocols, serviceCapabilities)
      .filter((service) => serviceApiProtocols?.[service]?.every((protocol) => ANTHROPIC_LISTING_PROTOCOLS.includes(protocol)))
    : [];
  const pending = [...new Set([...awaitingReasoning, ...awaitingLimits])];
  if (pending.length === 0) return;
  const signal = AbortSignal.timeout(deadlineMs);
  const listing = `${baseUrl.replace(/\/+$/, '')}/v1/models`;
  const wanted = new Set(pending.map(upstreamModelOf));
  // Each model's entry as the API answered it, read for reasoning and token limits alike.
  const models = new Map<string, unknown>();
  let afterId: string | undefined;
  let listed = true;
  for (let page = 0; page < MAX_MODELS_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(MODELS_PAGE_LIMIT), ...(afterId ? { after_id: afterId } : {}) });
    const body = asJsonObject(await fetchUpstreamJson(`${listing}?${query}`, { headers, signal }, fetchImpl));
    if (!body || !Array.isArray(body.data)) {
      // Earlier pages still fill their models; the models on the unread pages stay unknown.
      warnUnreadListing(baseUrl, '/v1/models');
      listed = false;
      break;
    }
    for (const entry of body.data) {
      const id = asJsonObject(entry)?.id;
      if (typeof id === 'string' && wanted.has(id)) models.set(id, entry);
    }
    if (body.has_more !== true || typeof body.last_id !== 'string' || models.size === wanted.size) break;
    afterId = body.last_id;
  }
  // After a failed listing a lookup would most likely fail too, and only hold the start longer.
  const missing = listed ? [...wanted].filter((model) => !models.has(model)) : [];
  const unread: string[] = []; // model ids, counted in the log line
  const lookUp = async () => {
    for (let model = missing.shift(); model !== undefined; model = missing.shift()) {
      const body = signal.aborted ? undefined : await fetchUpstreamJson(`${listing}/${encodeURIComponent(model)}`, { headers, signal }, fetchImpl);
      if (body === undefined) unread.push(model);
      else models.set(model, body);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, missing.length) }, lookUp));
  if (unread.length > 0) warnUnreadListing(baseUrl, `/v1/models/{model_id} for ${unread.length} model${unread.length === 1 ? '' : 's'}`);
  for (const service of awaitingReasoning) {
    fillReasoningCapabilities(serviceCapabilities, service, anthropicModelReasoning(models.get(upstreamModelOf(service))));
  }
  for (const service of awaitingLimits) {
    fillTokenLimitCapabilities(serviceCapabilities, service, anthropicModelTokenLimits(models.get(upstreamModelOf(service))));
  }
}
