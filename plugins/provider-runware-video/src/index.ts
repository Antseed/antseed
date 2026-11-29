import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, ServiceCapabilities, UpstreamAccountStatus } from '@antseed/node';
import { MAX_SERVICE_NAME_LENGTH, isContentFreeLogging } from '@antseed/node';
import { nativeVideoRoute, parseJsonObject, referenceVideoPriceProblem, requestService } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  parseCsv,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServiceUnitBillingModelsJson,
  MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  ConcurrencyLimiter,
  createVideoResponseStreamer,
  parseMaxVideoDownloads,
  readVideoJson as readJson,
  retrieveVideo,
  VideoFile,
  videoDownloadError as error,
  videoJsonResponse as json,
  videoSubmitTimeoutMs,
} from '@antseed/provider-core';
import { JOB_DEADLINE_MS, RunwareJobs, runwareAccountId } from './jobs.js';
import { PROTOCOL, RUNWARE_VIDEO_MODELS, inlineMedia, runwareRequestProblem, runwareTask, supportedParameters, type RunwareVideoModel } from './translate.js';

export { JOB_DEADLINE_MS, jobsFileName } from './jobs.js';
export { RUNWARE_VIDEO_MODELS, inlineMedia, runwareRequestProblem, runwareTask, supportedParameters } from './translate.js';

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';

const API_PATH = '/v1';
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
/** Inline inputs stored in Runware at once, across all creates. */
const MAX_PARALLEL_UPLOADS = 3;
/** How often stored inputs of ended or abandoned jobs are deleted again after a failed delete. */
const SWEEP_INTERVAL_MS = 10 * 60_000;

interface RunwareError {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  taskUUID?: unknown;
}

function runwareErrors(body: Record<string, unknown> | null | undefined): RunwareError[] {
  return Array.isArray(body?.errors) ? body.errors.filter((entry): entry is RunwareError => typeof entry === 'object' && entry !== null) : [];
}

function runwareData(body: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return Array.isArray(body?.data) ? body.data.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null) : [];
}

/** A readable reason from a Runware error, without the account links Runware adds. */
export function runwareErrorReason(entry: RunwareError | undefined): string | undefined {
  const message = typeof entry?.message === 'string' ? entry.message.replace(/,?\s*(?:please\s+)?[^.,]*https?:\/\/\S+/gi, '').trim() : '';
  if (message) return message.slice(0, 500);
  return typeof entry?.code === 'string' && entry.code.trim() ? entry.code.slice(0, 500) : undefined;
}

/** Codes that describe the seller's account, not the job: the job may still finish once the seller fixes them. */
const ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);

class UploadError extends Error {
  constructor(readonly outOfCredit: boolean, readonly reason?: string) {
    super('Runware did not store an input');
  }
}

const plugin: AntseedProviderPlugin = {
  name: 'runware-video',
  displayName: 'Runware Video',
  version: '0.1.0',
  type: 'provider',
  description: 'Relay video requests to Runware (Seedance, Kling)',
  configSchema: [
    { key: 'RUNWARE_VIDEO_BASE_URL', label: 'Runware URL', type: 'string', default: RUNWARE_DEFAULT_BASE_URL },
    { key: 'RUNWARE_VIDEO_API_KEY', label: 'Runware API Key', type: 'secret', required: true },
    { key: 'RUNWARE_VIDEO_MIN_BALANCE_USD', label: 'Minimum Balance (USD)', type: 'number', default: 0 },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Services', type: 'string[]', required: true },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Aliases', type: 'string' },
    { key: 'ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON', label: 'Unit Pricing', type: 'string', required: true },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Capabilities', type: 'string' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Concurrency', type: 'number', default: 10 },
    MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  ],
  createProvider(config): Provider {
    const apiKey = config['RUNWARE_VIDEO_API_KEY']?.trim();
    if (!apiKey) throw new Error('RUNWARE_VIDEO_API_KEY is required');
    const baseUrl = (config['RUNWARE_VIDEO_BASE_URL']?.trim() || RUNWARE_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('RUNWARE_VIDEO_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment');
    }
    const apiUrl = `${baseUrl}${API_PATH}`;

    const services = parseCsv(config['ANTSEED_ALLOWED_SERVICES']);
    if (services.length === 0) throw new Error('ANTSEED_ALLOWED_SERVICES is required');
    const tooLong = services.find(service => service.length > MAX_SERVICE_NAME_LENGTH);
    if (tooLong) throw new Error(`Service ID is longer than ${MAX_SERVICE_NAME_LENGTH} characters: ${tooLong}`);
    const aliases = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    /** Each service's Runware model (AIR) and how to talk to it, checked once here. */
    const upstreamOf = new Map<string, { air: string; model: RunwareVideoModel }>();
    for (const service of services) {
      const air = aliases?.[service.toLowerCase()] ?? service;
      const model = Object.hasOwn(RUNWARE_VIDEO_MODELS, air) ? RUNWARE_VIDEO_MODELS[air] : undefined;
      if (!model) throw new Error(`Unsupported Runware model for ${service}: ${air} (supported: ${Object.keys(RUNWARE_VIDEO_MODELS).join(', ')})`);
      upstreamOf.set(service, { air, model });
    }
    const serviceUnitBillingModels = parseServiceUnitBillingModelsJson(config['ANTSEED_SERVICE_UNIT_BILLING_MODELS_JSON']);
    const missingPricing = services.find(service => !serviceUnitBillingModels?.[service]?.[PROTOCOL]);
    if (missingPricing) throw new Error(`Missing ${PROTOCOL} unit pricing for ${missingPricing}`);
    const maxConcurrency = Number(config['ANTSEED_MAX_CONCURRENCY'] ?? 10);
    if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('ANTSEED_MAX_CONCURRENCY must be a positive integer');
    const minBalanceUsd = Number(config['RUNWARE_VIDEO_MIN_BALANCE_USD'] ?? 0);
    if (!Number.isFinite(minBalanceUsd) || minBalanceUsd < 0) throw new Error('RUNWARE_VIDEO_MIN_BALANCE_USD must be a non-negative number');
    const maxDownloads = parseMaxVideoDownloads(config);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(
      [...upstreamOf].map(([service, { model }]) => [service, { supportedParameters: supportedParameters(model), ...configuredCapabilities?.[service], outputs: ['video'] }]),
    );

    /** The route and service of a request. A create names its service in the body the caller already parsed. */
    const route = (request: SerializedHttpRequest, body?: Record<string, unknown> | null) => {
      const videoRoute = nativeVideoRoute(request);
      const requested = videoRoute?.action === 'create'
        ? (typeof body?.model === 'string' && body.model ? body.model : undefined)
        : requestService(request);
      const upstream = requested ? upstreamOf.get(requested) : undefined;
      return { videoRoute, service: upstream ? requested : undefined, upstream };
    };

    const call = (tasks: Record<string, unknown>[], signal: AbortSignal) => fetch(apiUrl, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(tasks),
      redirect: 'error',
      signal,
    });

    /** Deletes stored inputs in one request and returns the ones Runware confirmed gone: deleted, or no longer known to it. */
    const deleteMedia = async (mediaUUIDs: string[]): Promise<Set<string>> => {
      const deletes = mediaUUIDs.map(media => ({ taskType: 'mediaStorage', taskUUID: randomUUID(), operation: 'delete', media }));
      const response = await call(deletes, AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS));
      const body = await readJson(response);
      const gone = new Set<string>();
      for (const entry of runwareData(body)) if (entry.status === 'deleted' && typeof entry.mediaUUID === 'string') gone.add(entry.mediaUUID);
      const mediaByTask = new Map<string, string>(deletes.map(task => [task.taskUUID, task.media]));
      for (const entry of runwareErrors(body)) {
        const media = typeof entry.taskUUID === 'string' ? mediaByTask.get(entry.taskUUID) : undefined;
        if (media && entry.code === 'mediaNotFound') gone.add(media);
      }
      return gone;
    };
    const jobs = new RunwareJobs(config['ANTSEED_DATA_DIR']?.trim() || undefined, runwareAccountId(baseUrl, apiKey), deleteMedia);
    const sweep = () => { jobs.sweep().catch(() => {}); };
    setTimeout(sweep, 0).unref();
    setInterval(sweep, SWEEP_INTERVAL_MS).unref();

    const uploadSlots = new ConcurrencyLimiter(MAX_PARALLEL_UPLOADS);
    /** Stores each inline input in the seller's Runware account and returns its UUID by data URI. */
    const upload = async (inputs: string[], signal: AbortSignal): Promise<Map<string, string>> => {
      const stored = new Map<string, string>();
      const results = await Promise.allSettled(inputs.map(media => uploadSlots.run(async () => {
        signal.throwIfAborted();
        const response = await call([{ taskType: 'mediaStorage', taskUUID: randomUUID(), operation: 'upload', media }], signal);
        const body = await readJson(response);
        const rejection = runwareErrors(body)[0];
        const mediaUUID = runwareData(body)[0]?.mediaUUID;
        if (!response.ok || rejection || typeof mediaUUID !== 'string') {
          throw new UploadError(rejection?.code === 'insufficientCredits', response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 403 ? runwareErrorReason(rejection) : undefined);
        }
        stored.set(media, mediaUUID);
      })));
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failed) {
        void jobs.discard([...stored.values()]);
        throw failed.reason;
      }
      return stored;
    };

    /**
     * Why a create can't go upstream at the service's price, or null. Runware bills reference videos,
     * edits and extensions on the input's seconds too, so they need a `reference_video: "true"` price.
     */
    const createProblem = (request: SerializedHttpRequest, service: string, model: RunwareVideoModel, body: Record<string, unknown>): ProviderRequestRefusal | null => {
      const components = serviceUnitBillingModels?.[service]?.[PROTOCOL]?.components;
      const unpriced = referenceVideoPriceProblem(request, service, components, undefined, body);
      if (unpriced) return { statusCode: 400, code: 'unsupported_video_input', message: unpriced };
      // Billing prices the resolution a create names, so a service priced by resolution needs one; the model's default has no price.
      if (typeof body.resolution !== 'string' && components?.some(component => component.match?.resolution !== undefined)) {
        return { statusCode: 422, code: 'invalid_video_request', message: 'resolution is required: this service is priced by resolution' };
      }
      const refused = runwareRequestProblem(model, body);
      if (refused) return { statusCode: 422, code: 'invalid_video_request', message: refused };
      // Refused before any upload, so jobs already accepted keep their place in the ledger.
      return jobs.full() ? { statusCode: 429, code: 'too_many_video_jobs', message: 'This seller has too many video jobs in progress; try again later' } : null;
    };

    // Run before any payment, so a refused create costs the buyer nothing.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      if (nativeVideoRoute(request)?.action !== 'create') return null;
      const body = parseJsonObject(request.body);
      const { service, upstream } = route(request, body);
      return body && service && upstream ? createProblem(request, service, upstream.model, body) : null;
    };

    let active = 0;

    const handleRequest: Provider['handleRequest'] = async (request) => {
      const body = nativeVideoRoute(request)?.action === 'create' ? parseJsonObject(request.body) : null;
      const { videoRoute, service, upstream } = route(request, body);
      if (videoRoute?.action !== 'create') return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      if (!body) return error(request, 400, 'invalid_video_request', 'Video request must be a JSON object');
      if (!service || !upstream) return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const { air, model } = upstream;
      // The seller checks this before payment too (checkRequest).
      const refused = createProblem(request, service, model, body);
      if (refused) return error(request, refused.statusCode, refused.code, refused.message);
      if (active >= maxConcurrency) return error(request, 429, 'max_concurrency', 'Max concurrency reached');
      active += 1;
      /** Inputs this create stored and still owns: deleted on the way out unless an accepted job took them over. */
      let owned: string[] = [];
      try {
        const signal = AbortSignal.timeout(videoSubmitTimeoutMs(request.body.length));
        const stored = await upload(inlineMedia(model, body), signal);
        owned = [...stored.values()];
        const taskUUID = randomUUID();
        const upstreamResponse = await call([runwareTask(air, model, body, taskUUID, stored)], signal);
        const answer = await readJson(upstreamResponse);
        const rejection = runwareErrors(answer)[0];
        if (rejection?.code === 'insufficientCredits') {
          return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
        }
        if (upstreamResponse.status >= 400 && upstreamResponse.status < 500 && upstreamResponse.status !== 401 && upstreamResponse.status !== 403 && upstreamResponse.status !== 429) {
          return json(request, upstreamResponse.status, { error: { code: 'runware_request_rejected', message: runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstreamResponse.status}` } });
        }
        const acknowledged = runwareData(answer).some(entry => entry.taskUUID === taskUUID);
        if (!upstreamResponse.ok || rejection || !acknowledged) return error(request, 502, 'runware_request_failed', 'Runware did not accept the request');
        jobs.accept(taskUUID, owned);
        owned = [];
        return json(request, 200, { model: service, request_id: taskUUID, status: 'IN_QUEUE' });
      } catch (cause) {
        if (cause instanceof UploadError) {
          if (cause.outOfCredit) return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
          if (cause.reason) return json(request, 400, { error: { code: 'runware_request_rejected', message: cause.reason } });
          return error(request, 502, 'runware_request_failed', 'Runware did not store an input video or audio');
        }
        if (cause instanceof Error && cause.name === 'TimeoutError') {
          return error(request, 504, 'upstream_upload_timeout', `Sending the request to Runware timed out (${(request.body.length / 1_000_000).toFixed(1)} MB). Send media as public https URLs or smaller files`);
        }
        return error(request, 502, 'runware_request_failed', 'Could not submit the request to Runware');
      } finally {
        active -= 1;
        void jobs.discard(owned);
      }
    };

    const streamUpstream = createVideoResponseStreamer(maxDownloads);

    return {
      name: 'runware-video',
      services,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: buildServiceApiProtocols(services, PROTOCOL),
      serviceUnitBillingModels,
      serviceCapabilities,
      maxConcurrency,
      getCapacity: () => ({ current: active, max: maxConcurrency }),
      checkRequest,
      handleRequest,
      // A free call: Runware reports the account balance, so the seller stops advertising when it runs out.
      async checkUpstreamAccount(): Promise<UpstreamAccountStatus> {
        try {
          const response = await call(
            [{ taskType: 'accountManagement', taskUUID: randomUUID(), operation: 'getDetails' }],
            AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
          );
          const body = await readJson(response);
          if (response.status === 401 || response.status === 403) {
            return { status: 'unavailable', reason: `Runware rejected the API key (HTTP ${response.status})` };
          }
          const balance = runwareData(body)[0]?.balance;
          if (!response.ok || typeof balance !== 'number' || !Number.isFinite(balance)) {
            return { status: 'unknown', reason: `Runware account check returned HTTP ${response.status}` };
          }
          if (balance <= minBalanceUsd) {
            return { status: 'unavailable', reason: `Runware balance $${balance.toFixed(2)} is at or below $${minBalanceUsd}`, outOfCredit: true };
          }
          return { status: 'available', balanceUsd: balance };
        } catch (cause) {
          return { status: 'unknown', reason: `Runware account check failed: ${cause instanceof Error ? cause.message : String(cause)}` };
        }
      },
      async handleRequestStream(request, callbacks) {
        const { videoRoute, service } = route(request);
        if (videoRoute?.action !== 'retrieve') return handleRequest(request);
        if (!service || !videoRoute.resourceId) return error(request, 400, 'unsupported_video_request', 'Unsupported video service or request_id');
        const taskUUID = videoRoute.resourceId;
        return retrieveVideo(request, callbacks, streamUpstream, 'Runware', async (signal) => {
          // Runware answers `processing` for any task it doesn't know, so only jobs this seller accepted are polled.
          const job = jobs.get(taskUUID);
          if (!job) return error(request, 404, 'resource_not_found', 'Video job not found');
          const response = await call([{ taskType: 'getResponse', taskUUID }], signal);
          const body = await readJson(response);
          const failure = runwareErrors(body).find(entry => entry.taskUUID === undefined || entry.taskUUID === taskUUID);
          // A temporary, account or unreadable answer must not end the job: FAILED releases its payment channel.
          if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500
            || (failure && ACCOUNT_ERROR_CODES.has(String(failure.code)))) {
            return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          }
          if (failure) {
            void jobs.end(taskUUID);
            // FAILED lets the seller release the job's one-off payment channel at once, also for a job Runware no longer knows.
            const reason = typeof failure.code === 'string' && /not.?found/i.test(failure.code)
              ? 'Runware no longer has this job'
              : runwareErrorReason(failure) ?? 'Runware reports the job failed';
            // A moderation reason can describe the buyer's prompt or media.
            console.warn(`[runware-video] ${service} job ${taskUUID} failed${isContentFreeLogging() ? '' : `: ${reason}`}`);
            return json(request, 200, { status: 'FAILED', error: reason });
          }
          if (!response.ok || !Array.isArray(body?.data)) return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          const result = runwareData(body).find(entry => entry.taskUUID === taskUUID);
          if (!result || result.status === 'processing') {
            if (jobs.expired(job)) {
              // A lost task would report `processing` forever; past the deadline the job ends, so its channel is released.
              void jobs.end(taskUUID);
              console.warn(`[runware-video] ${service} job ${taskUUID} did not finish within ${JOB_DEADLINE_MS / 60_000} minutes`);
              return json(request, 200, { status: 'FAILED', error: `Runware did not finish the job within ${JOB_DEADLINE_MS / 60_000} minutes` });
            }
            return json(request, 200, { status: result ? 'IN_PROGRESS' : 'IN_QUEUE' });
          }
          if (result.status !== 'success') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          void jobs.end(taskUUID);
          if (typeof result.videoURL !== 'string' || !result.videoURL.startsWith('https://')) {
            return error(request, 502, 'video_download_unavailable', 'Runware result has no video');
          }
          // Never send the seller key to the result URL.
          return new VideoFile(await fetch(result.videoURL, { headers: { 'accept-encoding': 'identity' }, signal }));
        });
      },
    };
  },
};

export default plugin;
