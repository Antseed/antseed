import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { asJsonObject } from './bounded-read.js';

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
 * service whose every API format is a text format ({@link TOKEN_LIMIT_PROTOCOLS})
 * and that leaves `contextWindow` or `maxOutputTokens` unset. Image and speech
 * services have no token limits to fill.
 */
export function servicesAwaitingTokenLimits(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
): string[] {
  return services.filter((service) => {
    const protocols = serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined;
    if (!protocols?.length || !protocols.every((protocol) => TOKEN_LIMIT_PROTOCOLS.includes(protocol))) return false;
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
 * within the announce path's cap fills nothing. An output cap larger than the window
 * the service announces (configured or filled) is dropped, not clamped, since the
 * upstream's numbers then contradict each other or the seller's. Returns whether
 * anything was filled.
 */
export function fillTokenLimitCapabilities(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  upstream: UpstreamTokenLimits | null | undefined,
): boolean {
  if (!upstream) return false;
  const configured = ownCapabilities(serviceCapabilities, service) ?? {};
  const contextWindow = configured.contextWindow === undefined ? tokenCount(upstream.contextWindow) : undefined;
  const window = configured.contextWindow ?? contextWindow;
  const output = configured.maxOutputTokens === undefined ? tokenCount(upstream.maxOutputTokens) : undefined;
  const maxOutputTokens = output !== undefined && (window === undefined || output <= window) ? output : undefined;
  if (contextWindow === undefined && maxOutputTokens === undefined) return false;
  const next: ServiceCapabilities = {
    ...configured,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
  // The announce path's own rule, so filled limits always announce.
  if (validateServiceCapabilityFields(next).length > 0) return false;
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  Object.defineProperty(serviceCapabilities, service, { value: next, writable: true, enumerable: true, configurable: true });
  return true;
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
 * Token limits of one entry of an OpenAI-compatible `/models` listing, read only
 * from fields that name them without doubt: the window from `context_length`, else
 * `context_window`, else `max_model_len` (vLLM, SGLang); the output cap from
 * `max_completion_tokens`, else `max_output_tokens`. A bare `max_tokens` is never
 * read: some servers use it for the whole window. Null for an entry that is not an
 * object.
 */
export function openAiModelEntryTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  return {
    contextWindow: firstSet(model, ['context_length', 'context_window', 'max_model_len']),
    maxOutputTokens: firstSet(model, ['max_completion_tokens', 'max_output_tokens']),
  };
}
