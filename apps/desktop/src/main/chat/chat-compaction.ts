/**
 * When a chat is summarized, and how much of it a summary leaves as it is, read
 * from the chat's own entries. pi writes the summary; the run decides when to
 * ask for one (`streaming-run.ts`, with `summarizeChat`).
 */

import { isContextOverflow, type Api, type AssistantMessage, type ImageContent, type Model, type TextContent, type UserMessage } from '@mariozechner/pi-ai';
import { calculateContextTokens, convertToLlm, estimateTokens, findCutPoint, serializeConversation, shouldCompact, type AgentSession, type CompactionEntry, type ExtensionAPI, type SessionEntry } from '@mariozechner/pi-coding-agent';
import { asErrorMessage } from '../utils.js';
import type { GatewayChatModel } from './gateway-model.js';
import { endedBy } from './gateway-provider.js';
import { findLastSummary } from './last-summary.js';
import { isToolArgumentsObject } from './message-projection.js';

/** A message as pi keeps it in a chat. */
type ChatMessage = Parameters<typeof estimateTokens>[0];

/** Whether the model answered, with words or tool calls: a try that failed or was stopped is no answer. */
const answered = (reply: AssistantMessage): boolean => reply.stopReason !== 'error' && reply.stopReason !== 'aborted';

/** Whether pi sends this message to the model: it leaves out tries that failed or were stopped. */
const isSent = (message: ChatMessage): boolean => message.role !== 'assistant' || answered(message);

/** The last of these replies since the last summary: older ones count the chat as it was then. By their place in the chat: a reply can start in the summary's millisecond. */
function lastReply({ sessionManager }: AgentSession, wanted: (reply: AssistantMessage) => boolean): AssistantMessage | undefined {
  const entries = sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.type === 'compaction') return undefined;
    if (entry.type === 'message' && entry.message.role === 'assistant' && wanted(entry.message)) return entry.message;
  }
  return undefined;
}

/** Whether the chat's current model wrote this reply. */
const isOwn = ({ model }: AgentSession, reply: AssistantMessage): boolean => reply.provider === model?.provider && reply.model === model?.id;

/** This model's last answer with a token count. Another model, or the same over another API, may have been sent more, as images, or count otherwise. */
const lastCountedReply = (session: AgentSession) => lastReply(session, (reply) => isOwn(session, reply) && reply.api === session.model?.api
  && answered(reply) && calculateContextTokens(reply.usage) > 0);

/** Whether the model has answered since the last summary. */
export const answeredSinceSummary = (session: AgentSession): boolean => lastReply(session, answered) !== undefined;

/** This model's refusal of the chat as too long, if it has not answered since. Only a hint before a message: in Auto, another seller may take it. */
function refusedAsTooLong(session: AgentSession): AssistantMessage | undefined {
  const last = lastReply(session, (reply) => isOwn(session, reply) && (isContextOverflow(reply) || answered(reply)));
  return last && isContextOverflow(last) ? last : undefined;
}

/** Whether the request that just ended was refused as too long. */
export const justRefusedAsTooLong = (session: AgentSession): boolean => {
  const refused = refusedAsTooLong(session);
  return refused !== undefined && session.messages.at(-1) === refused;
};

const IMAGE_TOKENS = 1_200;

/** The images a person attached, if `model` gets them: pi's estimate counts only a tool's, with this many tokens each. */
const imageTokens = (model: Pick<Model<string>, 'input'>, message: ChatMessage) => (
  model.input.includes('image') && message.role === 'user' && Array.isArray(message.content) ? IMAGE_TOKENS * message.content.filter((block) => block.type === 'image').length : 0);

/** The characters of `text` in a request's JSON: a line break or a quote takes two. */
const jsonLength = (text: string) => JSON.stringify(text).length;

/** The tokens of `text` in a request's JSON, as a part of a longer text: without quotes around it. */
const textTokens = (text: string) => Math.ceil((jsonLength(text) - 2) / 4);

/** The JSON around each message, each tool call and each text of a reply in Responses, in characters: the most any of the three APIs takes, without the ids. */
const MESSAGE_JSON_LENGTH = 78;
const CALL_JSON_LENGTH = 50;
const RESPONSES_TEXT_JSON_LENGTH = 60;

/** What a message takes in a request on top of pi's estimate, which counts only its plain text. */
function uncountedTokens(model: Pick<Model<string>, 'input' | 'id' | 'api'>, message: ChatMessage): number {
  let json = MESSAGE_JSON_LENGTH;
  // Responses saves a call's two ids as one, and its result repeats only the first.
  if (message.role === 'toolResult') json += jsonLength(message.toolCallId.split('|')[0]!);
  // Only the model that wrote a reply gets its signed or encrypted thoughts back.
  const own = message.role === 'assistant' && message.model === model.id && message.api === model.api;
  const add = (text: string) => { json += jsonLength(text) - text.length; };
  const content: string | Array<TextContent | ImageContent | AssistantMessage['content'][number]> = 'summary' in message ? message.summary : 'content' in message ? message.content : [];
  for (const block of typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content) {
    if (block.type === 'text') {
      add(block.text);
      if (message.role === 'assistant' && model.api === 'openai-responses') json += RESPONSES_TEXT_JSON_LENGTH + ('textSignature' in block ? block.textSignature?.length ?? 0 : 0);
    }
    if (block.type === 'thinking') {
      add(block.thinking);
      if (own) json += block.thinkingSignature?.length ?? 0;
    }
    if (block.type === 'toolCall') {
      add(JSON.stringify(block.arguments));
      json += CALL_JSON_LENGTH + jsonLength(block.id);
    }
  }
  return Math.ceil(json / 4) + imageTokens(model, message);
}

const messageTokens = (model: Pick<Model<string>, 'input' | 'id' | 'api'>, message: ChatMessage): number => estimateTokens(message) + uncountedTokens(model, message);

/** The system prompt and the tools, which every message carries. */
const fixedTokens = ({ agent: { state: { systemPrompt, tools } } }: AgentSession) => (
  Math.ceil(JSON.stringify({ systemPrompt, tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) }).length / 4));

/** What is sent next, with `question` if there is one: as `lastCountedReply` counted it, with the system prompt and the tools, and an estimate of what came after it, or without one of everything. */
function promptTokens(session: AgentSession, question?: UserMessage): number {
  const { messages } = session;
  const model = session.model!;
  const counted = lastCountedReply(session);
  const since = [...messages.slice(counted ? messages.indexOf(counted) + 1 : 0).filter(isSent), ...(question ? [question] : [])];
  return since.reduce((sum, message) => sum + messageTokens(model, message), counted ? calculateContextTokens(counted.usage) : fixedTokens(session));
}

/** Whether the chat is summarized before `question` is sent. It is pi's own check, except for what it counts (`promptTokens`). */
export function needsSummary(session: AgentSession, settings: Parameters<typeof shouldCompact>[2], question: UserMessage): boolean {
  if (!session.model || !settings.enabled) return false;
  return refusedAsTooLong(session) !== undefined || shouldCompact(promptTokens(session, question), session.model.contextWindow, settings);
}

/** What a chat's first summary is expected to take. */
const SUMMARY_TOKENS = 1_000;

/** The shortest reply worth a summary, for a model that writes longer ones. */
const USEFUL_REPLY_TOKENS = 4_000;

/** The shortest reply asked for, also when a summary turned out so long that this may not fit. */
const MIN_REPLY_TOKENS = 1_024;

/** How much more than estimated a seller may count. */
const COUNT_MARGIN = 1.05;

/** What pi puts around a summary: its headings, and the tags of its lists of files. */
const SUMMARY_WRAPPING_TOKENS = 100;

/** pi's own words around what a summary is written from. */
const SUMMARY_PROMPT_TOKENS = 500;

/** A message as pi can summarize it: it throws on a tool call whose arguments are no object. A copy, so the chat keeps what the model sent. */
export const withArguments = <T extends ChatMessage>(message: T): T => (message.role !== 'assistant' ? message : {
  ...message,
  content: message.content.map((block) => (block.type === 'toolCall' && !isToolArgumentsObject(block.arguments) ? { ...block, arguments: {} } : block)),
});

/** Prepares each summary pi writes, unless `signal` has stopped it. */
export const compactionExtension = (signal: () => AbortSignal) => (pi: ExtensionAPI): void => {
  pi.on('session_before_compact', ({ preparation }) => {
    // A Stop before pi's summary can be aborted, which is a moment after it starts.
    if (signal().aborted) return { cancel: true };
    const history = preparation.messagesToSummarize.map(withArguments);
    const turnStart = preparation.turnPrefixMessages.map(withArguments);
    // With nothing new before a split turn, pi writes 'No prior history', also over the last summary. Summarized as history, the turn's start updates that one.
    Object.assign(preparation, history.length === 0
      ? { isSplitTurn: false, messagesToSummarize: turnStart, turnPrefixMessages: [] }
      : { messagesToSummarize: history, turnPrefixMessages: turnStart });
    return undefined;
  });
};

/** The longest reply to ask for with a prompt of so many tokens, but at least `least`. */
const replyRoom = (model: Model<string>, prompt: number, least: number): number => (
  Math.min(model.maxTokens, Math.max(model.contextWindow - Math.ceil(prompt * COUNT_MARGIN), least)));

/** The longest reply to ask for with what is sent next: many sellers count the reply too, and refuse what doesn't fit their window. */
export const replyLimit = (session: AgentSession, question?: UserMessage): number => replyRoom(session.model!, promptTokens(session, question), MIN_REPLY_TOKENS);

/** The tokens of the messages from each entry on: as a prompt sends them (without failed or stopped replies), as `findCutPoint` counts them (`estimateTokens`), and in the text that pi gives a summary to read. That text only from `start` on, as no summary reads what comes before. */
function tokensFrom(model: Model<Api>, entries: SessionEntry[], start: number): Array<{ prompt: number; cutPoint: number; read: number }> {
  const from = Array<{ prompt: number; cutPoint: number; read: number }>(entries.length + 1).fill({ prompt: 0, cutPoint: 0, read: 0 });
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const next = from[index + 1]!;
    if (entry.type !== 'message') {
      from[index] = next;
      continue;
    }
    const { message } = entry;
    const estimate = estimateTokens(message);
    from[index] = {
      prompt: next.prompt + (isSent(message) ? estimate + uncountedTokens(model, message) : 0),
      cutPoint: next.cutPoint + estimate,
      read: index < start ? next.read : next.read + textTokens(`${serializeConversation(convertToLlm([withArguments(message)]))}\n\n`),
    };
  }
  return from;
}

/** pi lists the files read or changed before the cut after the summary, with the last summary's: the tokens of their names, up to each entry. */
function fileTokensBefore(entries: SessionEntry[], start: number, summary: CompactionEntry | undefined): number[] {
  const details = summary?.details as { readFiles?: string[]; modifiedFiles?: string[] } | undefined;
  const files = new Set([...(details?.readFiles ?? []), ...(details?.modifiedFiles ?? [])]);
  let fileLength = [...files].reduce((sum, file) => sum + jsonLength(file), 0);
  const fileTokens = Array<number>(entries.length + 1).fill(0);
  for (let index = start; index <= entries.length; index++) {
    fileTokens[index] = Math.ceil(fileLength / 4);
    const entry = entries[index];
    if (entry?.type !== 'message' || entry.message.role !== 'assistant') continue;
    for (const block of entry.message.content) {
      const file = block.type === 'toolCall' && ['read', 'write', 'edit'].includes(block.name) && isToolArgumentsObject(block.arguments) ? block.arguments['path'] : undefined;
      if (typeof file !== 'string' || files.has(file)) continue;
      files.add(file);
      fileLength += jsonLength(file);
    }
  }
  return fileTokens;
}

/** One place to end a summary, and what it leaves room for. */
type Cut = {
  /** What pi has to be told to cut there. */
  cutPoint: number;
  /** The first entry it keeps. */
  first: number;
  /** The longest request for the summary: pi asks about the start of a split turn on its own, if anything comes before it. */
  toRead: number;
  /** What is sent with the summary's words. */
  besides: number;
  /** How long each request's summary may get. */
  maxTokens: number;
  /** Whether the model can read it all, and write as much as a summary takes. */
  works: boolean;
};

/**
 * How much of the chat the next summary leaves as it is (pi's `keepRecentTokens`), so that `question` fits after it, or
 * without one, that the turn just refused fits. pi's own target keeps the whole message that crosses it: a very long one stays, and each new summary is paid for without making the chat fit.
 * With it, how long each request's summary may get (`maxTokens`), so that it can be written and then sent with a useful
 * reply, and the most its words may take (`longest`), which still leaves the shortest one: not every seller keeps to a limit.
 *
 * Undefined when no summary helps: it would replace less than it takes, the model can't read enough at once, or
 * what has to stay leaves no room for a summary and a useful reply.
 */
export function planSummary(session: AgentSession, question?: UserMessage): { keepRecentTokens: number; maxTokens: number; longest: number } | undefined {
  const model = session.model!;
  const entries = session.sessionManager.getBranch();
  const { summary, index: summarizedAt, keptFrom } = findLastSummary(entries);
  // Where pi starts: at the first message the last summary kept.
  const start = keptFrom < 0 ? summarizedAt + 1 : keptFrom;

  const questionTokens = question ? messageTokens(model, question) : 0;
  const always = fixedTokens(session) + questionTokens;
  const lastSummaryTokens = summary ? textTokens(summary.summary) : 0;
  const summaryTokens = lastSummaryTokens || SUMMARY_TOKENS;
  const around = always + summaryTokens;
  const from = tokensFrom(model, entries, start);
  const fileTokens = fileTokensBefore(entries, start, summary);

  /** The longest prompt that leaves room for a full reply, and the longest that leaves room for one of `least` when the seller counts more. */
  const withReply = model.contextWindow - model.maxTokens;
  const longestPrompt = (least: number) => Math.floor((model.contextWindow - Math.min(least, model.maxTokens)) / COUNT_MARGIN);
  const limit = longestPrompt(USEFUL_REPLY_TOKENS);
  /** The most a summary can be written from: as the app counts it, that leaves room for a useful reply. */
  const readable = model.contextWindow - Math.min(USEFUL_REPLY_TOKENS, model.maxTokens);
  let keep = session.settingsManager.getCompactionSettings().keepRecentTokens;
  const refused = refusedAsTooLong(session);
  if (refused) {
    const refusedAt = entries.findIndex((entry) => entry.type === 'message' && entry.message === refused);
    // The messages it refused. If they seemed to fit, the seller counts more tokens, or the reply too.
    const sent = refusedAt < 0 ? 0 : from[start]!.prompt - from[refusedAt]!.prompt;
    if (sent > 0 && around - questionTokens + sent <= model.contextWindow) keep = Math.min(keep, Math.floor(sent / 2));
  }
  /** What pi has to be told to keep, so that it keeps `tokens` of a prompt, or everything if there are fewer. */
  const asCutPoint = (tokens: number) => {
    // `from` never grows along the chat: the last entry with that much from it on.
    let index = 0;
    for (let end = entries.length; index < end;) {
      const middle = Math.ceil((index + end) / 2);
      if (from[middle]!.prompt < tokens) end = middle - 1;
      else index = middle;
    }
    return from[index]!.cutPoint;
  };
  /** The cut that leaves `keep` tokens. */
  const cutAt = (keep: number): Cut => {
    const cutPoint = asCutPoint(keep);
    const { firstKeptEntryIndex: first, turnStartIndex, isSplitTurn } = findCutPoint(entries, start, entries.length, cutPoint);
    const inTwo = isSplitTurn && from[turnStartIndex]!.read < from[start]!.read;
    const turn = inTwo ? turnStartIndex : first;
    const toRead = SUMMARY_PROMPT_TOKENS + Math.max(lastSummaryTokens + from[start]!.read - from[turn]!.read, from[turn]!.read - from[first]!.read);
    const requests = inTwo ? 2 : 1;
    const besides = always + from[first]!.prompt + SUMMARY_WRAPPING_TOKENS + fileTokens[first]!;
    // No more than is left when the seller counts more, also if that is less than a useful reply: it may refuse a longer one.
    const maxTokens = Math.min(replyRoom(model, toRead, 0), Math.floor((limit - besides) / requests));
    const needed = Math.min(Math.max(lastSummaryTokens - fileTokens[start]!, SUMMARY_TOKENS / requests), model.maxTokens);
    return { cutPoint, first, toRead, besides, maxTokens, works: toRead <= readable && maxTokens >= needed };
  };
  /** The first message from this entry on, or of this role, or -1. */
  const messageFrom = (index: number, role?: 'user'): number => {
    for (let at = index; at < entries.length; at++) {
      const entry = entries[at]!;
      if (entry.type === 'message' && (!role || entry.message.role === role)) return at;
    }
    return -1;
  };
  // The refused turn goes on from its question, or from its last tool calls and what they answered: a summary is no replacement.
  let latest = entries.length;
  if (!question) {
    const role = () => { const entry = entries[latest]; return entry?.type === 'message' ? entry.message.role : undefined; };
    while (latest > start && !['user', 'toolResult'].includes(role()!)) latest--;
    while (latest > start && !['user', 'assistant'].includes(role()!)) latest--;
  }
  let cut = cutAt(keep);
  if (cut.first > latest) cut = cutAt(from[latest]!.prompt);
  while (around + from[cut.first]!.prompt > withReply) {
    // From the next question on, so a reply stays with its own; in the last turn, past the first message it keeps.
    const kept = messageFrom(cut.first);
    const next = messageFrom(kept + 1, 'user');
    const later = cutAt(from[next < 0 ? kept + 1 : next]!.prompt);
    if (later.first <= cut.first || later.first > latest || later.toRead > readable) break;
    cut = later;
  }
  if (!cut.works) {
    // Too much to read at once, or to leave with a summary and a useful reply: the last cut that is neither. From a question on, or else within a turn, as its start is then read on its own.
    const questions: number[] = [];
    const others: number[] = [];
    for (let index = latest; index > start; index--) {
      const entry = entries[index];
      if (entry?.type === 'message' && around + from[index]!.prompt <= limit) (entry.message.role === 'user' ? questions : others).push(index);
    }
    for (const index of [...questions, ...others]) {
      const other = cutAt(from[index]!.prompt);
      if (!other.works) continue;
      cut = other;
      break;
    }
  }
  if (!cut.works || from[start]!.prompt - from[cut.first]!.prompt <= SUMMARY_TOKENS) return undefined;
  return { keepRecentTokens: cut.cutPoint, maxTokens: cut.maxTokens, longest: longestPrompt(MIN_REPLY_TOKENS) - cut.besides };
}

/** `shortened`: no summary helps, but what is sent fits with a shorter reply than was asked for. */
export type SummaryOutcome = 'summarized' | 'shortened' | 'failed' | 'nothing';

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
  const asked = session.model!.maxTokens;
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
  let written = 0;
  const check = (longest: number) => async (reply: AssistantMessage, streamEnded: () => Promise<boolean>) => {
    if (!answered(reply)) return;
    const whole = reply.stopReason === 'stop' && await streamEnded();
    const text = reply.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    written += textTokens(text);
    if (whole && text.trim() && written <= longest) return;
    // pi would put it in place of the chat, also as one half of a split summary. It waits for this before it reads it.
    log(`A summary was ${!whole ? 'cut off' : text.trim() ? 'too long' : 'blank'}.`);
    session.abortCompaction();
  };
  signal.addEventListener('abort', stop, { once: true });
  // The app may have begun to quit before this.
  if (signal.aborted) stop();
  try {
    const next = question?.();
    // For a full reply, also if the last one was shorter.
    session.agent.setModel(model);
    const plan = planSummary(session, next);
    if (!plan) {
      // Without the least that `replyLimit` asks for, also when it doesn't fit.
      const maxTokens = replyRoom(session.model!, promptTokens(session, next), 0);
      outcome = maxTokens >= MIN_REPLY_TOKENS && maxTokens < asked ? 'shortened' : 'nothing';
      if (outcome === 'shortened') nextModel = { ...model, maxTokens };
    } else {
      settingsManager.applyOverrides({ compaction: { keepRecentTokens: plan.keepRecentTokens } });
      // On the agent only: the session's own `setModel` would save it as the chat's model.
      const writer: GatewayChatModel = { ...endedBy(model, attempt.signal), maxTokens: plan.maxTokens, replied: check(plan.longest) };
      session.agent.setModel(writer);
      await session.compact();
      outcome = 'summarized';
      // The summary's own limit is not the reply's.
      session.agent.setModel(model);
      nextModel = { ...model, maxTokens: replyLimit(session, next) };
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
