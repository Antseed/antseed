import type {
  AntseedProviderPlugin,
  Provider,
  ProviderStreamCallbacks,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ServiceApiProtocol,
} from '@antseed/node';
import { parseStrictJson } from '@antseed/antseed-verifier';
import { ANTSEED_STREAMING_RESPONSE_HEADER, isContentFreeLogging } from '@antseed/node';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  asJsonObject,
  buildServiceApiProtocols,
  isSecureUpstreamUrl,
  jsonObject,
  MAX_CONCURRENCY_CONFIG_FIELD,
  openAiError,
  parseJsonObject,
  parseMaxConcurrency,
  parseNonNegativeNumber,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
  providerBaseUrl,
  providerServices,
  readBounded,
  serviceAliasGroups,
  serviceAliasKey,
  upstreamModelOf,
  validateRequestService,
} from '@antseed/provider-core';
import { assertMlKemSupported, buildE2eeRequest, decryptE2eeResponse, DEFAULT_MAX_RESPONSE_BYTES, E2eeSseDecryptor } from './crypto.js';
import { ChutesApiError, ChutesModelError, ChutesNoVerifiedInstanceError, ChutesSessionManager, isChuteId, type ChutesSessionDeps } from './session.js';

export { ChutesNoVerifiedInstanceError } from './session.js';

const CHUTES_DEFAULT_BASE_URL = 'https://api.chutes.ai';
const DEFAULT_PATH = '/v1/chat/completions';
/** Plain path segments only: the path goes in a header, and the instance looks it up as it is. */
const E2E_PATH = /^(?:\/[A-Za-z0-9_~.-]+)+\/?$/;
const COMPLETIONS_PATH = /\/completions\/?$/i;
const MAX_ERROR_BYTES = 64 * 1024;
const MAX_REASON_CHARS = 500;
const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };

/** A request this plugin refuses without calling Chutes. */
class RequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

class UpstreamTimeoutError extends Error {}

/** Aborts a call once Chutes has been silent for `DEFAULT_HTTP_TIMEOUT_MS`, however long the whole answer takes. */
class IdleDeadline {
  private readonly _controller = new AbortController();
  private _paused = false;
  private readonly _timer = setTimeout(() => {
    if (!this._paused) this._controller.abort(new UpstreamTimeoutError(`Chutes sent nothing for ${DEFAULT_HTTP_TIMEOUT_MS}ms`));
  }, DEFAULT_HTTP_TIMEOUT_MS);

  readonly signal = this._controller.signal;

  refresh(): void {
    this._paused = false;
    if (!this.signal.aborted) this._timer.refresh();
  }

  /** Until the next `refresh`, while the buyer is the slow side. */
  pause(): void {
    this._paused = true;
  }

  /** Ends the call, along with any part of its answer not read. */
  dispose(): void {
    clearTimeout(this._timer);
    this._controller.abort();
  }
}

/** The path the instance runs, without the query. */
function e2ePathOf(path: string): string {
  const e2ePath = path.split('?', 1)[0] || DEFAULT_PATH;
  if (!E2E_PATH.test(e2ePath) || e2ePath.includes('..')) throw new RequestError(400, 'Unsupported request path');
  return e2ePath;
}

/** Why Chutes refused a request, from its JSON error. */
function upstreamReason(body: Buffer | null): string | undefined {
  const error = body ? jsonObject(body) : null;
  if (!error) return undefined;
  const inner = asJsonObject(error['error']) ?? asJsonObject(error['detail']);
  const reason = [inner?.['message'], error['detail'], error['message'], error['error']].find((value) => typeof value === 'string' && value.trim());
  return typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_CHARS) : undefined;
}

/** Whether Chutes may have refused the request for its nonce or instance, which a new session replaces. */
function refusesSession(status: number, body: Buffer | null): boolean {
  return [401, 403, 409, 410].includes(status) || (status === 400 && body !== null && /nonce/i.test(body.toString('utf8')));
}

function withRetryAfter(response: SerializedHttpResponse, retryAfter: string | null): SerializedHttpResponse {
  const seconds = retryAfter?.trim();
  return seconds && /^\d{1,6}$/.test(seconds) ? { ...response, headers: { ...response.headers, 'retry-after': seconds } } : response;
}

/** `openai-chat-completions` for every service, plus the formats the seller adds to some. */
function serviceProtocols(services: string[], raw: string | undefined): Record<string, ServiceApiProtocol[]> {
  const key = 'ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON';
  const protocols = buildServiceApiProtocols(services, 'openai-chat-completions') ?? {};
  for (const [service, extra] of Object.entries(parseJsonObject(raw, key) ?? {})) {
    if (!Object.hasOwn(protocols, service)) throw new Error(`${key} has unknown service "${service}"`);
    if (!Array.isArray(extra)) throw new Error(`${key}.${service} must be an array`);
    const validated = extra.map((protocol: unknown): ServiceApiProtocol => {
      if (protocol !== 'openai-responses' && protocol !== 'anthropic-messages') {
        throw new Error(`${key}.${service} supports only openai-responses and anthropic-messages`);
      }
      return protocol;
    });
    protocols[service] = [...new Set([...protocols[service]!, ...validated])];
  }
  return protocols;
}

/** The chutes the seller pinned, by service or Chutes model name. Anything ambiguous in it stops the seller at start. */
function chuteIdOverrides(raw: string | undefined): Record<string, string> | undefined {
  const key = 'CHUTES_E2EE_CHUTE_IDS_JSON';
  if (!raw?.trim()) return undefined;
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asJsonObject(parseStrictJson(raw));
  } catch (err) {
    throw new Error(`${key} must be valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed) throw new Error(`${key} must be a JSON object`);
  const overrides: Record<string, string> = {};
  for (const [name, chuteId] of Object.entries(parsed)) {
    const alias = serviceAliasKey(name);
    if (!alias || Object.hasOwn(overrides, alias)) throw new Error(`${key} has an empty name, or names that differ only by case: "${name}"`);
    if (typeof chuteId !== 'string' || !isChuteId(chuteId)) throw new Error(`${key} maps "${name}" to ${JSON.stringify(chuteId)}, which is not a chute id (UUID)`);
    overrides[alias] = chuteId;
  }
  return overrides;
}

/** The provider, with the network, hardware checks and clock replaceable for tests. */
export function createChutesE2eeProvider(config: Record<string, string>, deps: ChutesSessionDeps = {}): Provider {
  assertMlKemSupported();
  const apiKey = config['CHUTES_API_KEY']?.trim();
  if (!apiKey) throw new Error('CHUTES_API_KEY is required');
  const baseUrl = providerBaseUrl(config['CHUTES_BASE_URL'], CHUTES_DEFAULT_BASE_URL, 'CHUTES_BASE_URL');
  if (!isSecureUpstreamUrl(baseUrl)) throw new Error('CHUTES_BASE_URL must use https (plain http only for localhost)');
  const services = providerServices(config['ANTSEED_ALLOWED_SERVICES']);
  // Requests and the alias map match services case-blind, so one of the two would be sold as the other.
  const [twins] = serviceAliasGroups(services);
  if (twins) throw new Error(`Services ${twins.join(', ')} differ only by case`);
  const allowedServices = new Set(services.map(serviceAliasKey));
  const targetOf = upstreamModelOf(parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']));
  const serviceApiProtocols = serviceProtocols(services, config['ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON']);
  const serviceCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
  const servicePricing = parseServicePricingJson(config['ANTSEED_SERVICE_PRICING_JSON']);
  const cachedInputPrice = config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'];
  const maxConcurrency = parseMaxConcurrency(config);
  const overrides = chuteIdOverrides(config['CHUTES_E2EE_CHUTE_IDS_JSON']);
  const fetchFn = deps.fetchFn ?? fetch;
  const sessions = new ChutesSessionManager({ ...deps, apiBase: baseUrl, apiKey, ...(overrides ? { chuteIdOverrides: overrides } : {}) });

  /** Checks a buyer's request and makes it the one the instance gets. */
  const prepare = (request: SerializedHttpRequest) => {
    if (request.method !== 'POST') throw new RequestError(405, 'Only POST requests are supported');
    const e2ePath = e2ePathOf(request.path);
    const body = jsonObject(Buffer.from(request.body));
    if (!body) throw new RequestError(400, 'The request body must be a JSON object');
    const refused = validateRequestService(request, allowedServices, () => body);
    if (refused) throw new RequestError(403, refused);
    const { service: named, ...payload } = body;
    const requested = named ?? payload['model'];
    if (typeof requested !== 'string' || !requested.trim()) throw new RequestError(400, 'The request must name a model');
    const service = services.find((id) => id === requested.trim()) ?? services.find((id) => serviceAliasKey(id) === serviceAliasKey(requested));
    if (service === undefined) throw new RequestError(403, `Service "${requested}" is not offered`);
    const target = targetOf(service);
    // An instance serves its model under the chute's name only, and nobody on the way can rewrite an encrypted
    // request. So a service mapped to a chute id keeps its own name.
    payload['model'] = isChuteId(target) ? service : target;
    const stream = payload['stream'] === true;
    if (stream && COMPLETIONS_PATH.test(e2ePath)) {
      // The seller bills by the usage the stream reports.
      payload['stream_options'] = { ...asJsonObject(payload['stream_options']), include_usage: true };
    }
    return { e2ePath, payload, stream, target, service };
  };

  const relayStream = async (
    requestId: string,
    response: Response,
    decryptor: E2eeSseDecryptor,
    deadline: IdleDeadline,
    callbacks: ProviderStreamCallbacks | undefined,
  ): Promise<SerializedHttpResponse> => {
    const answer: Uint8Array[] = [];
    let answerBytes = 0;
    /** Events from before the instance's first encrypted chunk, which only Chutes vouches for. */
    let held: Uint8Array[] | undefined = [];
    let buyerGone = false;
    /** The buyer leaving does not stop the answer (Chutes charges for it, and so does the seller) unless its signal does. */
    const toBuyer = async (send: (callbacks: ProviderStreamCallbacks) => void | Promise<void>): Promise<void> => {
      if (!callbacks || buyerGone) return;
      try {
        await send(callbacks);
      } catch {
        buyerGone = true;
      }
    };
    const send = async (data: Uint8Array): Promise<void> => {
      answer.push(data);
      deadline.pause();
      await toBuyer((to) => to.onResponseChunk({ requestId, data, done: false }));
      deadline.refresh();
    };
    const deliver = async (events: Uint8Array[]): Promise<void> => {
      for (const data of events) {
        answerBytes += data.length;
        if (answerBytes > DEFAULT_MAX_RESPONSE_BYTES) throw new Error(`Chutes' answer is larger than ${DEFAULT_MAX_RESPONSE_BYTES} bytes`);
        if (held) held.push(data);
        else await send(data);
      }
      // A 200 starts only once the instance itself said something, so a stream without an answer can still fail as a whole.
      if (!held || !(decryptor.sawEncryptedChunk || decryptor.sawError)) return;
      const first = held;
      held = undefined;
      await toBuyer((to) => to.onResponseStart({
        requestId,
        statusCode: 200,
        headers: { ...SSE_HEADERS, [ANTSEED_STREAMING_RESPONSE_HEADER]: '1' },
        body: new Uint8Array(0),
      }));
      for (const data of first) await send(data);
    };

    const reader = response.body?.getReader();
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        deadline.refresh();
        await deliver(decryptor.push(value));
        // Now, not at the next chunk: after a changed one, Chutes may send nothing more until the deadline.
        if (decryptor.failure) throw decryptor.failure;
      }
      await deliver(decryptor.flush());
      if (decryptor.failure) throw decryptor.failure;
      if (held || answer.length === 0) throw new Error('Chutes ended the stream without an answer');
      if (!decryptor.sawDone && !decryptor.sawError) throw new Error('Chutes ended the stream before the answer was complete');
    } catch (err) {
      if (!callbacks || held) throw err;
      logFailure(err);
      // The buyer has the start of the answer: the stream itself says it broke, as HttpRelay's do.
      const openEvent = answer.length > 0 && !Buffer.from(answer.at(-1)!).toString('latin1').endsWith('\n\n');
      await send(Buffer.from(`${openEvent ? '\n' : ''}event: error\ndata: ${failureMessage(err)}\n\n`));
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
    await toBuyer((to) => to.onResponseChunk({ requestId, data: new Uint8Array(0), done: true }));
    return { requestId, statusCode: 200, headers: { ...SSE_HEADERS }, body: new Uint8Array(Buffer.concat(answer)) };
  };

  const run = async (request: SerializedHttpRequest, callbacks?: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
    const { requestId } = request;
    const { e2ePath, payload, stream, target, service } = prepare(request);
    const chuteId = await sessions.resolveChuteId(target, service);
    for (let retried = false; ; retried = true) {
      const session = await sessions.acquireSession(chuteId);
      const { blob, responseSk } = buildE2eeRequest(session.e2ePubkey, payload);
      const deadline = new IdleDeadline();
      try {
        const response = await fetchFn(`${baseUrl}/e2e/invoke`, {
          method: 'POST',
          redirect: 'error',
          signal: callbacks?.signal ? AbortSignal.any([deadline.signal, callbacks.signal]) : deadline.signal,
          headers: {
            authorization: `Bearer ${apiKey}`,
            'x-chute-id': chuteId,
            'x-instance-id': session.instanceId,
            'x-e2e-nonce': session.nonce,
            'x-e2e-stream': String(stream),
            'x-e2e-path': e2ePath,
            'content-type': 'application/octet-stream',
          },
          body: blob,
        });
        deadline.refresh();
        if (response.status === 200) {
          if (stream) return await relayStream(requestId, response, new E2eeSseDecryptor(responseSk), deadline, callbacks);
          const sealed = await readBounded(response, DEFAULT_MAX_RESPONSE_BYTES);
          if (!sealed) throw new Error(`Chutes' answer is larger than ${DEFAULT_MAX_RESPONSE_BYTES} bytes`);
          return { requestId, statusCode: 200, headers: { 'content-type': 'application/json' }, body: new Uint8Array(decryptE2eeResponse(sealed, responseSk)) };
        }

        const body = await readBounded(response, MAX_ERROR_BYTES);
        if (!retried && refusesSession(response.status, body)) {
          sessions.invalidateNonces(chuteId);
          continue;
        }
        const reason = upstreamReason(body);
        console.warn(`[chutes-e2ee] Chutes answered HTTP ${response.status}${reason && !isContentFreeLogging() ? `: ${reason}` : ''}`);
        const statusCode = response.status >= 400 ? response.status : 502;
        return withRetryAfter(openAiError(requestId, statusCode, reason ?? `Chutes answered HTTP ${response.status}`), response.headers.get('retry-after'));
      } catch (err) {
        // A read cut off by the deadline fails with an error of its own.
        throw deadline.signal.aborted ? deadline.signal.reason : err;
      } finally {
        deadline.dispose();
      }
    }
  };

  let active = 0;
  const handle = async (request: SerializedHttpRequest, callbacks?: ProviderStreamCallbacks): Promise<SerializedHttpResponse> => {
    const { requestId } = request;
    if (active >= maxConcurrency) return openAiError(requestId, 429, 'Max concurrency reached');
    active += 1;
    try {
      return await run(request, callbacks);
    } catch (err) {
      if (err instanceof RequestError) return openAiError(requestId, err.statusCode, err.message);
      logFailure(err);
      // Without a verified key there is nothing to encrypt to, and a prompt never goes out in plain text.
      if (err instanceof ChutesNoVerifiedInstanceError || err instanceof ChutesModelError) {
        const response = openAiError(requestId, 503, 'No verified confidential instance of this model is available');
        const retryAfter = err instanceof ChutesNoVerifiedInstanceError ? err.retryAfterSeconds : undefined;
        return withRetryAfter(response, retryAfter === undefined ? null : String(retryAfter));
      }
      if (err instanceof ChutesApiError) {
        // The seller's account or a rate limit: the seller's runtime reads the status and hides the account.
        const statusCode = [401, 402, 403, 429].includes(err.status) ? err.status : 502;
        return withRetryAfter(openAiError(requestId, statusCode, err.message), err.retryAfter);
      }
      return openAiError(requestId, err instanceof UpstreamTimeoutError ? 504 : 502, failureMessage(err));
    } finally {
      active -= 1;
    }
  };

  return {
    name: 'chutes-e2ee',
    services,
    pricing: {
      defaults: {
        inputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_INPUT_USD_PER_MILLION'], 'ANTSEED_INPUT_USD_PER_MILLION', 1),
        outputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_OUTPUT_USD_PER_MILLION'], 'ANTSEED_OUTPUT_USD_PER_MILLION', 2),
        ...(cachedInputPrice ? { cachedInputUsdPerMillion: parseNonNegativeNumber(cachedInputPrice, 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', 0) } : {}),
      },
      ...(servicePricing ? { services: servicePricing } : {}),
    },
    serviceApiProtocols,
    ...(serviceCapabilities ? { serviceCapabilities } : {}),
    maxConcurrency,
    getCapacity: () => ({ current: active, max: maxConcurrency }),
    handleRequest: (request) => handle(request),
    handleRequestStream: (request, callbacks) => handle(request, callbacks),
  };
}

function failureMessage(err: unknown): string {
  return err instanceof UpstreamTimeoutError ? 'Chutes did not answer in time' : 'Could not get a complete encrypted answer from Chutes';
}

function logFailure(err: unknown): void {
  // An exception can quote what Chutes sent; content-free mode keeps only its kind.
  const kind = err instanceof Error ? err.name : 'error';
  const cause = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
  console.warn(`[chutes-e2ee] request failed: ${isContentFreeLogging() ? kind : `${err instanceof Error ? err.message : String(err)}${cause}`}`);
}

const plugin: AntseedProviderPlugin = {
  name: 'chutes-e2ee',
  displayName: 'Chutes E2EE',
  version: '0.1.0',
  type: 'provider',
  description: 'Sell Chutes confidential models, with every prompt encrypted to an attested GPU instance',
  configSchema: [
    { key: 'CHUTES_API_KEY', label: 'Chutes API Key', type: 'secret', required: true, description: 'Chutes API key' },
    { key: 'CHUTES_BASE_URL', label: 'Chutes URL', type: 'string', required: false, default: CHUTES_DEFAULT_BASE_URL, description: 'Chutes API base URL (https)' },
    { key: 'CHUTES_E2EE_CHUTE_IDS_JSON', label: 'Chute IDs', type: 'string', required: false, description: 'JSON map of service or Chutes model name → chute UUID, for models not to look up by name' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Allowed Services', type: 'string[]', required: true, description: 'Services to sell' },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Alias Map', type: 'string', required: false, description: 'JSON map of announced service → Chutes model name or chute UUID' },
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: 1, description: 'Input price in USD per 1M tokens' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: 2, description: 'Output price in USD per 1M tokens' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON' },
    { key: 'ANTSEED_SERVICE_EXTRA_PROTOCOLS_JSON', label: 'Service Extra Protocols JSON', type: 'string', required: false, description: 'Per-service extra protocols: openai-responses and anthropic-messages (in addition to openai-chat-completions)' },
    MAX_CONCURRENCY_CONFIG_FIELD,
  ],
  createProvider: (config) => createChutesE2eeProvider(config),
};

export default plugin;
