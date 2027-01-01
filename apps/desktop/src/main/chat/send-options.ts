/**
 * What the renderer's `chat:ai-send-stream` call may set for a run, read
 * from untrusted IPC input. Kept free of Electron so the forwarding is
 * testable: the run's terminal events carry `sendId` back, and the renderer
 * drops a late one from a stopped send, so losing it here undoes that guard.
 */
import type { HistoryConsent, OutgoingPrivacy } from '../../shared/chat-gateway-types.js';
import { isPrivacyMode } from '../../shared/privacy-mode.js';
import type { PreparedChatAttachment } from './attachments/prepare.js';

const isReplyId = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

/** A consent missing its mode, or with anything but a list of reply ids, covers nothing. */
function historyConsentFrom(value: unknown): HistoryConsent | null {
  const { mode, replies } = (value && typeof value === 'object' ? value : {}) as { mode?: unknown; replies?: unknown };
  return isPrivacyMode(mode) && Array.isArray(replies) && replies.every(isReplyId) ? { mode, replies } : null;
}

/** The privacy part of a text or image request. A required mode this version doesn't know is the strictest one. */
export function outgoingPrivacyFrom(options: unknown): Pick<OutgoingPrivacy, 'requirePrivacy' | 'historyAllowedIn'> {
  const given = options && typeof options === 'object' ? options as { requirePrivacy?: unknown; historyAllowedIn?: unknown } : {};
  const historyAllowedIn = historyConsentFrom(given.historyAllowedIn);
  return {
    ...(given.requirePrivacy !== undefined ? { requirePrivacy: isPrivacyMode(given.requirePrivacy) ? given.requirePrivacy : 'private' } : {}),
    ...(historyAllowedIn ? { historyAllowedIn } : {}),
  };
}

export function streamOptionsFrom(options: unknown): OutgoingPrivacy {
  const given = options && typeof options === 'object' ? options as { sendId?: unknown } : {};
  return {
    ...outgoingPrivacyFrom(options),
    ...(Number.isSafeInteger(given.sendId) ? { sendId: given.sendId as number } : {}),
  };
}

/** The `sendId` every event of a run carries, when the send had one. */
export function sendTagOf(options: OutgoingPrivacy): { sendId?: number } {
  return typeof options.sendId === 'number' ? { sendId: options.sendId } : {};
}

/**
 * Emits a run's reply events (start, blocks, deltas, tools, reply meta) tagged
 * with its send, so the renderer drops a stopped run's late output instead of
 * adding it to a newer send's reply.
 */
export function runEventEmitter(
  sendToRenderer: (channel: string, payload: unknown) => void,
  options: OutgoingPrivacy,
): (channel: string, payload: Record<string, unknown>) => void {
  const tag = sendTagOf(options);
  return (channel, payload) => sendToRenderer(channel, { ...payload, ...tag });
}

type RunStreamingPrompt<R> = (
  conversationId: string,
  userMessage: string,
  model: string | undefined,
  attachments: PreparedChatAttachment[] | undefined,
  permissionMode: unknown,
  options: OutgoingPrivacy,
) => Promise<R>;

/** The `chat:ai-send-stream` IPC handler: the renderer's arguments, options read with `streamOptionsFrom`. */
export function sendStreamHandler<R>(run: RunStreamingPrompt<R>) {
  return async (
    _event: unknown,
    conversationId: string,
    userMessage: string,
    model?: string,
    attachments?: PreparedChatAttachment[],
    permissionMode?: unknown,
    options?: unknown,
  ): Promise<R> => run(conversationId, userMessage, model, attachments, permissionMode, streamOptionsFrom(options));
}
