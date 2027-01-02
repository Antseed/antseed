import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';

// What a Responses or Messages client is shown when a Chat Completions seller leaks the tag that ended its reasoning.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const CHAT = 'openai-chat-completions' satisfies ServiceApiProtocol;
const MESSAGES = 'anthropic-messages' satisfies ServiceApiProtocol;
const RESPONSES = 'openai-responses' satisfies ServiceApiProtocol;
const CLIENTS = [RESPONSES, MESSAGES];

const chunk = (delta: Json, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
const thoughts = chunk({ role: 'assistant', reasoning_content: 'I should rerun them.' });
const run = { id: 'call_1', type: 'function', function: { name: 'run', arguments: '{}' } };
const call = chunk({ tool_calls: [{ index: 0, ...run }] });
const stop = chunk({}, 'stop');

/** The events a client gets for each frame, and at last for `end`: the seller's last bytes. */
function streamByFrame(to: ServiceApiProtocol, frames: string[], end = 'data: [DONE]\n\n'): Json[][] {
  const adapter = createStreamingAdapter({ from: CHAT, to, fallbackModel: 'm' })!;
  return [...frames, end].map((frame, index) => {
    const parts = adapter.adaptChunk({ requestId: 'r', data: encoder.encode(frame), done: index === frames.length });
    return parseSseBuffer(parts.map((part) => decoder.decode(part.data)).join('')).events
      .filter((event) => event.data !== '[DONE]').map((event) => JSON.parse(event.data) as Json);
  });
}

const stream = (to: ServiceApiProtocol, frames: string[], end?: string): Json[] => streamByFrame(to, frames, end).flat();

const shown = (out: Json[]): string =>
  out.map((event) => (event.type === 'response.output_text.delta' ? event.delta : event.delta?.text) ?? '').join('');

/** The kinds of output a streamed answer opened, in order. */
const opened = (out: Json[]): string[] =>
  out.flatMap((event) => event.content_block?.type ?? (event.type === 'response.output_item.added' ? event.item.type : []));

/** The text and the number of tool calls of a whole answer. */
function buffered(to: ServiceApiProtocol, message: Json): [string, number] {
  const body = encoder.encode(JSON.stringify({ id: 'chatcmpl-1', model: 'm', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }] }));
  const response = { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body };
  const answer = JSON.parse(decoder.decode(transformResponse(response, { from: CHAT, to, fallbackModel: 'm' })!.body));
  const items: Json[] = answer.content ?? answer.output;
  return [
    answer.output_text ?? items.map((item) => item.text ?? '').join(''),
    items.filter((item) => item.type === 'tool_use' || item.type === 'function_call').length,
  ];
}

/** Checks the text both clients are shown for `content`, whole and streamed, wherever the deltas cut it. */
function expectShown(content: string, said: string, reasoning: Json = { reasoning_content: 'Hm.' }): void {
  for (const to of CLIENTS) {
    expect(buffered(to, { content, ...reasoning })[0]).toBe(said);
    const before = Object.keys(reasoning).length > 0 ? [chunk(reasoning)] : [];
    const cuts = [[...content], ...Array.from(content, (_char, cut) => [content.slice(0, cut), content.slice(cut)])];
    for (const deltas of cuts) {
      expect(shown(stream(to, [...before, ...deltas.map((delta) => chunk({ content: delta })), stop]))).toBe(said);
    }
  }
}

describe.each(['</think>', '</mm:think>'])('a closing think tag a chat seller leaks at the start of its answer: %s', (tag) => {
  it.each(['Now let me rerun the tests.', '\n\nDone.', '\r\nDone.', '**Done.**', '- Done.', '{"ok":true}', '完了。'])(
    'is removed after reasoning when the answer or a line break follows it: %j', (rest) => {
      expectShown(tag + rest, rest);
    });

  it('is removed after encrypted reasoning too', () => {
    expectShown(`${tag}Done.`, 'Done.', { reasoning_content: 'opaque', reasoning_encrypted: true });
  });

  it.each([{}, { reasoning_content: ' \n' }, { reasoning: '  ' }])('stays without reasoning, and blank reasoning is none: %j', (reasoning) => {
    expectShown(`${tag}Done.`, `${tag}Done.`, reasoning);
  });

  it.each([' closes a block.', '\tcloses one.', '\u00A0ferme le bloc.', '\u202Fferme le bloc.', ': the end.', ', then text.', ') ends it.', '。', '— the tag.', '</example>'])(
    'stays when the text goes on with it: %j', (rest) => {
      expectShown(tag + rest, tag + rest);
    });

  it.each(['', '\n', ' \n\n'])('stays when it is the whole answer, unless a line break comes right after it: %j', (rest) => {
    expectShown(tag + rest, rest.startsWith('\n') ? rest : tag + rest);
  });

  it('is gone when a tool call follows it, and stays without reasoning', () => {
    for (const to of CLIENTS) {
      for (const [reasoning, said] of [[{ reasoning_content: 'Hm.' }, ''], [{}, tag]] as const) {
        expect(buffered(to, { ...reasoning, content: tag, tool_calls: [run] })).toEqual([said, 1]);
        const out = stream(to, [chunk({ role: 'assistant', ...reasoning }), chunk({ content: tag }), call, chunk({}, 'tool_calls')]);
        expect([shown(out), opened(out).length]).toEqual([said, said === '' ? 1 : 2]);
      }
    }
  });

  it('stays when the only tool calls are entries that are no calls', () => {
    for (const to of CLIENTS) {
      expect(buffered(to, { reasoning_content: 'Hm.', content: tag, tool_calls: [null] })).toEqual([tag, 0]);
      expect(shown(stream(to, [thoughts, chunk({ content: tag }), chunk({ tool_calls: [null] }), stop]))).toBe(tag);
    }
  });

  it('is gone before a refusal, and stays before a blank one, also with a tool call and more text behind it', () => {
    for (const to of CLIENTS) {
      for (const [refusal, said] of [['I cannot.', 'I cannot.'], [' ', `${tag} `]] as const) {
        expect(buffered(to, { reasoning_content: 'Hm.', content: tag, refusal })[0]).toBe(said);
        expect(shown(stream(to, [thoughts, chunk({ content: tag }), chunk({ refusal }), stop]))).toBe(said);
      }
      const frames = [thoughts, chunk({ content: tag }), chunk({ refusal: ' ' }), call, chunk({ content: 'closes a block.' }), chunk({}, 'tool_calls')];
      expect(shown(stream(to, frames))).toBe(`${tag} closes a block.`);
    }
  });

  it('is held only until the next character: everything after it comes as it was sent', () => {
    for (const to of CLIENTS) {
      for (const rest of [[' ', ' ', ' ', 'x'], ['\n', ' ', ' ', 'x'], ['{"o', ' ', 'k":1}']]) {
        const frames = [tag, ...rest].map((content) => chunk({ content }));
        const texts = streamByFrame(to, [thoughts, ...frames]).slice(1, -1).map(shown);
        expect(texts).toEqual(['', rest[0] === ' ' ? `${tag} ` : rest[0], ...rest.slice(1)]);
      }
    }
  });

  it('is not lost when the stream fails while it is held, nor is a part of it', () => {
    for (const to of CLIENTS) {
      for (const text of [tag, '<', tag.slice(0, -1)]) {
        for (const end of ['', 'data: {"error":{"message":"overloaded"}}\n\n']) {
          const out = stream(to, [thoughts, chunk({ content: text })], end);
          expect([shown(out), out.at(-1)!.type]).toEqual([text, to === RESPONSES ? 'response.failed' : 'error']);
        }
      }
    }
  });
});

describe('text that only looks like a leaked think tag', () => {
  it.each(['<', '</thi', '</thinking>Hi', 'Use </think> to close.', '<think>a</think>b', '\n</think>Done.'])('stays: %j', (text) => {
    expectShown(text, text);
  });

  it.each(['<', '</thi', '</mm:th'])('comes before the tool call that follows it, and none of it cuts into the call: %j', (text) => {
    const args = ['{"a"', ':1}'].map((part, index) =>
      chunk({ tool_calls: [{ index: 0, ...(index === 0 ? run : {}), function: { ...(index === 0 ? { name: 'run' } : {}), arguments: part } }] }));
    for (const to of CLIENTS) {
      const out = stream(to, [thoughts, chunk({ content: text }), ...args, chunk({}, 'tool_calls')]);
      expect([shown(out), opened(out)]).toEqual([text, to === RESPONSES ? ['message', 'function_call'] : ['text', 'tool_use']]);
    }
    // A stream that fails inside the call leaves the call's block open, so it never looks finished.
    const cut = stream(MESSAGES, [thoughts, chunk({ content: text }), args[0]!], '');
    expect(cut.slice(-3).map((event) => event.type)).toEqual(['content_block_start', 'content_block_delta', 'error']);
  });
});
