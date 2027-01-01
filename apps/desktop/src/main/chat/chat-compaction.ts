/**
 * When a chat is summarized, and how much of it a summary leaves as it is, read
 * from the chat's own entries. pi writes the summary; the run decides when to
 * ask for one (`streaming-run.ts`, with `summarizeChat`).
 */

import { isContextOverflow, type AssistantMessage, type Model, type UserMessage } from '@mariozechner/pi-ai';
import { calculateContextTokens, estimateTokens, findCutPoint, shouldCompact, type AgentSession, type SessionEntry } from '@mariozechner/pi-coding-agent';
import { asErrorMessage } from '../utils.js';
import type { GatewayChatModel } from './gateway-model.js';
import { endedBy } from './gateway-provider.js';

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
  /** The tokens of the messages from each entry on: as a prompt sends them (without failed or stopped replies), as `findCutPoint` counts them (without the images people attached), and as a summary gets them. */
  const promptTokens = Array<number>(entries.length + 1).fill(0);
  const cutPointTokens = [...promptTokens];
  const summaryInputTokens = [...promptTokens];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const tokens = entry.type === 'message' ? estimateTokens(entry.message) : 0;
    cutPointTokens[index] = cutPointTokens[index + 1]! + tokens;
    summaryInputTokens[index] = summaryInputTokens[index + 1]! + (entry.type === 'message' && entry.message.role === 'toolResult' ? Math.min(tokens, SUMMARY_TOOL_TOKENS) : tokens);
    const sent = entry.type === 'message' && (entry.message.role !== 'assistant' || answered(entry.message));
    promptTokens[index] = promptTokens[index + 1]! + (sent ? tokens + imageTokens(model, entry.message) : 0);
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
  /** What pi has to be told to keep, so that it keeps `tokens` of a prompt, or everything if there are fewer. */
  const asCutPoint = (tokens: number) => {
    let index = entries.length;
    while (index > 0 && promptTokens[index]! < tokens) index--;
    return cutPointTokens[index]!;
  };
  /** The cut that leaves `keep` tokens: the first entry it keeps, and the longest request for its summary. pi asks about the start of a split turn on its own, if anything comes before it. */
  const cutAt = (keep: number) => {
    const { firstKeptEntryIndex: first, turnStartIndex, isSplitTurn } = findCutPoint(entries, start, entries.length, asCutPoint(keep));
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
  if (cut.toRead > readable || around + promptTokens[cut.first]! > limit) {
    // Too much to read at once, or to leave with a useful reply: the last cut that is neither. From a question on, or else within a turn, as its start is then read on its own.
    const others = entries.flatMap((entry, index) => (index > start && index <= latest && entry.type === 'message' && entry.message.role !== 'toolResult' ? [{ index, role: entry.message.role }] : [])).reverse();
    for (const { index } of [...others.filter(({ role }) => role === 'user'), ...others]) {
      if (around + promptTokens[index]! > limit) continue;
      const other = cutAt(promptTokens[index]!);
      if (other.toRead > readable) continue;
      cut = other;
      break;
    }
  }
  if (around + promptTokens[cut.first]! > limit || cut.toRead > readable || promptTokens[start]! - promptTokens[cut.first]! <= SUMMARY_TOKENS) return undefined;
  return { keepRecentTokens: asCutPoint(cut.keep), maxTokens: replyRoom(model, cut.toRead, USEFUL_REPLY_TOKENS) };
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
