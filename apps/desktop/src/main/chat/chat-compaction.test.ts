import test from 'node:test';
import assert from 'node:assert/strict';
import type { UserMessage } from '@mariozechner/pi-ai';
import type { AgentSession } from '@mariozechner/pi-coding-agent';

import { needsSummary, planSummary, replyLimit, summarizeChat, withArguments } from './chat-compaction.js';
import type { GatewayChatModel } from './gateway-model.js';

/** In a request, each message takes 20 tokens more than its text, and the empty system prompt and list of tools take 8. In what a summary is written from, a question takes 3 more. */
const user = (tokens: number): UserMessage => ({ role: 'user', content: 'a'.repeat(tokens * 4), timestamp: 1 });
const reply = (stopReason: string, tokens: number) => ({ role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(tokens * 4) }], stopReason });
/** A chat right after a summary, on a window of 64,000 tokens with replies of up to 16,000. */
const session = (...messages: unknown[]) => ({
  model: { contextWindow: 64_000, maxTokens: 16_000, input: ['text'] }, messages, agent: { state: { systemPrompt: '', tools: [] } },
  sessionManager: { getBranch: () => [] },
}) as unknown as AgentSession;

test('after a summary, the reply is as long as what is sent leaves room for', () => {
  const summary = { role: 'compactionSummary', summary: 'a'.repeat(20_000) };
  // A full reply only if it also fits when the seller counts 5% more.
  assert.equal(replyLimit(session(summary, user(40_666))), 16_000);
  assert.equal(replyLimit(session(summary, user(40_667))), 64_000 - Math.ceil(45_715 * 1.05));
  assert.equal(replyLimit(session(summary, user(42_952))), 64_000 - 48_000 * 1.05);
  assert.equal(replyLimit(session(summary, user(3_000)), user(47_000)), 64_000 - Math.ceil(55_068 * 1.05));
  // A failed or stopped try is not sent, an answer is.
  for (const failed of ['error', 'aborted']) assert.equal(replyLimit(session(summary, user(40_666), reply(failed, 5_000))), 16_000, failed);
  assert.equal(replyLimit(session(summary, user(42_952), reply('toolUse', 5_000))), 64_000 - Math.ceil(53_020 * 1.05));
  // Never none, also when nothing is left.
  for (const tokens of [55_000, 90_000]) assert.equal(replyLimit(session(summary, user(tokens))), 1_024);
});

test('a refused turn with nothing to summarize asks for the shortest reply if exactly that fits, and for none if it does not', async () => {
  const refused = async (tokens: number, asked: number) => {
    const turn = session(user(tokens));
    const model = { ...turn.model!, maxTokens: 16_384 } as GatewayChatModel;
    const agent = Object.assign(turn.agent, { setModel: (next: typeof model) => Object.assign(turn, { model: next }) });
    agent.setModel({ ...model, maxTokens: asked });
    Object.assign(turn, { settingsManager: { getCompactionSettings: () => ({ keepRecentTokens: 8_000 }), applyOverrides: () => {} } });
    Object.assign(turn.sessionManager, { getBranch: () => [{ type: 'message', id: '0', message: turn.messages[0] }] });
    return [await summarizeChat(turn, { model, question: undefined, signal: new AbortController().signal, log: assert.fail }), turn.model!.maxTokens];
  };
  // 59,977 tokens in all, which leave 1,024 when the seller counts 5% more.
  assert.deepEqual(await refused(59_949, 16_384), ['shortened', 1_024]);
  assert.deepEqual(await refused(59_950, 16_384), ['nothing', 16_384]);
  // Not again with the limit that was refused.
  assert.deepEqual(await refused(59_949, 1_024), ['nothing', 16_384]);
});

/** A chat of these messages, on a window of 32,000 tokens with replies of up to 16,000, that keeps 8,000. */
const chat = (messages: unknown[], lastSummary?: number) => {
  const entries = messages.map((message, n) => ({ type: 'message', id: `${n}`, message }));
  if (lastSummary) entries.unshift({ type: 'compaction', id: 'c', summary: 'a'.repeat(lastSummary * 4), firstKeptEntryId: '0' } as never);
  return {
    model: { contextWindow: 32_000, maxTokens: 16_000, input: ['text'] }, messages, agent: { state: { systemPrompt: '', tools: [] } },
    sessionManager: { getBranch: () => entries }, settingsManager: { getCompactionSettings: () => ({ keepRecentTokens: 8_000 }) },
  } as unknown as AgentSession;
};

/** The same chat with other messages. */
const chatWith = (session: AgentSession, messages: unknown[]) => Object.assign(chat(messages), { model: session.model }) as AgentSession;

test('no summary is planned that the model could not read in one request', () => {
  const next = user(10);
  // The newest message stays. What comes before it, pi's 500 tokens around it and a summary of 4,000 have to fit. When the seller counts 5% more, less is left to write it.
  assert.deepEqual(planSummary(chat([user(27_497), user(9_000)]), next), { keepRecentTokens: 9_000, maxTokens: 32_000 - 28_000 * 1.05, longest: 29_400 - 9_058 });
  assert.equal(planSummary(chat([user(27_498), user(9_000)]), next), undefined);
  // With more room, the summary may be longer.
  assert.equal(planSummary(chat([user(19_497), user(9_000)]), next)?.maxTokens, 32_000 - 20_000 * 1.05);
  // The last summary is read too, and the next one has to get as long: 27,619 tokens leave 3,000 for it.
  assert.equal(planSummary(chat([user(24_116), user(9_000)], 3_000), next)?.maxTokens, 3_000);
  assert.equal(planSummary(chat([user(24_117), user(9_000)], 3_000), next), undefined);
  // On a large window, 5% is more than a summary takes: 120,952 tokens leave 1,000 to write it.
  const large = (tokens: number) => { const session = chat([user(tokens), user(9_000)]); session.model!.contextWindow = 128_000; return planSummary(session, next)?.maxTokens; };
  assert.equal(large(120_449), 1_000);
  assert.equal(large(120_450), undefined);
  // Leaving only the last question would free room for a full reply, but could not be read: the reply before it stays, not its whole turn.
  assert.equal(planSummary(chat([user(14_000), user(1_000), reply('toolUse', 5_000), reply('stop', 15_500), user(10)]), next)?.keepRecentTokens, 15_510);
  // pi gives it only the first 2,000 characters of what a tool answered.
  const tools = [user(100), reply('toolUse', 10), { role: 'toolResult', toolCallId: '', content: [{ type: 'text', text: 'a'.repeat(160_000) }] }, reply('stop', 10)];
  assert.equal(planSummary(chat([...tools, user(9_000)]), next)?.maxTokens, 16_000);
});

test('a summary leaves more of the chat when the model could not read all the usual', () => {
  const reads = (session: AgentSession, question?: UserMessage) => planSummary(session, question)?.keepRecentTokens;
  // Usually only the last question stays, which leaves 36,000 tokens to read.
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), user(9_000)]), user(10)), 21_000);
  // No more than needed, but as much as that.
  assert.equal(reads(chat([user(20_000), user(4_000), user(5_000), user(9_000)]), user(10)), 14_000);
  assert.equal(reads(chat([user(15_000), user(13_000), user(3_000), user(9_000)]), user(10)), 25_000);
  // From a question on, although less would do.
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), reply('stop', 100), user(9_000)]), user(10)), 21_100);
  // No earlier question fits after the summary, but an earlier reply does.
  assert.equal(reads(chat([user(10_000), user(24_000), reply('stop', 5_000), user(9_000)]), user(10)), 14_000);
  // What was left has to fit too, with a useful reply.
  assert.equal(reads(chat([user(12_000), user(12_000), user(18_000), user(9_000)]), user(10)), undefined);
  // A refused turn keeps what its last tools answered.
  const tools = [user(100), reply('toolUse', 10), { role: 'toolResult', toolCallId: '', content: [{ type: 'text', text: 'a'.repeat(36_000) }] }];
  assert.equal(reads(chat([user(12_000), user(12_000), user(12_000), ...tools])), 12_000 + 9_110);
});

test('the two halves of a split summary are two requests, so each has to fit on its own', () => {
  // The turn is split at its reply, which stays: 20,000 tokens before it, and 18,000 of its question.
  assert.equal(planSummary(chat([user(20_000), user(18_000), reply('stop', 9_000)]), user(1_500))?.maxTokens, Math.floor((26_566 - 10_548) / 2));
  assert.equal(planSummary(chat([user(23_997), user(18_000), reply('stop', 9_000)]), user(10))?.maxTokens, 32_000 - 24_500 * 1.05);
  assert.equal(planSummary(chat([user(2_000), user(27_498), reply('stop', 9_000)]), user(10)), undefined);
  // With nothing before its question there is one, with the last summary.
  assert.ok(planSummary(chat([user(24_116), reply('stop', 9_000)], 3_000), user(10)));
  assert.equal(planSummary(chat([user(24_117), reply('stop', 9_000)], 3_000), user(10)), undefined);
});

test('a summary goes on to the next question while what it leaves has no room for a full reply', () => {
  // pi would keep the last two questions, 19,500 tokens of the 16,000 next to a full reply.
  assert.equal(planSummary(chat([user(9_000), user(12_000), user(7_500)]), user(10))?.keepRecentTokens, 7_500);
});

test('a turn is split when whole turns leave too much, or too much to read', () => {
  const before = (tokens: number) => [user(tokens), user(11_000), reply('stop', 5_000), user(2_000)];
  // From the second question on, 18,100 tokens stay and do not fit. From the third, 28,000 have to be read. So the reply between them stays.
  const split = (around: number) => ({ keepRecentTokens: 7_100, maxTokens: Math.floor((26_566 - 15_128 - around) / 2), longest: 29_400 - 15_128 - around });
  assert.deepEqual(planSummary(chat([...before(12_000), reply('stop', 100)]), user(8_000)), split(3 * 20));
  // Also when the chat ends with what a tool answered, from which pi can't cut.
  const answer = { role: 'toolResult', toolCallId: '', content: [{ type: 'text', text: 'a'.repeat(200) }] };
  assert.deepEqual(planSummary(chat([...before(12_000), reply('toolUse', 50), answer]), user(8_000)), split(4 * 20 + 1));
  // A whole turn stays when it fits, or the last one when the rest can be read.
  assert.equal(planSummary(chat([...before(12_000), reply('stop', 100)]), user(7_000))?.keepRecentTokens, 18_100);
  assert.equal(planSummary(chat([...before(11_400), reply('stop', 100)]), user(8_000))?.keepRecentTokens, 2_100);
  // A refused turn keeps its last question: no cut after it is tried.
  assert.equal(planSummary(chat([user(10_000), user(26_700), reply('error', 0)])), undefined);
});

test('a failed or stopped reply takes no room in the next prompt, but a summary reads it', () => {
  for (const failed of ['error', 'aborted']) {
    // The last question stays. pi also counts the reply after it, so it is told to keep both.
    const plan = (question: number) => ({ keepRecentTokens: 36_000, maxTokens: 32_000 - Math.ceil(20_503 * 1.05), longest: 29_400 - 9_028 - question });
    assert.deepEqual(planSummary(chat([user(20_000), user(9_000), reply(failed, 27_000)]), user(10)), plan(30), failed);
    assert.deepEqual(planSummary(chat([user(20_000), user(9_000), reply(failed, 27_000)])), plan(0), failed);
    // Leaving only the last question is too much to read: the answer between the failed ones stays too.
    assert.equal(planSummary(chat([user(3_000), reply(failed, 12_000), reply('stop', 5_000), reply(failed, 12_000), user(9_000)]), user(10))?.keepRecentTokens, 26_000, failed);
    // All that is sent is less than a summary usually leaves.
    assert.equal(planSummary(chat([user(3_000), reply(failed, 10_000), user(2_000)]), user(10)), undefined, failed);
  }
});

test('a summary may only get as long as what is sent with it leaves room for', () => {
  const planned = (messages: unknown[], lastSummary?: number) => planSummary(chat(messages, lastSummary), user(10));
  // 26,666 tokens leave room for a useful reply when the seller counts 5% more, and 29,500 for the shortest one. pi puts up to 100 around a summary.
  assert.deepEqual(planned([user(10_000), user(24_000)]), { keepRecentTokens: 24_000, maxTokens: 26_566 - 24_058, longest: 29_400 - 24_058 });
  // At least 1,000 tokens, or as long as the last one, which it updates.
  assert.equal(planned([user(10_000), user(25_508)])?.maxTokens, 1_000);
  assert.equal(planned([user(10_000), user(25_509)]), undefined);
  assert.equal(planned([user(10_000), user(25_508)], 10)?.maxTokens, 1_000);
  assert.equal(planned([user(10_000), user(24_508)], 2_000)?.maxTokens, 2_000);
  assert.equal(planned([user(10_000), user(24_509)], 2_000), undefined);
  // The two halves of a split one share the room, and one of them updates the last one.
  assert.equal(planned([user(10_000), user(10_000), reply('stop', 25_508)])?.maxTokens, 500);
  assert.equal(planned([user(10_000), user(10_000), reply('stop', 25_509)]), undefined);
  assert.equal(planned([user(10_000), user(10_000), reply('stop', 22_508)], 2_000)?.maxTokens, 2_000);
  assert.equal(planned([user(10_000), user(10_000), reply('stop', 22_509)], 2_000), undefined);
});

test('a summary has to be able to get as long as the last one, or as the model can write', () => {
  // The model reads 27,500 tokens, which leaves 3,125 for what it writes when the seller counts 5% more.
  const planned = (lastSummary: number, maxTokens = 16_000) => {
    const session = chat([user(26_997 - lastSummary), user(9_000)], lastSummary);
    session.model!.maxTokens = maxTokens;
    return planSummary(session, user(10))?.maxTokens;
  };
  assert.equal(planned(3_125), 3_125);
  assert.equal(planned(3_126), undefined);
  assert.equal(planned(2_000, 1_024), 1_024);
});

test('the 5% that a seller may count more also applies to a model that writes short replies', () => {
  const session = chat([user(10_000), user(24_000)]);
  session.model!.maxTokens = 2_000;
  // 28,571 tokens leave room for its 2,000, and 29,500 for the shortest reply.
  assert.deepEqual(planSummary(session, user(10)), { keepRecentTokens: 24_000, maxTokens: 2_000, longest: 29_400 - 24_058 });
  session.model!.maxTokens = 1_024;
  assert.equal(planSummary(chatWith(session, [user(10_000), user(28_342)]), user(10))?.maxTokens, 1_000);
  assert.equal(planSummary(chatWith(session, [user(10_000), user(28_343)]), user(10)), undefined);
});

test('the names of files that pi lists after a summary take room too', () => {
  const calls = (name: string, ...paths: unknown[]) => ({ role: 'assistant', stopReason: 'toolUse', content: paths.map((path) => ({ type: 'toolCall', id: '', name, arguments: { path } })) });
  const file = (letter: string) => letter.repeat(398);
  const room = (messages: unknown[], details?: object) => {
    const session = chat([user(10_000), ...messages, user(20_000)], details ? 1_500 : undefined);
    Object.assign(session.sessionManager.getBranch()[0]!, details ? { details } : {});
    return planSummary(session, user(10))?.maxTokens;
  };
  const all = 26_566 - 20_058;
  assert.equal(room([]), all);
  // 100 tokens each, and each file once, whatever was done with it.
  for (const name of ['read', 'write', 'edit']) assert.equal(room([calls(name, file('a'), file('b')), calls('read', file('a'))]), all - 200, name);
  // Other tools' paths and calls without one are not listed.
  assert.equal(room([calls('ls', file('a')), calls('read', undefined, 7)]), all);
  for (const args of [null, 'text', 7, []]) assert.equal(room([{ ...calls('read'), content: [{ type: 'toolCall', id: '', name: 'read', arguments: args }] }]), all, String(args));
  // The last summary's files stay listed, and are not part of what the next one has to write.
  const listed = { readFiles: [file('a')], modifiedFiles: [file('b'), file('c')] };
  assert.equal(room([calls('read', file('a'), file('d'))], listed), all - 400);
  const tight = (kept: number) => { const session = chat([user(3_000), user(kept)], 1_500); Object.assign(session.sessionManager.getBranch()[0]!, { details: listed }); return planSummary(session, user(10))?.maxTokens; };
  assert.equal(tight(26_566 - 58 - 300 - 1_200), 1_200);
  assert.equal(tight(26_566 - 58 - 300 - 1_199), undefined);
  // Those after the cut are not listed yet.
  assert.equal(planSummary(chat([user(10_000), user(12_000), calls('read', file('a'))]), user(10))?.maxTokens, 26_566 - 38 - 12_158);
});

test('a message counts as long as it is in the JSON of a request', () => {
  const left = (message: object) => 64_000 - replyLimit(session(user(45_000), message));
  const plain = left(user(4_000));
  const lines = '\n'.repeat(16_000);
  // Each line break takes two characters, in a question, a reply, its thoughts, what a tool answered and a summary.
  const text = [{ type: 'text', text: lines }];
  for (const message of [
    { role: 'user', content: lines }, { role: 'user', content: text }, { role: 'toolResult', toolCallId: '', content: text }, { role: 'assistant', stopReason: 'stop', content: text },
    { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: lines }] }, { role: 'compactionSummary', summary: lines },
  ]) assert.ok(Math.abs(left(message) - plain - 4_000 * 1.05) < 2, JSON.stringify(message).slice(0, 60));
  // A tool call's arguments are JSON in JSON: a line break takes three there. With its frame, 13 tokens, and the name.
  const call = left({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: '', name: 'write', arguments: { text: lines } }] });
  assert.ok(Math.abs(call - plain - 8_018 * 1.05) < 5, String(call - plain));
});

test('the ids and signatures that go back to a seller count too', () => {
  const left = (message: object, model: object = {}) => {
    const chat = session(user(50_000), message);
    Object.assign(chat.model!, { id: 'm', api: 'openai-responses', ...model });
    return 64_000 - replyLimit(chat);
  };
  const more = (from: object, to: object, model?: object) => Math.round((left(to, model) - left(from, model)) / 1.05);
  const replied = (block: object, rest: object = {}) => ({ role: 'assistant', stopReason: 'toolUse', model: 'm', api: 'openai-responses', content: [block], ...rest });
  const id = (length: number) => 'a'.repeat(length);
  // A call goes out with both of its ids, its result with the first.
  const call = (callId: string) => replied({ type: 'toolCall', id: callId, name: 'read', arguments: {} });
  const result = (callId: string) => ({ role: 'toolResult', toolCallId: callId, content: [] });
  assert.equal(more(call(''), call(`${id(200)}|${id(199)}`)), 100);
  assert.equal(more(result(''), result(`${id(200)}|${id(199)}`)), 50);
  // In Responses, a text has an id and a longer frame.
  const text = (textSignature?: string) => replied({ type: 'text', text: 'a', textSignature });
  assert.equal(more(text(), text(id(400))), 100);
  assert.equal(more(text(), text(id(400)), { api: 'openai-completions' }), 0);
  assert.equal(Math.round((left(text()) - left(text(), { api: 'openai-completions' })) / 1.05), 15);
  // Thoughts go back only to the model that had them.
  const thought = (thinkingSignature: string | undefined, rest?: object) => replied({ type: 'thinking', thinking: 'a', thinkingSignature }, rest);
  assert.equal(more(thought(undefined), thought(id(400))), 100);
  for (const other of [{ model: 'n' }, { api: 'anthropic-messages' }]) assert.equal(more(thought(undefined, other), thought(id(400), other)), 0);
});

test('what a summary is written from counts as long as it is in the JSON of its request', () => {
  const quotes = (count: number) => ({ role: 'user', content: '"'.repeat(count), timestamp: 1 });
  const room = (messages: unknown[], lastSummary?: string) => {
    const session = chat([...messages, user(9_000)], lastSummary ? 1 : undefined);
    if (lastSummary) Object.assign(session.sessionManager.getBranch()[0]!, { summary: lastSummary });
    return planSummary(session, user(10))?.maxTokens;
  };
  // 20,000 tokens, which leaves as much as plain words of twice the length.
  assert.equal(room([quotes(40_000)]), room([user(20_000)]));
  assert.notEqual(room([quotes(40_000)]), room([user(10_000)]));
  // The last summary is read too, and is as long after the next one.
  const plain = room([user(18_000)], 'a'.repeat(12_000));
  assert.ok(plain);
  assert.equal(room([user(18_000)], '"'.repeat(6_000)), plain);
  assert.equal(room([user(22_000)], '"'.repeat(18_000)), undefined);
});

test('pi gets an object as the arguments of each tool call, and the chat keeps what the model sent', () => {
  for (const args of [null, undefined, 'text', 7, ['a']]) {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'toolCall', id: 'c', name: 'read', arguments: args }] };
    const before = structuredClone(message);
    assert.deepEqual(withArguments(message as never), { role: 'assistant', content: [message.content[0], { type: 'toolCall', id: 'c', name: 'read', arguments: {} }] });
    assert.deepEqual(message, before);
  }
  const fine = { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'read', arguments: { path: 'a' } }] };
  assert.deepEqual(withArguments(fine as never), fine);
});

test('a failed or stopped reply does not count when the app decides whether to summarize, an answer does', () => {
  const settings = { enabled: true, reserveTokens: 16_000, keepRecentTokens: 8_000 };
  const counted = (stopReason: string, tokens: number, totalTokens: number) => ({ ...reply(stopReason, tokens), usage: { totalTokens } });
  const needed = (...last: unknown[]) => needsSummary(chat([user(8_000), counted('stop', 1_000, 10_000), ...last]), settings, user(10));
  for (const failed of ['error', 'aborted']) {
    // Neither for its words nor for its own count, also when nothing else was counted.
    assert.equal(needed(user(10), counted(failed, 7_000, 0)), false, failed);
    assert.equal(needed(user(10), counted(failed, 10, 17_000)), false, failed);
    assert.equal(needsSummary(chat([user(8_000), counted(failed, 9_000, 17_000)]), settings, user(10)), false, failed);
    // What comes after it still counts.
    assert.equal(needed(user(10), counted(failed, 10, 0), user(6_000)), true, failed);
  }
  for (const answer of ['stop', 'length', 'toolUse']) {
    assert.equal(needed(user(10), counted(answer, 7_000, 0)), true, answer);
    assert.equal(needed(user(10), counted(answer, 10, 17_000)), true, answer);
  }
});

test('only the count of the model in use tells how long the chat is', () => {
  const settings = { enabled: true, reserveTokens: 16_000, keepRecentTokens: 8_000 };
  const model = { provider: 'p', id: 'm', api: 'openai-completions' };
  const counted = (totalTokens: number, other: object = {}) => ({ ...reply('stop', 10), provider: 'p', model: 'm', api: 'openai-completions', usage: { totalTokens }, ...other });
  const needed = (...messages: unknown[]) => {
    const session = chat(messages);
    Object.assign(session.model!, model);
    return needsSummary(session, settings, user(10));
  };
  assert.equal(needed(user(8_000), counted(17_000)), true);
  for (const other of [{ provider: 'q' }, { model: 'n' }, { api: 'openai-responses' }]) {
    // The messages take 8,088 tokens, so they fit, or 16,088, so they don't, whatever the other one counted.
    assert.equal(needed(user(8_000), counted(17_000, other)), false, JSON.stringify(other));
    assert.equal(needed(user(16_000), counted(100, other)), true, JSON.stringify(other));
    // Back on the first model, its own count is used again, with what came after it.
    assert.equal(needed(user(8_000), counted(15_000), user(10), counted(100, other)), false, JSON.stringify(other));
    assert.equal(needed(user(8_000), counted(15_000), user(1_000), counted(100, other)), true, JSON.stringify(other));
  }
});

test('without a token count, the system prompt and the tools count when the app decides whether to summarize', () => {
  const settings = { enabled: true, reserveTokens: 16_000, keepRecentTokens: 8_000 };
  const needed = (state: object, ...messages: unknown[]) => {
    const session = chat(messages);
    Object.assign(session.agent.state, state);
    return needsSummary(session, settings, user(10));
  };
  const counted = { ...reply('stop', 10), usage: { totalTokens: 15_900 } };
  // The messages take 15,050 tokens of the 16,000 that leave room for a reply.
  assert.equal(needed({}, user(15_000)), false);
  for (const state of [{ systemPrompt: 'a'.repeat(4_000) }, { tools: [{ name: 'read', description: 'a'.repeat(4_000), parameters: {} }] }]) {
    assert.equal(needed(state, user(15_000)), true);
    assert.equal(needed(state, user(14_000)), false);
    // A reply's own count has them already.
    assert.equal(needed(state, user(15_000), counted), false);
  }
});
