/**
 * The chat's view of the gateway: which protocol to speak to a model, the
 * model list the picker shows, and the pi-ai model definition pointed at the
 * gateway with its API key. The chat talks to the gateway like any external
 * API — base URL, bearer key, `/v1/models` — with no peer routing of its own.
 */

import type { ChatModel, ChatServiceProtocol } from '../../shared/chat-gateway-types.js';
import { isContextOverflow, type AssistantMessage, type Model, type UserMessage } from '@mariozechner/pi-ai';
import { calculateContextTokens, estimateTokens, findCutPoint, shouldCompact, type AgentSession, type SessionEntry } from '@mariozechner/pi-coding-agent';
import { ANTSEED_MODEL_CONTEXT_WINDOW } from '@antseed/node/types';
import type { GatewayEndpoint } from '../gateway/service.js';
import { gatewayRequestHeaders } from '../gateway/request-headers.js';
import type { AnthropicGatewayModel } from './anthropic-thinking.js';
import { PREFER_PEER_HEADER } from './auto-seller.js';
import { GENERATED_IMAGE_REPLY } from './message-projection.js';
import { splitPinnedModel } from '../../shared/pinned-model.js';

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

/** Where the chat's last summary is among its entries, or -1. */
const lastSummaryIndex = (entries: SessionEntry[]): number => {
  let index = entries.length - 1;
  while (index >= 0 && entries[index]!.type !== 'compaction') index--;
  return index;
};

/** The replies since the last summary: older ones count the chat as it was then. By their place in the chat: a reply can start in the summary's millisecond. */
export const repliesSinceSummary = ({ sessionManager }: AgentSession): AssistantMessage[] => {
  const entries = sessionManager.getBranch();
  return entries.slice(lastSummaryIndex(entries) + 1)
    .flatMap((entry) => (entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []));
};

/** The last reply with a token count: an image, or a reply stopped early, has none. */
const lastCountedReply = (session: AgentSession) => repliesSinceSummary(session)
  .filter((reply) => reply.stopReason !== 'error' && calculateContextTokens(reply.usage) > 0).at(-1);

const isImageReply = ({ content: [block, ...more] }: AssistantMessage) => block?.type === 'text' && more.length === 0 && GENERATED_IMAGE_REPLY.test(block.text.trim());

/** The last finished text reply, with a token count or not. `sinceSummary`: its seller got the whole chat up to there, as an older one did not. */
export const lastTextReply = (session: AgentSession): { reply?: AssistantMessage; sinceSummary: boolean } => {
  const last = (replies: AssistantMessage[]) => replies.filter((reply) => !['error', 'aborted'].includes(reply.stopReason) && !isImageReply(reply)).at(-1);
  const reply = last(repliesSinceSummary(session));
  return { reply: reply ?? last(session.messages.filter((message) => message.role === 'assistant')), sinceSummary: reply !== undefined };
};

/** This model's refusal of the chat as too long, if it has not answered since. */
function refusedAsTooLong(session: AgentSession): AssistantMessage | undefined {
  const last = repliesSinceSummary(session).filter((reply) => reply.provider === session.model?.provider && reply.model === session.model.id
    && (isContextOverflow(reply) || !['error', 'aborted'].includes(reply.stopReason))).at(-1);
  return last && isContextOverflow(last) ? last : undefined;
}

/** Whether the request that just ended was refused as too long. */
export const justRefusedAsTooLong = (session: AgentSession): boolean => {
  const refused = refusedAsTooLong(session);
  return refused !== undefined && session.messages.at(-1) === refused;
};

const IMAGE_TOKENS = 1_200;

/** pi's estimate, plus the images a person attached, if `model` gets them: pi counts only a tool's, with this many tokens each. */
const messageTokens = (model: Pick<Model<string>, 'input'>, message: Parameters<typeof estimateTokens>[0]) => estimateTokens(message)
  + (model.input.includes('image') && message.role === 'user' && Array.isArray(message.content) ? IMAGE_TOKENS * message.content.filter((block) => block.type === 'image').length : 0);

/** Whether the chat is summarized before `question` is sent. It is pi's own check, except that it counts the question too, and that the length comes from `lastCountedReply`, or without one from the messages. */
export function needsSummary(session: AgentSession, settings: Parameters<typeof shouldCompact>[2], question: UserMessage): boolean {
  const { model, messages } = session;
  if (!model || !settings.enabled) return false;
  if (refusedAsTooLong(session)) return true;
  const counted = lastCountedReply(session);
  const since = [...messages.slice(counted ? messages.indexOf(counted) + 1 : 0), question].reduce((sum, message) => sum + messageTokens(model, message), 0);
  return shouldCompact((counted ? calculateContextTokens(counted.usage) : 0) + since, model.contextWindow, settings);
}

/** What a chat's first summary is expected to take. */
const SUMMARY_TOKENS = 1_000;

/**
 * How much of the chat the next summary, written by `writer`, leaves as it is (pi's `keepRecentTokens`), so that `question`
 * fits after it, or without one, that the turn just refused fits. pi's own target keeps the whole message that crosses it:
 * a very long one stays, and each new summary is paid for without making the chat fit.
 *
 * `nothing`: no summary helps, as it would replace less than it takes, or `writer` can't read enough at once.
 * `too long`: the same, and the model already refused this chat. Not before: in Auto the window is the lowest any seller
 * announces, or a default, and a refusal costs nothing.
 */
export function planSummary(session: AgentSession, writer: { contextWindow: number }, question?: UserMessage): number | 'too long' | 'nothing' {
  const model = session.model!;
  const entries = session.sessionManager.getBranch();
  const summarizedAt = lastSummaryIndex(entries);
  const summary = entries[summarizedAt];
  // Where pi starts: at the first message the last summary kept.
  const keptFrom = summary?.type === 'compaction' ? entries.findIndex((entry) => entry.id === summary.firstKeptEntryId) : 0;
  const start = keptFrom < 0 ? summarizedAt + 1 : keptFrom;

  const questionTokens = question ? messageTokens(model, question) : 0;
  const { systemPrompt, tools } = session.agent.state;
  const summaryTokens = summary?.type === 'compaction' ? Math.ceil(summary.summary.length / 4) : SUMMARY_TOKENS;
  const around = Math.ceil((systemPrompt.length + JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length) / 4) + summaryTokens + questionTokens;
  /** The tokens of the messages from each entry on; `text` without the images people attached, as `findCutPoint` and a summary count them. */
  const from = Array<number>(entries.length + 1).fill(0);
  const text = [...from];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    from[index] = from[index + 1]! + (entry.type === 'message' ? messageTokens(model, entry.message) : 0);
    text[index] = text[index + 1]! + (entry.type === 'message' ? estimateTokens(entry.message) : 0);
  }

  const withReply = model.contextWindow - model.maxTokens;
  let keep = session.settingsManager.getCompactionSettings().keepRecentTokens;
  let limit = model.contextWindow;
  const refused = refusedAsTooLong(session);
  // The messages it refused.
  const sent = from[start]! - from[entries.findIndex((entry) => entry.type === 'message' && entry.message === refused)]!;
  if (refused && around - questionTokens + sent <= limit) {
    // They seemed to fit: the seller counts more tokens, or the reply too.
    keep = Math.min(keep, Math.floor(sent / 2));
    limit = withReply;
  }
  /** What pi has to be told to keep, so that it keeps `tokens` with the images. */
  const asText = (tokens: number) => text[from.filter((sum) => sum >= tokens).length - 1] ?? tokens;
  const firstKept = (tokens: number) => findCutPoint(entries, start, entries.length, asText(tokens)).firstKeptEntryIndex;
  // The question of the refused turn stays, unless tools answered since: a reply to its summary is no reply to it.
  const asked = question ? -1 : entries.findIndex((entry, index) => entry.type === 'message' && entry.message.role === 'user'
    && !entries.slice(index + 1).some((later) => later.type === 'message' && ['user', 'toolResult'].includes(later.message.role)));
  let first = firstKept(keep);
  while (around + from[first]! > withReply) {
    // From the next question on, so a reply stays with its own; in the last turn, past the first message it keeps.
    const kept = entries.findIndex((entry, index) => index >= first && entry.type === 'message');
    const next = entries.findIndex((entry, index) => index > kept && entry.type === 'message' && entry.message.role === 'user');
    const less = from[next < 0 ? kept + 1 : next]!;
    const later = firstKept(less);
    if (later <= first || (asked >= 0 && later > asked) || summaryTokens + text[start]! - text[later]! > writer.contextWindow) break;
    keep = less;
    first = later;
  }
  if (around + from[first]! > limit) return refused ? 'too long' : 'nothing';
  return from[start]! - from[first]! > SUMMARY_TOKENS ? asText(keep) : 'nothing';
}

/** The desktop chat's session header (the buyer's `x-<tool>-session-id` convention). */
export const DESKTOP_SESSION_HEADER = 'x-vpr-session-id';

export type GatewayChatModel =
  | Model<'openai-completions'>
  | Model<'openai-responses'>
  | AnthropicGatewayModel;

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
