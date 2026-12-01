import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  namesReasoningLevel,
  OPENAI_LISTING_PROTOCOLS,
  servicesAwaitingReasoning,
  type UpstreamReasoning,
  warnUnreadListing,
} from '@antseed/provider-core';

/**
 * Reasoning levels of one model entry from an OpenAI-compatible `/models`
 * listing, by the entry's shape: `capabilities.reasoning_effort` (xAI) or
 * `effort.supported_levels` (DeepSeek). Null for any other shape.
 */
export function modelEntryReasoning(entry: unknown): UpstreamReasoning | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  const capabilities = asJsonObject(model.capabilities);
  if (capabilities && Array.isArray(capabilities.reasoning_effort)) {
    return { efforts: capabilities.reasoning_effort, reasons: namesReasoningLevel(capabilities.reasoning_effort) };
  }
  const effort = asJsonObject(model.effort);
  if (effort && Array.isArray(effort.supported_levels)) {
    return { efforts: effort.supported_levels, reasons: namesReasoningLevel(effort.supported_levels) };
  }
  return null;
}

/**
 * The models listing next to the chat endpoint the relay calls: an explicit
 * `/v1/models` rewrite, else the chat rewrite's prefix (`/v3/chat/completions`
 * gives `/v3/models`), else `/v1/models`. A rewrite that is not a string is ignored.
 */
export function modelsListingPath(pathRewrite: Record<string, string> | undefined): string {
  const explicit: unknown = pathRewrite?.['/v1/models'];
  if (typeof explicit === 'string' && explicit) return explicit;
  const chat: unknown = pathRewrite?.['/v1/chat/completions'];
  if (typeof chat === 'string' && chat.endsWith('/chat/completions')) return `${chat.slice(0, -'/chat/completions'.length)}/models`;
  return '/v1/models';
}

/**
 * The listing's URL, joined as the relay joins a request path to the base URL
 * (the base path is kept), or null when `path` is not a plain path (`/...`, no
 * query, fragment or backslash) or the result leaves the base URL's origin. The
 * key is sent only to the origin the relay sends it to.
 */
export function modelsListingUrl(baseUrl: string, path: string): string | null {
  if (!/^\/(?!\/)[^?#\\]*$/.test(path)) return null;
  try {
    const base = new URL(baseUrl);
    const url = new URL(`${baseUrl.replace(/\/+$/, '')}${path}`);
    return url.origin === base.origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The formats the listing describes as the relay serves them. None when the body
 * injection sets `model`, since the listing's entry is for another model; not a
 * format whose effort the injection sets (`reasoning_effort`, or `reasoning.effort`
 * or a whole non-object `reasoning`, since it is deep-merged), since the buyer's
 * effort never reaches the upstream; and Responses only when its
 * path keeps the chat path's prefix (`/v3/chat/completions` with `/v3/responses`),
 * next to which the listing is read.
 */
export function describedProtocols(pathRewrite: Record<string, string> | undefined, bodyInject: Record<string, unknown>): ServiceApiProtocol[] {
  if (Object.hasOwn(bodyInject, 'model')) return [];
  const target = (path: string): string => {
    const rewritten: unknown = pathRewrite?.[path];
    return typeof rewritten === 'string' ? rewritten : path;
  };
  const reasoning = asJsonObject(bodyInject.reasoning);
  const injectsResponsesEffort = Object.hasOwn(bodyInject, 'reasoning') && (!reasoning || Object.hasOwn(reasoning, 'effort'));
  const chat = target('/v1/chat/completions');
  const responsesNextToChat = chat.endsWith('/chat/completions')
    && target('/v1/responses') === `${chat.slice(0, -'/chat/completions'.length)}/responses`;
  return OPENAI_LISTING_PROTOCOLS.filter((protocol) => (protocol === 'openai-responses'
    ? responsesNextToChat && !injectsResponsesEffort
    : !Object.hasOwn(bodyInject, 'reasoning_effort')));
}

/** The fixed label the log names for the listing, whatever path it was read from. */
const LISTING_LABEL = 'the model listing';

/**
 * Announce the reasoning efforts of chat services that the seller did not list
 * itself, from the upstream's own model listing, read once at start with the
 * relay's base URL, key and extra headers. Leaves capabilities unchanged when
 * the listing can't be read (and logs one line) or names no reasoning levels,
 * and makes no request when the listing's path would leave the base URL's origin.
 */
export async function announceUpstreamReasoning(
  baseUrl: string,
  pathRewrite: Record<string, string> | undefined,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const pending = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  if (pending.length === 0) return;
  const url = modelsListingUrl(baseUrl, modelsListingPath(pathRewrite));
  if (url === null) {
    warnUnreadListing(baseUrl, `${LISTING_LABEL} (its path rewrite is not a path on the base URL)`);
    return;
  }
  const listing = await fetchUpstreamJson(url, { headers }, fetchImpl);
  if (listing === undefined) {
    warnUnreadListing(baseUrl, LISTING_LABEL);
    return;
  }
  const entries = asJsonObject(listing)?.data;
  if (!Array.isArray(entries)) return;
  // The first entry of an id wins, as a search of the list would find it.
  const byId = new Map<string, unknown>();
  for (const entry of entries) {
    const id = asJsonObject(entry)?.id;
    if (typeof id === 'string' && !byId.has(id)) byId.set(id, entry);
  }
  for (const service of pending) {
    fillReasoningCapabilities(serviceCapabilities, service, modelEntryReasoning(byId.get(upstreamModelOf(service))));
  }
}
