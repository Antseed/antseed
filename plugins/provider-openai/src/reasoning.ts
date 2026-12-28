import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillQuantizationCapability,
  fillReasoningCapabilities,
  namesReasoningLevel,
  normalizeQuantizationLabel,
  OPENAI_LISTING_PROTOCOLS,
  servicesAwaitingQuantization,
  servicesAwaitingReasoning,
  type UpstreamReasoning,
  warnUnreadListing,
} from '@antseed/provider-core';

/**
 * Reasoning levels of one model entry from an OpenAI-compatible `/models`
 * listing, by the entry's shape: `capabilities.reasoning_effort` (xAI),
 * `effort.supported_levels` (DeepSeek) or `model_spec.capabilities.reasoningEffortOptions`
 * (Venice, which says whether the model reasons in `supportsReasoning`, and has no
 * levels when `supportsReasoningEffort` is false). Null for any other shape.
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
  const spec = asJsonObject(asJsonObject(model.model_spec)?.capabilities);
  if (spec && spec.supportsReasoningEffort !== false && Array.isArray(spec.reasoningEffortOptions)) {
    return { efforts: spec.reasoningEffortOptions, reasons: spec.supportsReasoning === true };
  }
  return null;
}

/**
 * Quantization label of one model entry from an OpenAI-compatible `/models`
 * listing: top-level `quantization` or Venice's `model_spec.capabilities.quantization`.
 * Null when absent, a placeholder like `"unknown"` / `"not-available"`, or invalid.
 */
export function modelEntryQuantization(entry: unknown): string | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  return normalizeQuantizationLabel(model.quantization)
    ?? normalizeQuantizationLabel(asJsonObject(asJsonObject(model.model_spec)?.capabilities)?.quantization);
}

/**
 * The models listing the fill reads: an explicit `/v1/models` rewrite, else the
 * listing next to the chat endpoint the relay calls (`/v1/models`, or the chat
 * rewrite's prefix: `/v3/chat/completions` gives `/v3/models`). Null when the chat
 * rewrite does not end in `/chat/completions`, since no listing sits next to it.
 * A rewrite that is not a string is ignored.
 */
export function modelsListingPath(pathRewrite: Record<string, string> | undefined): string | null {
  const explicit: unknown = pathRewrite?.['/v1/models'];
  if (typeof explicit === 'string' && explicit) return explicit;
  const chat: unknown = pathRewrite?.['/v1/chat/completions'];
  if (typeof chat !== 'string') return '/v1/models';
  return chat.endsWith('/chat/completions') ? `${chat.slice(0, -'/chat/completions'.length)}/models` : null;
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
 * Whether the body injection turns thinking off with a switch OpenAI-compatible
 * upstreams other than Venice read: `thinking: {type: "disabled"}`,
 * `enable_thinking: false`, or `chat_template_kwargs` `enable_thinking` or
 * `thinking` set to false. The listing describes the model with thinking on, so
 * its levels do not apply to a service that never thinks.
 */
function injectsThinkingOff(bodyInject: Record<string, unknown>): boolean {
  const kwargs = asJsonObject(bodyInject.chat_template_kwargs);
  return asJsonObject(bodyInject.thinking)?.type === 'disabled'
    || bodyInject.enable_thinking === false
    || kwargs?.enable_thinking === false
    || kwargs?.thinking === false;
}

/** Where the relay sends each text format, under its version prefix. */
const TEXT_ENDPOINTS: Partial<Record<ServiceApiProtocol, string>> = {
  'openai-chat-completions': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
};

/** Whether the relay sends `protocol` to the path next to the listing (`/v3/models` with `/v3/responses`), so the same deployment answers both. */
export function nextToListing(protocol: ServiceApiProtocol, listing: string, pathRewrite: Record<string, string> | undefined): boolean {
  const endpoint = TEXT_ENDPOINTS[protocol];
  if (!endpoint || !listing.endsWith('/models')) return false;
  const rewritten: unknown = pathRewrite?.[`/v1${endpoint}`];
  const path = typeof rewritten === 'string' ? rewritten : `/v1${endpoint}`;
  return path === `${listing.slice(0, -'/models'.length)}${endpoint}`;
}

/**
 * Whether the listing describes the weights that answer `protocol`: {@link nextToListing}, and every
 * rewrite of its path with a query, which the relay looks up on its own, goes to that endpoint too,
 * without a query or with the same one. A query that no rewrite names keeps its `/v1` path, whatever
 * the bare path is rewritten to; the README says so.
 */
export function listingDescribesWeights(protocol: ServiceApiProtocol, listing: string, pathRewrite: Record<string, string> | undefined): boolean {
  if (!nextToListing(protocol, listing, pathRewrite)) return false;
  const path = `/v1${TEXT_ENDPOINTS[protocol]}`;
  const endpoint = `${listing.slice(0, -'/models'.length)}${TEXT_ENDPOINTS[protocol]}`;
  return Object.entries(pathRewrite ?? {}).every(([from, to]) =>
    !from.startsWith(`${path}?`) || to === endpoint || to === `${endpoint}${from.slice(path.length)}`);
}

/**
 * The formats the listing describes as the relay serves them. None when there is
 * no listing to read ({@link modelsListingPath}), or when the body injection sets
 * `model`, since the listing's entry is for another model; not a format whose
 * effort the injection sets (`reasoning_effort`, or `reasoning.effort` or a whole
 * non-object `reasoning`, since it is deep-merged), since the buyer's effort never
 * reaches the upstream, nor Chat Completions when it turns Venice's thinking off
 * (`venice_parameters.disable_thinking: true`); none when it turns thinking off with
 * another upstream's switch ({@link injectsThinkingOff}); and Responses only when its path
 * sits next to the listing (`/v3/models` with `/v3/responses`).
 */
export function describedProtocols(pathRewrite: Record<string, string> | undefined, bodyInject: Record<string, unknown>): ServiceApiProtocol[] {
  const listing = modelsListingPath(pathRewrite);
  if (listing === null || Object.hasOwn(bodyInject, 'model') || injectsThinkingOff(bodyInject)) return [];
  const reasoning = asJsonObject(bodyInject.reasoning);
  const injectsResponsesEffort = Object.hasOwn(bodyInject, 'reasoning') && (!reasoning || Object.hasOwn(reasoning, 'effort'));
  const disablesVeniceThinking = asJsonObject(bodyInject.venice_parameters)?.disable_thinking === true;
  return OPENAI_LISTING_PROTOCOLS.filter((protocol) => (protocol === 'openai-responses'
    ? nextToListing(protocol, listing, pathRewrite) && !injectsResponsesEffort
    : !Object.hasOwn(bodyInject, 'reasoning_effort') && !disablesVeniceThinking));
}

/** The fixed label the log names for the listing, whatever path it was read from. */
const LISTING_LABEL = 'the model listing';

/**
 * Announce the reasoning efforts and quantization of chat services that the
 * seller did not set itself, from the upstream's own model listing, read once
 * at start with the relay's base URL, key and extra headers. Leaves capabilities
 * unchanged when the listing can't be read (and logs one line) or names no
 * values, and makes no request when the listing's path would leave the base
 * URL's origin.
 */
export async function announceUpstreamReasoning(
  baseUrl: string,
  pathRewrite: Record<string, string> | undefined,
  headers: Record<string, string>,
  reasoningServices: string[],
  quantizationServices: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const pendingReasoning = servicesAwaitingReasoning(reasoningServices, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const pendingQuantization = servicesAwaitingQuantization(quantizationServices, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  if (pendingReasoning.length === 0 && pendingQuantization.length === 0) return;
  const warnSubject = pendingReasoning.length > 0 ? 'reasoning efforts' : 'quantization';
  // Without a listing `describedProtocols` describes nothing, so the plugin sets no fill.
  const path = modelsListingPath(pathRewrite);
  if (path === null) return;
  const url = modelsListingUrl(baseUrl, path);
  if (url === null) {
    warnUnreadListing(baseUrl, `${LISTING_LABEL} (its path rewrite is not a path on the base URL)`, warnSubject);
    return;
  }
  const listing = await fetchUpstreamJson(url, { headers }, fetchImpl);
  if (listing === undefined) {
    warnUnreadListing(baseUrl, LISTING_LABEL, warnSubject);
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
  for (const service of pendingReasoning) {
    fillReasoningCapabilities(serviceCapabilities, service, modelEntryReasoning(byId.get(upstreamModelOf(service))));
  }
  for (const service of pendingQuantization) {
    fillQuantizationCapability(serviceCapabilities, service, modelEntryQuantization(byId.get(upstreamModelOf(service))));
  }
}
