import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { detectNativeVideoProtocol } from './native-video.js';

const ANTHROPIC_PROVIDER_NAMES = new Set(['anthropic', 'claude-code', 'claude-oauth']);
const OPENAI_CHAT_PROVIDER_NAMES = new Set(['openai', 'local-llm']);
const OPENAI_RESPONSES_PROVIDER_NAMES = new Set(['openai-responses']);
const TYPESAFE_PROVIDER_NAMES = new Set(['typesafe']);
const STANDARD_ADAPTER_FALLBACKS: Record<TranslatedProtocol, readonly TranslatedProtocol[]> = {
  'anthropic-messages': ['openai-chat-completions', 'openai-responses'],
  'openai-chat-completions': ['openai-responses', 'anthropic-messages'],
  'openai-responses': ['openai-chat-completions', 'anthropic-messages'],
};

/** The generation endpoint of each API the hub translates; no other API has one. */
export const GENERATION_PATHS = {
  'anthropic-messages': '/v1/messages',
  'openai-chat-completions': '/v1/chat/completions',
  'openai-responses': '/v1/responses',
} as const satisfies Partial<Record<ServiceApiProtocol, string>>;

export type TranslatedProtocol = keyof typeof GENERATION_PATHS;

export function isTranslatedProtocol(protocol: ServiceApiProtocol): protocol is TranslatedProtocol {
  return Object.hasOwn(GENERATION_PATHS, protocol);
}

export interface TargetProtocolSelection {
  targetProtocol: ServiceApiProtocol;
  requiresTransform: boolean;
}

export function detectRequestServiceApiProtocol(
  request: Pick<SerializedHttpRequest, 'path' | 'headers'>,
): ServiceApiProtocol | null {
  const normalizedPath = request.path.toLowerCase();
  const videoProtocol = detectNativeVideoProtocol(request.path);
  if (videoProtocol) return videoProtocol;
  if (normalizedPath.startsWith(GENERATION_PATHS['anthropic-messages']) || normalizedPath.startsWith('/v1/complete')) {
    return 'anthropic-messages';
  }
  if (normalizedPath.startsWith(GENERATION_PATHS['openai-chat-completions'])) {
    return 'openai-chat-completions';
  }
  if (normalizedPath.startsWith('/v1/completions')) {
    return 'openai-completions';
  }
  if (normalizedPath.startsWith(GENERATION_PATHS['openai-responses'])) {
    return 'openai-responses';
  }
  if (
    normalizedPath.startsWith('/v1/images/generations')
    || normalizedPath.startsWith('/v1/images/edits')
  ) {
    return 'openai-images';
  }
  if (normalizedPath.split('?')[0] === '/v1/audio/speech') {
    return 'openai-audio-speech';
  }
  if (normalizedPath.startsWith('/v1/systemone')) {
    return 'typesafe-systemone';
  }
  const pathOnly = normalizedPath.split('?')[0];
  // Inference Routing Protocol suggest-only mode (see @antseed/protocol/irp).
  if (pathOnly === '/v1/routing/models' || pathOnly === '/v1/routing/rank') {
    return 'irp-suggest';
  }

  const hasAnthropicVersionHeader = Object.keys(request.headers)
    .some((key) => key.toLowerCase() === 'anthropic-version');
  if (hasAnthropicVersionHeader) {
    return 'anthropic-messages';
  }
  return null;
}

export function inferProviderDefaultServiceApiProtocols(providerName: string): ServiceApiProtocol[] {
  const normalized = providerName.trim().toLowerCase();
  if (normalized.length === 0) return [];
  if (ANTHROPIC_PROVIDER_NAMES.has(normalized)) return ['anthropic-messages'];
  // Do not infer image support from the provider name alone. Sellers must
  // advertise `openai-images` explicitly per service when they actually
  // support the Images API.
  if (OPENAI_CHAT_PROVIDER_NAMES.has(normalized)) return ['openai-chat-completions'];
  if (OPENAI_RESPONSES_PROVIDER_NAMES.has(normalized)) return ['openai-responses'];
  if (TYPESAFE_PROVIDER_NAMES.has(normalized)) return ['typesafe-systemone'];
  return [];
}

export function selectTargetProtocolForRequest(
  requestProtocol: ServiceApiProtocol | null,
  supportedProtocols: ServiceApiProtocol[],
  /** Only consulted for fallbacks; native requests always pass through. */
  canTranslateTo?: (target: ServiceApiProtocol) => boolean,
): TargetProtocolSelection | null {
  if (!requestProtocol) return null;
  if (supportedProtocols.includes(requestProtocol)) {
    return { targetProtocol: requestProtocol, requiresTransform: false };
  }

  if (!isTranslatedProtocol(requestProtocol)) return null;
  for (const targetProtocol of STANDARD_ADAPTER_FALLBACKS[requestProtocol]) {
    if (supportedProtocols.includes(targetProtocol) && (!canTranslateTo || canTranslateTo(targetProtocol))) {
      return { targetProtocol, requiresTransform: true };
    }
  }
  return null;
}
