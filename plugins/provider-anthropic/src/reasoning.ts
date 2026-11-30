import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  ANTHROPIC_LISTING_PROTOCOLS,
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

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Reasoning levels of one model from Anthropic's Models API: the levels under
 * `capabilities.effort` whose `supported` is true, when `effort.supported` is
 * true. Only the levels the API documents are read, so an unknown key is never
 * announced. `reasoning` follows `capabilities.thinking.supported`. Null for any
 * other shape.
 */
export function anthropicModelReasoning(entry: unknown): UpstreamReasoning | null {
  const capabilities = objectOf(objectOf(entry)?.capabilities);
  const effort = objectOf(capabilities?.effort);
  if (!effort || effort.supported !== true) return null;
  const efforts = EFFORT_LEVELS.filter((level) => objectOf(effort[level])?.supported === true);
  return { efforts, reasons: objectOf(capabilities?.thinking)?.supported === true };
}

/**
 * Announce the effort lists of Messages services the seller did not list
 * itself, from Anthropic's Models API (`GET /v1/models`, every page), read once
 * at start with the relay's base URL, key and `anthropic-version`. The listing
 * names models by id, so a model it does not name (an alias such as
 * `claude-opus-4-5`) is looked up on its own (`GET /v1/models/{model_id}`, which
 * resolves an alias). Leaves capabilities unchanged, and logs one line, when the
 * listing or a lookup can't be read.
 */
export async function announceAnthropicReasoning(
  baseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const pending = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, ANTHROPIC_LISTING_PROTOCOLS);
  if (pending.length === 0) return;
  const listing = `${baseUrl.replace(/\/+$/, '')}/v1/models`;
  const wanted = new Set(pending.map(upstreamModelOf));
  const models = new Map<string, unknown>();
  let afterId: string | undefined;
  let listed = true;
  for (let page = 0; page < MAX_MODELS_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(MODELS_PAGE_LIMIT), ...(afterId ? { after_id: afterId } : {}) });
    const body = await fetchUpstreamJson(`${listing}?${query}`, { headers }, fetchImpl);
    if (body === undefined) {
      // Fill what earlier pages had; the models on the unread pages stay unknown.
      warnUnreadListing(listing);
      listed = false;
      break;
    }
    const entries = objectOf(body)?.data;
    if (!Array.isArray(entries)) break;
    for (const entry of entries) {
      const id = objectOf(entry)?.id;
      if (typeof id === 'string' && wanted.has(id)) models.set(id, entry);
    }
    const next = objectOf(body)?.last_id;
    if (objectOf(body)?.has_more !== true || typeof next !== 'string' || models.size === wanted.size) break;
    afterId = next;
  }
  // After a failed listing a lookup would most likely fail too, and only hold the start longer.
  const missing = listed ? [...wanted].filter((model) => !models.has(model)) : [];
  const lookups = missing.map((model) => `${listing}/${encodeURIComponent(model)}`);
  const found = await Promise.all(lookups.map((url) => fetchUpstreamJson(url, { headers }, fetchImpl)));
  const unread = lookups.filter((_url, index) => found[index] === undefined);
  missing.forEach((model, index) => {
    if (found[index] !== undefined) models.set(model, found[index]);
  });
  if (unread.length > 0) warnUnreadListing(...unread);
  for (const service of pending) {
    fillReasoningCapabilities(serviceCapabilities, service, anthropicModelReasoning(models.get(upstreamModelOf(service))));
  }
}
