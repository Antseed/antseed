import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  fillTokenLimitCapabilities,
  indexOpenAiModels,
  namesReasoningLevel,
  OPENAI_LISTING_PROTOCOLS,
  servicesAwaitingReasoning,
  servicesAwaitingTokenLimits,
  TOKEN_LIMIT_PROTOCOLS,
  type UpstreamReasoning,
  type UpstreamTokenLimits,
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
 * Token limits of one entry of Venice's `/models` listing: the window from
 * `model_spec.availableContextTokens`, else the top-level `context_length` that
 * mirrors it, and the output cap from `model_spec.maxCompletionTokens` (the upper
 * bound Venice documents for `max_completion_tokens`). Venice lists that one cap
 * for the model, so it holds for every text format a service offers. Null for an
 * entry that is not an object.
 */
export function veniceModelTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  const spec = asJsonObject(model.model_spec);
  const available = spec?.availableContextTokens;
  return {
    contextWindow: available !== undefined && available !== null ? available : model.context_length,
    maxOutputTokens: spec?.maxCompletionTokens,
  };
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
    ? servedNextToListing(pathRewrite, listing, protocol) && !injectsResponsesEffort
    : !Object.hasOwn(bodyInject, 'reasoning_effort') && !disablesVeniceThinking));
}

/** The request path each text format is sent to before any rewrite, and its last segments, which sit next to `/models`. */
const TEXT_ENDPOINTS: Partial<Record<ServiceApiProtocol, { path: string; suffix: string }>> = {
  'openai-chat-completions': { path: '/v1/chat/completions', suffix: '/chat/completions' },
  'openai-responses': { path: '/v1/responses', suffix: '/responses' },
  'anthropic-messages': { path: '/v1/messages', suffix: '/messages' },
};

/**
 * Whether the relay sends `protocol`'s requests next to `listing`, so to the
 * deployment the listing describes: its path (rewritten, or as the buyer sent it)
 * is the listing's prefix plus the format's endpoint (`/v3/models` with
 * `/v3/chat/completions` or `/v3/responses`), and no rewrite is keyed on the path
 * with a query. A rewrite that is not a string is ignored, as
 * {@link modelsListingPath} ignores it.
 */
function servedNextToListing(pathRewrite: Record<string, string> | undefined, listing: string, protocol: ServiceApiProtocol): boolean {
  const endpoint = TEXT_ENDPOINTS[protocol];
  if (!endpoint || !listing.endsWith('/models')) return false;
  // The relay matches a rewrite on the path with its query, so requests to the endpoint with that query may go elsewhere.
  if (Object.keys(pathRewrite ?? {}).some((key) => key.startsWith(`${endpoint.path}?`))) return false;
  const rewritten: unknown = pathRewrite?.[endpoint.path];
  const path = typeof rewritten === 'string' ? rewritten : endpoint.path;
  return path === `${listing.slice(0, -'/models'.length)}${endpoint.suffix}`;
}

/**
 * The text formats whose token limits the listing describes: those the relay
 * sends to the deployment the listing describes ({@link servedNextToListing}).
 * One listing speaks for a service only when every format it offers is among
 * these: an endpoint rewritten to another prefix (Chat Completions at
 * `/v3/chat/completions`, Responses at `/beta/responses`) may be another
 * deployment, with a smaller window or output cap. None without a listing.
 */
export function tokenLimitProtocols(pathRewrite: Record<string, string> | undefined): ServiceApiProtocol[] {
  const listing = modelsListingPath(pathRewrite);
  if (listing === null) return [];
  return TOKEN_LIMIT_PROTOCOLS.filter((protocol) => servedNextToListing(pathRewrite, listing, protocol));
}

/** The request fields each format caps its answer with, which the relay's body injection would overwrite. */
const OUTPUT_CAP_FIELDS: Partial<Record<ServiceApiProtocol, readonly string[]>> = {
  'openai-chat-completions': ['max_completion_tokens', 'max_tokens'],
  'openai-responses': ['max_output_tokens'],
  'anthropic-messages': ['max_tokens'],
};

/**
 * Whether the body injection sets the output cap of any format the service offers.
 * The relay then overwrites the buyer's cap with the seller's, so the model's own
 * output cap is not what the service's requests get, and is not announced.
 */
export function injectsOutputCap(protocols: readonly ServiceApiProtocol[] | undefined, bodyInject: Record<string, unknown>): boolean {
  return (protocols ?? []).some((protocol) => (OUTPUT_CAP_FIELDS[protocol] ?? []).some((field) => Object.hasOwn(bodyInject, field)));
}

/** The fixed label the log names for the listing, whatever path it was read from. */
const LISTING_LABEL = 'the model listing';

/** What one start-time read of the upstream's model listing fills. */
export interface UpstreamListingFill {
  baseUrl: string;
  pathRewrite: Record<string, string> | undefined;
  /** The headers a chat request carries, filtered as the relay filters them. */
  headers: Record<string, string>;
  /** Services whose effort list the listing may fill. */
  reasoningServices: string[];
  /** Services whose token limits the listing may fill. */
  tokenLimitServices: string[];
  /** How this upstream's listing states a model's token limits, for a service offering `protocols`. */
  tokenLimitsOf: (entry: unknown, protocols: readonly ServiceApiProtocol[]) => UpstreamTokenLimits | null;
  /** Whether the service's requests get an output cap the seller injects, so only its window is filled. */
  injectsOutputCap: (service: string) => boolean;
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined;
  serviceCapabilities: Record<string, ServiceCapabilities>;
  upstreamModelOf: (service: string) => string;
}

/**
 * Announce the reasoning efforts and token limits of chat services that the
 * seller did not set itself, from the upstream's own model listing, read once at
 * start with the relay's base URL, key and extra headers. Leaves capabilities
 * unchanged when the listing can't be read (and logs one line) or names nothing,
 * and makes no request when the listing's path would leave the base URL's origin.
 */
export async function announceUpstreamCapabilities(fill: UpstreamListingFill, fetchImpl: typeof fetch = fetch): Promise<void> {
  const { baseUrl, pathRewrite, serviceApiProtocols, serviceCapabilities, upstreamModelOf } = fill;
  const awaitingReasoning = servicesAwaitingReasoning(fill.reasoningServices, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const awaitingLimits = servicesAwaitingTokenLimits(fill.tokenLimitServices, serviceApiProtocols, serviceCapabilities, tokenLimitProtocols(pathRewrite));
  if (awaitingReasoning.length === 0 && awaitingLimits.length === 0) return;
  // Without a listing the plugin offers no service to fill, so it sets no fill.
  const path = modelsListingPath(pathRewrite);
  if (path === null) return;
  const url = modelsListingUrl(baseUrl, path);
  if (url === null) {
    warnUnreadListing(baseUrl, `${LISTING_LABEL} (its path rewrite is not a path on the base URL)`);
    return;
  }
  const listing = await fetchUpstreamJson(url, { headers: fill.headers }, fetchImpl);
  if (listing === undefined) {
    warnUnreadListing(baseUrl, LISTING_LABEL);
    return;
  }
  const byId = indexOpenAiModels(listing);
  for (const service of awaitingReasoning) {
    fillReasoningCapabilities(serviceCapabilities, service, modelEntryReasoning(byId.get(upstreamModelOf(service))));
  }
  for (const service of awaitingLimits) {
    // Every service awaiting limits has its own protocol list (`servicesAwaitingTokenLimits`).
    const protocols = serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] ?? [] : [];
    const limits = fill.tokenLimitsOf(byId.get(upstreamModelOf(service)), protocols);
    fillTokenLimitCapabilities(serviceCapabilities, service, limits && fill.injectsOutputCap(service) ? { contextWindow: limits.contextWindow } : limits);
  }
}
