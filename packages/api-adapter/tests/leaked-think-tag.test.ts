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

const chunk = (delta: Json, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

const events = (text: string): Json[] => parseSseBuffer(text).events.filter((event) => event.data !== '[DONE]').map((event) => JSON.parse(event.data) as Json);

function stream(to: ServiceApiProtocol, frames: string[]): Json[] {
  const adapter = createStreamingAdapter({ from: CHAT, to, fallbackModel: 'm' })!;
  const feed = (text: string, done = false): Json[] =>
    events(adapter.adaptChunk({ requestId: 'r', data: encoder.encode(text), done }).map((part) => decoder.decode(part.data)).join(''));
  return [...frames.flatMap((frame) => feed(frame)), ...feed('data: [DONE]\n\n', true)];
}

function buffered(to: ServiceApiProtocol, message: Json): string {
  const response = {
    requestId: 'r',
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: encoder.encode(JSON.stringify({ id: 'chatcmpl-1', model: 'm', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] })),
  };
  return decoder.decode(transformResponse(response, { from: CHAT, to, fallbackModel: 'm' })!.body);
}

const streamedText = (out: Json[]): string =>
  out.map((event) => (event.type === 'response.output_text.delta' ? event.delta : event.delta?.text) ?? '').join('');

describe('a closing think tag a chat seller leaks at the start of its answer', () => {
  const thoughts = chunk({ role: 'assistant', reasoning_content: 'I should rerun them.' });
  const run = { id: 'call_1', type: 'function', function: { name: 'run', arguments: '{}' } };
  const itemTypes = (response: Json): string[] => response.output.map((item: Json) => item.type);

  for (const tag of ['</mm:think>', '</think>']) {
    it(`is removed when the seller sent reasoning and text follows it, the same buffered and streamed, however the deltas cut it: ${tag}`, () => {
      const answer = 'Now let me rerun the tests.';
      const text = tag + answer;
      const call = { tool_calls: [{ index: 0, ...run }] };
      for (const reasoned of [true, false]) {
        // Without reasoning nothing says that the tag was leaked: it is the model's own text.
        const said = reasoned ? answer : text;
        for (const called of [true, false]) {
          const types = called ? ['message', 'function_call'] : ['message'];
          const message = { role: 'assistant', content: text, ...(reasoned ? { reasoning_content: 'Hm.' } : {}), ...(called ? { tool_calls: [run] } : {}) };
          const whole = JSON.parse(buffered(RESPONSES, message));
          expect([whole.output_text, itemTypes(whole)]).toEqual([said, types]);
          expect(JSON.parse(buffered(MESSAGES, message)).content[0]).toEqual({ type: 'text', text: said });

          for (let cut = 0; cut <= text.length; cut++) {
            const [first, last] = [{ content: text.slice(0, cut) }, { content: text.slice(cut) }];
            // The call comes in a delta of its own, or in the one with the last of the text.
            for (const deltas of called ? [[first, last, call], [first, { ...last, ...call }]] : [[first, last]]) {
              const frames = [...(reasoned ? [thoughts] : []), ...deltas.map((delta) => chunk(delta)), chunk({}, called ? 'tool_calls' : 'stop')];
              const out = stream(RESPONSES, frames);
              expect([streamedText(out), itemTypes(out.at(-1)!.response)]).toEqual([said, types]);
              expect(streamedText(stream(MESSAGES, frames))).toBe(said);
            }
          }
        }
      }
    });

    it(`alone beside a tool call leaves no message after reasoning, and stays without it: ${tag}`, () => {
      const call = chunk({ tool_calls: [{ index: 0, ...run }] });
      for (const frames of [[chunk({ content: tag }), call], [chunk({ content: tag }), chunk({ content: '\n' }), call], [call, chunk({ content: tag })]]) {
        expect(itemTypes(stream(RESPONSES, [thoughts, ...frames, chunk({}, 'tool_calls')]).at(-1)!.response)).toEqual(['function_call']);
        expect(streamedText(stream(MESSAGES, [...frames, chunk({}, 'tool_calls')])).trimEnd()).toBe(tag);
      }
      const message = { role: 'assistant', content: tag, tool_calls: [run] };
      expect(itemTypes(JSON.parse(buffered(RESPONSES, { ...message, reasoning_content: 'Hm.' })))).toEqual(['function_call']);
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(tag);
    });

    it(`is judged by the text after a tool call too, wherever the call cuts the answer: ${tag}`, () => {
      const call = chunk({ tool_calls: [{ index: 0, ...run }] });
      for (const [rest, reasoned, said] of [
        [' closes a block.', false, `${tag} closes a block.`], ['Done.', false, `${tag}Done.`],
        [' closes a block.', true, `${tag} closes a block.`], ['Done.', true, 'Done.'],
      ] as const) {
        const text = tag + rest;
        const message = { role: 'assistant', content: text, tool_calls: [run], ...(reasoned ? { reasoning_content: 'Hm.' } : {}) };
        expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(said);
        for (let cut = 0; cut <= text.length; cut++) {
          const frames = [...(reasoned ? [thoughts] : []), chunk({ content: text.slice(0, cut) }), call, chunk({ content: text.slice(cut) }), chunk({}, 'tool_calls')];
          expect(stream(RESPONSES, frames).at(-1)!.response.output_text).toBe(said);
          expect(streamedText(stream(MESSAGES, frames))).toBe(said);
        }
      }
    });

    it(`stays in a refusal, and goes before one: ${tag}`, () => {
      for (const [content, refusal, said] of [['', `${tag}: I cannot.`, `${tag}: I cannot.`], [tag, 'I cannot.', 'I cannot.'], ['<', 'I cannot.', '<I cannot.']] as const) {
        const message = { role: 'assistant', reasoning_content: 'Hm.', content, refusal };
        expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(said);
        expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text: said }]);
        for (const frames of [[chunk({ content, refusal })], [chunk({ content }), ...[...refusal].map((part) => chunk({ refusal: part }))]]) {
          expect(streamedText(stream(RESPONSES, [thoughts, ...frames, chunk({}, 'stop')]))).toBe(said);
          expect(streamedText(stream(MESSAGES, [thoughts, ...frames, chunk({}, 'stop')]))).toBe(said);
        }
      }
    });
  }

  it.each(['</think>', '</mm:think>', '</think>\n', '</think> \n\n'])('is the answer when nothing follows it, whatever the seller reasoned: %j', (text) => {
    for (const reasoned of [true, false]) {
      for (const deltas of [[text], [...text]]) {
        const frames = [...(reasoned ? [thoughts] : []), ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
        expect(stream(RESPONSES, frames).at(-1)).toMatchObject({ type: 'response.completed', response: { output_text: text } });
        expect(streamedText(stream(MESSAGES, frames))).toBe(text);
      }
      const message = { role: 'assistant', content: text, ...(reasoned ? { reasoning_content: 'Hm.' } : {}) };
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(text);
      expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text }]);
    }
  });

  it.each([
    '</think> closes a reasoning block.', '</mm:think>\tcloses one too.', '</think>: closes the reasoning block.', '</mm:think>: closes the reasoning block.',
    '</think>, like </mm:think>, closes one.', '</think>) ends it.', '</think>。', '</think>— the closing tag.',
  ])(
    'stays when a sentence goes on after it, even after reasoning: %j', (text) => {
      for (const deltas of [[text], [...text]]) {
        const frames = [thoughts, ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
        expect(streamedText(stream(RESPONSES, frames))).toBe(text);
        expect(streamedText(stream(MESSAGES, frames))).toBe(text);
      }
      const message = { role: 'assistant', content: text, reasoning_content: 'Hm.' };
      expect(JSON.parse(buffered(RESPONSES, message)).output_text).toBe(text);
      expect(JSON.parse(buffered(MESSAGES, message)).content).toEqual([{ type: 'text', text }]);
    });

  it.each([
    ['a line break', { reasoning_content: 'Hm.' }, '</think>\n\nDone.', '\n\nDone.'],
    ['a space and a line break', { reasoning: 'Hm.' }, '</think> \nDone.', ' \nDone.'],
    ['Markdown', { reasoning_content: 'Hm.' }, '</think>**Done.**', '**Done.**'],
    ['a list', { reasoning_content: 'Hm.' }, '</think>- Done.', '- Done.'],
    ['text, after encrypted reasoning', { reasoning_content: 'opaque', reasoning_encrypted: true }, '</think>Done.', 'Done.'],
  ])('is removed before %s', (_case, reasoning, text, said) => {
    for (const deltas of [[text], [...text]]) {
      const frames = [chunk({ role: 'assistant', ...reasoning }), ...deltas.map((content) => chunk({ content })), chunk({}, 'stop')];
      expect(streamedText(stream(RESPONSES, frames))).toBe(said);
    }
    expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', content: text, ...reasoning })).output_text).toBe(said);
  });

  it.each(['<', '</thi', '</thinking>Hi', 'Use </think> to close.', '<think>a</think>b', '```\n</think>\n```'])(
    'any other text stays: %j', (text) => {
      expect(streamedText(stream(RESPONSES, [thoughts, ...[...text].map((content) => chunk({ content })), chunk({}, 'stop')]))).toBe(text);
      expect(JSON.parse(buffered(RESPONSES, { role: 'assistant', reasoning_content: 'Hm.', content: text })).output_text).toBe(text);
    });

  it.each(['<', '</thi', '</think> closes.'])('text held as a possible tag after reasoning is kept whole, behind the tool call that came before the rest: %j', (text) => {
    const [held, rest] = [text.slice(0, 8), text.slice(8)];
    const out = stream(RESPONSES, [thoughts, chunk({ content: held }), chunk({ tool_calls: [{ index: 0, ...run }] }), chunk({ content: rest }), chunk({}, 'tool_calls')]);
    expect(itemTypes(out.at(-1)!.response)).toEqual(['function_call', 'message']);
    expect([streamedText(out), out.at(-1)!.response.output_text]).toEqual([text, text]);
  });

  it('keeps the tool call incomplete at the limit when a leaked closing tag after it is removed', () => {
    const call = chunk({ tool_calls: [{ index: 0, ...run }] });
    for (const frames of [
      [call, chunk({ content: '</think>' })],
      [chunk({ content: '</think>' }), call, chunk({ content: '\n' })],
    ]) {
      const out = stream(RESPONSES, [thoughts, ...frames, chunk({}, 'length')]);
      expect(out.at(-1)!.response).toMatchObject({
        status: 'incomplete',
        output: [expect.objectContaining({ type: 'function_call', name: 'run', status: 'incomplete' })],
      });
    }
  });
});
