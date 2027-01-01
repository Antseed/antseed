/**
 * The chat's view of the gateway: which protocol to speak to a model, the
 * model list the picker shows, and the pi-ai model definition pointed at the
 * gateway with its API key. The chat talks to the gateway like any external
 * API — base URL, bearer key, `/v1/models` — with no peer routing of its own.
 */

import type { ChatModel, ChatServiceProtocol } from '../../shared/chat-gateway-types.js';
import type { AssistantMessage, Model } from '@mariozechner/pi-ai';
import type { AgentSession } from '@mariozechner/pi-coding-agent';
import { ANTSEED_MODEL_CONTEXT_WINDOW } from '@antseed/node/types';
import type { GatewayEndpoint } from '../gateway/service.js';
import { gatewayRequestHeaders } from '../gateway/request-headers.js';
import type { AnthropicGatewayModel } from './anthropic-thinking.js';
import { PREFER_PEER_HEADER } from './auto-seller.js';
import { normalizeSellerId, splitPinnedModel } from '../../shared/pinned-model.js';

/** pi-ai provider id for gateway models; never sent on the wire. */
export const GATEWAY_PROVIDER_ID = 'antseed-gateway';

export type { ChatServiceProtocol };

/** One row of the chat model picker: a gateway model id, not a peer offer. */
export type { ChatModel };


export type GatewayModelOptions = {
  modelId: string;
  endpoint: GatewayEndpoint;
  protocol: ChatServiceProtocol;
  supportsImages: boolean;
  contextWindow?: number;
  /** `max_tokens` for each reply (`chatTokenLimits`), at most half the context window; the fallback when unset. */
  maxTokens?: number;
  /** The sellers that can serve the request declare reasoning (`modelReasons`). */
  reasoning?: boolean;
  /** The desktop chat, sent as its session id so the buyer keeps chats apart (two can open the same way). */
  conversationId?: string;
  /** In Auto, the seller to prefer: a soft hint the buyer applies only among sellers the key allows. */
  preferredPeerId?: string | null;
};

/**
 * The most the chat asks for in one reply: pi-ai's own cap on an agent turn.
 * A seller that checks a request's cost against the buyer's reserve (at most
 * $1 by default) refuses one whose `max_tokens` priced at its output rate does
 * not fit, and 32k fits for most models.
 */
export const CHAT_MAX_OUTPUT_TOKENS_CEILING = 32_000;
/**
 * What the chat asks a seller that announces no output limit for. Nearly every
 * chat model accepts it; a higher fixed value is refused by models whose limit is lower.
 */
export const CHAT_DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

type TokenLimits = Pick<ChatModel, 'contextWindow' | 'contextWindowBySeller' | 'maxOutputTokens' | 'maxOutputTokensBySeller' | 'outputLimitUnannounced'>;

/**
 * The token limits of a chat on `modelId`.
 *
 * `contextWindow`: pinned, that seller's own when it announces one; otherwise
 * the lowest any seller announces. Undefined when none is known (the model
 * then gets the default).
 *
 * `maxTokens`, capped at the ceiling: pinned, that seller's announced limit.
 * Auto: the lowest limit any seller announces, a seller that announces none
 * counting as the default, so whichever seller answers accepts it. Without a
 * limit: the default.
 */
export function chatTokenLimits(model: TokenLimits | null, modelId: string): { contextWindow?: number; maxTokens: number } {
  // The pin parser gives the seller id normalized (lowercase, no `0x`), as the listing keys it.
  const seller = splitPinnedModel(modelId).peerId ?? undefined;
  const contextWindow = (seller ? model?.contextWindowBySeller?.[seller] : undefined) ?? model?.contextWindow;
  // The limit that applies to the route: the pinned seller's, or in Auto the lowest any seller announces.
  const announced = seller ? model?.maxOutputTokensBySeller?.[seller] : model?.maxOutputTokens;
  // No limit known: the default.
  const limit = announced ?? CHAT_DEFAULT_MAX_OUTPUT_TOKENS;
  // In Auto, a seller that announces none may answer, so it counts as the default.
  const quietSellerInAuto = !seller && model?.outputLimitUnannounced === true;
  const maxTokens = Math.min(limit, quietSellerInAuto ? CHAT_DEFAULT_MAX_OUTPUT_TOKENS : CHAT_MAX_OUTPUT_TOKENS_CEILING);
  return contextWindow === undefined ? { maxTokens } : { contextWindow, maxTokens };
}

/**
 * The window of the seller that answered a chat on `modelId`, or undefined when it announces none: another seller's says
 * nothing about it. Without its id (`peerId`), the pinned seller's, or the model's when the gateway lists none by seller.
 */
export function answeringWindow(model: TokenLimits | null, modelId: string, peerId: string | null): number | undefined {
  const seller = peerId ?? splitPinnedModel(modelId).peerId;
  if (seller) return model?.contextWindowBySeller?.[normalizeSellerId(seller)];
  return model?.contextWindowBySeller ? undefined : model?.contextWindow;
}

/**
 * pi's compaction settings for a chat on `model`, from pi's own (`defaults`).
 * The reserve is at least a full reply, so pi compacts while one still fits
 * the window, and at most half the window (a reply is never more), so a small
 * window still leaves the prompt the other half. After compaction the prompt
 * holds the kept history plus the summary, the system prompt and the next
 * message, so the kept history takes at most half of what the window leaves
 * the prompt: on a medium window, pi's default (20,000) alone could fill it.
 */
export function chatCompaction(
  model: { contextWindow: number; maxTokens: number },
  defaults: { reserveTokens: number; keepRecentTokens: number },
): { reserveTokens: number; keepRecentTokens: number } {
  const reserveTokens = Math.max(Math.min(defaults.reserveTokens, Math.floor(model.contextWindow / 2)), model.maxTokens);
  const promptTokens = Math.max(model.contextWindow - reserveTokens, 0);
  return { reserveTokens, keepRecentTokens: Math.min(defaults.keepRecentTokens, Math.floor(promptTokens / 2)) };
}

/**
 * Sets the chat session's model, then pi's compaction settings for it
 * (`chatCompaction`). After, not before: pi's `setModel` saves the default
 * model, and a save rebuilds pi's settings from its files, dropping overrides.
 */
export async function setChatModel(session: AgentSession, model: GatewayChatModel): Promise<void> {
  await session.setModel(model);
  const settings = session.settingsManager;
  settings.applyOverrides({ compaction: chatCompaction(model, settings.getCompactionSettings()) });
}

/** The desktop chat's session header (the buyer's `x-<tool>-session-id` convention). */
export const DESKTOP_SESSION_HEADER = 'x-vpr-session-id';

export type GatewayChatModel = (
  | Model<'openai-completions'>
  | Model<'openai-responses'>
  | AnthropicGatewayModel
) & {
  /** Also ends every request made with this model (`endedBy` in `gateway-provider.ts`). */
  endedBy?: AbortSignal;
  /** Gets each reply of this model before pi does, with whether its stream reached its end: pi takes one that just stopped for finished. */
  replied?: (reply: AssistantMessage, streamEnded: () => Promise<boolean>) => void | Promise<void>;
};

/**
 * pi-ai model definition aimed at the gateway. The key goes in as the runtime
 * API key (`authStorage.setRuntimeApiKey(GATEWAY_PROVIDER_ID, …)`) and as an
 * explicit bearer header: the Anthropic SDK otherwise only sends `x-api-key`,
 * which the gateway does not accept.
 */
export function makeGatewayModel({ modelId, endpoint, protocol, supportsImages, contextWindow, maxTokens, reasoning = false, conversationId, preferredPeerId }: GatewayModelOptions): GatewayChatModel {
  // The OpenAI SDK appends /responses or /chat/completions to the base URL;
  // the Anthropic SDK appends /v1/messages itself.
  const baseUrl = protocol === 'anthropic-messages' ? endpoint.origin : `${endpoint.origin}/v1`;
  const window = contextWindow ?? ANTSEED_MODEL_CONTEXT_WINDOW;
  const base = {
    id: modelId,
    name: modelId,
    provider: GATEWAY_PROVIDER_ID,
    baseUrl,
    reasoning: true,
    input: (supportsImages ? ['text', 'image'] : ['text']) as ('text' | 'image')[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: window,
    // At most half the window: the chat compacts at the window less `max_tokens`, so the prompt always keeps the
    // other half, and prompt plus a full reply fit a model that counts both against its window.
    maxTokens: Math.min(maxTokens ?? CHAT_DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(window / 2)),
    headers: {
      ...gatewayRequestHeaders(endpoint),
      ...(conversationId ? { [DESKTOP_SESSION_HEADER]: conversationId } : {}),
      ...(preferredPeerId ? { [PREFER_PEER_HEADER]: preferredPeerId } : {}),
    },
  };

  if (protocol === 'openai-chat-completions') {
    return {
      ...base,
      api: 'openai-completions' as const,
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsReasoningEffort: false,
        supportsUsageInStreaming: true,
        maxTokensField: 'max_tokens' as const,
        supportsStrictMode: false,
      },
    };
  }
  if (protocol === 'openai-responses') {
    return { ...base, api: 'openai-responses' as const };
  }
  // Over Anthropic Messages the request's `thinking` field is decided in `anthropic-thinking.ts`.
  return { ...base, api: 'anthropic-messages' as const, sellersReason: reasoning };
}
