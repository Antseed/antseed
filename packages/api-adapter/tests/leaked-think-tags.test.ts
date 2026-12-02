import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { parseSseBuffer } from '../src/utils.js';
import { createLeadingThinkMarkupFilter, MAX_HELD_BLOCK_CHARS } from '../src/think-markup.js';
import { sseEvents, translateChatBody, translateChatStream } from './chat-stream-support.js';

// Some chat sellers leak the model's think markup into `content`: a lone closing tag (`</mm:think>`, as one
// MiniMax-M3 seller sends it, alone or before the answer's text) or a whole `<think>…</think>` block.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Json = Record<string, any>;

const frame = (delta: Record<string, unknown>, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-t', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

const TOOL_CALL = frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] });

/** The chat frames of an answer whose content arrives as these deltas. */
const contentFrames = (deltas: string[], toolCallFirst = false, finish = toolCallFirst ? 'tool_calls' : 'stop'): string[] => [
  frame({ role: 'assistant' }),
  ...(toolCallFirst ? [TOOL_CALL] : []),
  ...deltas.map((content) => frame({ content })),
  frame({}, finish),
];

/** The chat frames of an answer whose content starts with these deltas, then calls a tool with `args`. */
const contentThenToolFrames = (deltas: string[], args = '{"cmd":"ls"}', finish = 'tool_calls'): string[] => [
  frame({ role: 'assistant' }),
  ...deltas.map((content) => frame({ content })),
  frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: args } }] }),
  frame({}, finish),
];


/** What a Responses client sees: the streamed text, the streamed reasoning, and the final output's item types. */
function responsesStream(frames: string[]): { text: string; reasoning: string; items: string[]; final: Json } {
  const events = translateChatStream('openai-responses', frames);
  const final = events.find((e) => e.event === 'response.completed' || e.event === 'response.incomplete')!.data.response as Json;
  return {
    text: events.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta).join(''),
    reasoning: events.filter((e) => e.event === 'response.reasoning_text.delta').map((e) => e.data.delta).join(''),
    items: (final.output as Json[]).map((item) => item.type),
    final,
  };
}

/** The text a Messages client sees, and the block types it was given. */
function messagesStream(frames: string[]): { text: string; thinking: string; blocks: string[] } {
  const events = translateChatStream('anthropic-messages', frames);
  return {
    text: events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join(''),
    thinking: events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'thinking_delta').map((e) => e.data.delta.thinking).join(''),
    blocks: events.filter((e) => e.event === 'content_block_start').map((e) => e.data.content_block.type),
  };
}

/** Every way to cut `text` into two deltas, and one character per delta. */
function everySplit(text: string): string[][] {
  const splits: string[][] = [];
  for (let at = 1; at < text.length; at++) splits.push([text.slice(0, at), text.slice(at)]);
  splits.push([...text]);
  return splits;
}

const chatBody = (content: string, reasoning?: string, withToolCall = false): Json => ({
  id: 'chatcmpl-t',
  object: 'chat.completion',
  model: 'example-model',
  choices: [{
    index: 0,
    message: {
      role: 'assistant',
      content,
      ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(withToolCall ? { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{"cmd":"ls"}' } }] } : {}),
    },
    finish_reason: withToolCall ? 'tool_calls' : 'stop',
  }],
  usage: { prompt_tokens: 5, completion_tokens: 5 },
});


const buffered = (to: ServiceApiProtocol, body: Json): Json => JSON.parse(decoder.decode(translateChatBody(to, body))) as Json;

// Each shape the leak takes, and what the client should get from it.
const SHAPES: Array<{ name: string; content: string; text: string; reasoning: string }> = [
  { name: 'a lone closing tag', content: '</mm:think>', text: '', reasoning: '' },
  { name: 'a closing tag before the text', content: '</mm:think>Now let me rerun the tests.', text: 'Now let me rerun the tests.', reasoning: '' },
  { name: 'a closing tag, a blank line, then the text', content: '</mm:think>\n\nDone.', text: 'Done.', reasoning: '' },
  { name: 'a lone plain closing tag', content: '</think>', text: '', reasoning: '' },
  { name: 'a whole mm:think block', content: '<mm:think>Check the tests first.</mm:think>Running them.', text: 'Running them.', reasoning: 'Check the tests first.' },
  { name: 'a whole think block after a newline', content: '\n<think>Plan it.\nThen do it.</think>\n\nHere is the plan.', text: 'Here is the plan.', reasoning: 'Plan it.\nThen do it.' },
];

describe('think markup leaked at the start of a chat answer', () => {
  describe.each(SHAPES)('$name', ({ content, text, reasoning }) => {
    it('is stripped from a streamed Responses answer however the deltas cut it, and its reasoning streams as reasoning', () => {
      for (const deltas of [[content], ...everySplit(content)]) {
        const seen = responsesStream(contentFrames(deltas));
        expect({ deltas, text: seen.text, reasoning: seen.reasoning }).toEqual({ deltas, text, reasoning });
        expect(seen.final.output_text).toBe(text);
        expect(seen.items).toEqual([...(reasoning ? ['reasoning'] : []), ...(text ? ['message'] : [])]);
      }
    });

    it('is stripped from a streamed Messages answer however the deltas cut it, and its reasoning is a thinking block', () => {
      for (const deltas of [[content], ...everySplit(content)]) {
        const seen = messagesStream(contentFrames(deltas));
        expect({ deltas, text: seen.text, thinking: seen.thinking }).toEqual({ deltas, text, thinking: reasoning });
        expect(seen.blocks).toEqual([...(reasoning ? ['thinking'] : []), ...(text ? ['text'] : [])]);
      }
    });

    it('is stripped from a buffered Responses and Messages answer, streamed to the client or not', () => {
      const responses = buffered('openai-responses', chatBody(content));
      expect(responses.output_text).toBe(text);
      expect(responses.output.map((item: Json) => item.type)).toEqual([...(reasoning ? ['reasoning'] : []), ...(text ? ['message'] : [])]);
      if (reasoning) expect(responses.output[0].content).toEqual([{ type: 'reasoning_text', text: reasoning }]);

      const messages = buffered('anthropic-messages', chatBody(content));
      expect(messages.content.filter((block: Json) => block.type === 'text')).toEqual(text ? [{ type: 'text', text, citations: null }] : []);
      expect(messages.content.filter((block: Json) => block.type === 'thinking').map((block: Json) => block.thinking)).toEqual(reasoning ? [reasoning] : []);

      const sse = decoder.decode(translateChatBody('openai-responses', chatBody(content), true));
      expect(sse).not.toContain('think>');
      const completed = sseEvents(sse).find((e) => e.event === 'response.completed')!.data.response as Json;
      expect(completed.output_text).toBe(text);

      const messagesSse = decoder.decode(translateChatBody('anthropic-messages', chatBody(content), true));
      expect(messagesSse).not.toContain('think>');
      const streamedText = sseEvents(messagesSse)
        .filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta')
        .map((e) => e.data.delta.text).join('');
      expect(streamedText).toBe(text);
    });
  });

  it('is stripped when the text starts after a tool call, as it did in the captured streams', () => {
    const seen = responsesStream(contentFrames(['</mm:think>'], true));
    expect(seen.text).toBe('');
    expect(seen.items).toEqual(['function_call']);
    expect(seen.final.output[0]).toMatchObject({ name: 'exec_command', arguments: '{"cmd":"ls"}' });
    expect(seen.final.end_turn).toBe(false);

    const answer = buffered('openai-responses', chatBody('</mm:think>', undefined, true));
    expect(answer.output.map((item: Json) => item.type)).toEqual(['function_call']);
  });

  it('adds a block\'s reasoning after the reasoning the seller sent beside it', () => {
    const answer = buffered('openai-responses', chatBody('<think>Second.</think>Answer.', 'First. '));
    expect(answer.output[0].content).toEqual([{ type: 'reasoning_text', text: 'First. Second.' }]);
    expect(answer.output_text).toBe('Answer.');
  });

  it('is reasoning when it never closes because the answer was cut inside it, streamed and buffered', () => {
    for (const deltas of [['<think>Still ', 'thinking</th'], ...everySplit('<think>Still thinking</th')]) {
      const seen = responsesStream(contentFrames(deltas, false, 'length'));
      expect({ deltas, text: seen.text, reasoning: seen.reasoning }).toEqual({ deltas, text: '', reasoning: 'Still thinking</th' });
      expect(seen.final.status).toBe('incomplete');
    }
    const answer = buffered('openai-responses', { ...chatBody('<think>Still thinking</th'), choices: [{ ...chatBody('').choices[0], message: { role: 'assistant', content: '<think>Still thinking</th' }, finish_reason: 'length' }] });
    expect(answer.output_text).toBe('');
    expect(answer.output[0].content).toEqual([{ type: 'reasoning_text', text: 'Still thinking</th' }]);
  });

  it('is reasoning when a tool call follows a block that never closed, streamed and buffered', () => {
    const seen = responsesStream(contentThenToolFrames(['<think>Plan ', 'it.']));
    expect(seen).toMatchObject({ text: '', reasoning: 'Plan it.', items: ['reasoning', 'function_call'] });
    const answer = buffered('openai-responses', chatBody('<think>Plan it.', undefined, true));
    expect(answer.output.map((item: Json) => item.type)).toEqual(['reasoning', 'function_call']);
    expect(answer.output[0].content).toEqual([{ type: 'reasoning_text', text: 'Plan it.' }]);
  });
});

describe('text held at the start of an answer when a tool call begins', () => {
  // Whitespace or the start of a tag could still become think markup; a tool call settles it as text.
  const HELD = ['\n\n', ' ', '<', '</mm:', '\n</thi'];

  it.each(HELD)('streams %j to a Messages client before the tool call, each block at its own index', (held) => {
    const events = translateChatStream('anthropic-messages', contentThenToolFrames([held]));
    const starts = events.filter((e) => e.event === 'content_block_start').map((e) => [e.data.index, e.data.content_block.type]);
    expect(starts).toEqual([[0, 'text'], [1, 'tool_use']]);
    const deltas = events.filter((e) => e.event === 'content_block_delta').map((e) => [e.data.index, e.data.delta.type]);
    expect(deltas).toEqual([[0, 'text_delta'], [1, 'input_json_delta']]);
    expect(messagesStream(contentThenToolFrames([held])).text).toBe(held);
  });

  it.each(HELD)('streams %j to a Responses client before the tool call, in the order the buffered answer has', (held) => {
    const events = translateChatStream('openai-responses', contentThenToolFrames([held]));
    const added = events.filter((e) => e.event === 'response.output_item.added').map((e) => [e.data.output_index, e.data.item.type]);
    expect(added).toEqual([[0, 'message'], [1, 'function_call']]);
    const final = events.find((e) => e.event === 'response.completed')!.data.response;
    const bufferedAnswer = buffered('openai-responses', chatBody(held, undefined, true));
    expect(final.output.map((item: Json) => item.type)).toEqual(bufferedAnswer.output.map((item: Json) => item.type));
    expect(final.output_text).toBe(held);
  });

  it('marks only the cut tool call incomplete when the cap falls inside its arguments', () => {
    const events = translateChatStream('openai-responses', contentThenToolFrames(['\n\n'], '{"cmd":', 'length'));
    const final = events.find((e) => e.event === 'response.incomplete')!.data.response;
    expect(final.output.map((item: Json) => [item.type, item.status])).toEqual([['message', 'completed'], ['function_call', 'incomplete']]);
  });

  it('still strips a lone closing tag that comes after the tool call', () => {
    const seen = responsesStream([
      frame({ role: 'assistant' }), frame({ content: '\n' }), TOOL_CALL, frame({ content: '</mm:think>' }), frame({}, 'tool_calls'),
    ]);
    expect(seen.text).toBe('\n');
  });
});

describe('think markup that is part of the answer', () => {
  const KEPT = [
    'The `</think>` tag closes a reasoning block.',
    'Models wrap reasoning in <think>…</think> tags.',
    '```xml\n<think>example</think>\n```',
    '`<think>` starts a block.',
    'Let me check.</mm:think>',
    '<thinking>is not a think tag</thinking>',
    '<think',
    '</mm:thin',
    '<thinkpad> is a laptop.',
    '<think> is the tag DeepSeek models wrap reasoning in.',
    '<mm:think>',
    '  \n',
    'Plain answer.',
  ];

  it.each(KEPT)('is kept unchanged, streamed however the deltas cut it, and sent once: %j', (content) => {
    for (const deltas of [[content], ...everySplit(content)]) {
      const seen = responsesStream(contentFrames(deltas));
      expect({ deltas, text: seen.text, reasoning: seen.reasoning, items: seen.items }).toEqual({ deltas, text: content, reasoning: '', items: ['message'] });
      expect({ deltas, text: messagesStream(contentFrames(deltas)).text }).toEqual({ deltas, text: content });
    }
  });

  it.each(KEPT)('is kept unchanged in a buffered answer, and sent once: %j', (content) => {
    const answer = buffered('openai-responses', chatBody(content));
    expect(answer.output_text).toBe(content);
    expect(answer.output.map((item: Json) => item.type)).toEqual(['message']);
    expect(buffered('anthropic-messages', chatBody(content)).content).toEqual([{ type: 'text', text: content, citations: null }]);
  });

  it('is stripped only once, at the start: a second closing tag stays', () => {
    expect(responsesStream(contentFrames(['</mm:think>Before </mm:think> after.'])).text).toBe('Before </mm:think> after.');
    expect(buffered('openai-responses', chatBody('</mm:think>Before </mm:think> after.')).output_text).toBe('Before </mm:think> after.');
  });
});

describe('think markup on a passthrough answer', () => {
  it('is left byte for byte', () => {
    const response = {
      requestId: 'r',
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: encoder.encode(JSON.stringify(chatBody('</mm:think>Hi.'))),
    };
    expect(transformResponse(response, { from: 'openai-chat-completions', to: 'openai-chat-completions' })).toBe(response);
    expect(createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-chat-completions' })).toBeNull();
  });
});

describe('think markup from a Messages or Responses seller', () => {
  // Only Chat Completions servers leak think markup into the answer: Messages and Responses carry thoughts in
  // their own blocks and items, so text they label as the answer is the answer, think tags and all.
  const LITERAL = '<think>example</think> is how some models mark their reasoning.';
  const messagesAnswer = (texts: string[]): Json => ({
    id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model',
    content: texts.map((text) => ({ type: 'text', text })),
    stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 },
  });
  const responsesAnswer = (text: string): Json => ({
    id: 'resp_1', object: 'response', model: 'example-model', status: 'completed',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 5, output_tokens: 5 },
  });
  const translate = (from: ServiceApiProtocol, to: ServiceApiProtocol, body: Json): Json => JSON.parse(decoder.decode(transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
    { from, to, fallbackModel: 'example-model', includeReasoning: true },
  )!.body)) as Json;
  const stream = (from: ServiceApiProtocol, to: ServiceApiProtocol, sse: string): string => {
    const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model', includeReasoning: true })!;
    return adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true }).map((out) => decoder.decode(out.data)).join('');
  };

  it('is the answer\'s own text in a buffered Messages answer, split over blocks or not', () => {
    expect(translate('anthropic-messages', 'openai-responses', messagesAnswer([LITERAL])).output_text).toBe(LITERAL);
    expect(translate('anthropic-messages', 'openai-responses', messagesAnswer(['<think>Plan', ' it.</think>', 'Answer.'])).output_text).toBe('<think>Plan it.</think>Answer.');
    expect(translate('anthropic-messages', 'openai-chat-completions', messagesAnswer([LITERAL])).choices[0].message.content).toBe(LITERAL);
  });

  it('is the answer\'s own text in a buffered Responses answer', () => {
    expect(translate('openai-responses', 'openai-chat-completions', responsesAnswer(LITERAL)).choices[0].message.content).toBe(LITERAL);
    expect(translate('openai-responses', 'anthropic-messages', responsesAnswer(LITERAL)).content).toEqual([{ type: 'text', text: LITERAL, citations: null }]);
  });

  it('is the answer\'s own text in a streamed Messages or Responses answer', () => {
    const messagesSse = [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: LITERAL } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
    ].join('');
    expect(stream('anthropic-messages', 'openai-chat-completions', messagesSse)).toContain(JSON.stringify(LITERAL).slice(1, -1));
    const responsesSse = [
      `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', model: 'm', usage: null } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: LITERAL })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { ...responsesAnswer(LITERAL) } })}\n\n`,
    ].join('');
    expect(stream('openai-responses', 'anthropic-messages', responsesSse)).toContain(JSON.stringify(LITERAL).slice(1, -1));
  });
});

describe('a long think block that does not close', () => {
  it('is held only up to a bound, then streams as reasoning while it goes on', () => {
    const chunk = 'x'.repeat(1000);
    const frames = [frame({ role: 'assistant' }), frame({ content: '<think>' }), ...Array.from({ length: 60 }, () => frame({ content: chunk }))];
    const events = translateChatStream('openai-responses', [...frames, frame({}, 'length')]);
    const reasoningDeltas = events.filter((e) => e.event === 'response.reasoning_text.delta');
    // Streaming starts well before the end, and all of the block arrives, in order.
    expect(reasoningDeltas.length).toBeGreaterThan(1);
    expect(reasoningDeltas.map((e) => e.data.delta).join('')).toBe(chunk.repeat(60));
    expect(events.filter((e) => e.event === 'response.output_text.delta')).toEqual([]);
  });

  it('still reaches the client as text when it is longer than the hold bound and the answer finished, streamed and buffered', () => {
    const chunk = 'y'.repeat(1000);
    const content = `<think>${chunk.repeat(40)}`;
    // The text a client got, told by its length and start so a failure stays readable.
    const seen = (text: string | undefined): { length: number; start: string } => ({ length: text?.length ?? 0, start: (text ?? '').slice(0, 10) });
    const whole = seen(content);
    const frames = [frame({ role: 'assistant' }), frame({ content: '<think>' }), ...Array.from({ length: 40 }, () => frame({ content: chunk })), frame({}, 'stop')];
    for (const includeReasoning of [false, true]) {
      const responses = translateChatStream('openai-responses', frames, includeReasoning);
      const final = responses.find((e) => e.event === 'response.completed')!.data.response as Json;
      const streamed = responses.filter((e) => e.event === 'response.output_text.delta').map((e) => e.data.delta).join('');
      expect({ includeReasoning, streamed: seen(streamed), final: seen(final.output_text) }).toEqual({ includeReasoning, streamed: whole, final: whole });

      const messages = translateChatStream('anthropic-messages', frames, includeReasoning);
      const text = messages.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta').map((e) => e.data.delta.text).join('');
      expect({ includeReasoning, text: seen(text) }).toEqual({ includeReasoning, text: whole });
      expect(messages.find((e) => e.event === 'message_delta')!.data.delta.stop_reason).toBe('end_turn');
    }

    const body = chatBody(content);
    const responses = JSON.parse(decoder.decode(translateChatBody('openai-responses', body, false, false))) as Json;
    expect(seen(responses.output_text)).toEqual(whole);
    const messages = JSON.parse(decoder.decode(translateChatBody('anthropic-messages', body, false, false))) as Json;
    expect(messages.content.map((block: Json) => ({ type: block.type, ...seen(block.text) }))).toEqual([{ type: 'text', ...whole }]);
    const sse = translateChatBody('openai-responses', body, true, false);
    const completed = parseSseBuffer(decoder.decode(sse)).events.find((e) => e.event === 'response.completed')!;
    expect(seen((JSON.parse(completed.data) as Json).response.output_text)).toEqual(whole);
  });

  it('reads each delta once: a block of many small deltas is not rescanned from its start', () => {
    const filter = createLeadingThinkMarkupFilter();
    const pieces = [...filter.push('<think>')];
    const started = performance.now();
    for (let i = 0; i < 100_000; i++) pieces.push(...filter.push('ab'));
    pieces.push(...filter.push('</think>Done.'), ...filter.end(true));
    expect(performance.now() - started).toBeLessThan(1500);
    expect(pieces.filter((p) => p.kind === 'reasoning').map((p) => p.text).join('')).toBe('ab'.repeat(100_000));
    expect(pieces.filter((p) => p.kind === 'text').map((p) => p.text).join('')).toBe('Done.');
  });

});

describe('whitespace before an answer starts', () => {
  it('is held only up to a bound, then passes as text, and the start is decided', () => {
    const filter = createLeadingThinkMarkupFilter();
    const pieces = [];
    for (let i = 0; i < MAX_HELD_BLOCK_CHARS; i++) pieces.push(...filter.push(i % 2 === 0 ? ' ' : '\n'));
    // Up to the bound, whitespace may still come before a tag, so it is held.
    expect(pieces).toEqual([]);
    pieces.push(...filter.push(' '));
    expect(pieces.map((p) => p.kind)).toEqual(['text']);
    expect(pieces[0]!.text.length).toBe(MAX_HELD_BLOCK_CHARS + 1);
    // Past the bound the answer has started: a tag now is its text.
    expect(filter.push('</think>Hi')).toEqual([{ kind: 'text', text: '</think>Hi' }]);
  });

  it('still lets a tag after a little whitespace be stripped', () => {
    const filter = createLeadingThinkMarkupFilter();
    const pieces = [...filter.push(' '), ...filter.push('\n'), ...filter.push('</think>'), ...filter.push('Hi'), ...filter.end(true)];
    expect(pieces).toEqual([{ kind: 'text', text: 'Hi' }]);
  });
});

describe('text held at the start of an answer when the stream is cut', () => {
  const cut = (to: ServiceApiProtocol, content: string): Array<{ event: string | null; data: string }> => {
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to, fallbackModel: 'example-model', includeReasoning: true })!;
    const opening = `data: ${JSON.stringify({ id: 'chatcmpl-1', model: 'example-model', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`;
    // The seller's connection drops: a final chunk with no finish_reason and no [DONE].
    const out = [...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(opening), done: false }), ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })];
    return parseSseBuffer(out.map((chunk) => decoder.decode(chunk.data)).join('')).events;
  };

  it('reaches a Messages client as the text it was, before the error', () => {
    const events = cut('anthropic-messages', '<thi');
    const text = events.filter((e) => e.event === 'content_block_delta').map((e) => JSON.parse(e.data).delta.text ?? '').join('');
    expect(text).toBe('<thi');
    expect(events.at(-1)!.event).toBe('error');
  });

  it('reaches a Responses client as the reasoning it was, before the failure', () => {
    const events = cut('openai-responses', '<think>Planning the');
    const reasoning = events.filter((e) => e.event === 'response.reasoning_text.delta').map((e) => JSON.parse(e.data).delta).join('');
    expect(reasoning).toBe('Planning the');
    expect(events.at(-1)!.event).toBe('response.failed');
  });
});
