/** Summarizes a long chat with pi right before a message is sent, when Stop and quitting can still end it. */

import { isContextOverflow, type UserMessage } from '@mariozechner/pi-ai';
import { calculateContextTokens, estimateTokens, shouldCompact, type AgentSession, type ExtensionAPI } from '@mariozechner/pi-coding-agent';
import { asErrorMessage } from '../utils.js';

/** pi's own check, with `question` counted too: whether the chat leaves no room for a reply, or was refused as too long. */
export function needsSummary(session: AgentSession, settings: Parameters<typeof shouldCompact>[2], question: UserMessage): boolean {
  const model = session.model;
  if (!model || !settings.enabled) return false;
  let tokens = estimateTokens(question);
  // Back to the last summary: replies from before it count the chat as it was then.
  for (const entry of [...session.sessionManager.getBranch()].reverse()) {
    if (entry.type === 'compaction') break;
    if (entry.type !== 'message') continue;
    const { message } = entry;
    if (message.role === 'assistant') {
      if (message.model === model.id && isContextOverflow(message, model.contextWindow)) return true;
      // A reply counted the whole chat up to it. A failed one or a generated image counted nothing.
      const counted = calculateContextTokens(message.usage);
      if (counted > 0) {
        tokens += counted;
        break;
      }
    }
    tokens += estimateTokens(message);
  }
  return shouldCompact(tokens, model.contextWindow, settings);
}

/** Keeps pi from asking for a summary that `signal` has stopped or that would replace nothing. */
export const compactionExtension = (signal: () => AbortSignal) => (pi: ExtensionAPI): void => {
  pi.on('session_before_compact', ({ preparation }) => {
    const messagesToSummarize = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
    // A Stop can come just before pi's summary can be aborted.
    if (signal().aborted || messagesToSummarize.length === 0) return { cancel: true };
    // For a summary that ends within a turn pi sends two requests. When one fails, the other would go on with nothing to stop it.
    Object.assign(preparation, { messagesToSummarize, turnPrefixMessages: [], isSplitTurn: false });
    return undefined;
  });
};

/** Without a summary, when it fails, the message goes out with the whole chat. Throws once `signal` stops it, with `question` saved. */
export async function summarizeBeforeSend(session: AgentSession, question: UserMessage, signal: AbortSignal, log: (line: string) => void): Promise<void> {
  const stop = () => {
    session.abortCompaction();
    // Right away: written later, it could hide a newer message.
    try {
      session.sessionManager.appendMessage(question);
    } catch (error) {
      log(`Could not save the stopped message: ${asErrorMessage(error)}`);
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  // The app may have begun to quit before this.
  if (signal.aborted) stop();
  try {
    await session.compact();
  } catch (error) {
    if (!signal.aborted) log(`Could not summarize the chat, sending all of it: ${asErrorMessage(error)}`);
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
}
