import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, ServiceCapabilities, UpstreamAccountStatus } from '@antseed/node';
import { isContentFreeLogging } from '@antseed/node';
import { nativeVideoRoute, parseJsonObject, referenceVideoPriceProblem, requestService, type NativeVideoRoute } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServiceUnitBillingModelsJson,
  MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  createVideoResponseStreamer,
  parseMaxVideoDownloads,
  readVideoJson as readJson,
  retrieveVideo,
  VideoFile,
  videoDownloadError as error,
  videoJsonResponse as json,
  videoProviderBaseUrl,
  videoProviderServices,
  videoSubmitTimeoutMs,
} from '@antseed/provider-core';
import { jobRequestId, parseJobRequestId, runwareData, runwareErrorReason, runwareErrors } from './api.js';
import { PROTOCOL, RUNWARE_VIDEO_MODELS, runwareRequestProblem, runwareTask, supportedParameters, type RunwareVideoModel } from './translate.js';

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';

const API_PATH = '/v1';
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
/** A job still queued or processing this long after it was accepted is reported failed: Runware answers `processing` forever for a task it lost. */
export const JOB_DEADLINE_MS = 60 * 60_000;

/** Codes that describe the seller's account, not the job: the job may still finish once the seller fixes them. */
const ACCOUNT_ERROR_CODES = new Set(['insufficientCredits', 'invalidApiKey']);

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
    const apiUrl = `${videoProviderBaseUrl(config['RUNWARE_VIDEO_BASE_URL'], RUNWARE_DEFAULT_BASE_URL, 'RUNWARE_VIDEO_BASE_URL')}${API_PATH}`;
    const services = videoProviderServices(config['ANTSEED_ALLOWED_SERVICES']);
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

    /** The service of a classified request: a create names it in the body the caller parsed, a retrieve in a header. */
    const serviceOf = (request: SerializedHttpRequest, videoRoute: NativeVideoRoute | null, body: Record<string, unknown> | null) => {
      const requested = videoRoute?.action === 'create'
        ? (typeof body?.model === 'string' && body.model ? body.model : undefined)
        : requestService(request);
      const upstream = requested ? upstreamOf.get(requested) : undefined;
      return upstream && requested ? { service: requested, ...upstream } : undefined;
    };

    const call = (tasks: Record<string, unknown>[], signal: AbortSignal) => fetch(apiUrl, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(tasks),
      redirect: 'error',
      signal,
    });

    /**
     * Why a create can't go upstream at the service's price, or null. Runware bills reference videos and
     * extensions on the input's seconds too, so they need a `reference_video: "true"` price.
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
      return refused ? { statusCode: 422, code: 'invalid_video_request', message: refused } : null;
    };

    // Run before any payment, so a refused create costs the buyer nothing.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      const videoRoute = nativeVideoRoute(request);
      if (videoRoute?.action !== 'create') return null;
      const body = parseJsonObject(request.body);
      const target = serviceOf(request, videoRoute, body);
      return body && target ? createProblem(request, target.service, target.model, body) : null;
    };

    let active = 0;

    const handleRequest: Provider['handleRequest'] = async (request) => {
      const videoRoute = nativeVideoRoute(request);
      if (videoRoute?.action !== 'create') return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const body = parseJsonObject(request.body);
      if (!body) return error(request, 400, 'invalid_video_request', 'Video request must be a JSON object');
      const target = serviceOf(request, videoRoute, body);
      if (!target) return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const { service, air, model } = target;
      // The seller checks this before payment too (checkRequest).
      const refused = createProblem(request, service, model, body);
      if (refused) return error(request, refused.statusCode, refused.code, refused.message);
      if (active >= maxConcurrency) return error(request, 429, 'max_concurrency', 'Max concurrency reached');
      active += 1;
      try {
        const taskUUID = randomUUID();
        const upstream = await call([runwareTask(air, model, body, taskUUID)], AbortSignal.timeout(videoSubmitTimeoutMs(request.body.length)));
        const answer = await readJson(upstream);
        const rejection = runwareErrors(answer)[0];
        if (rejection?.code === 'insufficientCredits') {
          return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
        }
        if (upstream.status >= 400 && upstream.status < 500 && upstream.status !== 401 && upstream.status !== 403 && upstream.status !== 429) {
          return json(request, upstream.status, { error: { code: 'runware_request_rejected', message: runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstream.status}` } });
        }
        const acknowledged = runwareData(answer).some(entry => entry.taskUUID === taskUUID);
        if (!upstream.ok || rejection || !acknowledged) return error(request, 502, 'runware_request_failed', 'Runware did not accept the request');
        return json(request, 200, { model: service, request_id: jobRequestId(taskUUID, Date.now()), status: 'IN_QUEUE' });
      } catch (cause) {
        if (cause instanceof Error && cause.name === 'TimeoutError') {
          return error(request, 504, 'upstream_upload_timeout', `Sending the request to Runware timed out (${(request.body.length / 1_000_000).toFixed(1)} MB). Send images as public https URLs or smaller files`);
        }
        return error(request, 502, 'runware_request_failed', 'Could not submit the request to Runware');
      } finally {
        active -= 1;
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
        const videoRoute = nativeVideoRoute(request);
        if (videoRoute?.action !== 'retrieve') return handleRequest(request);
        const target = serviceOf(request, videoRoute, null);
        if (!target || !videoRoute.resourceId) return error(request, 400, 'unsupported_video_request', 'Unsupported video service or request_id');
        const { service } = target;
        const job = parseJobRequestId(videoRoute.resourceId);
        return retrieveVideo(request, callbacks, streamUpstream, 'Runware', async (signal) => {
          if (!job) return error(request, 404, 'resource_not_found', 'Video job not found');
          const { taskUUID, acceptedAt } = job;
          const response = await call([{ taskType: 'getResponse', taskUUID }], signal);
          const body = await readJson(response);
          const failure = runwareErrors(body).find(entry => entry.taskUUID === undefined || entry.taskUUID === taskUUID);
          // A temporary, account or unreadable answer must not end the job: FAILED releases its payment channel.
          if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500
            || (failure && ACCOUNT_ERROR_CODES.has(String(failure.code)))) {
            return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          }
          if (failure) {
            // FAILED lets the seller release the job's one-off payment channel at once, also for a job Runware no longer knows.
            const reason = typeof failure.code === 'string' && /not.?found/i.test(failure.code)
              ? 'Runware no longer has this job'
              : runwareErrorReason(failure) ?? 'Runware reports the job failed';
            // A moderation reason can describe the buyer's prompt or media.
            console.warn(`[runware-video] ${service} job ${taskUUID} failed${isContentFreeLogging() ? '' : `: ${reason}`}`);
            return json(request, 200, { status: 'FAILED', error: reason });
          }
          const entries = runwareData(body);
          const result = entries.find(entry => entry.taskUUID === taskUUID);
          // Only a well-formed answer says where the job is: no entries yet, or this task's entry with its status.
          if (!response.ok || !Array.isArray(body?.data) || (entries.length > 0 && typeof result?.status !== 'string')) {
            return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          }
          if (!result || result.status === 'processing') {
            if (Date.now() - acceptedAt > JOB_DEADLINE_MS) {
              // A lost task would report `processing` forever; past the deadline the job ends, so its channel is released.
              console.warn(`[runware-video] ${service} job ${taskUUID} did not finish within ${JOB_DEADLINE_MS / 60_000} minutes`);
              return json(request, 200, { status: 'FAILED', error: `Runware did not finish the job within ${JOB_DEADLINE_MS / 60_000} minutes` });
            }
            return json(request, 200, { status: result ? 'IN_PROGRESS' : 'IN_QUEUE' });
          }
          if (result.status !== 'success') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
          if (typeof result.videoURL !== 'string' || !result.videoURL.startsWith('https://')) {
            return error(request, 502, 'video_download_unavailable', 'Runware result has no video');
          }
          // Never send the seller key to the result URL.
          const file = await fetch(result.videoURL, { headers: { 'accept-encoding': 'identity' }, signal });
          if (file.status === 404 || file.status === 410) {
            // A stale result link is not a gone job: the buyer polls again for a fresh one.
            await file.body?.cancel();
            return error(request, 502, 'video_download_unavailable', 'Runware result is not available; try again');
          }
          return new VideoFile(file);
        });
      },
    };
  },
};

export default plugin;
