import { randomUUID } from 'node:crypto';
import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, ServiceCapabilities, UpstreamAccountStatus } from '@antseed/node';
import { ANTSEED_STREAMING_RESPONSE_HEADER, isContentFreeLogging } from '@antseed/node';
import { headerValue, nativeVideoRoute, parseJsonObject, referenceVideoPriceProblem } from '@antseed/api-adapter';
import {
  buildServiceApiProtocols,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  MAX_CONCURRENCY_CONFIG_FIELD,
  parseMaxConcurrency,
  parseMinBalanceUsd,
  readJsonRecordStrict,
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
  writeJsonFileAtomic,
} from '@antseed/provider-core';
import {
  CREATE_BUDGET_MS,
  serviceTag,
  classifyRunwarePoll,
  createSubmitTimeoutMs,
  JOB_DEADLINE_MS,
  jobRequestId,
  parseJobRequestId,
  runwareData,
  runwareErrorReason,
  runwareErrors,
  TASK_LOOKUP_ATTEMPTS,
  TASK_LOOKUP_DELAY_MS,
  TASK_LOOKUP_TIMEOUT_MS,
} from './api.js';
import { aspectRatioOf, audioOf, PROTOCOL, RUNWARE_VIDEO_MODELS, runwareRequestProblem, runwareTask, supportedParameters, type RunwareVideoModel } from './translate.js';

export const RUNWARE_DEFAULT_BASE_URL = 'https://api.runware.ai';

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

function neverReachedRunware(cause: unknown): boolean {
  const code = (cause as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return typeof code === 'string' && NOT_CONNECTED_CODES.has(code);
}

type EndedJobs = Map<string, { acceptedAt: number; reason: string }>;
const ENDED_JOBS_FILE = 'runware-video-failed-jobs.json';

/** The jobs reported FAILED in `stored` (a saved file's contents) that are not yet past their deadline. */
function endedJobsOf(stored: Record<string, unknown>): EndedJobs {
  const jobs: EndedJobs = new Map();
  for (const [taskUUID, job] of Object.entries(stored as Record<string, { acceptedAt?: unknown; reason?: unknown }>)) {
    if (typeof job?.acceptedAt === 'number' && typeof job.reason === 'string' && Date.now() - job.acceptedAt <= JOB_DEADLINE_MS) {
      jobs.set(taskUUID, { acceptedAt: job.acceptedAt, reason: job.reason });
    }
  }
  return jobs;
}

/**
 * Saves the jobs reported FAILED, merged with those the file already holds: every Runware provider of a seller shares
 * its data directory, and one must not drop another's. Whether the record is saved (true without a data directory,
 * where it lives in memory only).
 */
function saveEndedJobs(dataDir: string | undefined, jobs: EndedJobs): boolean {
  if (!dataDir) return true;
  try {
    // An unreadable file is not overwritten: its records would be lost.
    const merged = new Map([...endedJobsOf(readJsonRecordStrict(dataDir, ENDED_JOBS_FILE)), ...jobs]);
    writeJsonFileAtomic(dataDir, ENDED_JOBS_FILE, Object.fromEntries(merged));
    return true;
  } catch (err) {
    console.warn(`[runware-video] Could not save failed jobs: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Whether a Runware URL is safe to send the seller key to: https, or plain http only to this machine. */
function isSecureEndpoint(baseUrl: string): boolean {
  const { protocol, hostname } = new URL(baseUrl);
  return protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}

/** The options a create must name when its service prices by them: left out, the plugin or Runware picks them. */
const PRICED_OPTIONS = ['resolution', 'aspect_ratio', 'audio'] as const;
type PricedOption = typeof PRICED_OPTIONS[number];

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
    if (!isSecureEndpoint(baseUrl)) throw new Error('RUNWARE_VIDEO_BASE_URL must use https (plain http only for localhost)');
    const apiUrl = `${baseUrl}${API_PATH}`;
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
    const serviceUnitBillingModels = parseRequiredUnitPricing(config, services, PROTOCOL);
    /**
     * Each service's pricing as the create checks read it, fixed for the provider's life: its components with a free
     * reference-video price left out (Runware always bills a reference video's seconds, so a free price would leave them
     * unpaid), and the options it prices by.
     */
    const pricingOf = new Map(services.map(service => {
      const components = serviceUnitBillingModels[service]?.[PROTOCOL]?.components ?? [];
      return [service, {
        paidReference: components.filter(component => component.match?.reference_video !== 'true' || component.priceUsd > 0),
        pricedBy: new Set(PRICED_OPTIONS.filter(key => components.some(component => component.match?.[key] !== undefined))),
      }];
    }));
    const maxConcurrency = parseMaxConcurrency(config);
    const minBalanceUsd = parseMinBalanceUsd(config, 'RUNWARE_VIDEO_MIN_BALANCE_USD');
    const dataDir = config['ANTSEED_DATA_DIR']?.trim() || undefined;
    const maxDownloads = parseMaxVideoDownloads(config);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const authorization = `Bearer ${apiKey}`;

    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(
      [...upstreamOf].map(([service, { model }]) => [service, { supportedParameters: supportedParameters(model), ...configuredCapabilities?.[service], outputs: ['video'] }]),
    );

    /** A service this seller serves, with its Runware model. */
    const targetOf = (service: string | undefined) => {
      const upstream = service ? upstreamOf.get(service) : undefined;
      return service && upstream ? { service, ...upstream } : undefined;
    };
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
          const answer = await readJson(response);
          // A key Runware refuses answers the same every time; a rate limit, a server error or an edge's 403 may not.
          if (response.status === 401 || runwareErrors(answer).some(entry => entry.code === 'invalidApiKey')) return false;
          if (runwareData(answer).some(entry => entry.taskUUID === taskUUID && entry.taskType === 'videoInference')) return true;
        } catch {
          // Looked up again after the delay.
        }
      }
      return false;
    };

    /**
     * Why a create can't go upstream at the service's price, or null. Runware bills reference videos, edits
     * and extensions on the input's seconds too, so they need a `reference_video: "true"` price.
     */
    const createProblem = (request: SerializedHttpRequest, service: string, model: RunwareVideoModel, body: Record<string, unknown>): ProviderRequestRefusal | null => {
      const pricing = pricingOf.get(service);
      const unpriced = referenceVideoPriceProblem(request, service, pricing?.paidReference, undefined, body);
      if (unpriced) return { statusCode: 400, code: 'unsupported_video_input', message: unpriced };
      // Billing prices what a create names, so an option the price depends on must be named: left out, the plugin or
      // Runware picks it (the model's resolution, a 16:9 size, Kling's sound), and that choice would match no price.
      const pricedBy = (key: PricedOption) => pricing?.pricedBy.has(key) ?? false;
      if (typeof body.resolution !== 'string' && pricedBy('resolution')) {
        return { statusCode: 422, code: 'invalid_video_request', message: 'resolution is required: this service is priced by resolution' };
      }
      // The same readers the task is built with, so `auto` and the audio aliases mean the same in both.
      if (aspectRatioOf(body) === undefined && pricedBy('aspect_ratio')) {
        return { statusCode: 422, code: 'invalid_video_request', message: 'aspect_ratio is required: this service is priced by aspect ratio' };
      }
      if (audioOf(body) === undefined && pricedBy('audio')) {
        return { statusCode: 422, code: 'invalid_video_request', message: 'generate_audio is required: this service is priced by audio' };
      }
      const refused = runwareRequestProblem(model, body);
      return refused ? { statusCode: 422, code: 'invalid_video_request', message: refused } : null;
    };

    // Run before any payment, so a refused create costs the buyer nothing.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      const videoRoute = nativeVideoRoute(request);
      if (videoRoute?.action !== 'create') return null;
      const body = parseJsonObject(request.body);
      const create = body ? createTargetOf(body) : undefined;
      return body && create ? createProblem(request, create.service, create.model, body) : null;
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
      const refused = createProblem(request, service, model, body);
      if (refused) return error(request, refused.statusCode, refused.code, refused.message);
      if (active >= maxConcurrency) return error(request, 429, 'max_concurrency', 'Max concurrency reached');
      active += 1;
      const taskUUID = randomUUID();
      const until = Date.now() + CREATE_BUDGET_MS;
      const accepted = () => json(request, 200, { model: service, request_id: jobRequestId(taskUUID, Date.now(), service), status: 'IN_QUEUE' });
      try {
        const upstream = await call([runwareTask(air, model, body, taskUUID)], AbortSignal.timeout(createSubmitTimeoutMs(request.body.length)));
        if (upstream.status === 429) {
          // A rate limit is passed on with its hint as soon as it arrives, so the buyer backs off; Runware took nothing, so
          // nothing is looked up, and a body that never comes changes neither.
          const retryAfter = upstream.headers.get('retry-after');
          await upstream.body?.cancel().catch(() => {});
          return error(request, 429, 'upstream_rate_limited', 'Runware is limiting this seller\'s requests; try again later', retryAfter ? { 'retry-after': retryAfter } : {});
        }
        const answer = await readJson(upstream);
        const rejection = runwareErrors(answer)[0];
        if (rejection?.code === 'insufficientCredits') {
          return error(request, 402, 'upstream_out_of_credit', 'The seller\'s upstream account is out of credit');
        }
        // A refusal of the request (a 4xx other than the seller's own key), also one Runware answers 2xx, passes on with its reason.
        const refused = upstream.status >= 400 && upstream.status < 500 && upstream.status !== 401 && upstream.status !== 403;
        if (refused || (upstream.ok && rejection)) {
          return json(request, refused ? upstream.status : 400, { error: { code: 'runware_request_rejected', message: runwareErrorReason(rejection) ?? `Runware answered HTTP ${upstream.status}` } });
        }
        if (upstream.ok && !rejection && runwareData(answer).some(entry => entry.taskUUID === taskUUID)) return accepted();
        // A job Runware runs is billed to the seller, so one it may have taken without saying so is looked up and still
        // handed to the buyer. A 4xx (a refusal, a refused key, a rate limit) is a clear no.
        const unclear = upstream.status >= 500 || (upstream.ok && !rejection);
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
    /**
     * The jobs Runware reported failed, with their acceptance time and reason, or null while the saved file can't be read.
     * FAILED closes a job's payment channel, so a later retrieve answers the same and never delivers a video that could no
     * longer be paid for. Saved in the seller's data directory so a restart keeps them, and dropped past the deadline,
     * after which every retrieve fails anyway.
     */
    let unreadableWarned = false;
    const loadEnded = (): EndedJobs | null => {
      if (!dataDir) return new Map();
      try {
        const stored = readJsonRecordStrict(dataDir, ENDED_JOBS_FILE);
        const jobs = endedJobsOf(stored);
        unreadableWarned = false;
        // Records past their deadline are no use: removed now, not only at the next failure's write.
        if (Object.keys(stored).length > jobs.size) saveEndedJobs(dataDir, jobs);
        return jobs;
      } catch (err) {
        if (!unreadableWarned) console.warn(`[runware-video] Could not read ${ENDED_JOBS_FILE}; jobs before their deadline are not polled until it can be read: ${err instanceof Error ? err.message : String(err)}`);
        unreadableWarned = true;
        return null;
      }
    };
    let ended = loadEnded();
    /**
     * Ends a job Runware reports failed: FAILED, unless another retrieve is still delivering its video, whose charge needs
     * the payment channel that FAILED would close; then the job stays IN_PROGRESS until that retrieve is done. The buyer
     * gets `reason`; the saved record keeps `savedReason`.
     */
    const endJob = (request: SerializedHttpRequest, jobs: EndedJobs, job: { taskUUID: string; acceptedAt: number; reason: string; savedReason: string; log: string; othersDelivering: boolean }) => {
      if (job.othersDelivering) return json(request, 200, { status: 'IN_PROGRESS' });
      for (const [id, saved] of jobs) if (Date.now() - saved.acceptedAt > JOB_DEADLINE_MS) jobs.delete(id);
      jobs.set(job.taskUUID, { acceptedAt: job.acceptedAt, reason: job.savedReason });
      // A failure only counts once it is saved: forgotten after a restart, it would let a later retrieve deliver the video
      // after FAILED closed its channel. Unsaved, the job stays open and ends at its deadline, which needs no record.
      if (!saveEndedJobs(dataDir, jobs)) {
        jobs.delete(job.taskUUID);
        return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
      }
      console.warn(job.log);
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
          const body = await readJson(response);
          const codes = new Set(runwareErrors(body).map(entry => entry.code));
          if (response.status === 401 || response.status === 403 || codes.has('invalidApiKey')) {
            return { status: 'unavailable', reason: `Runware rejected the API key (HTTP ${response.status})` };
          }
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
        // A retrieve names its service in the `x-antseed-service` header.
        const retrieve = targetOf(headerValue(request.headers, 'x-antseed-service').trim() || undefined);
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
            ended ??= loadEnded();
            const over = ended?.get(taskUUID);
            if (over) return json(request, 200, { status: 'FAILED', error: over.reason });
            // A lost task would report `processing` forever, and an upstream that keeps failing would answer nothing. From the
            // deadline on, the job ends whatever Runware would say, success included: FAILED releases its payment channel,
            // after which a delivery could not be paid for. A retrieve admitted before the deadline may still be delivering
            // the video, and its charge needs the channel, so the job stays open until that retrieve is done.
            if (Date.now() - acceptedAt > JOB_DEADLINE_MS) {
              // The deadline follows from the request ID itself, so it needs no saved record and ends the job even when
              // nothing can be saved; only a delivery still in flight holds it open.
              if (hold.othersDelivering(taskUUID)) return json(request, 200, { status: 'IN_PROGRESS' });
              const reason = `The job is past its ${JOB_DEADLINE_MS / 60_000}-minute deadline`;
              console.warn(`[runware-video] ${service} job ${taskUUID}: ${reason}`);
              return json(request, 200, { status: 'FAILED', error: reason });
            }
            // Without the record of failed jobs, this one might be a job already failed, whose channel is closed: it is not
            // polled until the record can be read again (its deadline still ends it).
            if (!ended) return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
            const jobs = ended;
            hold.claim(taskUUID);
            const response = await call([{ taskType: 'getResponse', taskUUID }], signal);
            const poll = classifyRunwarePoll(response.status, await readJson(response), taskUUID);
            if (poll.state === 'unavailable') return error(request, 502, 'video_status_unavailable', 'Video status is unavailable');
            if (poll.state === 'failed') {
              // FAILED lets the seller release the job's one-off payment channel at once, also for a job Runware no longer knows.
              // A moderation reason can describe the buyer's prompt or media, so it is logged only when content may be.
              // Content-free sellers keep no request content, so neither the log nor the saved record holds the reason.
              const contentFree = isContentFreeLogging();
              const log = `[runware-video] ${service} job ${taskUUID} failed${contentFree ? '' : `: ${poll.reason}`}`;
              return endJob(request, jobs, { taskUUID, acceptedAt, reason: poll.reason, savedReason: contentFree ? 'Runware reports the job failed' : poll.reason, log, othersDelivering: hold.othersDelivering(taskUUID) });
            }
            if (poll.state === 'queued') return json(request, 200, { status: 'IN_QUEUE' });
            if (poll.state === 'processing') return json(request, 200, { status: 'IN_PROGRESS' });
            if (!poll.videoURL) return error(request, 502, 'video_download_unavailable', 'Runware result has no video');
            const file = await fetchVideoFile(poll.videoURL, signal);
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
