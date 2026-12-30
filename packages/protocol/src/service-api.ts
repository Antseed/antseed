/** Context window for generated tool configs and wrappers, and the desktop chat fallback when no window is known. */
export const ANTSEED_MODEL_CONTEXT_WINDOW = 200_000;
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

/**
 * The protocols a seller gives for a service, in Antseed's spelling. Undefined when its map holds no
 * list for it: a listing arrives as JSON, and a service can be named "constructor".
 */
export function serviceApiProtocolsOf(map: unknown, service: string): string[] | undefined {
  if (map === null || typeof map !== 'object' || !Object.hasOwn(map, service)) return undefined;
  return normalizeServiceApiProtocols((map as Record<string, unknown>)[service]);
}

/** A copy of a list of protocols in Antseed's spelling; undefined for anything but a list. */
export function normalizeServiceApiProtocols(protocols: unknown): string[] | undefined {
  if (!Array.isArray(protocols)) return undefined;
  return protocols.filter((protocol): protocol is string => typeof protocol === 'string').map((protocol) => protocol.trim().toLowerCase());
}

const SERVICE_API_PROTOCOL_SET = new Set<string>(WELL_KNOWN_SERVICE_API_PROTOCOLS);

export function isKnownServiceApiProtocol(value: string): value is ServiceApiProtocol {
  return SERVICE_API_PROTOCOL_SET.has(value);
}
