/**
 * When a chat is summarized, and how much of it a summary leaves as it is, read
 * from the chat's own entries. pi writes the summary; the run decides when to
 * ask for one (`streaming-run.ts`, with `summarizeChat`).
 */

import { isContextOverflow, type AssistantMessage, type Model, type UserMessage } from '@mariozechner/pi-ai';
import { calculateContextTokens, estimateTokens, findCutPoint, shouldCompact, type AgentSession, type SessionEntry, type SessionManager } from '@mariozechner/pi-coding-agent';
import { asErrorMessage } from '../utils.js';
import type { GatewayChatModel } from './gateway-model.js';
import { endedBy } from './gateway-provider.js';

/** The session entry with the tokens of one request for a summary, which pi doesn't save. */
export const SUMMARY_USAGE_ENTRY = 'antseed-summary-usage';

/** The session entry that names a reply a summary replaced: the model had answered from only part of the chat. */
const REPLACED_REPLY_ENTRY = 'antseed-replaced-reply';

const PARTIAL_REPLY_ERROR = 'The chat exceeds the context window of the model, which read only part of it.';

/** Makes a reply count as a refusal of the chat as too long, everywhere: it is hidden once a later one answers, and never sent again. */
const asRefusal = (reply: AssistantMessage) => Object.assign(reply, { stopReason: 'error', errorMessage: PARTIAL_REPLY_ERROR });

/** Whether a message is such a reply. pi leaves it out of the chat it sends, but not of what a summary is written from. */
export const isPartialReply = (message: { role: string; errorMessage?: string }): boolean => message.role === 'assistant' && message.errorMessage === PARTIAL_REPLY_ERROR;

/**
 * The reply that just ended, if the seller counted more input than its `window` holds: it left part of the chat out without
 * saying so. It counts as a refusal from here on, but only in memory: its file keeps it as an answer until `saveReplaced`.
 */
export function takePartialReply(session: AgentSession, window: number | undefined): AssistantMessage | undefined {
  const reply = session.messages.at(-1);
  return reply?.role === 'assistant' && reply.stopReason === 'stop' && isContextOverflow(reply, window) ? asRefusal(reply) : undefined;
}

/** Saves that `reply` was replaced. */
export function saveReplaced(sessionManager: SessionManager, reply: AssistantMessage): void {
  const entry = sessionManager.getBranch().find((candidate) => candidate.type === 'message' && candidate.message === reply);
  if (entry) sessionManager.appendCustomEntry(REPLACED_REPLY_ENTRY, entry.id);
}

/** Reads the replaced replies of a chat just opened as such. */
export function restoreReplaced(sessionManager: SessionManager): SessionManager {
  for (const entry of sessionManager.getEntries()) {
    const replaced = entry.type === 'custom' && entry.customType === REPLACED_REPLY_ENTRY ? sessionManager.getEntry(String(entry.data)) : undefined;
    if (replaced?.type === 'message' && replaced.message.role === 'assistant') asRefusal(replaced.message);
  }
  return sessionManager;
}

/** Where the chat's last summary is among its entries, or -1. */
const lastSummaryIndex = (entries: SessionEntry[]): number => {
  let index = entries.length - 1;
  while (index >= 0 && entries[index]!.type !== 'compaction') index--;
  return index;
};

/** The replies since the last summary: older ones count the chat as it was then. By their place in the chat: a reply can start in the summary's millisecond. */
const repliesSinceSummary = ({ sessionManager }: AgentSession): AssistantMessage[] => {
  const entries = sessionManager.getBranch();
  return entries.slice(lastSummaryIndex(entries) + 1)
    .flatMap((entry) => (entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []));
};

/** The last reply with a token count: an image, or a reply stopped early, has none. */
const lastCountedReply = (session: AgentSession) => repliesSinceSummary(session)
  .filter((reply) => reply.stopReason !== 'error' && calculateContextTokens(reply.usage) > 0).at(-1);

/** Whether the model answered, with words or tool calls: a try that failed or was stopped is no answer. */
const answered = (reply: AssistantMessage): boolean => reply.stopReason !== 'error' && reply.stopReason !== 'aborted';

/** Whether the model has answered since the last summary. */
export const answeredSinceSummary = (session: AgentSession): boolean => repliesSinceSummary(session).some(answered);

/** This model's refusal of the chat as too long, if it has not answered since. Only a hint before a message: in Auto, another seller may take it. */
function refusedAsTooLong(session: AgentSession): AssistantMessage | undefined {
  const last = repliesSinceSummary(session).filter((reply) => reply.provider === session.model?.provider && reply.model === session.model.id
    && (isContextOverflow(reply) || answered(reply))).at(-1);
  return last && isContextOverflow(last) ? last : undefined;
}

/** Whether the request that just ended was refused as too long. */
export const justRefusedAsTooLong = (session: AgentSession): boolean => {
  const refused = refusedAsTooLong(session);
  return refused !== undefined && session.messages.at(-1) === refused;
};

const IMAGE_TOKENS = 1_200;

/** The images a person attached, if `model` gets them: pi's estimate counts only a tool's, with this many tokens each. */
const imageTokens = (model: Pick<Model<string>, 'input'>, message: Parameters<typeof estimateTokens>[0]) => (
  model.input.includes('image') && message.role === 'user' && Array.isArray(message.content) ? IMAGE_TOKENS * message.content.filter((block) => block.type === 'image').length : 0);
const messageTokens = (model: Pick<Model<string>, 'input'>, message: Parameters<typeof estimateTokens>[0]) => estimateTokens(message) + imageTokens(model, message);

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

/** The shortest reply worth a summary, for a model that writes longer ones. */
const USEFUL_REPLY_TOKENS = 4_000;

/** The shortest reply asked for, also when a summary turned out so long that this may not fit. */
const MIN_REPLY_TOKENS = 1_024;

/** How much more than estimated a seller may count. */
const COUNT_MARGIN = 1.05;

/** pi's own words around what a summary is written from. */
const SUMMARY_PROMPT_TOKENS = 500;

/** The longest answer from a tool that pi gives a summary to read: 2,000 characters. */
const SUMMARY_TOOL_TOKENS = 500;

/** The longest reply to ask for with a prompt of so many tokens, but at least `least`. */
const replyRoom = (model: Model<string>, prompt: number, least: number): number => (
  Math.min(model.maxTokens, Math.max(model.contextWindow - Math.ceil(prompt * COUNT_MARGIN), least)));

/** The system prompt and the tools, which every message carries. */
const fixedTokens = ({ agent: { state: { systemPrompt, tools } } }: AgentSession) => (
  Math.ceil((systemPrompt.length + JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))).length) / 4));

/**
 * The longest reply to ask for after a summary, by what is sent with it: many sellers count the reply too, and refuse what
 * doesn't fit their window. Only once the summary is written, as nothing tells how long it gets. pi sends no failed tries.
 */
export function replyLimit(session: AgentSession, question?: UserMessage): number {
  const model = session.model!;
  const sent = [...session.messages.filter((message) => message.role !== 'assistant' || answered(message)), ...(question ? [question] : [])];
  return replyRoom(model, sent.reduce((sum, message) => sum + messageTokens(model, message), fixedTokens(session)), MIN_REPLY_TOKENS);
}

/**
 * How much of the chat the next summary leaves as it is (pi's `keepRecentTokens`), so that `question` fits after it, or
 * without one, that the turn just refused fits. pi's own target keeps the whole message that crosses it: a very long one stays, and each new summary is paid for without making the chat fit.
 * With it, how long the summary may get (`maxTokens`): many sellers count that too.
 *
 * Undefined when no summary helps: it would replace less than it takes, the model can't read enough at once, or
 * what has to stay leaves no room for a useful reply.
 */
export function planSummary(session: AgentSession, question?: UserMessage): { keepRecentTokens: number; maxTokens: number } | undefined {
  const model = session.model!;
  const entries = session.sessionManager.getBranch();
  const summarizedAt = lastSummaryIndex(entries);
  const summary = entries[summarizedAt];
  // Where pi starts: at the first message the last summary kept.
  const keptFrom = summary?.type === 'compaction' ? entries.findIndex((entry) => entry.id === summary.firstKeptEntryId) : 0;
  const start = keptFrom < 0 ? summarizedAt + 1 : keptFrom;

  const questionTokens = question ? messageTokens(model, question) : 0;
  const lastSummaryTokens = summary?.type === 'compaction' ? Math.ceil(summary.summary.length / 4) : 0;
  const summaryTokens = lastSummaryTokens || SUMMARY_TOKENS;
  const around = fixedTokens(session) + summaryTokens + questionTokens;
  /** The tokens of the messages from each entry on: as a prompt sends them, as `findCutPoint` counts them (without the images people attached), and as a summary gets them. */
  const promptTokens = Array<number>(entries.length + 1).fill(0);
  const cutPointTokens = [...promptTokens];
  const summaryInputTokens = [...promptTokens];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const tokens = entry.type === 'message' ? estimateTokens(entry.message) : 0;
    cutPointTokens[index] = cutPointTokens[index + 1]! + tokens;
    summaryInputTokens[index] = summaryInputTokens[index + 1]! + (entry.type !== 'message' || isPartialReply(entry.message) ? 0 : entry.message.role === 'toolResult' ? Math.min(tokens, SUMMARY_TOOL_TOKENS) : tokens);
    promptTokens[index] = promptTokens[index + 1]! + tokens + (entry.type === 'message' ? imageTokens(model, entry.message) : 0);
  }

  /** The longest prompt that leaves room for a full reply, and the longest that leaves room for a useful one. */
  const withReply = model.contextWindow - model.maxTokens;
  const limit = Math.max(withReply, Math.floor((model.contextWindow - USEFUL_REPLY_TOKENS) / COUNT_MARGIN));
  /** The most a summary can be written from: it needs as much room as a useful reply. */
  const readable = model.contextWindow - Math.min(USEFUL_REPLY_TOKENS, model.maxTokens);
  let keep = session.settingsManager.getCompactionSettings().keepRecentTokens;
  const refused = refusedAsTooLong(session);
  if (refused) {
    const refusedAt = entries.findIndex((entry) => entry.type === 'message' && entry.message === refused);
    // The messages it refused. If they seemed to fit, the seller counts more tokens, or the reply too.
    const sent = refusedAt < 0 ? 0 : promptTokens[start]! - promptTokens[refusedAt]!;
    if (sent > 0 && around - questionTokens + sent <= model.contextWindow) keep = Math.min(keep, Math.floor(sent / 2));
  }
  /** What pi has to be told to keep, so that it keeps `tokens` with the images. */
  const asText = (tokens: number) => {
    let index = entries.length;
    while (index >= 0 && promptTokens[index]! < tokens) index--;
    return cutPointTokens[index] ?? tokens;
  };
  /** The cut that leaves `keep` tokens: the first entry it keeps, and the longest request for its summary. pi asks about the start of a split turn on its own, if anything comes before it. */
  const cutAt = (keep: number) => {
    const { firstKeptEntryIndex: first, turnStartIndex, isSplitTurn } = findCutPoint(entries, start, entries.length, asText(keep));
    const turn = isSplitTurn && summaryInputTokens[turnStartIndex]! < summaryInputTokens[start]! ? turnStartIndex : first;
    const toRead = SUMMARY_PROMPT_TOKENS + Math.max(lastSummaryTokens + summaryInputTokens[start]! - summaryInputTokens[turn]!, summaryInputTokens[turn]! - summaryInputTokens[first]!);
    return { keep, first, toRead };
  };
  // The refused turn goes on from its question, or from its last tool calls and what they answered: a summary is no replacement.
  let latest = entries.length;
  if (!question) {
    const role = () => { const entry = entries[latest]; return entry?.type === 'message' ? entry.message.role : undefined; };
    while (latest > start && !['user', 'toolResult'].includes(role()!)) latest--;
    while (latest > start && !['user', 'assistant'].includes(role()!)) latest--;
  }
  let cut = cutAt(keep);
  if (cut.first > latest) cut = cutAt(promptTokens[latest]!);
  while (around + promptTokens[cut.first]! > withReply) {
    // From the next question on, so a reply stays with its own; in the last turn, past the first message it keeps.
    const kept = entries.findIndex((entry, index) => index >= cut.first && entry.type === 'message');
    const next = entries.findIndex((entry, index) => index > kept && entry.type === 'message' && entry.message.role === 'user');
    const later = cutAt(promptTokens[next < 0 ? kept + 1 : next]!);
    if (later.first <= cut.first || later.first > latest || later.toRead > readable) break;
    cut = later;
  }
  if (cut.toRead > readable) {
    // Too much to read at once: the summary leaves more, if that fits with a useful reply. From an earlier question on, or else from any earlier message.
    const earlier = entries.flatMap((entry, index) => (index < cut.first && entry.type === 'message' ? [index] : [])).reverse();
    const questions = earlier.filter((index) => { const entry = entries[index]!; return entry.type === 'message' && entry.message.role === 'user'; });
    for (const index of [...questions, ...earlier]) {
      if (around + promptTokens[index]! > limit) continue;
      const sooner = cutAt(promptTokens[index]!);
      if (sooner.toRead > readable) continue;
      cut = sooner;
      break;
    }
  }
  if (around + promptTokens[cut.first]! > limit || cut.toRead > readable || promptTokens[start]! - promptTokens[cut.first]! <= SUMMARY_TOKENS) return undefined;
  return { keepRecentTokens: asText(cut.keep), maxTokens: replyRoom(model, cut.toRead, USEFUL_REPLY_TOKENS) };
}

export type SummaryOutcome = 'summarized' | 'failed' | 'nothing';

/**
 * Summarizes the chat so that `question` fits after it, or without it the turn that was just refused, if a summary can do
 * that. Leaves the session on `model`, with room for the reply. Throws once `signal` stops it.
 */
export async function summarizeChat(session: AgentSession, { model, question, signal, log }: {
  model: GatewayChatModel;
  question: (() => UserMessage) | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<SummaryOutcome> {
  const { sessionManager, settingsManager } = session;
  const { keepRecentTokens } = settingsManager.getCompactionSettings();
  let outcome: SummaryOutcome = 'failed';
  let nextModel = model;
  let unsaved: Error | undefined;
  const stop = () => {
    session.abortCompaction();
    // The question stays in the chat, as after any Stop. Saved right away: later it could hide a newer message.
    try {
      if (question) sessionManager.appendMessage(question());
    } catch (error) {
      // Thrown below, once the summary has ended: nothing would catch it here.
      unsaved = new Error(`Could not save the stopped message: ${asErrorMessage(error)}`);
      log(unsaved.message);
    }
  };
  const attempt = new AbortController();
  const replied = async (reply: AssistantMessage, streamEnded: () => Promise<boolean>) => {
    // After a Stop, it could hide a newer message, or bring a deleted chat's file back.
    if (signal.aborted) return;
    try {
      sessionManager.appendCustomEntry(SUMMARY_USAGE_ENTRY, reply.usage);
    } catch (error) {
      log(`Could not save the tokens of a summary: ${asErrorMessage(error)}`);
    }
    if (!answered(reply)) return;
    const whole = reply.stopReason === 'stop' && await streamEnded();
    if (whole && reply.content.some((block) => block.type === 'text' && block.text.trim())) return;
    // pi would put it in place of the chat, also as one half of a split summary. It waits for this before it reads it.
    log(`A summary was ${whole ? 'blank' : 'cut off'}.`);
    session.abortCompaction();
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const plan = planSummary(session, question?.());
    if (!plan) outcome = 'nothing';
    else {
      settingsManager.applyOverrides({ compaction: { keepRecentTokens: plan.keepRecentTokens } });
      // On the agent only: the session's own `setModel` would save it as the chat's model.
      const writer: GatewayChatModel = { ...endedBy(model, attempt.signal), maxTokens: plan.maxTokens, replied };
      session.agent.setModel(writer);
      await session.compact();
      outcome = 'summarized';
      // The summary's own limit is not the reply's.
      session.agent.setModel(model);
      nextModel = { ...model, maxTokens: replyLimit(session, question?.()) };
    }
  } catch (error) {
    if (!signal.aborted) log(`Could not summarize the chat${question ? ', sending all of it' : ''}: ${asErrorMessage(error)}`);
  } finally {
    attempt.abort();
    session.agent.setModel(nextModel);
    settingsManager.applyOverrides({ compaction: { keepRecentTokens } });
    signal.removeEventListener('abort', stop);
  }
  if (unsaved) throw unsaved;
  if (signal.aborted) throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
  return outcome;
}
