import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  awaitsContextWindow,
  fetchUpstreamJson,
  fillQuantizationCapability,
  fillReasoningCapabilities,
  fillTokenLimitCapabilities,
  indexOpenAiModels,
  namesReasoningLevel,
  normalizeQuantizationLabel,
  OPENAI_LISTING_PROTOCOLS,
  openAiModelEntryTokenLimits,
  servicesAwaitingQuantization,
  servicesAwaitingReasoning,
  servicesAwaitingTokenLimits,
  type UpstreamReasoning,
  type UpstreamTokenLimits,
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

/**
 * Token limits of a llama.cpp server `/props` answer: the context of the slot a
 * request runs in (`default_generation_settings.n_ctx`), which the server enforces.
 */
export function llamaCppTokenLimits(props: unknown): UpstreamTokenLimits | null {
  const settings = asJsonObject(asJsonObject(props)?.default_generation_settings);
  return settings ? { contextWindow: settings.n_ctx } : null;
}

/** A `num_ctx` line of Ollama's `parameters` text (`num_ctx   8192`); the last one applies. */
const NUM_CTX_LINE = /^[ \t]*num_ctx[ \t]+(\d+)[ \t]*$/;

/**
 * Token limits of an Ollama `/api/show` answer: the window only, and only for a
 * model whose parameters set `num_ctx`. Without one, Ollama runs its own default
 * context, far below the trained length. Ollama lowers a `num_ctx` above the length
 * the model was trained for (`<arch>.context_length` in `model_info`) to that length,
 * so the window is the smaller of the two, and unknown when the trained length is.
 */
export function ollamaTokenLimits(show: unknown): UpstreamTokenLimits | null {
  const answer = asJsonObject(show);
  const info = asJsonObject(answer?.model_info);
  const trained = info?.[`${String(info['general.architecture'])}.context_length`];
  let numCtx: string | undefined;
  for (const line of typeof answer?.parameters === 'string' ? answer.parameters.split(/\r?\n/) : []) numCtx = NUM_CTX_LINE.exec(line)?.[1] ?? numCtx;
  if (numCtx === undefined || typeof trained !== 'number') return null;
  return { contextWindow: Math.min(Number(numCtx), trained) };
}

/** Statuses that say a server has no such endpoint, rather than that it failed. */
const MISSING_ENDPOINT_STATUSES = new Set([404, 405]);

/** What a server says about one model. */
interface LocalModelInfo {
  reasoning?: UpstreamReasoning | null;
  quantization?: string | null;
  tokenLimits?: UpstreamTokenLimits | null;
}

/**
 * What the server says about one model; `missing` when it is neither llama.cpp nor Ollama (no such
 * endpoint, a 404 or 405, as on vLLM or SGLang, or a `/props` with other JSON); `unread` when an
 * endpoint failed otherwise and the other did not answer for it. `withProps` false asks Ollama's
 * endpoint only: llama.cpp's `/props` holds no quantization.
 */
async function upstreamModelInfo(
  base: string,
  model: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  withProps: boolean,
): Promise<LocalModelInfo | 'missing' | 'unread'> {
  let missing = 0;
  const noteMissing: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (MISSING_ENDPOINT_STATUSES.has(response.status)) missing += 1;
    return response;
  };
  let props: unknown;
  if (withProps) {
    // llama.cpp: one model per server, or `?model=` in router mode; `autoload=false` never loads a model to answer.
    props = await fetchUpstreamJson(
      `${base}/props?${new URLSearchParams({ model, autoload: 'false' })}`,
      { headers, signal },
      noteMissing,
    );
    const llamaCpp = asJsonObject(props);
    if (asJsonObject(llamaCpp?.chat_template_caps) || asJsonObject(llamaCpp?.default_generation_settings)) {
      return { reasoning: llamaCppReasoning(props), tokenLimits: llamaCppTokenLimits(props) };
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
    return settled === (withProps ? 2 : 1) ? 'missing' : 'unread';
  }
  return { reasoning: ollamaReasoning(show), quantization: ollamaQuantization(show), tokenLimits: ollamaTokenLimits(show) };
}

/**
 * The entries of the models a server lists at `/v1/models` (`max_model_len` on vLLM
 * and SGLang), by model id; `missing` when it has no such endpoint, `unread` when it failed.
 */
async function listedModels(
  base: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<Map<string, unknown> | 'missing' | 'unread'> {
  let missing = false;
  const listing = await fetchUpstreamJson(`${base}/v1/models`, { headers, signal }, async (input, init) => {
    const response = await fetchImpl(input, init);
    missing = MISSING_ENDPOINT_STATUSES.has(response.status);
    return response;
  });
  if (listing === undefined) return missing ? 'missing' : 'unread';
  return indexOpenAiModels(listing);
}

/** Models asked about at once. */
const PROBE_CONCURRENCY = 4;
/** The whole read ends by then, so it holds the start at most this long. */
export const LOCAL_PROBE_DEADLINE_MS = 30_000;

/**
 * Announce the reasoning efforts, quantization and token limits of services the seller did not set itself, from
 * the local server's own model metadata, read at start with the relay's base URL and key, a few models at a time.
 * The server is recognised by the shape of its answer. One that is neither llama.cpp nor Ollama (vLLM, SGLang) is
 * asked once for its `/v1/models` listing, for token limits only, and so is any server for a service that awaits only
 * an output cap, which the other two never state. The whole read ends after `deadlineMs`. A model without an answer
 * leaves its services unchanged, and one line is logged when the server could not be read.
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
  const awaitingReasoning = servicesAwaitingReasoning(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const awaitingQuantization = servicesAwaitingQuantization(services, serviceApiProtocols, serviceCapabilities, OPENAI_LISTING_PROTOCOLS);
  const awaitingLimits = servicesAwaitingTokenLimits(services, serviceApiProtocols, serviceCapabilities);
  const base = baseUrl.replace(/\/+$/, '');
  const signal = AbortSignal.timeout(deadlineMs);
  const awaitingWindow = awaitingLimits.filter((service) => awaitsContextWindow(serviceCapabilities[service] ?? {}));
  const propsModels = new Set([...awaitingReasoning, ...awaitingWindow].map(upstreamModelOf));
  // Models that await only a window come last, so slow reads for it cannot use up the time of the others.
  const asking = new Set([...awaitingReasoning, ...awaitingQuantization, ...awaitingWindow]);
  const models = [...new Set([...asking].map(upstreamModelOf))];
  // One probe outcome per model: what the server said, `missing`, or `unread`.
  const probed = new Map<string, LocalModelInfo | 'missing' | 'unread'>();
  const probe = async () => {
    for (let model = models.shift(); model !== undefined; model = models.shift()) {
      probed.set(model, signal.aborted
        ? 'unread'
        : await upstreamModelInfo(base, model, headers, fetchImpl, signal, propsModels.has(model)).catch(() => 'unread' as const));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, models.length) }, probe));
  const unread: string[] = []; // fixed labels of the endpoints that failed
  const failed = [...probed.keys()].filter((model) => probed.get(model) === 'unread');
  if (failed.length > 0) unread.push(failed.some((model) => propsModels.has(model)) ? '/props or /api/show' : '/api/show');
  // A service that awaits only an output cap is looked up in the listing, whatever another service learned about its model.
  const probeOf = (service: string) => (asking.has(service) ? probed.get(upstreamModelOf(service)) : undefined) ?? 'missing';
  let listed: Map<string, unknown> | undefined;
  if (awaitingLimits.some((service) => probeOf(service) === 'missing') && !signal.aborted) {
    const answer = await listedModels(base, headers, fetchImpl, signal).catch(() => 'unread' as const);
    if (answer === 'unread') unread.push('/v1/models (read for token limits)');
    else if (answer !== 'missing') listed = answer;
  }
  const infoOf = (service: string): LocalModelInfo | undefined => {
    const info = probeOf(service);
    return typeof info === 'object' ? info : undefined;
  };
  for (const service of awaitingReasoning) fillReasoningCapabilities(serviceCapabilities, service, infoOf(service)?.reasoning);
  for (const service of awaitingQuantization) fillQuantizationCapability(serviceCapabilities, service, infoOf(service)?.quantization);
  for (const service of awaitingLimits) {
    // The listing never speaks for a model whose probe failed.
    fillTokenLimitCapabilities(serviceCapabilities, service, probeOf(service) === 'missing'
      ? openAiModelEntryTokenLimits(listed?.get(upstreamModelOf(service)))
      : infoOf(service)?.tokenLimits);
  }
  // One line for the server, however many models it could not answer for.
  if (unread.length > 0) warnUnreadListing(base, unread.join(' and '));
}
