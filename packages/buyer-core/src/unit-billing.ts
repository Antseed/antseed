import type {
  ImageRequestFacts,
  ProviderResponseFacts,
  SpeechRequestFacts,
  TokenUsage,
} from '@antseed/api-adapter';
import { readStreamEvents, streamUsage } from './response-usage.js';
import {
  extractImageRequestFacts,
  headerValue,
  isImageEditPath,
  isMultipartFormData,
  parseMultipartForm,
  extractSpeechRequestFacts,
  speechAudioDelivered,
  extractProviderResponseFacts,
  extractRequestBodyFields,
  parseJsonObject,
  isDeliveredImageOutput,
  isSpeechAudio,
  base64Bytes,
  nativeVideoFacts,
  nativeVideoAcceptance,
  type NativeVideoFacts,
  nativeVideoAttributes,
} from '@antseed/api-adapter';
import type { SerializedHttpRequest, SerializedHttpResponse } from '@antseed/protocol/http';
import type { VideoOptions } from '@antseed/protocol/peer-metadata';
import type {
  UnitBillingContext,
  UnitBillingMatchKeyV1,
  UnitBillingModelV1,
  UnitBillingUnitV1,
  UnitBillingUsage,
  UnitBillingUsageReportV1,
} from '@antseed/protocol/billing';
import {
  componentMatchesAttributes,
  evaluateUnitBilling,
  evaluateUnitBillingDetails,
  unitUsageToBillingReport,
  validateUnitBillingModelV1,
} from '@antseed/protocol/billing';
import { AUDIO_SPEECH_PROTOCOLS, NATIVE_VIDEO_PROTOCOLS, ROUTING_PROTOCOLS, isRoutingProtocol, type RoutingProtocol, type ServiceApiProtocol } from '@antseed/protocol/service-api';
import { routingWireProtocol } from '@antseed/protocol/routing';

const ZERO_TOKEN_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  freshInputTokens: 0,
  cachedInputTokens: 0,
};

/** What a unit-billed request asked for, tagged by the kind of output it bills. */
export type BillingRequestFacts =
  | { kind: 'image'; image: ImageRequestFacts }
  | { kind: 'video'; video: NativeVideoFacts }
  | { kind: 'speech'; speech: SpeechRequestFacts }
  /** `candidateIds`: the ids the rank request sent; a ranking is billable only when it names one. */
  | { kind: 'routing'; protocol: RoutingProtocol; candidateIds: string[] };

export interface CapturedUnitBillingContext {
  context: UnitBillingContext;
  requestUsage: UnitBillingUsage;
  requestFacts: BillingRequestFacts;
}

export interface FinalUnitBillingResult {
  usage: UnitBillingUsage;
  tokenUsage: TokenUsage;
  costUsdc: bigint;
  billingUsage: UnitBillingUsageReportV1;
}

/** `FinalUnitBillingResult`, and whether the usage met a positive price even if `costUsdc` rounds to `0n`. */
export interface FinalUnitBillingDetails extends FinalUnitBillingResult {
  priced: boolean;
}

export interface CaptureUnitBillingArgs {
  sellerPeerId: string;
  provider: string;
  service: string;
  serviceApiProtocol: ServiceApiProtocol;
  request: SerializedHttpRequest;
  /** The service's announced video options: what an omitted aspect ratio or audio setting means. */
  videoOptions?: VideoOptions;
}

export interface UnitBillingAdapter {
  name: string;
  units: readonly UnitBillingUnitV1[];
  protocols: readonly ServiceApiProtocol[];
  capture(args: CaptureUnitBillingArgs): CapturedUnitBillingContext;
  measure(
    response: SerializedHttpResponse,
    requestFacts: BillingRequestFacts,
  ): { usage: UnitBillingUsage; tokenUsage: TokenUsage };
}

const imageBillingAdapter: UnitBillingAdapter = {
  name: 'image billing',
  units: ['output_images'],
  protocols: ['openai-images'],
  capture: captureImageUnitBillingContext,
  measure: extractImageResponseUsage,
};

// Routing services charge one completed request per well-formed ranking: one naming at least
// one candidate the request sent. Each routing protocol defines how to read candidates and
// rankings (`RoutingWireProtocol`). Buyer and seller run the same function on the same request
// and response bytes, so they always agree on the charge.
const routingBillingAdapter: UnitBillingAdapter = {
  name: 'routing billing',
  units: ['completed_requests'],
  protocols: ROUTING_PROTOCOLS,
  capture: (args) => {
    if (!isRoutingProtocol(args.serviceApiProtocol)) throw new Error(`routing billing cannot bill ${args.serviceApiProtocol}`);
    return {
      context: {
        sellerPeerId: args.sellerPeerId,
        provider: args.provider,
        service: args.service,
        serviceApiProtocol: args.serviceApiProtocol,
        unitLimits: { completed_requests: 1 },
      },
      requestUsage: { units: { completed_requests: 1 } },
      requestFacts: {
        kind: 'routing',
        protocol: args.serviceApiProtocol,
        candidateIds: routingWireProtocol(args.serviceApiProtocol).rankCandidateIds(args.request.body),
      },
    };
  },
  measure: (response, requestFacts) => {
    if (requestFacts.kind !== 'routing') return wrongFacts('routing billing', requestFacts);
    const billable = response.statusCode >= 200 && response.statusCode < 300
      && routingWireProtocol(requestFacts.protocol).isBillableRanking(response.body, requestFacts.candidateIds);
    return { usage: { units: { completed_requests: billable ? 1 : 0 } }, tokenUsage: ZERO_TOKEN_USAGE };
  },
};

const videoBillingAdapter: UnitBillingAdapter = {
  name: 'video billing',
  units: ['video_generations', 'video_seconds'],
  protocols: NATIVE_VIDEO_PROTOCOLS,
  capture: captureVideoUnitBillingContext,
  measure: extractVideoResponseUsage,
};

// Speech is billed by the characters of `input`, and only when audio came back:
// a refused voice or any other error answer is free.
const speechBillingAdapter: UnitBillingAdapter = {
  name: 'speech billing',
  units: ['input_characters'],
  protocols: AUDIO_SPEECH_PROTOCOLS,
  capture: (args) => {
    const speech = extractSpeechRequestFacts(parseJsonObject(args.request.body));
    if (!speech) throw new Error('Speech billing requires a JSON body with a non-empty text "input"');
    return {
      context: {
        sellerPeerId: args.sellerPeerId,
        provider: args.provider,
        service: args.service,
        serviceApiProtocol: args.serviceApiProtocol,
        attributes: { model: args.service },
        unitLimits: { input_characters: speech.characters },
      },
      requestUsage: { units: { input_characters: speech.characters } },
      requestFacts: { kind: 'speech', speech },
    };
  },
  measure: (response, requestFacts) => {
    if (requestFacts.kind !== 'speech') return wrongFacts('speech billing', requestFacts);
    const { speech } = requestFacts;
    // The audio itself (also from an upstream that ignores `stream_format`), or, when the
    // request asked for events, the audio in OpenAI's stream of them.
    const delivered = speechAudioDelivered(response, speech.responseFormat)
      || (speech.eventStream === true && response.statusCode >= 200 && response.statusCode < 300
        && isSpeechAudio(streamedSpeechAudio(response.body), speech.responseFormat));
    return { usage: { units: { input_characters: delivered ? speech.characters : 0 } }, tokenUsage: ZERO_TOKEN_USAGE };
  },
};

const UNIT_BILLING_ADAPTERS: readonly UnitBillingAdapter[] = [
  imageBillingAdapter,
  routingBillingAdapter,
  videoBillingAdapter,
  speechBillingAdapter,
];

function adapterForProtocol(protocol: ServiceApiProtocol): UnitBillingAdapter | undefined {
  return UNIT_BILLING_ADAPTERS.find((adapter) => adapter.protocols.includes(protocol));
}

function resolveUnitBillingAdapter(protocol: ServiceApiProtocol, model: UnitBillingModelV1): UnitBillingAdapter {
  const protocolAdapter = adapterForProtocol(protocol);
  if (!protocolAdapter) throw new Error(`Unit billing is not supported for ${protocol}`);
  for (const component of model.components) {
    const unitAdapter = UNIT_BILLING_ADAPTERS.find((adapter) => adapter.units.includes(component.unit));
    if (!unitAdapter) throw new Error(`No unit billing adapter for ${component.unit}`);
    if (unitAdapter.protocols.length === 0) throw new Error(`${unitAdapter.name} is not implemented`);
    if (unitAdapter !== protocolAdapter) throw new Error(`${component.unit} is not supported for ${protocol}`);
  }
  return protocolAdapter;
}

export function isUnitBilledProtocol(protocol: string | null | undefined): protocol is ServiceApiProtocol {
  return typeof protocol === 'string' && UNIT_BILLING_ADAPTERS.some((adapter) => adapter.protocols.includes(protocol as ServiceApiProtocol));
}

export function validateUnitBillingModelForProtocolV1(
  protocol: ServiceApiProtocol,
  model: UnitBillingModelV1,
): string[] {
  const errors = validateUnitBillingModelV1(model);
  if (errors.length > 0) return errors;
  try {
    resolveUnitBillingAdapter(protocol, model);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return errors;
}

export function captureUnitBillingContext(args: CaptureUnitBillingArgs): CapturedUnitBillingContext {
  return (adapterForProtocol(args.serviceApiProtocol) ?? imageBillingAdapter).capture(args);
}

function captureImageUnitBillingContext(args: CaptureUnitBillingArgs): CapturedUnitBillingContext {
  const contentType = headerValue(args.request.headers, 'content-type');
  // One pass over a form reads both its text fields and its image files.
  const form = isMultipartFormData(contentType) ? parseMultipartForm(args.request.body, contentType) : null;
  const parsed = form ? form.fields : extractRequestBodyFields(args.request.headers, args.request.body);
  const image = extractImageRequestFacts({
    path: args.request.path,
    method: args.request.method,
    body: parsed ?? undefined,
  });
  if (isImageEditPath(args.request.path)) image.inputImages = form?.imageEditFiles ?? 0;
  const requestUsage = imageUnitUsage(image);
  const attributes = imageAttributes(image);
  return {
    context: {
      sellerPeerId: args.sellerPeerId,
      provider: args.provider,
      service: args.service,
      serviceApiProtocol: args.serviceApiProtocol,
      ...(attributes ? { attributes } : {}),
      ...(image.requestedImages !== undefined
        ? { unitLimits: { output_images: image.requestedImages } }
        : {}),
    },
    requestUsage,
    requestFacts: { kind: 'image', image },
  };
}

function captureVideoUnitBillingContext(args: CaptureUnitBillingArgs): CapturedUnitBillingContext {
  const video = nativeVideoFacts(args.request);
  if (!video) throw new Error(`${args.serviceApiProtocol} billing requires a native video request`);
  const requestUsage = nativeVideoUnitUsage(video);
  return {
    context: {
      sellerPeerId: args.sellerPeerId,
      provider: args.provider,
      service: args.service,
      serviceApiProtocol: args.serviceApiProtocol,
      unitLimits: requestUsage.units,
      attributes: videoAttributes(args.service, video, args.videoOptions),
    },
    requestUsage,
    requestFacts: { kind: 'video', video },
  };
}

export function extractUnitResponseUsage(
  serviceApiProtocol: ServiceApiProtocol,
  response: SerializedHttpResponse,
  requestFacts: BillingRequestFacts,
): { usage: UnitBillingUsage; tokenUsage: TokenUsage } {
  const adapter = adapterForProtocol(serviceApiProtocol);
  if (!adapter) throw new Error(`Unit billing is not supported for ${serviceApiProtocol}`);
  return adapter.measure(response, requestFacts);
}

function wrongFacts(adapter: string, facts: BillingRequestFacts): never {
  throw new Error(`${adapter} cannot measure ${facts.kind} request facts`);
}

function extractVideoResponseUsage(
  response: SerializedHttpResponse,
  requestFacts: BillingRequestFacts,
): { usage: UnitBillingUsage; tokenUsage: TokenUsage } {
  if (requestFacts.kind !== 'video') return wrongFacts('video billing', requestFacts);
  const { video } = requestFacts;
  const accepted = nativeVideoAcceptance(video.protocol, response) !== null;
  return { usage: accepted ? nativeVideoUnitUsage(video) : { units: {} }, tokenUsage: ZERO_TOKEN_USAGE };
}

function extractImageResponseUsage(
  response: SerializedHttpResponse,
  requestFacts: BillingRequestFacts,
): { usage: UnitBillingUsage; tokenUsage: TokenUsage } {
  if (requestFacts.kind !== 'image') return wrongFacts('image billing', requestFacts);
  const parsed = parseJsonObject(response.body);
  const responseFacts: ProviderResponseFacts = parsed
    ? extractProviderResponseFacts(parsed)
    : streamedImageFacts(response.body);
  const billableOutputImages = capOutputImagesToRequest(
    responseFacts.outputImages,
    requestFacts.image.requestedImages,
  );
  return {
    usage: {
      units: {
        ...(billableOutputImages !== undefined ? { output_images: billableOutputImages } : {}),
      },
    },
    tokenUsage: responseFacts.tokenUsage,
  };
}

// The events of a streamed image answer that carry a final image; partial images are previews, not billed.
const COMPLETED_IMAGE_EVENTS = new Set(['image_generation.completed', 'image_edit.completed']);

/**
 * The images and tokens of an answer streamed as server-sent events, in OpenAI's image events:
 * each completed event's `data.type` (never the `event:` line alone) names one final image, which
 * counts only when it carries one. Tokens are read as for any streamed answer (`streamUsage`, the
 * largest report), so a stream of several final images may report fewer tokens than it used.
 */
function streamedImageFacts(body: Uint8Array): ProviderResponseFacts {
  const events = [...readStreamEvents(new TextDecoder().decode(body))];
  // An image counts only from an event a standard client reads: closed by a blank line, with all
  // its data lines joined into one JSON object. The reader's line-by-line fallback is for tokens.
  const outputImages = events.filter((event) => event.closed && isCompletedImage(parseJson(event.data))).length;
  // No completed image reads as no image count at all, as a non-JSON answer always has.
  return { tokenUsage: streamUsage(events), ...(outputImages > 0 ? { outputImages } : {}) };
}

function isCompletedImage(value: unknown): boolean {
  return isDeliveredImageOutput(value) && COMPLETED_IMAGE_EVENTS.has((value as { type?: unknown }).type as string);
}

/**
 * The audio of a speech answer streamed as OpenAI's events: each `speech.audio.delta`'s base64
 * `audio`, decoded and joined in order, up to the `speech.audio.done` that ends the audio. As for
 * images, an event counts only as a standard client reads it, closed by a blank line with its data
 * one JSON object. Empty, so nothing is billed, when the stream ends before the done event or any
 * event before it is something else: an error, a delta that is not base64, a cut-off event.
 */
function streamedSpeechAudio(body: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const event of readStreamEvents(new TextDecoder().decode(body))) {
    const value = (event.closed ? parseJson(event.data) : undefined) as { type?: unknown; audio?: unknown } | null | undefined;
    if (value?.type === 'speech.audio.done') {
      const audio = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      return audio;
    }
    const chunk = value?.type === 'speech.audio.delta' && typeof value.audio === 'string' ? base64Bytes(value.audio) : null;
    if (!chunk) return new Uint8Array(0);
    chunks.push(chunk);
  }
  return new Uint8Array(0);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function computeFinalUnitBillingDetails(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  response: SerializedHttpResponse,
  requestFacts: BillingRequestFacts,
): FinalUnitBillingDetails {
  const adapter = resolveUnitBillingAdapter(context.serviceApiProtocol, model);
  const responseUsage = adapter.measure(response, requestFacts);
  // Bill only units the seller priced, e.g. a per-generation video price
  // ignores the measured seconds.
  const usage = usageForModel(model, responseUsage.usage);
  const { costUsdc, priced } = evaluateUnitBillingDetails(model, context, usage);
  return {
    usage,
    tokenUsage: responseUsage.tokenUsage,
    costUsdc,
    priced,
    billingUsage: unitUsageToBillingReport(usage),
  };
}

export function computeFinalUnitBilling(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  response: SerializedHttpResponse,
  requestFacts: BillingRequestFacts,
): FinalUnitBillingResult {
  const { usage, tokenUsage, costUsdc, billingUsage } = computeFinalUnitBillingDetails(model, context, response, requestFacts);
  return { usage, tokenUsage, costUsdc, billingUsage };
}

export function estimateUnitRequestCost(
  model: UnitBillingModelV1,
  context: UnitBillingContext,
  requestUsage: UnitBillingUsage,
): bigint {
  resolveUnitBillingAdapter(context.serviceApiProtocol, model);
  const usage = usageForModel(model, requestUsage);
  if (model.components.some((component) => component.unit === 'video_seconds')
    && (usage.units.video_seconds === undefined || usage.units.video_seconds <= 0)) {
    throw new Error('Explicit video duration is required for per-second pricing');
  }
  assertInputImagesPriced(model, context);
  return evaluateUnitBilling(model, context, usage);
}

/**
 * Refuses an image edit that a model pricing input images has no input price
 * for: no `input_images` component matches all of its attributes (its count,
 * size, quality, ...). Its output would still match a component, so without
 * this the edit would be billed with no charge for its input images.
 */
function assertInputImagesPriced(model: UnitBillingModelV1, context: UnitBillingContext): void {
  const count = context.attributes?.input_images;
  if (count === undefined) return;
  const inputPrices = model.components.filter((component) => component.match?.input_images !== undefined);
  if (inputPrices.length > 0 && !inputPrices.some((component) => componentMatchesAttributes(component, context.attributes))) {
    throw new Error(`This service has no price for an edit with ${count} input images and these options`);
  }
}

function usageForModel(model: UnitBillingModelV1, usage: UnitBillingUsage): UnitBillingUsage {
  const units: UnitBillingUsage['units'] = {};
  for (const component of model.components) {
    const count = usage.units[component.unit];
    if (count !== undefined) units[component.unit] = count;
  }
  return { units };
}

/** Units of one video job; status/download requests carry none. */
export function nativeVideoUnitUsage(video: NativeVideoFacts): UnitBillingUsage {
  if (video.action !== 'create') return { units: {} };
  return { units: { video_generations: 1, video_seconds: video.duration ?? 0 } };
}

function imageUnitUsage(facts: ImageRequestFacts): UnitBillingUsage {
  return {
    units: {
      ...(facts.requestedImages !== undefined ? { output_images: facts.requestedImages } : {}),
    },
  };
}

/** The attributes a video create is priced by (see `nativeVideoAttributes`). */
export function videoAttributes(
  service: string,
  video: NativeVideoFacts,
  options: VideoOptions | undefined,
): Partial<Record<UnitBillingMatchKeyV1, string>> {
  return nativeVideoAttributes(service, video, options);
}

function imageAttributes(
  facts: ImageRequestFacts,
): Partial<Record<UnitBillingMatchKeyV1, string>> | undefined {
  const attributes: Partial<Record<UnitBillingMatchKeyV1, string>> = {};
  for (const key of ['model', 'size', 'quality', 'resolution'] as const) {
    const value = facts[key];
    if (value !== undefined) attributes[key] = value;
  }
  // An edit's image files, which upstreams bill as input on top of the output.
  if (facts.inputImages) attributes.input_images = String(facts.inputImages);
  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

function capOutputImagesToRequest(
  outputImages: number | undefined,
  requestedImages: number | undefined,
): number | undefined {
  if (outputImages === undefined || requestedImages === undefined) {
    return outputImages;
  }
  return Math.min(outputImages, requestedImages);
}
