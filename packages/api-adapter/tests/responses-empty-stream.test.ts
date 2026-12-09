import { describe, expect, it } from 'vitest';
import { transformResponse, transformResponseWithOutcome } from '../src/response-transform.js';
import { createStreamingAdapter, type ServiceApiStreamTransformOptions } from '../src/stream-transform.js';
import { parseSseBuffer } from '../src/utils.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-x', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** The Responses events a chat seller's stream becomes, fed in one chunk and then the final chunk. */
type ResponsesEvent = { type: string; item?: { type: string }; response?: { status: string; output: unknown[]; error?: { code: string } } };

const parseEvents = (sse: string): ResponsesEvent[] => parseSseBuffer(sse).events
  .filter((e) => e.data !== '[DONE]')
  .map((e) => JSON.parse(e.data));

function responsesEvents(
  chatStream: string,
  options: Partial<ServiceApiStreamTransformOptions> = {},
  openingFrame = '',
): ResponsesEvent[] {
  const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model', ...options })!;
  const start = adapter.adaptStart({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(openingFrame) });
  const out = [
    start,
    ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(chatStream), done: false }),
    ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
  ].map((c) => decoder.decode('body' in c ? c.body : c.data)).join('');
  return parseEvents(out);
}

const terminal = (events: ResponsesEvent[]) =>
  events.filter((e) => /^response\.(completed|failed|incomplete)$/.test(e.type));

describe('a translated Responses stream with no answer in it', () => {
  it.each([
    ['A: a role chunk, then the stream closes', chunk({ role: 'assistant' })],
    ['B: a role chunk, finish_reason "stop" and [DONE]', chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'],
    ['C: one chunk with empty content and finish_reason "stop"', chunk({ role: 'assistant', content: '' }, 'stop') + 'data: [DONE]\n\n'],
    ['only [DONE]', 'data: [DONE]\n\n'],
    ['text that is only whitespace', chunk({ role: 'assistant', content: '\n  ' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'],
    ['finish_reason "tool_calls" with no tool call', chunk({ role: 'assistant' }) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'],
  ])('ends as failed with server_error, not completed: %s', (_name, stream) => {
    const ends = terminal(responsesEvents(stream));
    expect(ends.map((e) => e.type)).toEqual(['response.failed']);
    expect(ends[0]!.response!.status).toBe('failed');
    expect(ends[0]!.response!.error!.code).toBe('server_error');
    expect(ends[0]!.response!.output).toEqual([]);
  });

  it('still completes an answer with text, or with only a tool call', () => {
    const text = terminal(responsesEvents(chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'));
    expect(text.map((e) => e.type)).toEqual(['response.completed']);
    const tool = terminal(responsesEvents(
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'exec_command', arguments: '{}' } }] })
      + chunk({}, 'tool_calls') + 'data: [DONE]\n\n',
    ));
    expect(tool.map((e) => e.type)).toEqual(['response.completed']);
    expect(tool[0]!.response!.output).toHaveLength(1);
  });

  it('ends reasoning with no answer after it as failed, for a client that takes the reasoning', () => {
    const events = responsesEvents(chunk({ role: 'assistant', reasoning_content: 'Thinking it over.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n', { includeReasoning: true });
    expect(terminal(events).map((e) => e.type)).toEqual(['response.failed']);
    // The reasoning item it streamed is left unfinished: the client retries the response whole.
    expect(events.some((e) => e.type === 'response.output_item.done')).toBe(false);
  });

  it('tells its caller how a stream with no answer ended', () => {
    const noAnswerOf = (stream: string): unknown => {
      const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model' })!;
      adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false });
      const beforeEnd = adapter.noAnswer!();
      adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
      return [beforeEnd, adapter.noAnswer!()];
    };
    expect(noAnswerOf(chunk({ role: 'assistant' }) + chunk({}, 'stop'))).toEqual([false, true]);
    expect(noAnswerOf(chunk({ role: 'assistant' }))).toEqual([false, true]);
    expect(noAnswerOf(chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop'))).toEqual([false, false]);
    // A stream cut off after text: a failure, but the client got an answer.
    expect(noAnswerOf(chunk({ role: 'assistant', content: 'Hi.' }))).toEqual([false, false]);
    // Only a Responses client's adapter judges the answer.
    expect(createStreamingAdapter({ from: 'openai-chat-completions', to: 'anthropic-messages' })!.noAnswer).toBeUndefined();
  });

  it('keeps an answer the seller sent in the stream\'s opening frame', () => {
    const events = responsesEvents(chunk({}, 'stop') + 'data: [DONE]\n\n', {}, chunk({ role: 'assistant', content: 'Hi.' }));
    const ends = terminal(events);
    expect(ends.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(ends[0]!.response!.output)).toContain('Hi.');
  });

  it.each(['length', 'content_filter'])('ends an empty answer stopped by %s as incomplete: the model\'s own outcome, not a failure to retry', (reason) => {
    const ends = terminal(responsesEvents(chunk({ role: 'assistant' }) + chunk({}, reason) + 'data: [DONE]\n\n'));
    expect(ends.map((e) => e.type)).toEqual(['response.incomplete']);
  });

  it('carries a streamed chat refusal through as the answer\'s text, not as a failure', () => {
    const events = responsesEvents(chunk({ role: 'assistant', refusal: 'I can not help with that.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    const ends = terminal(events);
    expect(ends.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(ends[0]!.response!.output)).toContain('I can not help with that.');
  });
});

describe('an Anthropic stream with no answer, rendered for a Responses client', () => {
  const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const anthropicEvents = (stopReason: string, blocks = ''): ResponsesEvent[] => {
    const stream = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
      + blocks
      + frame({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 0 } })
      + frame({ type: 'message_stop' });
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', fallbackModel: 'example-model' })!;
    const out = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    return parseEvents(out);
  };
  const textBlock = (...deltas: string[]) => frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    + deltas.map((text) => frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })).join('')
    + frame({ type: 'content_block_stop', index: 0 });

  it('ends an empty end_turn as failed', () => {
    expect(terminal(anthropicEvents('end_turn')).map((e) => e.type)).toEqual(['response.failed']);
  });

  it('ends a stream that broke off before any answer as failed, and says it had no answer', () => {
    const stream = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
      + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', fallbackModel: 'example-model' })!;
    const out = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(terminal(parseEvents(out)).map((e) => e.type)).toEqual(['response.failed']);
    expect(adapter.noAnswer!()).toBe(true);
  });

  it('ends an empty text block as failed, and keeps one with text in it', () => {
    const empty = anthropicEvents('end_turn', textBlock(''));
    expect(terminal(empty).map((e) => e.type)).toEqual(['response.failed']);
    // The empty delta opened no message.
    expect(empty.some((e) => e.type === 'response.output_item.added')).toBe(false);
    expect(terminal(anthropicEvents('end_turn', textBlock('', 'Hi.'))).map((e) => e.type)).toEqual(['response.completed']);
  });

  it.each([['refusal', 'response.completed'], ['pause_turn', 'response.completed'], ['max_tokens', 'response.incomplete']])('leaves an empty %s stop the model\'s own outcome (%s), not a failure', (stopReason, ending) => {
    expect(terminal(anthropicEvents(stopReason)).map((e) => e.type)).toEqual([ending]);
  });
});

describe('a whole chat answer streamed to a Responses client', () => {
  const streamed = (message: Record<string, unknown>): ResponsesEvent[] => {
    const body = { id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }] };
    const out = transformResponse(
      { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
      { from: 'openai-chat-completions', to: 'openai-responses', streamRequested: true, fallbackModel: 'example-model' },
    )!;
    return parseEvents(decoder.decode(out.body));
  };

  it('ends an answer with no content as failed, as a streamed one does', () => {
    const ends = terminal(streamed({ content: '' }));
    expect(ends.map((e) => e.type)).toEqual(['response.failed']);
    expect(ends[0]!.response!.error!.code).toBe('server_error');
  });

  it('completes an answer with text, and a refusal', () => {
    expect(terminal(streamed({ content: 'Hi.' })).map((e) => e.type)).toEqual(['response.completed']);
    const refusal = terminal(streamed({ content: null, refusal: 'I can not help with that.' }));
    expect(refusal.map((e) => e.type)).toEqual(['response.completed']);
    expect(JSON.stringify(refusal[0]!.response!.output)).toContain('I can not help with that.');
  });

  it('reports its noAnswer verdict for buffered replies across targets', () => {
    const outcome = (body: Record<string, unknown>, options: { from?: 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses'; to?: 'openai-responses' | 'anthropic-messages' | 'openai-chat-completions'; streamRequested?: boolean; statusCode?: number } = {}) =>
      transformResponseWithOutcome(
        { requestId: 'r', statusCode: options.statusCode ?? 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) },
        { from: options.from ?? 'openai-chat-completions', to: options.to ?? 'openai-responses', streamRequested: options.streamRequested ?? true, fallbackModel: 'example-model' },
      )!;

    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [] }).noAnswer).toBe(true);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }] }).noAnswer).toBe(true);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }] }).noAnswer).toBe(false);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'length' }] }).noAnswer).toBe(false);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' }] }).noAnswer).toBe(false);
    expect(outcome({ id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: 'pause_turn' }, { from: 'anthropic-messages' }).noAnswer).toBe(false);
    expect(outcome({ id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: 'end_turn' }, { from: 'anthropic-messages' }).noAnswer).toBe(true);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [] }, { streamRequested: false }).noAnswer).toBe(true);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [] }, { to: 'anthropic-messages' }).noAnswer).toBe(true);
    expect(outcome({ id: 'chatcmpl-x', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }] }, { to: 'anthropic-messages', streamRequested: false }).noAnswer).toBe(false);
    expect(outcome({ id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: 'stop_sequence' }, { from: 'anthropic-messages', to: 'openai-chat-completions', streamRequested: false }).noAnswer).toBe(false);
    expect(outcome({ error: { message: 'boom' } }, { statusCode: 500 }).noAnswer).toBeUndefined();
  });

  it('reports finished() only when the stream ended completed or incomplete, not failed or cut off', () => {
    const finishedOf = (to: 'openai-responses' | 'anthropic-messages', stream: string): boolean => {
      const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to, fallbackModel: 'example-model' })!;
      adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false });
      adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
      return adapter.finished!();
    };
    expect(finishedOf('openai-responses', chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n')).toBe(true);
    expect(finishedOf('openai-responses', chunk({ role: 'assistant' }) + chunk({}, 'length') + 'data: [DONE]\n\n')).toBe(true);
    expect(finishedOf('openai-responses', chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n')).toBe(false);
    expect(finishedOf('openai-responses', chunk({ role: 'assistant', content: 'Half' }))).toBe(false);
    expect(finishedOf('anthropic-messages', chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop'))).toBe(true);
    expect(finishedOf('anthropic-messages', chunk({ role: 'assistant', content: 'Half' }))).toBe(false);
  });

  it('reports structured outcome() for every terminal state across target protocols', () => {
    const outcomeOf = (
      from: 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses',
      to: 'openai-responses' | 'anthropic-messages' | 'openai-chat-completions',
      stream: string,
    ) => {
      const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
      adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false });
      const beforeDone = adapter.outcome?.() ?? null;
      adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
      return { beforeDone, afterDone: adapter.outcome?.() ?? null };
    };

    // Chat Completions finishes are rendered on `done: true` so trailing usage can be collected first.
    expect(outcomeOf('openai-chat-completions', 'openai-responses', chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'completed' });
    expect(outcomeOf('openai-chat-completions', 'anthropic-messages', chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'completed' });
    expect(outcomeOf('openai-chat-completions', 'openai-responses', chunk({ role: 'assistant' }) + chunk({}, 'length') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'incomplete' });
    expect(outcomeOf('openai-chat-completions', 'openai-responses', chunk({ role: 'assistant' }) + chunk({}, 'content_filter') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'incomplete' });
    expect(outcomeOf('openai-chat-completions', 'openai-responses', chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'no_answer' });
    expect(outcomeOf('openai-chat-completions', 'anthropic-messages', chunk({ role: 'assistant' }) + chunk({}, 'stop') + 'data: [DONE]\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'no_answer' });
    expect(outcomeOf('openai-chat-completions', 'anthropic-messages', ': keepalive\n\n'))
      .toEqual({ beforeDone: null, afterDone: 'cut_off' });
    expect(outcomeOf('openai-chat-completions', 'openai-responses', chunk({ role: 'assistant', content: 'Half' })))
      .toEqual({ beforeDone: null, afterDone: 'cut_off' });
    expect(outcomeOf('openai-chat-completions', 'anthropic-messages', 'event: error\ndata: upstream failed\n\n'))
      .toEqual({ beforeDone: 'error', afterDone: 'error' });

    const anthropicStopSeq = `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`
      + `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'stop_sequence', stop_sequence: 'END' }, usage: { output_tokens: 0 } })}\n\n`
      + `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
    expect(outcomeOf('anthropic-messages', 'openai-responses', anthropicStopSeq))
      .toEqual({ beforeDone: 'completed', afterDone: 'completed' });

    const completedThenStrayError = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Done.' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`
      + `event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code: 'server_error', message: 'stray' } } })}\n\n`;
    expect(outcomeOf('openai-responses', 'anthropic-messages', completedThenStrayError))
      .toEqual({ beforeDone: 'completed', afterDone: 'completed' });
  });

  it('carries a streamed Responses refusal and terminal-only message text as completed answers', () => {
    const refusalStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ref', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.refusal.delta\ndata: ${JSON.stringify({ type: 'response.refusal.delta', delta: 'I cannot help with that.' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ref', model: 'example-model', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }], usage: { input_tokens: 5, output_tokens: 5 } } })}\n\n`;

    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(refusalStream), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out).toContain('I cannot help with that.');
    }

    const terminalOnlyStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_term', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_term', model: 'example-model', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Final only.' }] }], usage: { input_tokens: 5, output_tokens: 2 } } })}\n\n`;

    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(terminalOnlyStream), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out).toContain('Final only.');
    }

    const bufferedRefusal = {
      id: 'resp_ref',
      object: 'response',
      model: 'example-model',
      status: 'completed',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }],
      usage: { input_tokens: 5, output_tokens: 5 },
    };
    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const result = transformResponseWithOutcome(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(bufferedRefusal)) },
        { from: 'openai-responses', to, fallbackModel: 'example-model' },
      )!;
      expect(result.noAnswer).toBe(false);
      expect(decoder.decode(result.response.body)).toContain('I cannot help with that.');
    }

    // Text only in `.done` events (with empty terminal `output`), and a terminal-only function call.
    const doneOnlyStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_done', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'From done event.' }] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_done', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 3 } } })}\n\n`;
    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(doneOnlyStream), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out).toContain('From done event.');
    }

    const terminalToolStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_tool', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_tool', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(terminalToolStream), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out).toContain('lookup');
    }
  });

  it('does not duplicate a streamed Responses tool call when terminal output indices shift', () => {
    const shifted = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_shift', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_call_1', call_id: 'call_1', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":"a"}' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_shift', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_call_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgOut = [
      ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(shifted), done: false }),
      ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const msgStarts = parseSseBuffer(msgOut).events.filter((e) => e.event === 'content_block_start');
    expect(msgStarts).toHaveLength(1);

    const chatAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatOut = [
      ...chatAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(shifted), done: false }),
      ...chatAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const chatToolStarts = parseSseBuffer(chatOut).events
      .filter((e) => e.data !== '[DONE]')
      .map((e) => JSON.parse(e.data))
      .filter((chunk) => chunk.choices?.[0]?.delta?.tool_calls?.[0]?.id);
    expect(chatToolStarts).toHaveLength(1);
  });

  it('does not duplicate a whitespace-only message delta before a tool call', () => {
    const wsBeforeTool = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ws', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: '\n' })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{}' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ws', model: 'example-model', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '\n' }] }, { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgOut = [
      ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(wsBeforeTool), done: false }),
      ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const blockTypes = parseSseBuffer(msgOut).events
      .filter((e) => e.event === 'content_block_start')
      .map((e) => JSON.parse(e.data).content_block.type);
    expect(blockTypes).toEqual(['text', 'tool_use']);
  });

  it('recovers Responses tool arguments from done events and handles multi-message done-only streams', () => {
    const argsOnlyInDone = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_args', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"q":"done"}' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_args', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"done"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(argsOnlyInDone), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out.match(/\\"q\\":\\"done\\"/g) ?? []).toHaveLength(1);
    }

    const doneOnlyTool = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_dot', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_2', call_id: 'call_2', name: 'fetch', arguments: '{"id":2}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_dot', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    for (const to of ['anthropic-messages', 'openai-chat-completions'] as const) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(doneOnlyTool), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('completed');
      expect(out).toContain('fetch');
      expect(out).toContain('\\"id\\":2');
    }

    const multiDoneMessages = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_multi', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'First.' }] } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Second.' }] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_multi', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    const multiAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const multiOut = [
      ...multiAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(multiDoneMessages), done: false }),
      ...multiAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(multiAdapter.outcome!()).toBe('completed');
    expect(multiOut).toContain('First.\\nSecond.');

    const refusalDoneOnly = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_rd', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.refusal.done\ndata: ${JSON.stringify({ type: 'response.refusal.done', output_index: 0, refusal: 'No can do.' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_rd', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 3 } } })}\n\n`;
    const rdAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const rdOut = [
      ...rdAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(refusalDoneOnly), done: false }),
      ...rdAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(rdAdapter.outcome!()).toBe('completed');
    expect(rdOut).toContain('No can do.');

    const incompleteWithoutStatus = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_inc', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial' })}\n\n`
      + `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'resp_inc', model: 'example-model', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 5, output_tokens: 3 } } })}\n\n`;
    const incAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const incOut = [
      ...incAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(incompleteWithoutStatus), done: false }),
      ...incAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(incAdapter.outcome!()).toBe('incomplete');
    expect(incOut).toContain('"stop_reason":"max_tokens"');
  });

  it('keeps call_id across function_call_arguments.done with item_id and defers creation until full tool item arrives', () => {
    const shiftedWithArgsDone = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_done_id', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_xyz', call_id: 'call_abc', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":"a"}' })}\n\n`
      + `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_xyz', arguments: '{"q":"a"}' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_done_id', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_xyz', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgOut = [
      ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(shiftedWithArgsDone), done: false }),
      ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const msgStarts = parseSseBuffer(msgOut).events.filter((e) => e.event === 'content_block_start').map((e) => JSON.parse(e.data).content_block);
    expect(msgStarts).toHaveLength(1);
    expect(msgStarts[0]).toMatchObject({ type: 'tool_use', id: 'call_abc', name: 'lookup' });

    const chatAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatOut = [
      ...chatAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(shiftedWithArgsDone), done: false }),
      ...chatAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const chatToolStarts = parseSseBuffer(chatOut).events
      .filter((e) => e.data !== '[DONE]')
      .map((e) => JSON.parse(e.data))
      .flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [])
      .filter((tc: { id?: string }) => tc.id);
    expect(chatToolStarts).toHaveLength(1);
    expect(chatToolStarts[0]).toMatchObject({ id: 'call_abc', function: { name: 'lookup' } });

    const argsDoneWithoutAdded = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_no_add', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: '{"q":"a"}' })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"a"}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_no_add', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const noAddMsg = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const noAddOut = [
      ...noAddMsg.adaptChunk({ requestId: 'r', data: encoder.encode(argsDoneWithoutAdded), done: false }),
      ...noAddMsg.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const noAddStarts = parseSseBuffer(noAddOut).events.filter((e) => e.event === 'content_block_start').map((e) => JSON.parse(e.data).content_block);
    expect(noAddStarts).toHaveLength(1);
    expect(noAddStarts[0]).toMatchObject({ type: 'tool_use', id: 'call_1', name: 'lookup' });
    expect(noAddOut).toContain('\\"q\\":\\"a\\"');
  });

  it('does not duplicate a tool call when call_id is omitted on one event and matched via item id or stream output_index', () => {
    const idOnlyAtAdded = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_id1', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":"a"}' })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_id1', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const idOnlyAtTerminal = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_id2', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_abc', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"q":"a"}' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_id2', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_1', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    for (const stream of [idOnlyAtAdded, idOnlyAtTerminal]) {
      const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
      const msgOut = [
        ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
        ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(parseSseBuffer(msgOut).events.filter((e) => e.event === 'content_block_start')).toHaveLength(1);

      const chatAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
      const chatOut = [
        ...chatAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
        ...chatAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      const chatToolStarts = parseSseBuffer(chatOut).events
        .filter((e) => e.data !== '[DONE]')
        .map((e) => JSON.parse(e.data))
        .flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [])
        .filter((tc: { id?: string }) => tc.id);
      expect(chatToolStarts).toHaveLength(1);
    }
  });

  it('tracks explicit call_ids across events without item id and keeps distinct calls separate when output_index or item id is omitted/reused', () => {
    const countCalls = (stream: string) => {
      const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
      const msgOut = [
        ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
        ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      const msgCount = parseSseBuffer(msgOut).events.filter((e) => e.event === 'content_block_start').length;

      const chatAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
      const chatOut = [
        ...chatAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
        ...chatAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      const chatCount = parseSseBuffer(chatOut).events
        .filter((e) => e.data !== '[DONE]')
        .map((e) => JSON.parse(e.data))
        .flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls ?? [])
        .filter((tc: { id?: string }) => tc.id).length;
      return { msgCount, chatCount };
    };

    // Table 1 row 1: added has no id; done and terminal carry call_id without item id -> 1 call.
    const addedNoId = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_t1', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":"a"}' })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_t1', model: 'example-model', status: 'completed', output: [{ type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    expect(countCalls(addedNoId)).toEqual({ msgCount: 1, chatCount: 1 });

    // Table 1 row 3: call_id changes from call_tmp to call_abc across done + terminal with no item id -> 1 call.
    const changedCallId = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_t2', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_tmp', name: 'lookup', arguments: '' } })}\n\n`
      + `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":"a"}' })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_t2', model: 'example-model', status: 'completed', output: [{ type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    expect(countCalls(changedCallId)).toEqual({ msgCount: 1, chatCount: 1 });

    // Table 2 row 1: two output_item.done calls with no output_index and no added -> 2 calls.
    const twoDoneNoIndex = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_t3', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"a":1}' } })}\n\n`
      + `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_b', name: 'other', arguments: '{"b":2}' } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_t3', model: 'example-model', status: 'completed', output: [], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    expect(countCalls(twoDoneNoIndex)).toEqual({ msgCount: 2, chatCount: 2 });

    // Table 2 row 3: two terminal-only calls sharing one item id -> 2 calls.
    const twoTerminalSharedItemId = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_t4', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_t4', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_same', call_id: 'call_a', name: 'lookup', arguments: '{"a":1}' }, { type: 'function_call', id: 'fc_same', call_id: 'call_b', name: 'other', arguments: '{"b":2}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;
    expect(countCalls(twoTerminalSharedItemId)).toEqual({ msgCount: 2, chatCount: 2 });
  });
});
