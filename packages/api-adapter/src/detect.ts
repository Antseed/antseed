import type { SerializedHttpRequest, ServiceApiProtocol } from './types.js';
import { isIrpPath } from '@antseed/protocol/irp';
import { detectNativeVideoProtocol } from './native-video.js';

const ANTHROPIC_PROVIDER_NAMES = new Set(['anthropic', 'claude-code', 'claude-oauth']);
const OPENAI_CHAT_PROVIDER_NAMES = new Set(['openai', 'local-llm']);
const OPENAI_RESPONSES_PROVIDER_NAMES = new Set(['openai-responses']);
const TYPESAFE_PROVIDER_NAMES = new Set(['typesafe']);
const STANDARD_ADAPTER_FALLBACKS: Partial<Record<ServiceApiProtocol, ServiceApiProtocol[]>> = {
  'anthropic-messages': ['openai-chat-completions', 'openai-responses'],
  'openai-chat-completions': ['openai-responses', 'anthropic-messages'],
  'openai-responses': ['openai-chat-completions', 'anthropic-messages'],
};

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
  if (normalizedPath.startsWith('/v1/messages')) {
    return 'anthropic-messages';
  }
  if (normalizedPath.startsWith('/v1/chat/completions')) {
    return 'openai-chat-completions';
  }
  if (normalizedPath.startsWith('/v1/completions')) {
    return 'openai-completions';
  }
  if (normalizedPath.startsWith('/v1/responses')) {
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
  // Inference Routing Protocol suggest-only mode (see @antseed/protocol/irp).
  if (isIrpPath(normalizedPath)) return 'irp-suggest';

  // Anthropic's retired text completion API is no Messages request, whatever its headers say:
  // translating it would drop its `prompt`, so it is left unrecognized.
  const pathOnly = normalizedPath.split('?', 1)[0]!;
  if (pathOnly === '/v1/complete' || pathOnly.startsWith('/v1/complete/')) return null;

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
): TargetProtocolSelection | null {
  if (!requestProtocol) return null;
  if (supportedProtocols.includes(requestProtocol)) {
    return { targetProtocol: requestProtocol, requiresTransform: false };
  }

  const fallbackProtocols = STANDARD_ADAPTER_FALLBACKS[requestProtocol] ?? [];
  for (const targetProtocol of fallbackProtocols) {
    if (supportedProtocols.includes(targetProtocol)) {
      return { targetProtocol, requiresTransform: true };
    }
  }
  return null;
}
