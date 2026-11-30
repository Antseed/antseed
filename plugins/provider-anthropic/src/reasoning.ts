import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  ANTHROPIC_LISTING_PROTOCOLS,
  asJsonObject,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  servicesAwaitingReasoning,
  type UpstreamReasoning,
  warnUnreadListing,
} from '@antseed/provider-core';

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
 * Announce the effort lists of Messages services the seller did not list
 * itself, from Anthropic's Models API (`GET /v1/models`, every page), read once
 * at start with the relay's base URL, key and `anthropic-version`. The listing
 * names models by id, so a model it does not name (an alias such as
 * `claude-opus-4-5`) is looked up on its own (`GET /v1/models/{model_id}`, which
 * resolves an alias), a few at a time. The whole read ends after `deadlineMs`.
 * Only each model's effort levels are kept. A service without a usable answer
 * keeps its capabilities, and one log line names what could not be read.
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
  const pending = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, ANTHROPIC_LISTING_PROTOCOLS);
  if (pending.length === 0) return;
  const signal = AbortSignal.timeout(deadlineMs);
  const listing = `${baseUrl.replace(/\/+$/, '')}/v1/models`;
  const wanted = new Set(pending.map(upstreamModelOf));
  const models = new Map<string, UpstreamReasoning | null>();
  let afterId: string | undefined;
  let listed = true;
  for (let page = 0; page < MAX_MODELS_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(MODELS_PAGE_LIMIT), ...(afterId ? { after_id: afterId } : {}) });
    const answer = await fetchUpstreamJson(`${listing}?${query}`, { headers, signal }, fetchImpl);
    if (answer === undefined) {
      // Earlier pages still fill their models; the models on the unread pages stay unknown.
      warnUnreadListing(baseUrl, '/v1/models');
      listed = false;
      break;
    }
    const body = asJsonObject(answer);
    if (!body || !Array.isArray(body.data)) break;
    for (const entry of body.data) {
      const id = asJsonObject(entry)?.id;
      if (typeof id === 'string' && wanted.has(id)) models.set(id, anthropicModelReasoning(entry));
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
      else models.set(model, anthropicModelReasoning(body));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, missing.length) }, lookUp));
  if (unread.length > 0) warnUnreadListing(baseUrl, `/v1/models/{model_id} for ${unread.length} model${unread.length === 1 ? '' : 's'}`);
  for (const service of pending) {
    fillReasoningCapabilities(serviceCapabilities, service, models.get(upstreamModelOf(service)));
  }
}
