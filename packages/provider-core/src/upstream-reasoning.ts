import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { readBounded } from './bounded-read.js';

/**
 * The API formats whose request carries a reasoning effort the list describes:
 * `reasoning_effort` (Chat Completions), `reasoning.effort` (Responses) and
 * `output_config.effort` (Anthropic Messages).
 */
export const REASONING_EFFORT_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses', 'anthropic-messages'];

/** The formats an OpenAI-style model listing's levels are for. */
export const OPENAI_LISTING_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses'];

/** The format Anthropic's Models API levels are for. */
export const ANTHROPIC_LISTING_PROTOCOLS: readonly ServiceApiProtocol[] = ['anthropic-messages'];

export const UPSTREAM_LISTING_MAX_BYTES = 4 * 1024 * 1024;
export const UPSTREAM_LISTING_TIMEOUT_MS = 10_000;

/**
 * What an upstream's own model listing says about one model's reasoning, as it
 * came off the wire. {@link fillReasoningCapabilities} validates every value.
 */
export interface UpstreamReasoning {
  /** The levels the upstream documents as accepted for its reasoning-effort field. */
  efforts?: unknown;
  /** The upstream says the model reasons. */
  reasons?: boolean;
}

/** Whether a level list names a level other than `none`, so the model can reason. */
export function namesReasoningLevel(levels: unknown): boolean {
  return Array.isArray(levels) && levels.some((level) => typeof level === 'string' && level !== 'none');
}

/**
 * Services whose effort list an upstream listing may fill: a service that
 * announces no list and not `reasoning: false`, and whose every API format is
 * one the listing describes (`described`). A service has one list for all the
 * formats it offers, so a listing that describes only some of them fills nothing.
 */
export function servicesAwaitingReasoning(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  described: readonly ServiceApiProtocol[],
): string[] {
  return services.filter((service) => {
    const protocols = serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined;
    if (!protocols?.length || !protocols.every((protocol) => described.includes(protocol))) return false;
    const caps = serviceCapabilities && Object.hasOwn(serviceCapabilities, service) ? serviceCapabilities[service] : undefined;
    return caps?.reasoning !== false && caps?.reasoningEfforts === undefined;
  });
}

/**
 * Fill one service's effort list from its upstream, in place. What the seller
 * configured wins: the list is filled only when the seller set none, never with
 * `reasoning: false`, and `reasoning: true` is set only when the upstream says
 * the model reasons. A list with any label that breaks the shared label rule,
 * or an empty one, fills nothing. Returns whether the list was filled.
 */
export function fillReasoningCapabilities(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  upstream: UpstreamReasoning | null | undefined,
): boolean {
  if (!upstream || !Array.isArray(upstream.efforts) || upstream.efforts.length === 0) return false;
  const configured = (Object.hasOwn(serviceCapabilities, service) && serviceCapabilities[service]) || {};
  if (configured.reasoning === false || configured.reasoningEfforts !== undefined) return false;
  const next: ServiceCapabilities = { ...configured, reasoningEfforts: [...upstream.efforts] as string[] };
  if (configured.reasoning === undefined && upstream.reasons === true) next.reasoning = true;
  // The announce path's own rule (label pattern, count, duplicates), so a filled list always announces.
  if (validateServiceCapabilityFields(next).length > 0) return false;
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  Object.defineProperty(serviceCapabilities, service, { value: next, writable: true, enumerable: true, configurable: true });
  return true;
}

/**
 * GET or POST a free, read-only upstream listing and parse its JSON. Returns
 * undefined on any failure: a non-2xx answer, a redirect, a body over
 * {@link UPSTREAM_LISTING_MAX_BYTES}, a timeout, an abort of `init.signal` or
 * invalid JSON.
 */
export async function fetchUpstreamJson(
  url: string,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
  fetchImpl: typeof fetch = fetch,
  timeoutMs = UPSTREAM_LISTING_TIMEOUT_MS,
): Promise<unknown> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    const response = await fetchImpl(url, { ...init, redirect: 'error', signal });
    // Unlike `readBounded`, a declared length over the limit refuses any body, encoded or not.
    const declared = Number(response.headers.get('content-length'));
    if (!response.ok || (Number.isFinite(declared) && declared > UPSTREAM_LISTING_MAX_BYTES)) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const bytes = await readBounded(response, UPSTREAM_LISTING_MAX_BYTES);
    return bytes === null ? undefined : JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/** The host a listing was read from: never the path, query, user info or a key. */
export function listingHost(url: string): string {
  try {
    return new URL(url).host || 'the upstream';
  } catch {
    return 'the upstream';
  }
}

/**
 * One log line for an upstream that could not be read at start, so a seller sees
 * why capabilities were not filled for the services that read would have covered
 * (services filled from another answer keep theirs). It names the host and a
 * fixed `endpoint` label, never the configured path, which can hold a credential.
 */
export function warnUnreadListing(
  baseUrl: string,
  endpoint: string,
  subject: 'reasoning efforts' | 'quantization' = 'reasoning efforts',
): void {
  const omission = subject === 'reasoning efforts' ? 'announcing no list' : 'announcing no quantization';
  console.warn(`${subject}: could not read ${endpoint} on ${listingHost(baseUrl)}; ${omission} for the services it would have filled`);
}
