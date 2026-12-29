import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillQuantizationCapability,
  fillReasoningCapabilities,
  fillTokenLimitCapabilities,
  indexOpenAiModels,
  namesReasoningLevel,
  normalizeQuantizationLabel,
  OPENAI_LISTING_PROTOCOLS,
  smallestTokenCount,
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
 * Token limits of one entry of Venice's `/models` listing: the window from
 * `model_spec.availableContextTokens` and the top-level `context_length`, and the
 * output cap from `model_spec.maxCompletionTokens`. Null for an entry that is not an object.
 */
export function veniceModelTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  const spec = asJsonObject(model.model_spec);
  return { contextWindow: smallestTokenCount(spec?.availableContextTokens, model.context_length), maxOutputTokens: spec?.maxCompletionTokens };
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
  const rewrittenResponses: unknown = pathRewrite?.['/v1/responses'];
  const responses = typeof rewrittenResponses === 'string' ? rewrittenResponses : '/v1/responses';
  const reasoning = asJsonObject(bodyInject.reasoning);
  const injectsResponsesEffort = Object.hasOwn(bodyInject, 'reasoning') && (!reasoning || Object.hasOwn(reasoning, 'effort'));
  const disablesVeniceThinking = asJsonObject(bodyInject.venice_parameters)?.disable_thinking === true;
  const responsesNextToListing = listing.endsWith('/models')
    && responses === `${listing.slice(0, -'/models'.length)}/responses`;
  return OPENAI_LISTING_PROTOCOLS.filter((protocol) => (protocol === 'openai-responses'
    ? responsesNextToListing && !injectsResponsesEffort
    : !Object.hasOwn(bodyInject, 'reasoning_effort') && !disablesVeniceThinking));
}

/** Each text format's request paths, as the relay tells the formats apart. */
const TEXT_PATHS: Partial<Record<ServiceApiProtocol, readonly string[]>> = {
  'openai-chat-completions': ['/v1/chat/completions'],
  'openai-responses': ['/v1/responses'],
  'anthropic-messages': ['/v1/messages', '/v1/complete'],
};

/**
 * Whether the listing describes the deployment, so the weights and token limits, that answers every
 * `protocol` request: it is `/v1/models`, and no rewrite takes a path of the format elsewhere, also not
 * with a query, a path under it (`/v1/responses/compact`) or in other letter case, which the relay
 * tells apart. The relay sends a query that no rewrite names to `/v1`, so a listing under another
 * prefix never covers all requests.
 */
export function listingDescribesDeployment(protocol: ServiceApiProtocol, pathRewrite: Record<string, string> | undefined): boolean {
  const paths = TEXT_PATHS[protocol];
  return paths !== undefined
    && modelsListingPath(pathRewrite) === '/v1/models'
    && Object.entries(pathRewrite ?? {}).every(([from, to]) => paths.every((path) => !from.toLowerCase().startsWith(path) || to === path || to === from));
}

/** Whether the body injection sets an output cap, which replaces the buyer's, so the model's own is not announced. */
export function injectsOutputCap(bodyInject: Record<string, unknown>): boolean {
  return ['max_completion_tokens', 'max_tokens', 'max_output_tokens'].some((field) => Object.hasOwn(bodyInject, field));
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
  /** Services whose quantization the listing may fill. */
  quantizationServices: string[];
  /** Services whose token limits the listing may fill. */
  tokenLimitServices: string[];
  /** How this upstream's listing states a model's token limits. */
  tokenLimitsOf: (entry: unknown) => UpstreamTokenLimits | null;
  serviceCapabilities: Record<string, ServiceCapabilities>;
  upstreamModelOf: (service: string) => string;
}

/**
 * Announce the reasoning efforts, quantization and token limits of chat services
 * that the seller did not set itself, from the upstream's own model listing, read once at
 * start with the relay's base URL, key and extra headers. Leaves capabilities
 * unchanged when the listing can't be read (and logs one line) or names nothing,
 * and makes no request when the listing's path would leave the base URL's origin.
 */
export async function announceUpstreamCapabilities(fill: UpstreamListingFill, fetchImpl: typeof fetch = fetch): Promise<void> {
  const { baseUrl, serviceCapabilities, upstreamModelOf } = fill;
  // Without a listing neither effort lists nor limits are described, so the plugin sets no fill.
  const path = modelsListingPath(fill.pathRewrite);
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
  for (const service of fill.reasoningServices) {
    fillReasoningCapabilities(serviceCapabilities, service, modelEntryReasoning(byId.get(upstreamModelOf(service))));
  }
  for (const service of fill.quantizationServices) {
    fillQuantizationCapability(serviceCapabilities, service, modelEntryQuantization(byId.get(upstreamModelOf(service))));
  }
  for (const service of fill.tokenLimitServices) {
    fillTokenLimitCapabilities(serviceCapabilities, service, fill.tokenLimitsOf(byId.get(upstreamModelOf(service))));
  }
}
