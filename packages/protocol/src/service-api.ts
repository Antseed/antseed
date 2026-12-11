export const ANTSEED_MODEL_CONTEXT_WINDOW = 280_000;
export const ANTSEED_MODEL_MAX_OUTPUT_TOKENS = 8_192;

/** Appended only: billing metadata encodes protocols by list position. */
export const NATIVE_VIDEO_PROTOCOLS = ['venice-video', 'fal-video'] as const;

/**
 * Routing APIs: services that rank inference destinations instead of serving inference.
 * Each routing API is its own protocol, served by its own provider plugin; none is the
 * default. Appended only, after the video protocols, for the same reason.
 */
export const ROUTING_PROTOCOLS = ['irp-suggest'] as const;

/**
 * Speech APIs: text in, audio file out (OpenAI `POST /v1/audio/speech`).
 * Appended only, after the routing protocols, for the same reason.
 */
export const AUDIO_SPEECH_PROTOCOLS = ['openai-audio-speech'] as const;

/**
 * Data APIs: an HTTP API that already charges per request with HTTP 402 Payment Required,
 * under x402 v2 (scheme `exact`) or MPP (intent `charge`), offered as a service. Its own path,
 * query and body are reached unchanged under `/v1/data/<service>/`; the seller pays the API.
 * Appended only, after the speech protocols, for the same reason.
 */
export const DATA_SERVICE_PROTOCOLS = ['http-402'] as const;

export const WELL_KNOWN_SERVICE_API_PROTOCOLS = [
  'anthropic-messages',
  'openai-chat-completions',
  'openai-completions',
  'openai-responses',
  'openai-images',
  'typesafe-systemone',
  ...NATIVE_VIDEO_PROTOCOLS,
  ...ROUTING_PROTOCOLS,
  ...AUDIO_SPEECH_PROTOCOLS,
  ...DATA_SERVICE_PROTOCOLS,
] as const;

export type ServiceApiProtocol = (typeof WELL_KNOWN_SERVICE_API_PROTOCOLS)[number];

export type NativeVideoProtocol = (typeof NATIVE_VIDEO_PROTOCOLS)[number];

export function isNativeVideoProtocol(value: unknown): value is NativeVideoProtocol {
  return NATIVE_VIDEO_PROTOCOLS.includes(value as NativeVideoProtocol);
}

export type RoutingProtocol = (typeof ROUTING_PROTOCOLS)[number];

export function isRoutingProtocol(value: unknown): value is RoutingProtocol {
  return ROUTING_PROTOCOLS.includes(value as RoutingProtocol);
}

export type AudioSpeechProtocol = (typeof AUDIO_SPEECH_PROTOCOLS)[number];

export function isAudioSpeechProtocol(value: unknown): value is AudioSpeechProtocol {
  return AUDIO_SPEECH_PROTOCOLS.includes(value as AudioSpeechProtocol);
}

export type DataServiceProtocol = (typeof DATA_SERVICE_PROTOCOLS)[number];

/** Whether a service's protocol list is nonempty and every entry is a data protocol. */
export function isDataOnlyService(protocols: unknown): boolean {
  return Array.isArray(protocols) && protocols.length > 0 && protocols.every(isDataServiceProtocol);
}

/**
 * Whether a provider serving a service on `protocols` can take a request: one that needs its own
 * protocol (a video or data call) needs it listed, and any other never goes to a service served on
 * data alone. Buyer and seller share this rule; which provider they then pick is their own.
 */
export function matchesServiceRouteProtocol(protocols: readonly string[] | undefined, requiredProtocol: string | undefined): boolean {
  return requiredProtocol ? Boolean(protocols?.includes(requiredProtocol)) : !isDataOnlyService(protocols);
}

export function isDataServiceProtocol(value: unknown): value is DataServiceProtocol {
  return DATA_SERVICE_PROTOCOLS.includes(value as DataServiceProtocol);
}

const SERVICE_API_PROTOCOL_SET = new Set<string>(WELL_KNOWN_SERVICE_API_PROTOCOLS);

export function isKnownServiceApiProtocol(value: string): value is ServiceApiProtocol {
  return SERVICE_API_PROTOCOL_SET.has(value);
}
