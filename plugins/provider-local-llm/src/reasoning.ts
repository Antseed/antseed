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
 * Reasoning levels of an Ollama `/api/show` answer: the named levels in
 * `thinking.values` (booleans are on/off, not levels). Null when the answer has
 * no `thinking` object or says the model cannot think.
 */
export function ollamaReasoning(show: unknown): UpstreamReasoning | null {
  const thinking = asJsonObject(asJsonObject(show)?.thinking);
  if (!thinking || !Array.isArray(thinking.values)) return null;
  const values: unknown[] = thinking.values;
  if (!values.some((value) => value === true || (typeof value === 'string' && value !== 'none'))) return null;
  return { efforts: values.filter((value) => typeof value !== 'boolean'), reasons: true };
}

/**
 * Reasoning levels of a llama.cpp server `/props` answer: the levels its chat
 * template renders distinctly (`chat_template_caps.reasoning_effort_levels`)
 * minus the ones it raises on (`reasoning_effort_rejected`). Null for any other shape.
 */
export function llamaCppReasoning(props: unknown): UpstreamReasoning | null {
  const caps = asJsonObject(asJsonObject(props)?.chat_template_caps);
  if (!caps || !Array.isArray(caps.reasoning_effort_levels)) return null;
  const rejected = new Set<unknown>(Array.isArray(caps.reasoning_effort_rejected) ? caps.reasoning_effort_rejected : []);
  const levels = (caps.reasoning_effort_levels as unknown[]).filter((level) => !rejected.has(level));
  return { efforts: levels, reasons: namesReasoningLevel(levels) };
}

/** Statuses that say a server has no such endpoint, rather than that it failed. */
const MISSING_ENDPOINT_STATUSES = new Set([404, 405]);

/**
 * The server's reasoning levels for one model; null when both endpoints are missing
 * (a 404 or 405, as on vLLM or SGLang, which publish no levels); `unread` when
 * neither endpoint answered otherwise.
 */
async function upstreamReasoning(
  base: string,
  model: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<UpstreamReasoning | null | 'unread'> {
  let missing = 0;
  const noteMissing: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (MISSING_ENDPOINT_STATUSES.has(response.status)) missing += 1;
    return response;
  };
  // llama.cpp: one model per server, or `?model=` in router mode; `autoload=false` never loads a model to answer.
  const props = await fetchUpstreamJson(
    `${base}/props?${new URLSearchParams({ model, autoload: 'false' })}`,
    { headers, signal },
    noteMissing,
  );
  if (asJsonObject(asJsonObject(props)?.chat_template_caps)) return llamaCppReasoning(props);
  const show = await fetchUpstreamJson(
    `${base}/api/show`,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model }), signal },
    noteMissing,
  );
  if (props === undefined && show === undefined) return missing === 2 ? null : 'unread';
  return ollamaReasoning(show);
}

/** Models asked about at once. */
const PROBE_CONCURRENCY = 4;
/** The whole read ends by then, so it holds the start at most this long. */
export const LOCAL_PROBE_DEADLINE_MS = 30_000;

/**
 * Announce the reasoning efforts of services the seller did not list itself, from the local server's own model metadata, read
 * at start with the relay's base URL and key, a few models at a time. The server is recognised by the
 * shape of its answer. The whole read ends after `deadlineMs`. A model without an answer leaves its services
 * unchanged, and one line is logged when the server could not be read.
 */
export async function announceLocalReasoning(
  baseUrl: string,
  headers: Record<string, string>,
  services: string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities>,
  upstreamModelOf: (service: string) => string,
  fetchImpl: typeof fetch = fetch,
  deadlineMs = LOCAL_PROBE_DEADLINE_MS,
): Promise<void> {
  const pending = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  if (pending.length === 0) return;
  const base = baseUrl.replace(/\/+$/, '');
  const signal = AbortSignal.timeout(deadlineMs);
  const models = [...new Set(pending.map(upstreamModelOf))];
  const found = new Map<string, UpstreamReasoning | null>();
  let unread = false;
  const probe = async () => {
    for (let model = models.shift(); model !== undefined; model = models.shift()) {
      const reasoning = signal.aborted ? 'unread' : await upstreamReasoning(base, model, headers, fetchImpl, signal).catch(() => 'unread' as const);
      if (reasoning === 'unread') unread = true;
      else found.set(model, reasoning);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, models.length) }, probe));
  for (const service of pending) fillReasoningCapabilities(serviceCapabilities, service, found.get(upstreamModelOf(service)));
  // One line for the server, however many models it could not answer for.
  if (unread) warnUnreadListing(base, '/props or /api/show');
}
