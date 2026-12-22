import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { asJsonObject } from './bounded-read.js';

/** The text formats a model's token limits describe: the limits belong to the model, not to the format. */
export const TOKEN_LIMIT_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];

/** What an upstream's model metadata says about one model's token limits, as it came off the wire. */
export interface UpstreamTokenLimits {
  /** The model's context window in tokens (prompt and answer together). */
  contextWindow?: unknown;
  /** The most tokens one answer may have. */
  maxOutputTokens?: unknown;
}

/**
 * Services whose token limits an upstream's model metadata may fill: every API
 * format they offer is one the metadata describes (`described`), and the seller
 * left `contextWindow` or `maxOutputTokens` unset.
 */
export function servicesAwaitingTokenLimits(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  described: readonly ServiceApiProtocol[] = TOKEN_LIMIT_PROTOCOLS,
): string[] {
  return services.filter((service) => {
    const protocols = serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined;
    if (!protocols?.length || !protocols.every((protocol) => described.includes(protocol))) return false;
    const caps = serviceCapabilities && Object.hasOwn(serviceCapabilities, service) ? serviceCapabilities[service] : undefined;
    return caps?.contextWindow === undefined || caps.maxOutputTokens === undefined;
  });
}

/** The value as a token count the announce path accepts, else undefined. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && validateServiceCapabilityFields({ contextWindow: value }).length === 0 ? value : undefined;
}

/** The first value that is a valid token count, so an unusable field (such as `0`) never hides a usable one. */
export function firstTokenCount(...values: unknown[]): number | undefined {
  return values.map(tokenCount).find((count) => count !== undefined);
}

/**
 * Fill one service's token limits from its upstream, in place. A limit the
 * seller configured wins, and a value that is not a valid token count fills
 * nothing. A window below the configured output cap, or an output cap above the
 * upstream's or the service's window, is left out, never clamped.
 */
export function fillTokenLimitCapabilities(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  upstream: UpstreamTokenLimits | null | undefined,
): void {
  if (!upstream) return;
  const configured: ServiceCapabilities = (Object.hasOwn(serviceCapabilities, service) ? serviceCapabilities[service] : undefined) ?? {};
  const upstreamWindow = tokenCount(upstream.contextWindow);
  const upstreamOutput = tokenCount(upstream.maxOutputTokens);
  const next: ServiceCapabilities = { ...configured };
  if (configured.contextWindow === undefined && upstreamWindow !== undefined && upstreamWindow >= (configured.maxOutputTokens ?? 0)) {
    next.contextWindow = upstreamWindow;
  }
  if (configured.maxOutputTokens === undefined && upstreamOutput !== undefined
    && upstreamOutput <= Math.min(upstreamWindow ?? Infinity, next.contextWindow ?? Infinity)) {
    next.maxOutputTokens = upstreamOutput;
  }
  if (next.contextWindow === configured.contextWindow && next.maxOutputTokens === configured.maxOutputTokens) return;
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  Object.defineProperty(serviceCapabilities, service, { value: next, writable: true, enumerable: true, configurable: true });
}

/**
 * Token limits of one entry of an OpenAI-compatible `/models` listing, read only
 * from fields that name them without doubt: the window from `context_length`,
 * `context_window` or `max_model_len` (vLLM, SGLang), the output cap from
 * `max_completion_tokens` and `max_output_tokens` (the smaller when both are set).
 * A bare `max_tokens` is never read: some servers use it for the whole window.
 */
export function openAiModelEntryTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  if (!model) return null;
  const outputCaps = [model.max_completion_tokens, model.max_output_tokens].map(tokenCount).filter((cap) => cap !== undefined);
  return {
    contextWindow: firstTokenCount(model.context_length, model.context_window, model.max_model_len),
    maxOutputTokens: outputCaps.length > 0 ? Math.min(...outputCaps) : undefined,
  };
}

/** The entries of an OpenAI-compatible `/models` listing by `id`; the first entry of an id wins. */
export function indexOpenAiModels(listing: unknown): Map<string, unknown> {
  const byId = new Map<string, unknown>();
  const entries = asJsonObject(listing)?.data;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = asJsonObject(entry)?.id;
    if (typeof id === 'string' && !byId.has(id)) byId.set(id, entry);
  }
  return byId;
}
