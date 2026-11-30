import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, SerializedHttpRequest, SerializedHttpResponse, ServiceCapabilities, ServiceHealthStatus } from '@antseed/node';
import { isContentFreeLogging, validateServiceCapabilityFields } from '@antseed/node';
import { isImageEditPath, parseJsonObject, parseMultipartForm } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  classifyRunwareCreate,
  getHeader,
  imageAnswer,
  imageAnswerTooLarge,
  ImageRequestError as RequestError,
  imageDataUrl,
  imageRequestService,
  isRunwareModelId,
  isSecureUpstreamUrl,
  MAX_CONCURRENCY_CONFIG_FIELD,
  MAX_IMAGE_ANSWER_BYTES,
  openAiError,
  parseMaxConcurrency,
  parseMinBalanceUsd,
  parseRequiredUnitPricing,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  providerBaseUrl,
  providerServices,
  serviceAliasGroups,
  serviceAliasKey,
  UNIT_BILLING_MODELS_CONFIG_FIELD,
  readBounded,
  readImageEditForm,
  readRunwareAccountStatus,
  RUNWARE_DEFAULT_BASE_URL,
  runwareApiUrl,
  type RunwareCreateAnswer,
  runwareCreateStatus,
  runwareData,
  runwareErrorReason,
  runwareErrors,
  runwareTasks,
  type RunwareError,
} from '@antseed/provider-core';
import { isServedStatus, RUNWARE_MODEL_INDEX_URL, runwareImageSchema, runwareModelEntries, type RunwareImageSchema, type RunwareModelEntry } from './schema.js';
import { PROTOCOL, runwareImageTask, supportedParameters, takesEditImages, withDefaultSize } from './translate.js';

export { RUNWARE_DEFAULT_BASE_URL };

const GENERATIONS_PATH = '/v1/images/generations';
/**
 * Runware makes the images while the request waits. The buyer waits 5 minutes from sending the request, so a minute is
 * left for its payment, an edit's upload and delivering the answer, a timeout's included.
 */
const REQUEST_TIMEOUT_MS = 4 * 60_000;
/** How often a schema already read is read again, so the seller follows the options Runware adds or drops. */
const SCHEMA_REFRESH_MS = 6 * 60 * 60_000;
const DOCS_TIMEOUT_MS = 15_000;
/** Runware's answer carries every image inline, beside a few fields per image; a larger one can't reach the buyer. */
const MAX_RESULT_BYTES = MAX_IMAGE_ANSWER_BYTES + 1024 * 1024;
const MAX_DOCS_BYTES = 4 * 1024 * 1024;
/**
 * Whether a Runware error refuses a task for naming no size, from a model that needs one though its schema doesn't say so:
 * `missingDimensionParameters` (Seedream 5.0) or `missingParameter` about the width or height (FLUX 3).
 */
function refusesMissingSize(entry: RunwareError & { parameter?: unknown }): boolean {
  if (entry.code === 'missingDimensionParameters') return true;
  return entry.code === 'missingParameter' && typeof entry.parameter === 'string' && /\b(width|height)\b/i.test(entry.parameter);
}
/** An upstream error code worth logging in content-free mode: an identifier, never free text. */
const ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** A JSON document from Runware's docs, or null. */
async function readDocsJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(DOCS_TIMEOUT_MS) });
    const body = response.ok ? await readBounded(response, MAX_DOCS_BYTES) : null;
    return body ? JSON.parse(body.toString('utf8')) : null;
  } catch {
    return null;
  }
}

/** A model's schema from Runware's docs, or null when it can't be read (a remote schema is trusted to be nothing). */
async function readSchema(entry: RunwareModelEntry | undefined): Promise<RunwareImageSchema | null> {
  if (!entry?.schemaUrl) return null;
  const document = await readDocsJson(entry.schemaUrl);
  try {
    return runwareImageSchema(document);
  } catch {
    return null;
  }
}

/** What the seller logs of a Runware error: its reason, or in content-free mode only an identifier-shaped code. */
function loggedReason(error: RunwareError | undefined, status: number): string {
  if (!isContentFreeLogging()) return runwareErrorReason(error) ?? `HTTP ${status}`;
  return typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? `${error.code} (HTTP ${status})` : `HTTP ${status}`;
}

const plugin: AntseedProviderPlugin = {
  name: 'runware-image',
  displayName: 'Runware Image',
  version: '0.1.0',
  type: 'provider',
  description: 'Sell Runware image models through the OpenAI Images API',
  configSchema: [
    { key: 'RUNWARE_IMAGE_BASE_URL', label: 'Runware URL', type: 'string', default: RUNWARE_DEFAULT_BASE_URL },
    { key: 'RUNWARE_IMAGE_API_KEY', label: 'Runware API Key', type: 'secret', required: true },
    {
      key: 'RUNWARE_IMAGE_MIN_BALANCE_USD',
      label: 'Minimum Balance (USD)',
      type: 'number',
      default: 0,
      description: 'Stop advertising image models while the Runware balance is at or below this amount',
    },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Services', type: 'string[]', required: true },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Aliases', type: 'string', description: 'JSON map of announced service → Runware model (AIR)' },
    UNIT_BILLING_MODELS_CONFIG_FIELD,
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Capabilities', type: 'string' },
    MAX_CONCURRENCY_CONFIG_FIELD,
  ],
  createProvider(config): Provider {
    const apiKey = config['RUNWARE_IMAGE_API_KEY']?.trim();
    if (!apiKey) throw new Error('RUNWARE_IMAGE_API_KEY is required');
    const baseUrl = providerBaseUrl(config['RUNWARE_IMAGE_BASE_URL'], RUNWARE_DEFAULT_BASE_URL, 'RUNWARE_IMAGE_BASE_URL');
    // The seller key and buyer images go to it.
    if (!isSecureUpstreamUrl(baseUrl)) throw new Error('RUNWARE_IMAGE_BASE_URL must use https (plain http only for localhost)');
    const apiUrl = runwareApiUrl(baseUrl);
    const services = providerServices(config['ANTSEED_ALLOWED_SERVICES']);
    // Buyers read `peer@service`, and an AIR has an `@`: a service is named apart from its model and mapped to it.
    const pinned = services.find(service => service.includes('@'));
    if (pinned) throw new Error(`Service ${pinned} contains "@", which buyers read as peer@service: name it without "@" and map it to its Runware model in ANTSEED_SERVICE_ALIAS_MAP_JSON`);
    // A service is the Runware model it names, unless the alias map sends it to another.
    const aliases = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    // The alias map is keyed case-blind, so two services that differ only by case would share one model.
    const [twins] = serviceAliasGroups(services);
    if (twins) throw new Error(`Services ${twins.join(', ')} differ only by case: their Runware models would come from one alias entry`);
    const airOf = new Map(services.map(service => {
      const air = aliases?.[serviceAliasKey(service)] ?? service;
      if (!isRunwareModelId(air)) throw new Error(`Invalid Runware model (AIR) for ${service}: ${air} (expected creator:family@version, such as bytedance:seedream@5.0-pro)`);
      return [service, air];
    }));
    const serviceUnitBillingModels = parseRequiredUnitPricing(config, services, PROTOCOL);
    const maxConcurrency = parseMaxConcurrency(config);
    const minBalanceUsd = parseMinBalanceUsd(config, 'RUNWARE_IMAGE_MIN_BALANCE_USD');
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(services.map(service => [service, {
      // Edits wait for the model's schema, which says how it takes images.
      inputs: ['text'],
      outputs: ['image'],
      ...configuredCapabilities?.[service],
    }]));
    const airs = [...new Set(airOf.values())];
    // AIR → its schema, kept when a later read fails; models whose schema could not be read yet are missing.
    const schemas = new Map<string, RunwareImageSchema>();
    const schemaReadAt = new Map<string, number>();

    /** Announces what a service takes from its model's schema, leaving what the seller configured. */
    const announce = (service: string, schema: RunwareImageSchema) => {
      const capabilities = serviceCapabilities[service]!;
      const configured = configuredCapabilities?.[service];
      if (!configured?.inputs) capabilities.inputs = takesEditImages(schema) ? ['text', 'image'] : ['text'];
      if (configured?.supportedParameters) return;
      const parameters = supportedParameters(schema);
      if (validateServiceCapabilityFields({ supportedParameters: parameters }).length === 0) capabilities.supportedParameters = parameters;
      else delete capabilities.supportedParameters;
    };

    /**
     * Reads the schemas that are missing or due for a refresh, and announces each service's fields from its schema.
     * Startup reads them all; health checks retry the ones Runware's docs did not answer, so a service that could not
     * announce its fields (and, without them, takes no edits) does once the docs are back, and refresh the others.
     * Returns the models whose schema is still missing.
     */
    const learnSchemas = async (entries: Map<string, RunwareModelEntry>): Promise<string[]> => {
      const now = Date.now();
      const due = airs.filter(air => now - (schemaReadAt.get(air) ?? -Infinity) >= SCHEMA_REFRESH_MS);
      const read = new Set<string>();
      await Promise.all(due.map(async air => {
        const schema = await readSchema(entries.get(air));
        if (!schema) return;
        schemas.set(air, schema);
        schemaReadAt.set(air, now);
        read.add(air);
      }));
      for (const service of services) {
        const air = airOf.get(service)!;
        if (read.has(air)) announce(service, schemas.get(air)!);
      }
      return airs.filter(air => !schemas.has(air));
    };

    const init = async () => {
      const unread = await learnSchemas(runwareModelEntries(await readDocsJson(RUNWARE_MODEL_INDEX_URL), airs));
      // Unknown fields: every mapped field is sent, and Runware refuses what the model does not take.
      for (const air of unread) console.warn(`[runware-image] could not read the Runware schema of ${air}; its requests are checked by Runware only until it can`);
    };

    let active = 0;

    const run = async (request: SerializedHttpRequest): Promise<SerializedHttpResponse> => {
      const edit = isImageEditPath(request.path);
      if (request.method.toUpperCase() !== 'POST' || (!edit && request.path.split('?', 1)[0]?.toLowerCase() !== GENERATIONS_PATH)) {
        throw new RequestError(404, `Unsupported image endpoint ${request.method} ${request.path}`);
      }
      const form = edit ? await readImageEditForm(request, parseMultipartForm(request.body, getHeader(request.headers, 'content-type'))) : null;
      const fields: Record<string, unknown> | null = form ? form.fields : parseJsonObject(request.body);
      if (!fields) throw new RequestError(400, 'Image request must be a JSON object.');
      const service = imageRequestService(request, fields, services);
      const air = airOf.get(service)!;
      const schema = schemas.get(air) ?? null;
      const images = form ? { images: await Promise.all(form.images.map(imageDataUrl)), ...(form.mask ? { mask: await imageDataUrl(form.mask) } : {}) } : null;
      const task = runwareImageTask(air, schema, fields, images, randomUUID());
      const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

      type Attempt =
        | { unread: SerializedHttpResponse }
        | { sent: Record<string, unknown>; upstream: Response; answer: Record<string, unknown> | null; verdict: RunwareCreateAnswer };
      /** Sends a task and reads Runware's answer, kept with the task sent, or the response to give when it can't be read. */
      const submit = async (sent: Record<string, unknown>): Promise<Attempt> => {
        const upstream = await runwareTasks(apiUrl, authorization, [sent], signal);
        // A rate limit or a refused key says all by its status; its body may never come.
        const byStatus = runwareCreateStatus(upstream.status) !== undefined;
        if (byStatus) await upstream.body?.cancel().catch(() => {});
        const body = byStatus ? null : await readBounded(upstream, MAX_RESULT_BYTES);
        if (!byStatus && !body) {
          return { unread: upstream.ok ? imageAnswerTooLarge(request.requestId) : openAiError(request.requestId, 502, 'Could not read Runware\'s answer') };
        }
        const answer = body ? parseJsonObject(body) : null;
        // Classified as the video plugin classifies a create: the seller's account, a rate limit, or the request refused.
        return { sent, upstream, answer, verdict: classifyRunwareCreate(upstream.status, answer, sent.taskUUID as string) };
      };

      let attempt = await submit(task);
      // A generation without a size is sent as the buyer asked, so a model that picks its own size does. One that refuses
      // it for having none (Seedream 5.0, FLUX 3) gets it again at OpenAI's default size, once: only when Runware made
      // nothing for the task and its error is about this task, so the seller never pays for two.
      if (!('unread' in attempt) && attempt.verdict.outcome === 'refused' && !images) {
        const uuid = attempt.sent.taskUUID;
        const madeNothing = !runwareData(attempt.answer).some(entry => entry.taskUUID === uuid);
        const refusedForSize = runwareErrors(attempt.answer).some(entry => refusesMissingSize(entry) && (entry.taskUUID === undefined || entry.taskUUID === uuid));
        const sized = madeNothing && refusedForSize ? withDefaultSize(attempt.sent, schema, randomUUID()) : null;
        if (sized) attempt = await submit(sized);
      }
      if ('unread' in attempt) return attempt.unread;
      const { sent, upstream, answer, verdict } = attempt;
      const taskUUID = sent.taskUUID as string;
      switch (verdict.outcome) {
        case 'out_of_credit':
          return openAiError(request.requestId, 402, 'The seller\'s upstream account is out of credit');
        case 'rate_limited': {
          // Busy, not broken: the buyer may try again.
          const retryAfter = upstream.headers.get('retry-after');
          const limited = openAiError(request.requestId, 429, 'Runware is limiting this seller\'s requests; try again later');
          return retryAfter && /^\d{1,6}$/.test(retryAfter.trim()) ? { ...limited, headers: { ...limited.headers, 'retry-after': retryAfter.trim() } } : limited;
        }
        case 'refused':
          return openAiError(request.requestId, verdict.status, verdict.reason);
        case 'accepted': {
          const url = sent.outputType === 'URL';
          const data = runwareData(answer).filter(entry => entry.taskUUID === taskUUID).flatMap((entry): Array<{ url: string } | { b64_json: string }> => {
            if (url) return typeof entry.imageURL === 'string' && entry.imageURL.startsWith('https://') ? [{ url: entry.imageURL }] : [];
            return typeof entry.imageBase64Data === 'string' && entry.imageBase64Data ? [{ b64_json: entry.imageBase64Data }] : [];
          });
          if (data.length > 0) return imageAnswer(request.requestId, data);
          break;
        }
        case 'key_refused':
          // The seller's account, which the seller's runtime keeps from the buyer (it answers 503) and its account check
          // tracks, so the model is not marked failing.
          console.warn(`[runware-image] ${service} got no image: Runware refused the API key`);
          return openAiError(request.requestId, 401, 'Runware refused the seller\'s API key');
        default:
          // No clear answer: the seller's problem, not the buyer's request.
          break;
      }
      console.warn(`[runware-image] ${service} got no image: ${loggedReason(runwareErrors(answer)[0], upstream.status)}`);
      return openAiError(request.requestId, 502, 'Runware returned no image');
    };

    const handleRequest: Provider['handleRequest'] = async (request) => {
      if (active >= maxConcurrency) return openAiError(request.requestId, 429, 'Max concurrency reached');
      active += 1;
      try {
        return await run(request);
      } catch (cause) {
        if (cause instanceof RequestError) return openAiError(request.requestId, cause.statusCode, cause.message, cause.param);
        if (cause instanceof Error && cause.name === 'TimeoutError') return openAiError(request.requestId, 504, 'Runware did not finish the image in time');
        // An exception can quote the upstream's answer; content-free mode keeps only its kind.
        console.warn(`[runware-image] request failed: ${isContentFreeLogging() ? (cause instanceof Error ? cause.name : 'error') : cause instanceof Error ? cause.message : String(cause)}`);
        return openAiError(request.requestId, 502, 'Could not get the image from Runware');
      } finally {
        active -= 1;
      }
    };

    return {
      name: 'runware-image',
      services,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: buildServiceApiProtocols(services, PROTOCOL),
      serviceUnitBillingModels,
      serviceCapabilities,
      maxConcurrency,
      getCapacity: () => ({ current: active, max: maxConcurrency }),
      init,
      handleRequest,
      // Free: Runware's public model list says whether each model is still served, and where its schema is.
      async checkServiceHealth(checked) {
        const index = await readDocsJson(RUNWARE_MODEL_INDEX_URL);
        const entries = runwareModelEntries(index, airs);
        if (Array.isArray(index)) await learnSchemas(entries);
        return Object.fromEntries(checked.map((service): [string, ServiceHealthStatus] => {
          if (!Array.isArray(index)) return [service, { status: 'unknown', reason: 'Runware model list unavailable' }];
          const air = airOf.get(service) ?? service;
          const entry = entries.get(air);
          // Runware lists only its public models.
          if (!entry) return [service, { status: 'unknown', reason: `Runware does not list ${air} publicly` }];
          if (!isServedStatus(entry.status)) return [service, { status: 'unavailable', reason: `Runware reports ${air} ${entry.status}` }];
          return [service, { status: 'available' }];
        }));
      },
      // A free call: Runware reports the account balance, so the seller stops advertising when it runs out.
      checkUpstreamAccount: () => readRunwareAccountStatus(apiUrl, authorization, minBalanceUsd),
    };
  },
};

export default plugin;
