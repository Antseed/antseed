import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { createLeadingThinkMarkupFilter, MAX_HELD_BLOCK_CHARS, MAX_LEADING_WHITESPACE_CHARS } from '../src/think-markup.js';
import { translateChatBody, translateChatStream } from './chat-stream-support.js';

// Some chat sellers leak the model's think markup into `content`: a lone closing tag (`</mm:think>`, as some
// chat sellers send it, alone or before the answer's text) or a whole `<think>…</think>` block.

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
      expect(messages.content.filter((block: Json) => block.type === 'text')).toEqual(text ? [{ type: 'text', text }] : []);
      expect(messages.content.filter((block: Json) => block.type === 'thinking').map((block: Json) => block.thinking)).toEqual(reasoning ? [reasoning] : []);

      const sse = decoder.decode(translateChatBody('openai-responses', chatBody(content), true));
      expect(sse).not.toContain('think>');
    });
  });

  it('is stripped when the text starts after a tool call', () => {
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
    expect(buffered('anthropic-messages', chatBody(content)).content).toEqual([{ type: 'text', text: content }]);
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
    expect(translate('openai-responses', 'anthropic-messages', responsesAnswer(LITERAL)).content).toEqual([{ type: 'text', text: LITERAL }]);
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
  it('is held only up to a bound, then streams as reasoning before stream completion', () => {
    const chunk = 'x'.repeat(1000);
    const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model', includeReasoning: true })!;
    let streamedBeforeEnd = 0;
    let sse = '';
    const push = (data: string, done = false) => {
      const out = adapter.adaptChunk({ requestId: 'r', data: encoder.encode(data), done }).map((c) => decoder.decode(c.data)).join('');
      sse += out;
      return out;
    };
    push(frame({ role: 'assistant' }));
    push(frame({ content: '<think>' }));
    for (let i = 0; i < 60; i++) {
      if (push(frame({ content: chunk })).includes('response.reasoning_text.delta')) streamedBeforeEnd++;
    }
    // Streaming starts well before the terminal frame arrives.
    expect(streamedBeforeEnd).toBeGreaterThan(0);
    push(frame({}, 'length'));
    push('data: [DONE]\n\n', true);

    const events = translateChatStream('openai-responses', [frame({ role: 'assistant' }), frame({ content: '<think>' }), ...Array.from({ length: 60 }, () => frame({ content: chunk })), frame({}, 'length')]);
    const reasoningDeltas = events.filter((e) => e.event === 'response.reasoning_text.delta');
    expect(reasoningDeltas.length).toBeGreaterThan(1);
    expect(reasoningDeltas.map((e) => e.data.delta).join('')).toBe(chunk.repeat(60));
    expect(events.filter((e) => e.event === 'response.output_text.delta')).toEqual([]);
    expect(sse).toContain('response.incomplete');
  });

  it('reads each delta once: a block of many small deltas assembles the full reasoning and answer', () => {
    const filter = createLeadingThinkMarkupFilter();
    const pieces = [...filter.push('<think>')];
    for (let i = 0; i < 100_000; i++) pieces.push(...filter.push('ab'));
    pieces.push(...filter.push('</think>Done.'), ...filter.end(true));
    expect(pieces.filter((p) => p.kind === 'reasoning').map((p) => p.text).join('')).toBe('ab'.repeat(100_000));
    expect(pieces.filter((p) => p.kind === 'text').map((p) => p.text).join('')).toBe('Done.');
  });

  it('bounds leading whitespace and flushes once the bound is exceeded, matching single-chunk and split delivery', () => {
    const filter = createLeadingThinkMarkupFilter();
    for (let i = 0; i < MAX_LEADING_WHITESPACE_CHARS; i++) {
      expect(filter.push(' ')).toEqual([]);
    }
    const flushed = filter.push(' ');
    expect(flushed).toEqual([{ kind: 'text', text: ' '.repeat(MAX_LEADING_WHITESPACE_CHARS + 1) }]);
    expect(filter.push('Hello')).toEqual([{ kind: 'text', text: 'Hello' }]);
    expect(filter.end(true)).toEqual([]);

    // Single-chunk input past the leading-whitespace bound also stays plain text (parity with split chunks).
    const over = ' '.repeat(MAX_LEADING_WHITESPACE_CHARS + 1);
    const single = createLeadingThinkMarkupFilter();
    expect(single.push(`${over}<think>x</think>Hi`)).toEqual([{ kind: 'text', text: `${over}<think>x</think>Hi` }]);
    const partial = createLeadingThinkMarkupFilter();
    expect(partial.push(`${over}<th`)).toEqual([{ kind: 'text', text: `${over}<th` }]);
  });

  it('preserves a balanced leading think block as literal answer text when the turn stops with nothing after it', () => {
    for (const literal of ['<think>example</think>', '<mm:think>example</mm:think>', '\n<think>example</think>\n']) {
      for (const includeReasoning of [true, false]) {
        const events = translateChatStream('openai-responses', contentFrames([literal]), includeReasoning);
        const final = events.find((e) => e.event === 'response.completed')!.data.response as Json;
        expect(final.output_text).toBe(literal);
        expect(final.output.map((item: Json) => item.type)).toEqual(['message']);

        const answer = JSON.parse(decoder.decode(translateChatBody('openai-responses', chatBody(literal), false, includeReasoning))) as Json;
        expect(answer.output_text).toBe(literal);
        expect(answer.output.map((item: Json) => item.type)).toEqual(['message']);
      }
    }
    // When a tool call follows a closed block, it is still reasoning before the call.
    const beforeTool = responsesStream(contentThenToolFrames(['<think>Plan first.</think>']));
    expect(beforeTool).toMatchObject({ text: '', reasoning: 'Plan first.', items: ['reasoning', 'function_call'] });
  });

  it('preserves trailing partial close-tag characters in an open think block across release() before a tool call', () => {
    const seen = responsesStream(contentThenToolFrames(['<think>check if n <']));
    expect(seen.reasoning).toBe('check if n <');
    expect(seen.text).toBe('');

    const answer = buffered('openai-responses', chatBody('<think>check if n <', undefined, true));
    const reasoning = answer.output.find((item: Json) => item.type === 'reasoning');
    expect(reasoning?.content?.[0]?.text).toBe('check if n <');
  });

  it('preserves a balanced leading think block or lone closing tag followed by inline prose as literal answer text across splits and buffered delivery', () => {
    const cases = [
      '<think> is a tag name.</think> describes markup',
      '<think> and </think> wrap reasoning.',
      '<think>example</think> is how some models mark their reasoning.',
      '<think>example</think>.',
      '</think> closes a thinking block.',
      '</mm:think> is the closing tag.',
    ];
    for (const literal of cases) {
      for (const includeReasoning of [true, false]) {
        const closeTag = literal.includes('</mm:think>') ? '</mm:think>' : '</think>';
        const closeAt = literal.indexOf(closeTag) + closeTag.length;
        const splits = [[literal], [literal.slice(0, closeAt), literal.slice(closeAt)], [literal.slice(0, closeAt + 1), literal.slice(closeAt + 1)], [...literal]];
        for (const deltas of splits) {
          const events = translateChatStream('openai-responses', contentFrames(deltas), includeReasoning);
          const final = events.find((e) => e.event === 'response.completed')!.data.response as Json;
          expect({ literal, includeReasoning, deltas, output_text: final.output_text }).toEqual({ literal, includeReasoning, deltas, output_text: literal });
          expect(final.output.map((item: Json) => item.type)).toEqual(['message']);
        }
        const answer = JSON.parse(decoder.decode(translateChatBody('openai-responses', chatBody(literal), false, includeReasoning))) as Json;
        expect(answer.output_text).toBe(literal);
        expect(answer.output.map((item: Json) => item.type)).toEqual(['message']);
      }
    }

    // Real leaked blocks — including one whose thought opens with space + lowercase, a quote, or whose answer
    // opens with a code fence or quote — still strip when a paragraph break or non-inline text follows.
    const leaked = [
      { raw: '<think> first check the result.</think>\n\nThe answer is 42.', reasoning: ' first check the result.', text: 'The answer is 42.' },
      { raw: '<think>"hi" is a greeting.</think>\n\nHello!', reasoning: '"hi" is a greeting.', text: 'Hello!' },
      { raw: '<think>Write code.</think>```ts\n1\n```', reasoning: 'Write code.', text: '```ts\n1\n```' },
      { raw: '<think>Quote Hamlet.</think>"To be"', reasoning: 'Quote Hamlet.', text: '"To be"' },
    ];
    for (const { raw, reasoning, text } of leaked) {
      for (const includeReasoning of [true, false]) {
        const closeAt = raw.indexOf('</think>') + '</think>'.length;
        for (const deltas of [[raw], [raw.slice(0, closeAt), raw.slice(closeAt)]]) {
          const events = translateChatStream('openai-responses', contentFrames(deltas), includeReasoning);
          const final = events.find((e) => e.event === 'response.completed')!.data.response as Json;
          expect(final.output_text).toBe(text);
          expect(final.output.map((item: Json) => item.type)).toEqual(includeReasoning ? ['reasoning', 'message'] : ['message']);
          if (includeReasoning) expect(final.output[0].content).toEqual([{ type: 'reasoning_text', text: reasoning }]);
        }
        const answer = JSON.parse(decoder.decode(translateChatBody('openai-responses', chatBody(raw), false, includeReasoning))) as Json;
        expect(answer.output_text).toBe(text);
        expect(answer.output.map((item: Json) => item.type)).toEqual(includeReasoning ? ['reasoning', 'message'] : ['message']);
        if (includeReasoning) expect(answer.output[0].content).toEqual([{ type: 'reasoning_text', text: reasoning }]);
      }
    }
  });

  it('applies MAX_LEADING_WHITESPACE_CHARS consistently after a closing tag across buffered, single-delta, and split-delta delivery', () => {
    const spaces = ' '.repeat(MAX_LEADING_WHITESPACE_CHARS + 1);
    const full = `<think>example</think>${spaces}describes markup`;
    const expectedText = `${spaces}describes markup`;
    for (const includeReasoning of [true, false]) {
      const bufferedAnswer = JSON.parse(decoder.decode(translateChatBody('openai-responses', chatBody(full), false, includeReasoning))) as Json;
      const single = translateChatStream('openai-responses', contentFrames([full]), includeReasoning).find((e) => e.event === 'response.completed')!.data.response as Json;
      const splitAfterSpaces = translateChatStream('openai-responses', contentFrames(['<think>example</think>', spaces, 'describes markup']), includeReasoning).find((e) => e.event === 'response.completed')!.data.response as Json;
      const splitAtBound = translateChatStream('openai-responses', contentFrames(['<think>example</think>', ' '.repeat(MAX_LEADING_WHITESPACE_CHARS), ' describes markup']), includeReasoning).find((e) => e.event === 'response.completed')!.data.response as Json;

      for (const final of [bufferedAnswer, single, splitAfterSpaces, splitAtBound]) {
        expect(final.output_text).toBe(expectedText);
        expect(final.output.map((item: Json) => item.type)).toEqual(includeReasoning ? ['reasoning', 'message'] : ['message']);
        if (includeReasoning) expect(final.output[0].content).toEqual([{ type: 'reasoning_text', text: 'example' }]);
      }
    }
  });

  it('applies MAX_HELD_BLOCK_CHARS consistently to a long balanced block across buffered, single-delta, and split-delta delivery', () => {
    const body = 'a'.repeat(MAX_HELD_BLOCK_CHARS + 10);
    const full = `<think>${body}</think>`;
    for (const includeReasoning of [true, false]) {
      const bufferedAnswer = JSON.parse(decoder.decode(translateChatBody('openai-responses', chatBody(full), false, includeReasoning))) as Json;
      const singleEvents = translateChatStream('openai-responses', contentFrames([full]), includeReasoning);
      const singleFinal = singleEvents.find((e) => e.event === 'response.completed')!.data.response as Json;
      const splitEvents = translateChatStream('openai-responses', contentFrames([`<think>${body}`, '</think>']), includeReasoning);
      const splitFinal = splitEvents.find((e) => e.event === 'response.completed')!.data.response as Json;
      const splitInCloseEvents = translateChatStream('openai-responses', contentFrames([`<think>${body}</th`, 'ink>']), includeReasoning);
      const splitInCloseFinal = splitInCloseEvents.find((e) => e.event === 'response.completed')!.data.response as Json;

      for (const final of [bufferedAnswer, singleFinal, splitFinal, splitInCloseFinal]) {
        expect(final.output_text).toBe('');
        expect(final.output.map((item: Json) => item.type)).toEqual(includeReasoning ? ['reasoning'] : []);
        if (includeReasoning) expect(final.output[0].content).toEqual([{ type: 'reasoning_text', text: body }]);
      }
    }
  });

  it('switches to plain text after release() flushes an open think block so post-tool text is not swallowed as reasoning', () => {
    const longBody = 'x'.repeat(MAX_HELD_BLOCK_CHARS + 10);
    const seen = responsesStream([
      frame({ role: 'assistant' }),
      frame({ content: `<think>${longBody}</th` }),
      TOOL_CALL,
      frame({ content: 'After tool call.' }),
      frame({}, 'tool_calls'),
    ]);
    expect(seen.reasoning).toBe(`${longBody}</th`);
    expect(seen.text).toBe('After tool call.');
  });

  it('switches to plain text when release() flushes non-whitespace partial-tag text before a tool call', () => {
    const seen = responsesStream([
      frame({ role: 'assistant' }),
      frame({ content: '<thi' }),
      TOOL_CALL,
      frame({ content: '<think>literal</think>after' }),
      frame({}, 'tool_calls'),
    ]);
    expect(seen.reasoning).toBe('');
    expect(seen.text).toBe('<thi<think>literal</think>after');
  });

});
