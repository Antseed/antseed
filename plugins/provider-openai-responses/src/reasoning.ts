import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  namesReasoningLevel,
  servicesAwaitingReasoning,
  type UpstreamReasoning,
  warnUnreadListing,
} from '@antseed/provider-core';

/** The only format this plugin serves, and the one the Codex model list's levels are for. */
export const CODEX_LISTING_PROTOCOLS: readonly ServiceApiProtocol[] = ['openai-responses'];

/** The Codex version the model list is asked for; the backend lists the models that version supports. */
export const CODEX_CLIENT_VERSION = '0.167.0';

/**
 * Reasoning levels of one entry of the Codex backend's model list: the `effort`
 * of each `supported_reasoning_levels` item. Null for any other shape.
 */
export function codexModelReasoning(entry: unknown): UpstreamReasoning | null {
  const levels = asJsonObject(entry)?.supported_reasoning_levels;
  if (!Array.isArray(levels)) return null;
  const efforts = levels.map((level) => asJsonObject(level)?.effort);
  return { efforts, reasons: namesReasoningLevel(efforts) };
}

/**
 * Announce the effort lists of Responses services the seller did not list
 * itself, from the Codex backend's model list (`GET {relay base}/models`), read
 * once at start with the relay's token and account header. A model the list
 * does not name keeps its capabilities, and one line is logged when the list
 * could not be read.
 */
export async function announceCodexReasoning(
  relayBaseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const pending = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, CODEX_LISTING_PROTOCOLS);
  if (pending.length === 0) return;
  const base = relayBaseUrl.replace(/\/+$/, '');
  const query = new URLSearchParams({ client_version: CODEX_CLIENT_VERSION });
  const models = asJsonObject(await fetchUpstreamJson(`${base}/models?${query}`, { headers }, fetchImpl))?.models;
  if (!Array.isArray(models)) {
    warnUnreadListing(base, '/models');
    return;
  }
  const bySlug = new Map<string, unknown>();
  for (const entry of models) {
    const slug = asJsonObject(entry)?.slug;
    if (typeof slug === 'string' && !bySlug.has(slug)) bySlug.set(slug, entry);
  }
  for (const service of pending) {
    fillReasoningCapabilities(serviceCapabilities, service, codexModelReasoning(bySlug.get(upstreamModelOf(service))));
  }
}
