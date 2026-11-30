import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, SerializedHttpRequest, SerializedHttpResponse, ServiceCapabilities, ServiceHealthStatus } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { parseJsonObject, parseMultipartForm } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  getHeader,
  ImageRequestError as RequestError,
  imageDataUrl,
  imageRequestService,
  isSecureUpstreamUrl,
  MAX_CONCURRENCY_CONFIG_FIELD,
  openAiError,
  parseMaxConcurrency,
  parseMinBalanceUsd,
  parseRequiredUnitPricing,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  serviceAliasGroups,
  serviceAliasKey,
  UNIT_BILLING_MODELS_CONFIG_FIELD,
  readBounded,
  readImageEditForm,
  readRunwareAccountStatus,
  RUNWARE_DEFAULT_BASE_URL,
  runwareApiUrl,
  runwareData,
  runwareErrorReason,
  runwareErrors,
  runwareTasks,
  videoProviderBaseUrl as providerBaseUrl,
  videoProviderServices as providerServices,
} from '@antseed/provider-core';
import { isServedStatus, RUNWARE_MODEL_INDEX_URL, runwareImageSchema, runwareModelEntries, type RunwareImageSchema } from './schema.js';
import { PROTOCOL, runwareImageTask, supportedParameters, takesEditImages } from './translate.js';

export { RUNWARE_DEFAULT_BASE_URL };

const GENERATIONS_PATH = '/v1/images/generations';
const EDITS_PATH = '/v1/images/edits';
/** Runware makes the images while the request waits. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;
const DOCS_TIMEOUT_MS = 15_000;
/** The answer carries every image inline. */
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const MAX_DOCS_BYTES = 4 * 1024 * 1024;
/** A Runware model ID (AIR): `creator:family@version`, such as `bytedance:seedream@5.0-pro` or `bfl:5@1`. */
const AIR = /^[a-z0-9][a-z0-9_-]*:[a-z0-9._-]+@[a-z0-9._-]+$/i;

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
    // A service is the Runware model it names, unless the alias map sends it to another.
    const aliases = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    // The alias map is keyed case-blind, so two services that differ only by case would share one model.
    const [twins] = serviceAliasGroups(services);
    if (twins) throw new Error(`Services ${twins.join(', ')} differ only by case: their Runware models would come from one alias entry`);
    const airOf = new Map(services.map(service => [service, aliases?.[serviceAliasKey(service)] ?? service]));
    const invalid = services.find(service => !AIR.test(airOf.get(service)!));
    if (invalid) throw new Error(`Invalid Runware model (AIR) for ${invalid}: ${airOf.get(invalid)} (expected creator:family@version, such as bytedance:seedream@5.0-pro)`);
    const serviceUnitBillingModels = parseRequiredUnitPricing(config, services, PROTOCOL);
    const maxConcurrency = parseMaxConcurrency(config);
    const minBalanceUsd = parseMinBalanceUsd(config, 'RUNWARE_IMAGE_MIN_BALANCE_USD');
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(services.map(service => [service, {
      inputs: ['text', 'image'],
      outputs: ['image'],
      ...configuredCapabilities?.[service],
    }]));
    // AIR → its schema; models whose schema could not be read are missing.
    const schemas = new Map<string, RunwareImageSchema>();

    // Announces the OpenAI fields each service takes, from its Runware schema.
    const init = async () => {
      const airs = [...new Set(airOf.values())];
      const entries = runwareModelEntries(await readDocsJson(RUNWARE_MODEL_INDEX_URL), airs);
      await Promise.all(airs.map(async air => {
        const schemaUrl = entries.get(air)?.schemaUrl;
        const schema = schemaUrl ? runwareImageSchema(await readDocsJson(schemaUrl)) : null;
        if (schema) schemas.set(air, schema);
        // Unknown fields: every mapped field is sent, and Runware refuses what the model does not take.
        else console.warn(`[runware-image] could not read the Runware schema of ${air}; its requests are checked by Runware only`);
      }));
      for (const service of services) {
        const schema = schemas.get(airOf.get(service)!);
        const capabilities = serviceCapabilities[service]!;
        if (!schema) continue;
        if (!configuredCapabilities?.[service]?.inputs && !takesEditImages(schema)) capabilities.inputs = ['text'];
        if (capabilities.supportedParameters) continue;
        const parameters = supportedParameters(schema);
        if (validateServiceCapabilityFields({ supportedParameters: parameters }).length === 0) capabilities.supportedParameters = parameters;
      }
    };

    let active = 0;

    const run = async (request: SerializedHttpRequest): Promise<SerializedHttpResponse> => {
      const path = request.path.split('?', 1)[0]?.toLowerCase();
      const edit = path === EDITS_PATH;
      if (request.method.toUpperCase() !== 'POST' || (!edit && path !== GENERATIONS_PATH)) {
        throw new RequestError(404, `Unsupported image endpoint ${request.method} ${request.path}`);
      }
      const form = edit ? await readImageEditForm(request, parseMultipartForm(request.body, getHeader(request.headers, 'content-type'))) : null;
      const fields: Record<string, unknown> | null = form ? form.fields : parseJsonObject(request.body);
      if (!fields) throw new RequestError(400, 'Image request must be a JSON object.');
      const service = imageRequestService(request, fields, services);
      const air = airOf.get(service)!;
      const taskUUID = randomUUID();
      const images = form ? { images: await Promise.all(form.images.map(imageDataUrl)), ...(form.mask ? { mask: await imageDataUrl(form.mask) } : {}) } : null;
      const task = runwareImageTask(air, schemas.get(air) ?? null, fields, images, taskUUID);

      const upstream = await runwareTasks(apiUrl, authorization, [task], AbortSignal.timeout(REQUEST_TIMEOUT_MS));
      const body = await readBounded(upstream, MAX_RESULT_BYTES);
      const answer = body ? parseJsonObject(body) : null;
      const rejection = runwareErrors(answer)[0];
      if (rejection?.code === 'insufficientCredits') return openAiError(request.requestId, 402, 'The seller\'s upstream account is out of credit');
      // A refused key or a rate limit is the seller's account, not the buyer's request.
      if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 401 && upstream.status !== 403 && upstream.status !== 429) {
        return openAiError(request.requestId, upstream.status, runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstream.status}`);
      }
      const url = task.outputType === 'URL';
      const data = runwareData(answer).filter(entry => entry.taskUUID === taskUUID).flatMap((entry): Array<{ url: string } | { b64_json: string }> => {
        if (url) return typeof entry.imageURL === 'string' && entry.imageURL.startsWith('https://') ? [{ url: entry.imageURL }] : [];
        return typeof entry.imageBase64Data === 'string' && entry.imageBase64Data ? [{ b64_json: entry.imageBase64Data }] : [];
      });
      if (!upstream.ok || data.length === 0) {
        if (rejection) console.warn(`[runware-image] ${service} failed: ${runwareErrorReason(rejection) ?? 'no reason'}`);
        return openAiError(request.requestId, 502, body ? 'Runware returned no image' : 'Runware\'s answer was too large');
      }
      return {
        requestId: request.requestId,
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify({ created: Math.floor(Date.now() / 1000), data })),
      };
    };

    const handleRequest: Provider['handleRequest'] = async (request) => {
      if (active >= maxConcurrency) return openAiError(request.requestId, 429, 'Max concurrency reached');
      active += 1;
      try {
        return await run(request);
      } catch (cause) {
        if (cause instanceof RequestError) return openAiError(request.requestId, cause.statusCode, cause.message, cause.param);
        if (cause instanceof Error && cause.name === 'TimeoutError') return openAiError(request.requestId, 504, 'Runware did not finish the image in time');
        console.warn(`[runware-image] request failed: ${cause instanceof Error ? cause.message : String(cause)}`);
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
      // Free: Runware's public model list says whether each model is still served.
      async checkServiceHealth(checked) {
        const index = await readDocsJson(RUNWARE_MODEL_INDEX_URL);
        const entries = runwareModelEntries(index, checked.map(service => airOf.get(service) ?? service));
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
