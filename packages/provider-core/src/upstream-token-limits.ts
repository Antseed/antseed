import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { asJsonObject } from './bounded-read.js';
import { NODE_KNOWS_QUANTIZATION } from './upstream-quantization.js';
import { ownEntry, servicesMatching, setEntry } from './upstream-reasoning.js';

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
 * Whether the upstream's window may be filled: the seller set neither a window nor its own prompt limit.
 * Buyers size their prompts by the window, so one above `maxPromptTokens` would bring prompts the seller refuses.
 */
export function awaitsContextWindow({ contextWindow, maxPromptTokens }: ServiceCapabilities): boolean {
  return contextWindow === undefined && maxPromptTokens === undefined;
}

/**
 * Services whose token limits an upstream's model metadata may fill: every API
 * format they offer is one the metadata describes (`described`), and the seller
 * left the window ({@link awaitsContextWindow}) or `maxOutputTokens` open. None beside
 * an older CLI ({@link NODE_KNOWS_QUANTIZATION}).
 */
export function servicesAwaitingTokenLimits(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  described: readonly ServiceApiProtocol[] = TOKEN_LIMIT_PROTOCOLS,
): string[] {
  if (!NODE_KNOWS_QUANTIZATION) return [];
  return servicesMatching(services, serviceApiProtocols, serviceCapabilities, (protocols, caps) =>
    protocols.every((protocol) => described.includes(protocol)) && (awaitsContextWindow(caps) || caps.maxOutputTokens === undefined));
}

/** The value as a token count the announce path accepts, else undefined. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && validateServiceCapabilityFields({ contextWindow: value }).length === 0 ? value : undefined;
}

/** The smallest value that is a valid token count: a listing can state a model's own length beside the shorter one it is served with. */
export function smallestTokenCount(...values: unknown[]): number | undefined {
  const counts = values.map(tokenCount).filter((count) => count !== undefined);
  return counts.length > 0 ? Math.min(...counts) : undefined;
}

/**
 * Fill one service's token limits from its upstream, in place. A limit the
 * seller configured wins, no window is filled beside the seller's own prompt
 * limit ({@link awaitsContextWindow}), and a value that is not a valid token count
 * fills nothing. A window below the configured output cap, or an output cap above
 * the upstream's or the service's window, is left out, never clamped.
 */
export function fillTokenLimitCapabilities(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  upstream: UpstreamTokenLimits | null | undefined,
): void {
  if (!upstream) return;
  const configured = ownEntry(serviceCapabilities, service) ?? {};
  const upstreamWindow = tokenCount(upstream.contextWindow);
  const upstreamOutput = tokenCount(upstream.maxOutputTokens);
  const next: ServiceCapabilities = { ...configured };
  if (awaitsContextWindow(configured) && upstreamWindow !== undefined && upstreamWindow >= (configured.maxOutputTokens ?? 0)) {
    next.contextWindow = upstreamWindow;
  }
  if (configured.maxOutputTokens === undefined && upstreamOutput !== undefined
    && upstreamOutput <= Math.min(upstreamWindow ?? Infinity, next.contextWindow ?? Infinity)) {
    next.maxOutputTokens = upstreamOutput;
  }
  if (next.contextWindow === configured.contextWindow && next.maxOutputTokens === configured.maxOutputTokens) return;
  setEntry(serviceCapabilities, service, next);
}

/**
 * Token limits of one entry of an OpenAI-compatible `/models` listing, the
 * smallest of the fields that name each without doubt (`max_model_len` is vLLM's
 * and SGLang's). A bare `max_tokens` is never read: some servers use it for the
 * whole window.
 */
export function openAiModelEntryTokenLimits(entry: unknown): UpstreamTokenLimits | null {
  const model = asJsonObject(entry);
  return model && {
    contextWindow: smallestTokenCount(model.context_length, model.context_window, model.max_model_len),
    maxOutputTokens: smallestTokenCount(model.max_completion_tokens, model.max_output_tokens),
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
