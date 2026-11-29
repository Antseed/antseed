import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, ServiceCapabilities, UpstreamAccountStatus } from '@antseed/node';
import { ANTSEED_STREAMING_RESPONSE_HEADER, isContentFreeLogging } from '@antseed/node';
import { nativeVideoRoute, parseJsonObject, requestService } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  MAX_CONCURRENCY_CONFIG_FIELD,
  isSecureUpstreamUrl,
  parseMaxConcurrency,
  parseMinBalanceUsd,
  parseRequiredUnitPricing,
  UNIT_BILLING_MODELS_CONFIG_FIELD,
  MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  createVideoResponseStreamer,
  fetchVideoFile,
  parseMaxVideoDownloads,
  readVideoJson as readJson,
  retrieveVideo,
  VideoFile,
  videoDownloadError as error,
  videoJsonResponse as json,
  videoProviderBaseUrl,
  videoProviderServices,
} from '@antseed/provider-core';
import {
  CREATE_BUDGET_MS,
  serviceTag,
  classifyRunwarePoll,
  createSubmitTimeoutMs,
  isRunwareMediaHost,
  JOB_DEADLINE_MS,
  jobRequestId,
  parseJobRequestId,
  runwareData,
  runwareErrorReason,
  runwareErrorKind,
  runwareErrors,
  TASK_LOOKUP_ATTEMPTS,
  TASK_LOOKUP_DELAY_MS,
  TASK_LOOKUP_TIMEOUT_MS,
} from './api.js';
import { failedJobStore } from './failed-jobs.js';
import { createPriceProblem, createPricing, type CreatePricing } from './pricing.js';
import { checkRunwareCreate, PROTOCOL, RUNWARE_VIDEO_MODELS, runwareTask, supportedParameters, type RunwareCreate, type RunwareVideoModel } from './translate.js';

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';
/** The Runware models (AIRs) a service may map to; the CLI's registry lists the same ones (`knownModels`). */
export const KNOWN_UPSTREAM_MODELS: readonly string[] = Object.keys(RUNWARE_VIDEO_MODELS);

const API_PATH = '/v1';
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
/** Connection errors from before a request reached Runware: such a create cannot have made a task. */
const NOT_CONNECTED_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** A create this large spends most of its time uploading. */
const LARGE_CREATE_BYTES = 1024 * 1024;
/**
 * The seller charges a delivered video after its retrieve returns. A job stays open this long after its video was
 * sent, so a retry past the deadline can't close the payment channel while that charge runs.
 */
const DELIVERY_SETTLE_MS = 60_000;

/** A service this provider serves: its Runware model (AIR), how to talk to it, and its pricing as the create checks read it. */
interface ServiceTarget {
  service: string;
  air: string;
  model: RunwareVideoModel;
  pricing: CreatePricing;
}

function neverReachedRunware(cause: unknown): boolean {
  const code = (cause as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === 'string' && NOT_CONNECTED_CODES.has(code);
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
    UNIT_BILLING_MODELS_CONFIG_FIELD,
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Capabilities', type: 'string' },
    MAX_CONCURRENCY_CONFIG_FIELD,
    MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  ],
  createProvider(config): Provider {
    const apiKey = config['RUNWARE_VIDEO_API_KEY']?.trim();
    if (!apiKey) throw new Error('RUNWARE_VIDEO_API_KEY is required');
    const baseUrl = videoProviderBaseUrl(config['RUNWARE_VIDEO_BASE_URL'], RUNWARE_DEFAULT_BASE_URL, 'RUNWARE_VIDEO_BASE_URL');
    // The seller key and buyer media go to it.
    if (!isSecureUpstreamUrl(baseUrl)) throw new Error('RUNWARE_VIDEO_BASE_URL must use https (plain http only for localhost)');
    const apiUrl = `${baseUrl}${API_PATH}`;
    const services = videoProviderServices(config['ANTSEED_ALLOWED_SERVICES']);
    const aliases = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    // The alias map is keyed case-blind, so two services that differ only by case would share one model and lose the other.
    const byKey = new Map<string, string>();
    for (const service of services) {
      const other = byKey.get(service.toLowerCase());
      if (other !== undefined) throw new Error(`Services ${other} and ${service} differ only by case: their Runware models would come from one alias entry`);
      byKey.set(service.toLowerCase(), service);
    }
    const upstreams = services.map(service => {
      const air = aliases?.[service.toLowerCase()] ?? service;
      const model = Object.hasOwn(RUNWARE_VIDEO_MODELS, air) ? RUNWARE_VIDEO_MODELS[air] : undefined;
      if (!model) throw new Error(`Unsupported Runware model for ${service}: ${air} (supported: ${Object.keys(RUNWARE_VIDEO_MODELS).join(', ')})`);
      return { service, air, model };
    });
    const serviceUnitBillingModels = parseRequiredUnitPricing(config, services, PROTOCOL);
    /** Each service's Runware model (AIR), how to talk to it, and its pricing as the create checks read it, fixed for the provider's life. */
    const targets = new Map<string, ServiceTarget>(upstreams.map(upstream => [upstream.service, {
      ...upstream,
      pricing: createPricing(serviceUnitBillingModels[upstream.service]?.[PROTOCOL]?.components ?? []),
    }]));
    const maxConcurrency = parseMaxConcurrency(config);
    const minBalanceUsd = parseMinBalanceUsd(config, 'RUNWARE_VIDEO_MIN_BALANCE_USD');
    const dataDir = config['ANTSEED_DATA_DIR']?.trim() || undefined;
    const maxDownloads = parseMaxVideoDownloads(config);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(
      [...targets].map(([service, { model }]) => [service, { supportedParameters: supportedParameters(model), ...configuredCapabilities?.[service], outputs: ['video'] }]),
    );

    /** A service this seller serves, with its Runware model and pricing. */
    const targetOf = (service: string | undefined) => service ? targets.get(service) : undefined;
    /** A create names its service as `model` in the body the caller already parsed. */
    const createTargetOf = (body: Record<string, unknown>) => targetOf(typeof body.model === 'string' && body.model ? body.model : undefined);

    const call = (tasks: Record<string, unknown>[], signal: AbortSignal) => fetch(apiUrl, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify(tasks),
      redirect: 'error',
      signal,
    });

    /**
     * Whether Runware took a task whose create got no clear answer (a timeout, a server error, or no acknowledgement).
     * It answers a task it knows as its own `videoInference`, and one it doesn't as a `getResponse` that is `processing`.
     */
    const runwareHasTask = async (taskUUID: string, until: number): Promise<boolean> => {
      for (let attempt = 0; attempt < TASK_LOOKUP_ATTEMPTS; attempt += 1) {
        if (attempt > 0) {
          // A lookup past `until` would answer after the buyer stopped waiting for the job.
          if (until - Date.now() <= TASK_LOOKUP_DELAY_MS) return false;
          await new Promise(resolve => setTimeout(resolve, TASK_LOOKUP_DELAY_MS));
        }
        const left = until - Date.now();
        if (left <= 0) return false;
        try {
          const response = await call([{ taskType: 'getResponse', taskUUID }], AbortSignal.timeout(Math.min(TASK_LOOKUP_TIMEOUT_MS, left)));
          // A key Runware refuses answers the same every time; a rate limit, a server error or an edge's 403 may not.
          if (response.status === 401) {
            await response.body?.cancel().catch(() => {});
            return false;
          }
          const answer = await readJson(response);
          if (runwareErrors(answer).some(entry => entry.code === 'invalidApiKey')) return false;
          if (runwareData(answer).some(entry => entry.taskUUID === taskUUID && entry.taskType === 'videoInference')) return true;
        } catch {
          // Looked up again after the delay.
        }
      }
      return false;
    };

    /** A create's checked fields for its task, or why it can't go upstream at the service's price or be sent as asked. */
    const checkCreate = (request: SerializedHttpRequest, target: ServiceTarget, body: Record<string, unknown>): { create: RunwareCreate } | { refusal: ProviderRequestRefusal } => {
      const unpriced = createPriceProblem(target.pricing, request, target.service, body);
      if (unpriced) return { refusal: unpriced };
      const checked = checkRunwareCreate(target.model, body);
      return 'problem' in checked ? { refusal: { statusCode: 422, code: 'invalid_video_request', message: checked.problem } } : checked;
    };

    // Run before any payment, so a refused create costs the buyer nothing.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      const videoRoute = nativeVideoRoute(request);
      if (videoRoute?.action !== 'create') return null;
      const body = parseJsonObject(request.body);
      const target = body ? createTargetOf(body) : undefined;
      if (!body || !target) return null;
      const checked = checkCreate(request, target, body);
      return 'refusal' in checked ? checked.refusal : null;
    };

    let active = 0;

    const handleRequest: Provider['handleRequest'] = async (request) => {
      const videoRoute = nativeVideoRoute(request);
      if (videoRoute?.action !== 'create') return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const body = parseJsonObject(request.body);
      if (!body) return error(request, 400, 'invalid_video_request', 'Video request must be a JSON object');
      const create = createTargetOf(body);
      if (!create) return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      const { service, air, model } = create;
      // The seller checks this before payment too (checkRequest).
      const checked = checkCreate(request, create, body);
      if ('refusal' in checked) return error(request, checked.refusal.statusCode, checked.refusal.code, checked.refusal.message);
      if (active >= maxConcurrency) return error(request, 429, 'max_concurrency', 'Max concurrency reached');
      active += 1;
      const taskUUID = randomUUID();
      const until = Date.now() + CREATE_BUDGET_MS;
      const accepted = () => json(request, 200, { model: service, request_id: jobRequestId(taskUUID, Date.now(), service), status: 'IN_QUEUE' });
      try {
        const upstream = await call([runwareTask(air, model, checked.create, taskUUID)], AbortSignal.timeout(createSubmitTimeoutMs(request.body.length)));
        // A rate limit is passed on with its hint, so the buyer backs off; Runware took nothing, so nothing is looked up.
        const rateLimited = () => {
          const retryAfter = upstream.headers.get('retry-after');
          return error(request, 429, 'upstream_rate_limited', 'Runware is limiting this seller\'s requests; try again later', retryAfter ? { 'retry-after': retryAfter } : {});
        };
        // A refused key is the seller's problem, not the buyer's request: a bare 401, which the seller shows the buyer as its
        // upstream being unavailable.
        const keyRefused = () => error(request, 401, 'upstream_auth_failed', 'Runware rejected the seller\'s API key');
        // A rate limit or a refused key by status, as soon as it arrives: a body that never comes changes nothing.
        if (upstream.status === 429 || upstream.status === 401) {
          await upstream.body?.cancel().catch(() => {});
          return upstream.status === 429 ? rateLimited() : keyRefused();
        }
        const answer = await readJson(upstream);
        const errors = runwareErrors(answer);
        const rejection = errors[0];
        // The account's codes, at any status (Runware may answer a refused key 400 or even 200) and in any entry.
        if (errors.some(entry => entry.code === 'invalidApiKey')) return keyRefused();
        if (errors.some(entry => entry.code === 'insufficientCredits')) {
          return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
        }
        // A rate limit in the answer's body, whatever its status, is passed on as one too.
        const kinds = errors.map(entry => runwareErrorKind(entry.code));
        if (kinds.includes('rate_limited')) return rateLimited();
        // A refusal of the request (a 4xx other than the seller's own key), also one Runware answers 2xx, passes on with its
        // reason. A timeout (HTTP 408, which a proxy between may answer after passing the create on, or a temporary code
        // such as Runware unavailable) is no refusal: Runware may have taken the job.
        const timedOut = upstream.status === 408 || kinds.includes('temporary');
        const refused = !timedOut && upstream.status >= 400 && upstream.status < 500 && upstream.status !== 401 && upstream.status !== 403;
        if (refused || (upstream.ok && rejection && !timedOut)) {
          return json(request, refused ? upstream.status : 400, { error: { code: 'runware_request_rejected', message: runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstream.status}` } });
        }
        if (upstream.ok && !rejection && runwareData(answer).some(entry => entry.taskUUID === taskUUID)) return accepted();
        // A job Runware runs is billed to the seller, so one it may have taken without saying so is looked up and still
        // handed to the buyer. Another 4xx (a refusal, a refused key, a rate limit) is a clear no.
        const unclear = upstream.status >= 500 || timedOut || (upstream.ok && !rejection);
        if (unclear && await runwareHasTask(taskUUID, until)) return accepted();
        return error(request, 502, 'runware_request_failed', 'Runware did not accept the request');
      } catch (cause) {
        // A timeout can't tell whether Runware got the request, so it is looked up; a connection that never opened is not.
        if (!neverReachedRunware(cause) && await runwareHasTask(taskUUID, until)) return accepted();
        if (cause instanceof Error && cause.name === 'TimeoutError') {
          // Only a large create is slowed by its upload; a small one timed out waiting for Runware's answer.
          return request.body.length > LARGE_CREATE_BYTES
            ? error(request, 504, 'upstream_upload_timeout', `Sending the request to Runware timed out (${(request.body.length / 1_000_000).toFixed(1)} MB). Send media as public https URLs or smaller files`)
            : error(request, 504, 'upstream_timeout', 'Runware did not answer the request in time');
        }
        return error(request, 502, 'runware_request_failed', 'Could not submit the request to Runware');
      } finally {
        active -= 1;
      }
    };

    const streamUpstream = createVideoResponseStreamer(maxDownloads);
    /** Task UUID → retrieves of it past the deadline check and not yet done: polling, or streaming its video. */
    const deliveries = new Map<string, number>();
    /** One retrieve's hold on its job: whether other retrieves are delivering it, and the release once this one is done. */
    const deliveryHold = () => {
      let claimed: string | undefined;
      return {
        othersDelivering: (taskUUID: string) => (deliveries.get(taskUUID) ?? 0) > (claimed === taskUUID ? 1 : 0),
        claim: (taskUUID: string) => {
          claimed = taskUUID;
          deliveries.set(taskUUID, (deliveries.get(taskUUID) ?? 0) + 1);
        },
        // Only a video sent in full is charged, after its retrieve returns, so its job stays held while that charge settles;
        // a busy, refused or cut-off download lets go at once.
        release: (delivered: boolean) => {
          const taskUUID = claimed;
          if (!taskUUID) return;
          const drop = () => {
            const left = (deliveries.get(taskUUID) ?? 1) - 1;
            if (left > 0) deliveries.set(taskUUID, left);
            else deliveries.delete(taskUUID);
          };
          if (delivered) setTimeout(drop, DELIVERY_SETTLE_MS).unref?.();
          else drop();
        },
      };
    };
    const failedJobs = failedJobStore(dataDir);
    /**
     * Ends a job Runware reports failed, with Runware's `reason` for the buyer: FAILED, which lets the seller release the
     * job's one-off payment channel at once, also for a job Runware no longer knows. Unless another retrieve is still
     * delivering its video, whose charge needs that channel; then the job stays IN_PROGRESS until that retrieve is done.
     */
    const endJob = (request: SerializedHttpRequest, job: { service: string; taskUUID: string; acceptedAt: number; reason: string; othersDelivering: boolean }) => {
      if (job.othersDelivering) return json(request, 200, { status: 'IN_PROGRESS' });
      // A moderation reason can describe the buyer's prompt or media. A content-free seller keeps no request content, so
      // neither its log nor its saved record holds the reason.
      const contentFree = isContentFreeLogging();
      // Unsaved, the job stays open and ends at its deadline, which needs no record.
      if (!failedJobs.record(job.taskUUID, { acceptedAt: job.acceptedAt, reason: contentFree ? 'Runware reports the job failed' : job.reason })) {
        return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
      }
      console.warn(`[runware-video] ${job.service} job ${job.taskUUID} failed${contentFree ? '' : `: ${job.reason}`}`);
      return json(request, 200, { status: 'FAILED', error: job.reason });
    };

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
          const keyRefused: UpstreamAccountStatus = { status: 'unavailable', reason: `Runware rejected the API key (HTTP ${response.status})` };
          // As soon as it arrives: a body that never comes changes nothing.
          if (response.status === 401) {
            await response.body?.cancel().catch(() => {});
            return keyRefused;
          }
          const body = await readJson(response);
          const codes = new Set(runwareErrors(body).map(entry => entry.code));
          // A 403 alone may come from an edge in front of Runware, not from Runware refusing the key.
          if (codes.has('invalidApiKey')) return keyRefused;
          if (codes.has('insufficientCredits')) return { status: 'unavailable', reason: 'Runware reports the account is out of credit', outOfCredit: true };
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
        // A retrieve names its service in the `x-antseed-service` header, which `requestService` reads for one.
        const retrieve = targetOf(requestService(request));
        if (!retrieve || !videoRoute.resourceId) return error(request, 400, 'unsupported_video_request', 'Unsupported video service or request_id');
        const { service } = retrieve;
        const job = parseJobRequestId(videoRoute.resourceId);
        const hold = deliveryHold();
        let delivered = false;
        try {
          const response = await retrieveVideo(request, callbacks, streamUpstream, 'Runware', async (signal) => {
            // A job is served only under the service that accepted it: under another, a provider could ask another Runware
            // account, or end a job its own provider is still delivering.
            if (!job || job.serviceTag !== serviceTag(service)) return error(request, 404, 'resource_not_found', 'Video job not found');
            const { taskUUID, acceptedAt } = job;
            const failed = failedJobs.lookup(taskUUID);
            if (failed && failed !== 'unreadable') return json(request, 200, { status: 'FAILED', error: failed.reason });
            // A lost task would report `processing` forever, and an upstream that keeps failing would answer nothing. From the
            // deadline on, the job ends whatever Runware would say, success included: FAILED releases its payment channel,
            // after which a delivery could not be paid for. A retrieve admitted before the deadline may still be delivering
            // the video, and its charge needs the channel, so the job stays open until that retrieve is done.
            if (Date.now() - acceptedAt > JOB_DEADLINE_MS) {
              // Only a delivery still in flight holds the job open.
              if (hold.othersDelivering(taskUUID)) return json(request, 200, { status: 'IN_PROGRESS' });
              const reason = `The job is past its ${JOB_DEADLINE_MS / 60_000}-minute deadline`;
              // Saved where it can be, so a seller clock set back afterwards can't put the job before its deadline again
              // once FAILED closed its channel. The deadline follows from the request ID itself, so it ends the job even
              // when nothing can be saved: a broken data directory must not hold every channel open.
              failedJobs.record(taskUUID, { acceptedAt, reason });
              console.warn(`[runware-video] ${service} job ${taskUUID}: ${reason}`);
              return json(request, 200, { status: 'FAILED', error: reason });
            }
            // Without the record of failed jobs, this one might be a job already failed, whose channel is closed: it is not
            // polled until the record can be read again (its deadline still ends it).
            if (failed === 'unreadable') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
            hold.claim(taskUUID);
            const response = await call([{ taskType: 'getResponse', taskUUID }], signal);
            const poll = classifyRunwarePoll(response.status, await readJson(response), taskUUID);
            if (poll.state === 'unavailable') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
            if (poll.state === 'failed') {
              return endJob(request, { service, taskUUID, acceptedAt, reason: poll.reason, othersDelivering: hold.othersDelivering(taskUUID) });
            }
            if (poll.state === 'queued') return json(request, 200, { status: 'IN_QUEUE' });
            if (poll.state === 'processing') return json(request, 200, { status: 'IN_PROGRESS' });
            if (!poll.videoURL) return error(request, 502, 'video_download_unavailable', 'Runware result has no video');
            const file = await fetchVideoFile(poll.videoURL, signal, { allowedHost: isRunwareMediaHost });
            if (file.status === 404 || file.status === 410) {
              // A stale result link is not a gone job: the buyer polls again for a fresh one.
              await file.body?.cancel();
              return error(request, 502, 'video_download_unavailable', 'Runware result is not available; try again');
            }
            return new VideoFile(file);
          });
          // The streamer marks a video it sent in full; any other answer delivered nothing.
          delivered = response.headers[ANTSEED_STREAMING_RESPONSE_HEADER] === '1';
          return response;
        } finally {
          hold.release(delivered);
        }
      },
    };
  },
};

export default plugin;
