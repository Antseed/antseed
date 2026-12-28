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
 * Quantization label of an Ollama `/api/show` answer (`details.quantization_level`,
 * e.g. `"Q4_K_M"` → `"q4_k_m"`). Null when absent, `"unknown"`, or invalid.
 */
export function ollamaQuantization(show: unknown): string | null {
  return normalizeQuantizationLabel(asJsonObject(asJsonObject(show)?.details)?.quantization_level);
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

interface LocalModelMetadata {
  reasoning: UpstreamReasoning | null;
  quantization: string | null;
}

/**
 * The server's reasoning levels and quantization for one model; null when it has
 * neither llama.cpp's `/props` nor `/api/show` (404/405, as on vLLM or SGLang);
 * `unread` when neither answered with them and one failed otherwise.
 */
async function upstreamLocalMetadata(
  base: string,
  model: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  probeReasoning: boolean,
): Promise<LocalModelMetadata | null | 'unread'> {
  let missing = 0;
  const noteMissing: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (MISSING_ENDPOINT_STATUSES.has(response.status)) missing += 1;
    return response;
  };
  let props: unknown;
  if (probeReasoning) {
    // llama.cpp: one model per server, or `?model=` in router mode; `autoload=false` never loads a model to answer.
    props = await fetchUpstreamJson(
      `${base}/props?${new URLSearchParams({ model, autoload: 'false' })}`,
      { headers, signal },
      noteMissing,
    );
    if (asJsonObject(asJsonObject(props)?.chat_template_caps)) {
      return { reasoning: llamaCppReasoning(props), quantization: null };
    }
  }
  const show = await fetchUpstreamJson(
    `${base}/api/show`,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model }), signal },
    noteMissing,
  );
  if (show === undefined) {
    // Not a failure: an endpoint the server doesn't have, or a `/props` with another JSON answer.
    const settled = missing + (props === undefined ? 0 : 1);
    return settled === (probeReasoning ? 2 : 1) ? null : 'unread';
  }
  return { reasoning: ollamaReasoning(show), quantization: ollamaQuantization(show) };
}

/** Models asked about at once. */
const PROBE_CONCURRENCY = 4;
/** The whole read ends by then, so it holds the start at most this long. */
export const LOCAL_PROBE_DEADLINE_MS = 30_000;

/**
 * Announce the reasoning efforts and quantization of services the seller did not
 * set itself, from the local server's own model metadata, read at start with the
 * relay's base URL and key, a few models at a time. The server is recognised by
 * the shape of its answer. The whole read ends after `deadlineMs`. A model
 * without an answer leaves its services unchanged, and one line is logged when
 * the server could not be read.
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
  const pendingReasoning = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const pendingQuantization = servicesAwaitingQuantization(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const pending = [...new Set([...pendingReasoning, ...pendingQuantization])];
  if (pending.length === 0) return;
  const base = baseUrl.replace(/\/+$/, '');
  const signal = AbortSignal.timeout(deadlineMs);
  const reasoningModels = new Set(pendingReasoning.map(upstreamModelOf));
  const models = [...new Set(pending.map(upstreamModelOf))];
  const found = new Map<string, LocalModelMetadata | null>();
  let unreadReasoning = false;
  let unreadQuantization = false;
  const probe = async () => {
    for (let model = models.shift(); model !== undefined; model = models.shift()) {
      const wantsReasoning = reasoningModels.has(model);
      const metadata = signal.aborted
        ? 'unread'
        : await upstreamLocalMetadata(base, model, headers, fetchImpl, signal, wantsReasoning).catch(() => 'unread' as const);
      if (metadata === 'unread') {
        if (wantsReasoning) unreadReasoning = true;
        else unreadQuantization = true;
      } else {
        found.set(model, metadata);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, models.length) }, probe));
  for (const service of pendingReasoning) {
    fillReasoningCapabilities(serviceCapabilities, service, found.get(upstreamModelOf(service))?.reasoning);
  }
  for (const service of pendingQuantization) {
    fillQuantizationCapability(serviceCapabilities, service, found.get(upstreamModelOf(service))?.quantization);
  }
  // One line for the server, however many models it could not answer for.
  if (unreadReasoning || unreadQuantization) {
    warnUnreadListing(
      base,
      unreadReasoning ? '/props or /api/show' : '/api/show',
      unreadReasoning ? 'reasoning efforts' : 'quantization',
    );
  }
}
