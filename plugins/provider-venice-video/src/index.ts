import type { AntseedProviderPlugin, Provider, ProviderRequestRefusal, SerializedHttpRequest, SerializedHttpResponse, ServiceCapabilities, ServiceHealthStatus, UpstreamAccountStatus, VideoInputKind, VideoOptions } from '@antseed/node';
import { isContentFreeLogging, validateServiceCapabilityFields } from '@antseed/node';
import { nativeVideoRoute, parseJsonObject, referenceVideoPriceProblem, requestService, videoSourceLengthProblem } from '@antseed/api-adapter';
import {
  BaseProvider,
  parseServiceCapabilitiesJson,
  MAX_CONCURRENCY_CONFIG_FIELD,
  parseMaxConcurrency,
  parseMinBalanceUsd,
  parseRequiredUnitPricing,
  UNIT_BILLING_MODELS_CONFIG_FIELD,
  MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
  MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD,
  createVideoResponseStreamer,
  fetchVideoFile,
  parseMaxVideoDownloads,
  parseMaxVideoDownloadBytes,
  VideoFile,
  retrieveVideo,
  videoDownloadError,
  videoJsonResponse,
  readJsonRecord,
  videoProviderServices,
  writeJsonFileAtomic,
} from '@antseed/provider-core';

export const VENICE_DEFAULT_BASE_URL = 'https://api.venice.ai';

const PROTOCOL = 'venice-video';
const MAX_STATUS_BYTES = 1024 * 1024;
const MAX_MODELS_BYTES = 4 * 1024 * 1024;
/** Venice pre-signed download URLs are valid for 24 hours. */
const DOWNLOAD_URL_TTL_MS = 24 * 60 * 60_000;
const MAX_DOWNLOAD_URLS = 1000;
const DOWNLOAD_URLS_FILE = 'venice-video-download-urls.json';
const HEALTH_CHECK_TIMEOUT_MS = 15_000;
/** Venice allows 40 video requests a minute per key, and the end-frame check counts toward it. */
const END_FRAME_CHECK_INTERVAL_MS = 1_600;
const END_FRAME_CHECK_DURATION = '999s';
const END_FRAME_CHECK_IMAGE = 'data:image/png;base64,AAAA';

type DownloadUrls = Map<string, { url: string; expiresAt: number }>;

/**
 * Pending download URLs survive a seller restart in the seller's data
 * directory: the URL is only returned on create, so losing it loses the video.
 */
function loadDownloadUrls(dataDir: string | undefined): DownloadUrls {
  const urls: DownloadUrls = new Map();
  if (!dataDir) return urls;
  // No saved URLs yet, or an unreadable file: start empty.
  const stored = readJsonRecord(dataDir, DOWNLOAD_URLS_FILE) as Record<string, { url?: unknown; expiresAt?: unknown }>;
  const now = Date.now();
  for (const [queueId, entry] of Object.entries(stored)) {
    if (typeof entry?.url === 'string' && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
      urls.set(queueId, { url: entry.url, expiresAt: entry.expiresAt });
    }
  }
  return urls;
}

function saveDownloadUrls(dataDir: string | undefined, urls: DownloadUrls): void {
  if (!dataDir) return;
  try {
    writeJsonFileAtomic(dataDir, DOWNLOAD_URLS_FILE, Object.fromEntries(urls));
  } catch (err) {
    console.warn(`[venice-video] Could not save download URLs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const FRAME_FIELDS = { first_frame: 'image_url', last_frame: 'end_image_url', reference_image: 'reference_image_urls', reference_video: 'reference_video_urls' } as const;
/** Venice's queue field for an audio input (video input kind `audio`). */
const AUDIO_INPUT_FIELD = 'audio_url';
/** Reference audio (voice, narration, sound), which Venice takes only alongside a reference image or video. */
const REFERENCE_AUDIO_FIELD = 'reference_audio_urls';

/**
 * Largest create body Venice accepts. Measured on 2026-10-23: 32.5 MB passed
 * validation, 33.5 MB got an HTML `413 Request Entity Too Large`.
 */
export const VENICE_MAX_BODY_BYTES = 32_500_000;

/** Whether a Venice model takes reference images (`reference_image_urls`). */
export type VeniceReferenceImages = 'required' | 'optional' | 'none';

const veniceConstraints = (model: unknown) =>
  (model as { model_spec?: { constraints?: Record<string, unknown> } } | null)?.model_spec?.constraints;

/** Whether Venice lists a model as video-to-video (`video_input`). */
export function isVeniceEditModel(model: unknown): boolean {
  return veniceConstraints(model)?.video_input === true;
}

/**
 * Video options of a Venice video-to-video model: it takes and requires the
 * source video, and takes an image (`image_url`, the character for motion
 * control; Venice accepts it for every video-to-video model), plus the
 * reference images Venice says it requires. Options the seller configured
 * are kept.
 */
export function veniceEditCapabilities(capabilities: ServiceCapabilities, model: unknown, references: VeniceReferenceImages | null): ServiceCapabilities {
  const configured = capabilities.video ?? {};
  // Audio follows the seller's inputs when it announced them, else Venice's `audio_input`.
  const audio = !configured.inputs && veniceConstraints(model)?.audio_input === true;
  const kinds: VideoInputKind[] = ['video', 'reference_image', ...(audio ? ['audio' as const] : [])];
  const required: VideoInputKind[] = ['video', ...(references === 'required' ? ['reference_image' as const] : [])];
  // Case-sensitive, as Venice lists them (`768P` for Recast, `720p` for Wan).
  const listed = veniceConstraints(model)?.resolutions;
  const resolutions = Array.isArray(listed) && listed.length > 0 && listed.length <= 16
    && listed.every(value => typeof value === 'string' && value.length > 0 && value.length <= 32)
    ? [...listed as string[]]
    : undefined;
  return {
    ...capabilities,
    video: {
      ...configured,
      inputs: configured.inputs ? [...configured.inputs, ...kinds.filter(kind => !configured.inputs!.includes(kind))] : kinds,
      requiredInputs: configured.requiredInputs ?? required,
      ...(!configured.resolutions && resolutions ? { resolutions } : {}),
    },
  };
}

/**
 * Whether a Venice video-to-video model takes reference images, or null when
 * Venice's answer does not say. Free: the create is invalid on purpose
 * (impossible duration, empty prompt, no source), so Venice rejects it with
 * `400` and lists each problem. With an empty `reference_image_urls`, Venice
 * says "At least one reference is required" for a model that needs them,
 * "does not support reference images" for one that takes none, and nothing
 * about the field for one that takes them optionally.
 */
export async function veniceReferenceImages(baseUrl: string, apiKey: string, model: string): Promise<VeniceReferenceImages | null> {
  try {
    const response = await fetch(`${baseUrl}/api/v1/video/queue`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', duration: END_FRAME_CHECK_DURATION, reference_image_urls: [] }),
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    const body = Buffer.from(await response.arrayBuffer());
    const details = response.status === 400 && body.length <= MAX_STATUS_BYTES ? parseJsonObject(body)?.details : null;
    if (!details || typeof details !== 'object' || !('duration' in details)) return null;
    const errors = (details as Record<string, { _errors?: unknown }>).reference_image_urls?._errors;
    const messages = Array.isArray(errors) ? errors.filter((message): message is string => typeof message === 'string') : [];
    if (messages.some(message => /not support/i.test(message))) return 'none';
    if (messages.some(message => /required/i.test(message))) return 'required';
    return messages.length === 0 ? 'optional' : null;
  } catch {
    return null;
  }
}

/**
 * Queue fields a Venice model takes, from its `/models` constraints. Frame
 * fields follow the seller's announced `video.inputs`; without them an
 * image-to-video model takes `image_url`, plus `end_image_url` when
 * `endFrame` is true (Venice's model list does not say, see veniceAcceptsEndFrame).
 * A video-to-video model takes `video_url` and `image_url`, plus
 * `reference_image_urls` when `referenceImages` is true. Audio input
 * (`audio_url`, e.g. narration to lip-sync to) follows `audio` in the
 * announced inputs, or Venice's `audio_input` when inputs were not announced.
 * A model announced with audio and reference images or videos also takes
 * `reference_audio_urls`, which Venice accepts only next to those.
 */
export function veniceInputParameters(model: unknown, inputs?: readonly string[], endFrame = false, referenceImages = inputs?.includes('reference_image') === true): string[] | null {
  const constraints = veniceConstraints(model);
  if (!constraints || typeof constraints !== 'object') return null;
  const edit = constraints.video_input === true;
  // A video-to-video model takes `image_url` (the character, not the opening
  // frame), plus `reference_image_urls` when it takes reference images.
  const frames = edit
    ? ['image_url', ...(referenceImages ? [FRAME_FIELDS.reference_image] : [])]
    : inputs
      ? Object.entries(FRAME_FIELDS).filter(([input]) => inputs.includes(input)).map(([, field]) => field)
      : constraints.model_type === 'image-to-video'
        ? [FRAME_FIELDS.first_frame, ...(endFrame ? [FRAME_FIELDS.last_frame] : [])]
        : [];
  const audioInput = inputs ? inputs.includes('audio') : constraints.audio_input === true;
  const parameters = [
    'prompt',
    'duration',
    ...(edit ? ['video_url'] : []),
    ...(audioInput ? [AUDIO_INPUT_FIELD] : []),
    ...(audioInput && !edit && inputs?.some(input => input === 'reference_image' || input === 'reference_video') ? [REFERENCE_AUDIO_FIELD] : []),
    ...(Array.isArray(constraints.resolutions) && constraints.resolutions.length > 0 ? ['resolution'] : []),
    ...(Array.isArray(constraints.aspect_ratios) && constraints.aspect_ratios.length > 0 ? ['aspect_ratio'] : []),
    ...(constraints.audio_configurable === true ? ['audio'] : []),
    ...frames,
  ].sort();
  return validateServiceCapabilityFields({ supportedParameters: parameters }).length === 0 ? parameters : null;
}

/**
 * Whether a Venice model accepts a last frame (`end_image_url`), or null when
 * Venice's answer does not say. Free: the create is invalid on purpose (empty
 * prompt, impossible duration), so Venice rejects it with `400` and lists each
 * problem, naming `end_image_url` when the model does not support it. Any
 * other answer is treated as unknown.
 */
export async function veniceAcceptsEndFrame(baseUrl: string, apiKey: string, model: string): Promise<boolean | null> {
  try {
    const response = await fetch(`${baseUrl}/api/v1/video/queue`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', duration: END_FRAME_CHECK_DURATION, end_image_url: END_FRAME_CHECK_IMAGE }),
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    const body = Buffer.from(await response.arrayBuffer());
    const details = response.status === 400 && body.length <= MAX_STATUS_BYTES ? parseJsonObject(body)?.details : null;
    if (!details || typeof details !== 'object' || !('duration' in details)) return null;
    const errors = (details as Record<string, { _errors?: unknown }>).end_image_url?._errors;
    return !(Array.isArray(errors) && errors.some(message => typeof message === 'string' && /not support/i.test(message)));
  } catch {
    return null;
  }
}

/**
 * Why a create asks for an aspect ratio or audio the seller did not announce,
 * or null. Venice prices a clip by its aspect ratio and audio, and the seller's
 * unit price covers the announced aspect ratios (`video.aspectRatios`) and,
 * for a silent service (`video.audio: false`), no audio. Another aspect ratio,
 * or audio from a silent service, would cost Venice a price the seller never
 * set. A service that makes audio may still be asked for silence: its price
 * can match `audio`. Unannounced options are not checked. `audioConfigurable` is whether
 * Venice lets the model's audio be turned off, undefined while unknown: a
 * silent service can't then make an omitted `audio` silent, so the create must
 * say `audio: false` itself.
 */
export function unannouncedVideoOption(video: VideoOptions | undefined, input: Record<string, unknown>, audioConfigurable?: boolean): string | null {
  const aspectRatio = input.aspect_ratio;
  if (video?.aspectRatios && aspectRatio !== undefined && !video.aspectRatios.includes(aspectRatio as string)) {
    return `aspect_ratio must be one of: ${video.aspectRatios.join(', ')}`;
  }
  if (video?.audio === false && input.audio !== undefined && input.audio !== false) {
    return 'This service generates silent video: audio must be false or omitted';
  }
  if (video?.audio === false && input.audio === undefined && audioConfigurable === undefined) {
    return 'This service generates silent video: send audio: false';
  }
  return null;
}

/**
 * The create with an omitted option set to the announced one, so Venice makes
 * (and bills) the clip the seller priced: the first announced aspect ratio, and
 * no audio for a silent service of a model whose audio can be turned off
 * (Venice adds audio by default). Null when nothing changes.
 */
export function withAnnouncedVideoOptions(video: VideoOptions | undefined, input: Record<string, unknown>, audioConfigurable: boolean): Record<string, unknown> | null {
  const aspectRatio = input.aspect_ratio === undefined ? video?.aspectRatios?.[0] : undefined;
  const silent = video?.audio === false && input.audio === undefined && audioConfigurable;
  if (aspectRatio === undefined && !silent) return null;
  return { ...input, ...(aspectRatio !== undefined ? { aspect_ratio: aspectRatio } : {}), ...(silent ? { audio: false } : {}) };
}

function error(request: SerializedHttpRequest, statusCode: number, code: string, message: string) {
  return videoDownloadError(request, statusCode, code, message);
}

function retrieveBody(service: string, queueId: string, deleteMedia: unknown): Uint8Array {
  return Buffer.from(JSON.stringify({
    model: service,
    queue_id: queueId,
    ...(typeof deleteMedia === 'boolean' ? { delete_media_on_completion: deleteMedia } : {}),
  }));
}

type VeniceAccount =
  | { status: 'ok'; balanceUsd: number }
  | Extract<UpstreamAccountStatus, { status: 'unavailable' }>
  | { status: 'unknown'; reason: string };

/**
 * Read the key's account state from Venice's free rate-limits endpoint. The
 * balance adds the USD, DIEM (1 DIEM buys $1 of inference a day) and bundled
 * credit balances.
 */
async function readVeniceAccount(baseUrl: string, apiKey: string): Promise<VeniceAccount> {
  try {
    const response = await fetch(`${baseUrl}/api/v1/api_keys/rate_limits`, {
      headers: { authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      return { status: 'unavailable', reason: `Venice rejected the API key (HTTP ${response.status})` };
    }
    if (!response.ok) return { status: 'unknown', reason: `Venice account check returned HTTP ${response.status}` };
    const data = (parseJsonObject(Buffer.from(await response.arrayBuffer()))?.data ?? null) as
      { accessPermitted?: unknown; balances?: Record<string, unknown> } | null;
    if (!data || typeof data !== 'object') return { status: 'unknown', reason: 'Venice account check returned no data' };
    const balances = Object.values(data.balances ?? {}).filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    // Venice also refuses access to a key whose account has no balance left: that is credit, not the key.
    if (data.accessPermitted === false) {
      const outOfCredit = balances.length > 0 && balances.every((value) => value <= 0);
      return { status: 'unavailable', reason: outOfCredit ? 'Venice balance is empty' : 'Venice API access is not permitted for this key', ...(outOfCredit ? { outOfCredit: true } : {}) };
    }
    if (balances.length === 0) return { status: 'unknown', reason: 'Venice account check returned no balance' };
    return { status: 'ok', balanceUsd: balances.reduce((sum, value) => sum + value, 0) };
  } catch (cause) {
    return { status: 'unknown', reason: `Venice account check failed: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

/**
 * Venice's public video model list, ID → listed. Reading it costs nothing
 * and does not count against the key's video request limit, unlike a
 * request to each model. Returns null when the list can't be read.
 */
async function readVeniceVideoModels(baseUrl: string): Promise<Set<string> | null> {
  try {
    const response = await fetch(`${baseUrl}/api/v1/models?type=video`, {
      redirect: 'error',
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = parseJsonObject(Buffer.from(await response.arrayBuffer()))?.data;
    if (!Array.isArray(data)) return null;
    const models = new Set<string>();
    for (const model of data as Array<{ id?: unknown }>) {
      if (typeof model?.id === 'string') models.add(model.id);
    }
    return models.size > 0 ? models : null;
  } catch {
    return null;
  }
}

const plugin: AntseedProviderPlugin = {
  name: 'venice-video',
  displayName: 'Venice Video',
  version: '0.1.0-beta.0',
  type: 'provider',
  description: 'Relay native Venice video requests to the Venice API',
  configSchema: [
    { key: 'VENICE_VIDEO_BASE_URL', label: 'Venice API URL', type: 'string', default: VENICE_DEFAULT_BASE_URL },
    { key: 'VENICE_VIDEO_API_KEY', label: 'Venice API Key', type: 'secret', required: true },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Services', type: 'string[]', required: true },
    UNIT_BILLING_MODELS_CONFIG_FIELD,
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Capabilities', type: 'string' },
    MAX_CONCURRENCY_CONFIG_FIELD,
    MAX_VIDEO_DOWNLOADS_CONFIG_FIELD,
    MAX_VIDEO_DOWNLOAD_BYTES_CONFIG_FIELD,
    {
      key: 'VENICE_VIDEO_MIN_BALANCE_USD',
      label: 'Minimum Balance (USD)',
      type: 'number',
      default: 0,
      description: 'Stop advertising video models while the Venice balance is at or below this amount',
    },
  ],
  createProvider(config): Provider {
    const apiKey = config['VENICE_VIDEO_API_KEY']?.trim();
    if (!apiKey) throw new Error('VENICE_VIDEO_API_KEY is required');
    const baseUrl = (config['VENICE_VIDEO_BASE_URL']?.trim() || VENICE_DEFAULT_BASE_URL).replace(/\/+$/, '');
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('VENICE_VIDEO_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment');
    }
    if (config['ANTSEED_SERVICE_ALIAS_MAP_JSON']) throw new Error('Venice video services must use Venice model names');

    const services = videoProviderServices(config['ANTSEED_ALLOWED_SERVICES']);
    const serviceUnitBillingModels = parseRequiredUnitPricing(config, services, PROTOCOL);
    const maxConcurrency = parseMaxConcurrency(config);
    const maxDownloads = parseMaxVideoDownloads(config);
    const maxDownloadBytes = parseMaxVideoDownloadBytes(config);
    const minBalanceUsd = parseMinBalanceUsd(config, 'VENICE_VIDEO_MIN_BALANCE_USD');
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const serviceCapabilities: Record<string, ServiceCapabilities> = Object.fromEntries(
      services.map(service => [service, { ...configuredCapabilities?.[service], outputs: ['video'] }]),
    );
    const relay = new BaseProvider({
      name: 'venice-video',
      services,
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      serviceApiProtocols: Object.fromEntries(services.map(service => [service, [PROTOCOL]])),
      serviceUnitBillingModels,
      serviceCapabilities,
      relay: {
        baseUrl,
        authHeaderName: 'authorization',
        authHeaderValue: `Bearer ${apiKey}`,
        maxConcurrency,
        allowedServices: services,
        redirect: 'error',
        stripHeaderPrefixes: ['x-antseed-'],
      },
    });

    const route = (request: SerializedHttpRequest) => {
      const videoRoute = nativeVideoRoute(request);
      const service = requestService(request);
      return { videoRoute, service: service && services.includes(service) ? service : undefined };
    };

    // Edit models, whose `duration` must be the source length; null until Venice's model list was read.
    let editModels: Set<string> | null = null;
    // Whether Venice lets each service's audio be turned off (`audio_configurable`); absent while unknown.
    const audioConfigurable = new Map<string, boolean>();

    /**
     * Why a create can't be paid for its `duration`, or null. The buyer pays
     * for an edit's `duration`. Venice bills a whole-source edit (`Auto`) for
     * the whole source, and a shorter output than `duration` is never charged,
     * so `duration` must be the measured source length. Without Venice's model
     * list, a source video marks an edit.
     */
    const lengthProblem = (service: string, input: Record<string, unknown> | null): string | null =>
      input?.video_url !== undefined && (editModels?.has(service) ?? true) ? videoSourceLengthProblem(input.video_url, input.duration) : null;

    /** Why a create can't be served at the seller's price, or null. */
    const createRefusal = (request: SerializedHttpRequest, service: string, input: Record<string, unknown> | null): ProviderRequestRefusal | null => {
      const unpriced = referenceVideoPriceProblem(request, service, serviceUnitBillingModels?.[service]?.[PROTOCOL]?.components, serviceCapabilities[service]?.video, input);
      if (unpriced) return { statusCode: 400, code: 'unsupported_video_input', message: unpriced };
      const length = lengthProblem(service, input);
      if (length) return { statusCode: 422, code: 'invalid_video_duration', message: length };
      const option = input ? unannouncedVideoOption(serviceCapabilities[service]?.video, input, audioConfigurable.get(service)) : null;
      return option ? { statusCode: 422, code: 'unsupported_video_option', message: option } : null;
    };

    // Run before any payment, so a refused create costs the buyer nothing: a create the seller can't price first,
    // then one the relay's lanes would refuse while it is busy, before the buyer opens a channel for it.
    const checkRequest = (request: SerializedHttpRequest): ProviderRequestRefusal | null => {
      const { videoRoute, service } = route(request);
      if (videoRoute?.action !== 'create' || !service) return null;
      return createRefusal(request, service, parseJsonObject(request.body)) ?? relay.checkRequest(request);
    };

    // Announces the queue fields each model takes, so buyers send only those.
    const init = async () => {
      try {
        const response = await fetch(`${baseUrl}/api/v1/models?type=video`, {
          headers: { authorization: `Bearer ${apiKey}` },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        const body = Buffer.from(await response.arrayBuffer());
        const data = response.ok && body.length <= MAX_MODELS_BYTES ? parseJsonObject(body)?.data : null;
        if (!Array.isArray(data)) return;
        editModels = new Set(services.filter(service => isVeniceEditModel(data.find(entry => entry?.id === service))));
        for (const service of services) {
          const constraints = veniceConstraints(data.find(entry => entry?.id === service));
          if (constraints) audioConfigurable.set(service, constraints.audio_configurable === true);
        }
        let checks = 0;
        for (const service of services) {
          const model = data.find(entry => entry?.id === service);
          const edit = isVeniceEditModel(model);
          // Inputs the seller announced; otherwise Venice is asked below.
          const configuredInputs = serviceCapabilities[service]!.video?.inputs;
          let referenceImages = configuredInputs?.includes('reference_image') === true;
          if (edit) {
            // Reference images the seller did not announce: ask Venice whether this model takes them.
            let references: VeniceReferenceImages | null = null;
            if (!configuredInputs) {
              if (checks++ > 0) await new Promise(resolve => setTimeout(resolve, END_FRAME_CHECK_INTERVAL_MS));
              references = await veniceReferenceImages(baseUrl, apiKey, service);
              referenceImages = references === 'required' || references === 'optional';
            }
            serviceCapabilities[service] = veniceEditCapabilities(serviceCapabilities[service]!, model, references);
          }
          const capabilities = serviceCapabilities[service]!;
          if (capabilities.supportedParameters) continue;
          // Frames the seller did not announce: ask Venice whether this image-to-video model takes a last frame.
          let endFrame = false;
          if (!edit && !capabilities.video?.inputs && model?.model_spec?.constraints?.model_type === 'image-to-video') {
            if (checks++ > 0) await new Promise(resolve => setTimeout(resolve, END_FRAME_CHECK_INTERVAL_MS));
            endFrame = await veniceAcceptsEndFrame(baseUrl, apiKey, service) === true;
          }
          const parameters = veniceInputParameters(model, capabilities.video?.inputs, endFrame, referenceImages);
          if (parameters) capabilities.supportedParameters = parameters;
        }
      } catch {
        // Unknown model fields: buyers fall back to their defaults.
      }
    };
    // Private (VPS-backed) Venice models return a pre-signed download_url on
    // create instead of streaming the file from retrieve. The seller keeps
    // that URL and streams the file itself, so every video reaches the buyer
    // through the same checked, charge-on-delivery download.
    const dataDir = config['ANTSEED_DATA_DIR']?.trim() || undefined;
    const downloadUrls = loadDownloadUrls(dataDir);
    const keepDownloadUrl = (queueId: string, url: string) => {
      const now = Date.now();
      for (const [key, entry] of downloadUrls) if (entry.expiresAt <= now) downloadUrls.delete(key);
      downloadUrls.set(queueId, { url, expiresAt: now + DOWNLOAD_URL_TTL_MS });
      while (downloadUrls.size > MAX_DOWNLOAD_URLS) downloadUrls.delete(downloadUrls.keys().next().value!);
      saveDownloadUrls(dataDir, downloadUrls);
    };
    const takeDownloadUrl = (queueId: string): string | undefined => {
      const entry = downloadUrls.get(queueId);
      if (entry && entry.expiresAt > Date.now()) return entry.url;
      if (downloadUrls.delete(queueId)) saveDownloadUrls(dataDir, downloadUrls);
      return undefined;
    };
    const hasDownloadUrl = (queueId: string): boolean => takeDownloadUrl(queueId) !== undefined;

    const handleCreate = async (request: SerializedHttpRequest, signal?: AbortSignal): Promise<SerializedHttpResponse> => {
      const { videoRoute, service } = route(request);
      if (videoRoute?.action !== 'create' || !service) return error(request, 400, 'unsupported_video_request', 'Unsupported video endpoint or service');
      // The seller checks this before payment too (checkRequest).
      const input = parseJsonObject(request.body);
      const refused = createRefusal(request, service, input);
      if (refused) return error(request, refused.statusCode, refused.code, refused.message);
      const priced = input ? withAnnouncedVideoOptions(serviceCapabilities[service]?.video, input, audioConfigurable.get(service) === true) : null;
      const response = await relay.handleRequest({
        ...request,
        path: new URL(request.path, 'http://local').pathname,
        ...(priced ? { body: Buffer.from(JSON.stringify(priced)) } : {}),
      }, signal);
      if (response.statusCode === 413) {
        // Venice answers an oversized body with an HTML page.
        return error(request, 413, 'request_too_large', `Venice accepts request bodies up to ${VENICE_MAX_BODY_BYTES / 1_000_000} MB; send a smaller file or a public https URL`);
      }
      const body = response.statusCode === 200 ? parseJsonObject(response.body) : null;
      if (typeof body?.queue_id !== 'string' || typeof body.download_url !== 'string') return response;
      const { download_url: downloadUrl, ...rest } = body;
      keepDownloadUrl(body.queue_id, downloadUrl);
      const headers = Object.fromEntries(Object.entries(response.headers).filter(([key]) => key.toLowerCase() !== 'content-length'));
      return { ...response, headers, body: Buffer.from(JSON.stringify(rest)) };
    };
    const handleRequest: Provider['handleRequest'] = handleCreate;

    const streamUpstream = createVideoResponseStreamer(maxDownloads, { maxBytes: maxDownloadBytes });

    return {
      name: relay.name,
      services,
      pricing: relay.pricing,
      serviceApiProtocols: relay.serviceApiProtocols,
      serviceUnitBillingModels,
      serviceCapabilities,
      maxConcurrency,
      getCapacity: () => relay.getCapacity(),
      init,
      queuesRequests: relay.queuesRequests,
      checkRequest,
      handleRequest,
      async checkServiceHealth(checked) {
        const models = await readVeniceVideoModels(baseUrl);
        return Object.fromEntries(checked.map((service): [string, ServiceHealthStatus] => {
          if (!models) return [service, { status: 'unknown', reason: 'Venice model list unavailable' }];
          if (!models.has(service)) return [service, { status: 'unavailable', reason: 'Venice no longer offers this model' }];
          return [service, { status: 'available' }];
        }));
      },
      async checkUpstreamAccount(): Promise<UpstreamAccountStatus> {
        const account = await readVeniceAccount(baseUrl, apiKey);
        if (account.status !== 'ok') return account;
        if (account.balanceUsd <= minBalanceUsd) {
          return { status: 'unavailable', reason: `Venice balance $${account.balanceUsd.toFixed(2)} is at or below the $${minBalanceUsd} minimum`, outOfCredit: true };
        }
        return { status: 'available', balanceUsd: account.balanceUsd };
      },
      async handleRequestStream(request, callbacks) {
        const { videoRoute, service } = route(request);
        if (videoRoute?.action !== 'retrieve') return handleCreate(request, callbacks.signal);
        if (!service || !videoRoute.resourceId) return error(request, 400, 'unsupported_video_request', 'Unsupported video service or queue_id');
        const queueId = videoRoute.resourceId;
        const deleteMedia = parseJsonObject(request.body)?.delete_media_on_completion;
        return retrieveVideo(request, callbacks, streamUpstream, 'Venice', async (signal) => {
          const callRetrieve = async (): Promise<
            | { kind: 'file'; file: Response }
            | { kind: 'download_url'; url: string }
            | { kind: 'answer'; answer: SerializedHttpResponse }
          > => {
            const upstream = await fetch(`${baseUrl}/api/v1/video/retrieve`, {
              method: 'POST',
              headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'accept-encoding': 'identity' },
              body: retrieveBody(service, queueId, deleteMedia),
              redirect: 'error',
              signal,
            });
            const contentType = upstream.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
            if (upstream.status === 200 && contentType === 'video/mp4') return { kind: 'file', file: upstream };
            const body = Buffer.from(await upstream.arrayBuffer());
            if (body.length > MAX_STATUS_BYTES || contentType !== 'application/json') {
              return { kind: 'answer', answer: error(request, 502, 'video_status_unavailable', 'Video status is unavailable') };
            }
            const downloadUrl = upstream.status === 200 && parseJsonObject(body)?.status === 'COMPLETED'
              ? takeDownloadUrl(queueId)
              : undefined;
            if (downloadUrl) return { kind: 'download_url', url: downloadUrl };
            const failed = terminalRetrieveFailure(upstream.status, body);
            if (failed) {
              // A refusal reason can describe the buyer's prompt or media.
              console.warn(`[venice-video] job ${queueId} failed${isContentFreeLogging() ? '' : `: ${failed}`}`);
              return { kind: 'answer', answer: videoJsonResponse(request, 200, { status: 'FAILED', error: failed }) };
            }
            return { kind: 'answer', answer: { requestId: request.requestId, statusCode: upstream.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body } };
          };
          // When the buyer asks Venice to delete media on completion for a non-private model,
          // claim a download slot before calling Venice so a busy seller answers 429 without
          // letting Venice return and delete the finished MP4.
          if (deleteMedia === true && !hasDownloadUrl(queueId)) {
            return new VideoFile(async () => {
              const result = await callRetrieve();
              if (result.kind === 'file') return { file: result.file };
              if (result.kind === 'download_url') return { file: await fetchVideoFile(result.url, signal) };
              return { answer: result.answer };
            });
          }
          const result = await callRetrieve();
          if (result.kind === 'file') return new VideoFile(result.file);
          // Fetched only once a download slot is free, so a busy seller never opens the file.
          if (result.kind === 'download_url') return VideoFile.at(result.url, signal);
          return result.answer;
        });
      },
    };
  },
};

/**
 * Venice answers retrieve for a job it rejected (for example motion control
 * without a person in the source) with a JSON 400 or 422 instead of a FAILED
 * status. That answer is final, so it becomes FAILED: the buyer stops polling
 * and the seller closes the job's channel instead of holding the reserve.
 * Returns the reason, or null when the answer is not a terminal refusal.
 */
export function terminalRetrieveFailure(status: number, body: Uint8Array): string | null {
  if (status !== 400 && status !== 422) return null;
  const parsed = parseJsonObject(Buffer.from(body));
  if (!parsed) return null;
  const detail = parsed.details ?? parsed.detail;
  const reasons = [parsed.message, parsed.error, typeof detail === 'string' ? detail : undefined]
    .map(value => (typeof value === 'object' && value !== null ? (value as { message?: unknown }).message : value))
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  return reasons[0]?.slice(0, 500) ?? `Venice answered HTTP ${status} with no reason`;
}

export default plugin;
