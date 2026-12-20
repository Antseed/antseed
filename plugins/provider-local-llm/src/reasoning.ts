import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import {
  asJsonObject,
  fetchUpstreamJson,
  fillReasoningCapabilities,
  fillTokenLimitCapabilities,
  indexOpenAiModels,
  isOpenRouterUrl,
  namesReasoningLevel,
  OPENAI_LISTING_PROTOCOLS,
  openAiModelEntryTokenLimits,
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

/** A `num_ctx` line of Ollama's `parameters` text (`num_ctx   8192`), or of a Modelfile (`PARAMETER num_ctx 8192`). */
const NUM_CTX_LINE = /^\s*(?:parameter\s+)?num_ctx\s+(\d+)\s*$/i;

/**
 * The context length the model was trained for, from an Ollama `/api/show`
 * answer's `model_info` (`<arch>.context_length`, or a bare `context_length`):
 * the smallest such value that is a positive safe integer, so a stray key never
 * raises it. Undefined when `model_info` names none.
 */
function trainedContextLength(modelInfo: unknown): number | undefined {
  const info = asJsonObject(modelInfo);
  if (!info) return undefined;
  let trained: number | undefined;
  for (const [key, value] of Object.entries(info)) {
    if (key !== 'context_length' && !key.endsWith('.context_length')) continue;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) trained = Math.min(trained ?? value, value);
  }
  return trained;
}

/**
 * Token limits of an Ollama `/api/show` answer: the window only. It needs the
 * `num_ctx` the model's parameters set (the last such line, as Ollama applies
 * it): without one, Ollama runs the model with its own default context, far below
 * the length it was trained for, so nothing is announced. Ollama runs a larger
 * `num_ctx` than the model was trained for at the trained length, so the window
 * is the smaller of `num_ctx` and the trained length in `model_info`
 * ({@link trainedContextLength}), or `num_ctx` as written when `model_info` names
 * none. The shared validator refuses one out of range.
 */
export function ollamaTokenLimits(show: unknown): UpstreamTokenLimits | null {
  const answer = asJsonObject(show);
  if (!answer || typeof answer.parameters !== 'string') return null;
  let numCtx: number | undefined;
  for (const line of answer.parameters.split(/\r?\n/)) {
    const match = NUM_CTX_LINE.exec(line);
    if (match) numCtx = Number(match[1]);
  }
  if (numCtx === undefined) return null;
  // A num_ctx that is not a positive integer goes on as written, so the shared rule
  // refuses it instead of the trained length hiding it.
  if (!Number.isSafeInteger(numCtx) || numCtx <= 0) return { contextWindow: numCtx };
  const trained = trainedContextLength(answer.model_info);
  return { contextWindow: trained === undefined ? numCtx : Math.min(numCtx, trained) };
}

/** Statuses that say a server has no such endpoint, rather than that it failed. */
const MISSING_ENDPOINT_STATUSES = new Set([404, 405]);

/** What a server says about one model. */
interface LocalModelInfo {
  reasoning: UpstreamReasoning | null;
  tokenLimits: UpstreamTokenLimits | null;
}

/**
 * The server's reasoning levels and token limits for one model; `missing` when both
 * endpoints are missing (a 404 or 405, as on vLLM or SGLang, which publish no levels);
 * `unread` when neither endpoint answered otherwise.
 */
async function upstreamModelInfo(
  base: string,
  model: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<LocalModelInfo | 'missing' | 'unread'> {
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
  const llamaCpp = asJsonObject(props);
  if (asJsonObject(llamaCpp?.chat_template_caps) || asJsonObject(llamaCpp?.default_generation_settings)) {
    return { reasoning: llamaCppReasoning(props), tokenLimits: llamaCppTokenLimits(props) };
  }
  const show = await fetchUpstreamJson(
    `${base}/api/show`,
    { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model }), signal },
    noteMissing,
  );
  if (props === undefined && show === undefined) return missing === 2 ? 'missing' : 'unread';
  return { reasoning: ollamaReasoning(show), tokenLimits: ollamaTokenLimits(show) };
}

/**
 * The entries of the models a server without `/props` or `/api/show` lists at
 * `/v1/models` (`max_model_len` on vLLM and SGLang), by model id; `missing` when
 * that endpoint is missing too, `unread` when it failed.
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
 * Announce the reasoning efforts and token limits of services the seller did not set itself, from the local
 * server's own model metadata, read at start with the relay's base URL and key, a few models at a time. The
 * server is recognised by the shape of its answer. A server with neither endpoint (vLLM, SGLang) is asked once
 * for its `/v1/models` listing, for token limits only. The whole read ends after `deadlineMs`. A model without
 * an answer leaves its services unchanged, and one line is logged when the server could not be read.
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
  const awaitingLimits = servicesAwaitingTokenLimits(services, serviceApiProtocols, serviceCapabilities);
  // OpenRouter publishes no levels a request can rely on, and its catalogue gives each model's largest window
  // across its hosts: nothing it answers is read, so nothing is asked.
  if ((awaitingReasoning.length === 0 && awaitingLimits.length === 0) || isOpenRouterUrl(baseUrl)) return;
  const base = baseUrl.replace(/\/+$/, '');
  const signal = AbortSignal.timeout(deadlineMs);
  const models = [...new Set([...awaitingReasoning, ...awaitingLimits].map(upstreamModelOf))];
  // One probe outcome per model: what the server said, `missing` for a server with neither endpoint, or `unread`.
  const probed = new Map<string, LocalModelInfo | 'missing' | 'unread'>();
  const probe = async () => {
    for (let model = models.shift(); model !== undefined; model = models.shift()) {
      probed.set(model, signal.aborted ? 'unread' : await upstreamModelInfo(base, model, headers, fetchImpl, signal).catch(() => 'unread' as const));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, models.length) }, probe));
  const unread = new Set<string>(); // fixed labels of the endpoints that failed
  if ([...probed.values()].includes('unread')) unread.add('/props or /api/show');
  const infoOf = (model: string) => {
    const info = probed.get(model);
    return typeof info === 'object' ? info : undefined;
  };
  let listed: Map<string, unknown> | undefined;
  if (awaitingLimits.some((service) => probed.get(upstreamModelOf(service)) === 'missing') && !signal.aborted) {
    const answer = await listedModels(base, headers, fetchImpl, signal).catch(() => 'unread' as const);
    if (answer === 'unread') unread.add('/v1/models (read for token limits, as the server has neither /props nor /api/show)');
    else if (answer !== 'missing') listed = answer;
  }
  for (const service of awaitingReasoning) fillReasoningCapabilities(serviceCapabilities, service, infoOf(upstreamModelOf(service))?.reasoning);
  for (const service of awaitingLimits) {
    const model = upstreamModelOf(service);
    const info = probed.get(model);
    // The listing speaks only for a model whose server has neither endpoint, never for one whose probe failed.
    const limits = typeof info === 'object' ? info.tokenLimits
      : info === 'missing' && listed ? openAiModelEntryTokenLimits(listed.get(model), ownProtocols(serviceApiProtocols, service))
        : undefined;
    fillTokenLimitCapabilities(serviceCapabilities, service, limits);
  }
  // One line for the server, however many models it could not answer for.
  if (unread.size > 0) warnUnreadListing(base, [...unread].join(' and '));
}

/** A service's own protocol list, so a service named `constructor` never reads the map's prototype. */
function ownProtocols(serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined, service: string): ServiceApiProtocol[] {
  return (serviceApiProtocols && Object.hasOwn(serviceApiProtocols, service) ? serviceApiProtocols[service] : undefined) ?? [];
}
