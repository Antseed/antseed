import type { GatewayPrivacyMode } from '../../types/bridge';
import { historyPrivacy, strictestPrivacy } from '../../../shared/privacy-mode.js';
import { defaultStorage } from '../app/local-storage-flag';

/** Chats sent under a TEE mode, by id, with the strictest one they went out in. */
export type ChatPrivacyRecord = Readonly<Record<string, 'sealed' | 'private'>>;

/** Every chat sent under a TEE mode. An older desktop reads this list too, so it still holds them back. */
const TEE_CHATS_KEY = 'antseed:privateChats';
/** Those of them sent in Private (TEE). A chat only in the list above is Sealed: nothing checked its model provider. */
const PRIVATE_TEE_CHATS_KEY = 'antseed:privateTeeChats';

function readIds(key: string): string[] {
  try {
    const raw = defaultStorage()?.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function loadChatPrivacy(): ChatPrivacyRecord {
  return Object.fromEntries([
    ...readIds(TEE_CHATS_KEY).map((id) => [id, 'sealed'] as const),
    ...readIds(PRIVATE_TEE_CHATS_KEY).map((id) => [id, 'private'] as const),
  ]);
}

/** Kept for as long as the chat exists (deleting a chat drops it): a chat sent in a TEE mode stays one. */
export function saveChatPrivacy(record: ChatPrivacyRecord): void {
  try {
    const storage = defaultStorage();
    storage?.setItem(TEE_CHATS_KEY, JSON.stringify(Object.keys(record)));
    storage?.setItem(PRIVATE_TEE_CHATS_KEY, JSON.stringify(Object.keys(record).filter((id) => record[id] === 'private')));
  } catch {
    // Storage unavailable: the replies' own privacy tags still mark the chat.
  }
}

type OpenChatState = { chatActiveConversation: string | null; chatOpeningConversationId: string | null; chatMessagesConversationId: string | null };

/** Whether the messages on screen are the open chat's own, so what they say about its history holds for it. */
export function openChatLoaded(state: OpenChatState): boolean {
  return state.chatActiveConversation === null
    || (state.chatOpeningConversationId === null && state.chatMessagesConversationId === state.chatActiveConversation);
}

/** The strictest mode a chat went out in: as remembered, or as its replies say. */
export function chatHistoryPrivacy(
  conversationId: string,
  record: ChatPrivacyRecord,
  messages: ReadonlyArray<{ meta?: unknown }>,
): GatewayPrivacyMode {
  const remembered = Object.hasOwn(record, conversationId) ? record[conversationId] : undefined;
  return strictestPrivacy(remembered ?? 'anonymous', historyPrivacy(messages));
}
