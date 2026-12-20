import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { asJsonObject } from './bounded-read.js';
import { setOwnEntry } from './service-alias.js';

/**
 * The text formats a model's token limits describe. The window and the output
 * cap belong to the model, not to the format, so a service that offers several of
 * them (Chat Completions with Responses or Messages on the same model) has one
 * pair of limits for all.
 */
export const TOKEN_LIMIT_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];

/**
 * What an upstream's own model metadata says about one model's token limits, as
 * it came off the wire. {@link fillTokenLimitCapabilities} validates every value.
 */
export interface UpstreamTokenLimits {
  /** The model's context window in tokens (prompt and answer together). */
  contextWindow?: unknown;
  /** The most tokens one answer may have. */
  maxOutputTokens?: unknown;
}

function ownCapabilities(map: Record<string, ServiceCapabilities> | undefined, service: string): ServiceCapabilities | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined;
}

/**
 * Text services whose token limits an upstream's model metadata may fill: a
 * service whose every API format is one the metadata describes (`described`, by
 * default every text format, {@link TOKEN_LIMIT_PROTOCOLS}) and that leaves
 * `contextWindow` or `maxOutputTokens` unset. Image and speech services have no
 * token limits to fill.
 */
export function servicesAwaitingTokenLimits(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  described: readonly ServiceApiProtocol[] = TOKEN_LIMIT_PROTOCOLS,
): string[] {
  return services.filter((service) => {
    const protocols = serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined;
    if (!protocols?.length || !protocols.every((protocol) => TOKEN_LIMIT_PROTOCOLS.includes(protocol) && described.includes(protocol))) return false;
    const caps = ownCapabilities(serviceCapabilities, service);
    return caps?.contextWindow === undefined || caps?.maxOutputTokens === undefined;
  });
}

/** The value as a token count the announce path accepts (a positive safe integer up to its cap), else undefined. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && validateServiceCapabilityFields({ contextWindow: value }).length === 0 ? value : undefined;
}

/**
 * Fill one service's token limits from its upstream, in place. What the seller
 * configured wins, field by field: `contextWindow` is filled only when the seller
 * set none, and `maxOutputTokens` likewise. A value that is not a positive integer
 * within the announce path's cap fills nothing. The two limits must fit each other,
 * so nothing that contradicts them is announced (an output cap equal to the window
 * fits):
 * - a window smaller than the output cap the seller configured is not filled;
 * - an output cap larger than the upstream's own window, or than the window the
 *   service announces (configured or filled), is not filled. It is dropped, never clamped.
 * Returns whether anything was filled.
 */
export function fillTokenLimitCapabilities(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  upstream: UpstreamTokenLimits | null | undefined,
): boolean {
  if (!upstream) return false;
  const configured = ownCapabilities(serviceCapabilities, service) ?? {};
  const upstreamWindow = tokenCount(upstream.contextWindow);
  const upstreamOutput = tokenCount(upstream.maxOutputTokens);
  const contextWindow = configured.contextWindow === undefined && upstreamWindow !== undefined
    && (configured.maxOutputTokens === undefined || upstreamWindow >= configured.maxOutputTokens)
    ? upstreamWindow
    : undefined;
  const window = configured.contextWindow ?? contextWindow;
  const maxOutputTokens = configured.maxOutputTokens === undefined && upstreamOutput !== undefined
    && (upstreamWindow === undefined || upstreamOutput <= upstreamWindow)
    && (window === undefined || upstreamOutput <= window)
    ? upstreamOutput
    : undefined;
  if (contextWindow === undefined && maxOutputTokens === undefined) return false;
  const next: ServiceCapabilities = {
    ...configured,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
  // The announce path's own rule, so filled limits always announce.
  if (validateServiceCapabilityFields(next).length > 0) return false;
  // An own entry, so a service named `__proto__` is an entry and not the map's prototype.
  setOwnEntry(serviceCapabilities, service, next);
  return true;
}

/**
 * Whether a base URL is on OpenRouter. Its catalogue gives each model's largest
 * window across the hosts it routes to, and the host that serves a request can
 * enforce a smaller one, so no plugin reads token limits from it, whatever flavor
 * the seller configured. False for a URL that does not parse.
 */
export function isOpenRouterUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, '');
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
  } catch {
    return false;
  }
}

/** The value of the first key the object sets (not undefined or null), so a later key never overrides an earlier one. */
function firstSet(object: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = object[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * The output cap a service offering `protocols` may announce, from a listing that
 * may give two: `chat` (`max_completion_tokens`, named after the Chat Completions
 * field) and `responses` (`max_output_tokens`, the Responses field). Each format
 * reads its own field. A listing that gives only one states the model's cap for
 * every format, since each format's field caps the same answer. When both are
 * given, Chat Completions reads `chat`, Responses reads `responses`, any other
 * text format the smaller, and a service offering several formats the smallest
 * of theirs, so no format is promised more than its own field allows. A field
 * that is not a valid token count is as if unset; when neither is valid, the
 * value as written is returned for the shared validator to refuse.
 */
function outputCapFor(chat: unknown, responses: unknown, protocols: readonly ServiceApiProtocol[]): unknown {
  const chatCap = tokenCount(chat);
  const responsesCap = tokenCount(responses);
  if (chatCap === undefined || responsesCap === undefined) return chatCap ?? responsesCap ?? chat ?? responses;
  const caps = protocols.map((protocol) => (protocol === 'openai-chat-completions' ? chatCap
    : protocol === 'openai-responses' ? responsesCap
      : Math.min(chatCap, responsesCap)));
  return caps.length > 0 ? Math.min(...caps) : Math.min(chatCap, responsesCap);
}

/**
 * Token limits of one entry of an OpenAI-compatible `/models` listing for a
 * service offering `protocols`, read only from fields that name them without
 * doubt: the window from `context_length`, else `context_window`, else
 * `max_model_len` (vLLM, SGLang); the output cap from `max_completion_tokens`
 * and `max_output_tokens`, by the service's formats ({@link outputCapFor}). A bare
 * `max_tokens` is never read: some servers use it for the whole window. Null for
 * an entry that is not an object.
 */
export function openAiModelEntryTokenLimits(entry: unknown, protocols: readonly ServiceApiProtocol[]): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  return {
    contextWindow: firstSet(model, ['context_length', 'context_window', 'max_model_len']),
    maxOutputTokens: outputCapFor(model.max_completion_tokens ?? undefined, model.max_output_tokens ?? undefined, protocols),
  };
}

/**
 * The entries of an OpenAI-compatible `/models` listing (`{data: [...]}`) by
 * their string `id`. The first entry of an id wins, as a search of the list
 * would find it; an entry without a string id is skipped. Empty when the
 * listing has no `data` array.
 */
export function indexOpenAiModels(listing: unknown): Map<string, unknown> {
  const byId = new Map<string, unknown>();
  const entries = asJsonObject(listing)?.data;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = asJsonObject(entry)?.id;
    if (typeof id === 'string' && !byId.has(id)) byId.set(id, entry);
  }
  return byId;
}
