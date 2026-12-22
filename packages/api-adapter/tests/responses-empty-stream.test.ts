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
    const outcomeOf = (stream: string): unknown => {
      const adapter = createStreamingAdapter({ from: 'openai-chat-completions', to: 'openai-responses', fallbackModel: 'example-model' })!;
      adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false });
      const beforeEnd = adapter.outcome!();
      adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
      return [beforeEnd, adapter.outcome!()];
    };
    expect(outcomeOf(chunk({ role: 'assistant' }) + chunk({}, 'stop'))).toEqual([null, 'no_answer']);
    expect(outcomeOf(chunk({ role: 'assistant' }))).toEqual([null, 'cut_off']);
    expect(outcomeOf(chunk({ role: 'assistant', content: 'Hi.' }) + chunk({}, 'stop'))).toEqual([null, 'completed']);
    expect(outcomeOf(chunk({ role: 'assistant', content: 'Hi.' }))).toEqual([null, 'cut_off']);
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

  it('ends a stream that broke off before any answer as failed with an error outcome', () => {
    const stream = frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], usage: { input_tokens: 5, output_tokens: 0 } } })
      + 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n';
    const adapter = createStreamingAdapter({ from: 'anthropic-messages', to: 'openai-responses', fallbackModel: 'example-model' })!;
    const out = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(terminal(parseEvents(out)).map((e) => e.type)).toEqual(['response.failed']);
    expect(adapter.outcome!()).toBe('error');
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

    const terminalOnlyToolStream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_term_tool', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_term_tool', model: 'example-model', status: 'completed', output: [{ type: 'function_call', id: 'fc_call_9', call_id: 'call_9', name: 'lookup', arguments: '{"q":"a"}' }], usage: { input_tokens: 5, output_tokens: 4 } } })}\n\n`;

    const msgToolAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgToolOut = [
      ...msgToolAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(terminalOnlyToolStream), done: false }),
      ...msgToolAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(msgToolAdapter.outcome!()).toBe('completed');
    const msgToolEvents = parseSseBuffer(msgToolOut).events.map((e) => ({ event: e.event, data: JSON.parse(e.data) }));
    const msgToolStarts = msgToolEvents.filter((e) => e.event === 'content_block_start' && e.data.content_block?.type === 'tool_use');
    expect(msgToolStarts).toHaveLength(1);
    expect(msgToolStarts[0]!.data.content_block).toMatchObject({ id: 'call_9', name: 'lookup' });
    const msgToolArgs = msgToolEvents
      .filter((e) => e.event === 'content_block_delta' && e.data.delta?.type === 'input_json_delta')
      .map((e) => e.data.delta.partial_json)
      .join('');
    expect(msgToolArgs).toBe('{"q":"a"}');

    const chatToolAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatToolOut = [
      ...chatToolAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(terminalOnlyToolStream), done: false }),
      ...chatToolAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(chatToolAdapter.outcome!()).toBe('completed');
    const chatToolChunks = parseSseBuffer(chatToolOut).events
      .filter((e) => e.data !== '[DONE]')
      .map((e) => JSON.parse(e.data));
    const chatToolCalls = chatToolChunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
    expect(chatToolCalls.filter((tc: Record<string, unknown>) => tc.id)).toHaveLength(1);
    expect(chatToolCalls.find((tc: Record<string, unknown>) => tc.id)).toMatchObject({ id: 'call_9', function: { name: 'lookup' } });
    expect(chatToolCalls.map((tc: { function?: { arguments?: string } }) => tc.function?.arguments ?? '').join('')).toBe('{"q":"a"}');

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
    expect(parseSseBuffer(msgOut).events.filter((e) => e.event === 'content_block_start')).toHaveLength(1);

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

    // When visible text only arrives in the terminal message after a streamed whitespace prefix,
    // do not duplicate the leading whitespace.
    const wsPrefixWithVisibleTerminal = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ws_vis', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: '\n' })}\n\n`
      + `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ws_vis', model: 'example-model', status: 'completed', output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '\nVisible.' }] }], usage: { input_tokens: 5, output_tokens: 3 } } })}\n\n`;

    const msgVisAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgVisOut = [
      ...msgVisAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(wsPrefixWithVisibleTerminal), done: false }),
      ...msgVisAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const msgVisText = parseSseBuffer(msgVisOut).events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => JSON.parse(e.data).delta?.text ?? '')
      .join('');
    expect(msgVisText).toBe('\nVisible.');

    const chatVisAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatVisOut = [
      ...chatVisAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(wsPrefixWithVisibleTerminal), done: false }),
      ...chatVisAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    const chatVisText = parseSseBuffer(chatVisOut).events
      .filter((e) => e.data !== '[DONE]')
      .map((e) => JSON.parse(e.data).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(chatVisText).toBe('\nVisible.');
  });

  it('treats response.incomplete without an explicit status field as incomplete', () => {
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

  it('reports event: response.failed with non-JSON or empty data as an error, not a cutoff', () => {
    for (const raw of ['event: response.failed\ndata: upstream failed\n\n', 'event: response.failed\ndata: \n\n']) {
      const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(raw), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('error');
      const events = parseSseBuffer(out).events;
      expect(events.map((e) => e.event)).toContain('error');
      expect(events.map((e) => e.event)).not.toContain('message_stop');
      if (raw.includes('upstream failed')) {
        expect(out).toContain('upstream failed');
      }
    }
  });

  it('preserves unknown incomplete_details.reason so an empty response.incomplete is not treated as no_answer', () => {
    const buffered = transformResponseWithOutcome(
      {
        requestId: 'r',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({
          id: 'resp_custom',
          object: 'response',
          model: 'example-model',
          status: 'incomplete',
          incomplete_details: { reason: 'turn_limit' },
          output: [],
          usage: { input_tokens: 5, output_tokens: 0 },
        })),
      },
      { from: 'openai-responses', to: 'anthropic-messages', streamRequested: false, fallbackModel: 'example-model' },
    )!;
    expect(buffered.noAnswer).toBe(false);

    const bufferedNoDetails = transformResponseWithOutcome(
      {
        requestId: 'r',
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({
          id: 'resp_nodet_buf',
          object: 'response',
          model: 'example-model',
          status: 'incomplete',
          output: [],
          usage: { input_tokens: 5, output_tokens: 0 },
        })),
      },
      { from: 'openai-responses', to: 'anthropic-messages', streamRequested: false, fallbackModel: 'example-model' },
    )!;
    expect(bufferedNoDetails.noAnswer).toBe(false);

    const streamed = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_custom', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'resp_custom', model: 'example-model', status: 'incomplete', incomplete_details: { reason: 'turn_limit' }, output: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`;
    const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    adapter.adaptChunk({ requestId: 'r', data: encoder.encode(streamed), done: false });
    adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
    expect(adapter.outcome!()).toBe('incomplete');

    const streamedNoDetails = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_nodet', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
      + `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'resp_nodet', model: 'example-model', status: 'in_progress', output: [], usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`;
    const noDetailsAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    noDetailsAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(streamedNoDetails), done: false });
    noDetailsAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true });
    expect(noDetailsAdapter.outcome!()).toBe('incomplete');
  });

  it('recovers Responses output from response.output_item.done when response.incomplete has an empty output array', () => {
    const doneSnapshotStream = `event: response.output_item.done\ndata: ${JSON.stringify({
      type: 'response.output_item.done',
      output_index: 0,
      item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: '1\n2\n3', annotations: [] }] },
    })}\n\n`
      + `event: response.incomplete\ndata: ${JSON.stringify({
        type: 'response.incomplete',
        response: { id: 'resp_3', object: 'response', model: 'example-model', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 3, output_tokens: 16, total_tokens: 19 } },
      })}\n\n`;

    const msgAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'anthropic-messages', fallbackModel: 'example-model' })!;
    const msgOut = [
      ...msgAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(doneSnapshotStream), done: false }),
      ...msgAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(msgAdapter.outcome!()).toBe('incomplete');
    const msgText = parseSseBuffer(msgOut).events
      .filter((e) => e.event === 'content_block_delta')
      .map((e) => JSON.parse(e.data).delta?.text ?? '')
      .join('');
    expect(msgText).toBe('1\n2\n3');

    const chatAdapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const chatOut = [
      ...chatAdapter.adaptChunk({ requestId: 'r', data: encoder.encode(doneSnapshotStream), done: false }),
      ...chatAdapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((c) => decoder.decode(c.data)).join('');
    expect(chatAdapter.outcome!()).toBe('incomplete');
    const chatText = parseSseBuffer(chatOut).events
      .filter((e) => e.data !== '[DONE]')
      .map((e) => JSON.parse(e.data).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(chatText).toBe('1\n2\n3');
  });

  it('preserves a non-success null finish_reason in Chat translations when Responses incomplete omits or uses an unsupported reason', () => {
    for (const details of [undefined, { reason: 'turn_limit' }]) {
      const responseObj = {
        id: 'resp_inc_chat',
        object: 'response',
        model: 'example-model',
        status: 'incomplete',
        ...(details ? { incomplete_details: details } : {}),
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'Partial' }] }],
        usage: { input_tokens: 5, output_tokens: 2 },
      };

      const buffered = transformResponseWithOutcome(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(responseObj)) },
        { from: 'openai-responses', to: 'openai-chat-completions', streamRequested: false, fallbackModel: 'example-model' },
      )!;
      expect(JSON.parse(decoder.decode(buffered.response.body)).choices[0].finish_reason).toBeNull();

      const bufferedStream = transformResponseWithOutcome(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(responseObj)) },
        { from: 'openai-responses', to: 'openai-chat-completions', streamRequested: true, fallbackModel: 'example-model' },
      )!;
      const bufferedChunks = parseSseBuffer(decoder.decode(bufferedStream.response.body)).events
        .filter((e) => e.data !== '[DONE]')
        .map((e) => JSON.parse(e.data));
      expect(bufferedChunks.at(-1).choices[0].finish_reason).toBeNull();

      const stream = `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_inc_chat', model: 'example-model', status: 'in_progress', output: [] } })}\n\n`
        + `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial' })}\n\n`
        + `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: responseObj })}\n\n`;
      const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
      const out = [
        ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(stream), done: false }),
        ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
      ].map((c) => decoder.decode(c.data)).join('');
      expect(adapter.outcome!()).toBe('incomplete');
      const streamChunks = parseSseBuffer(out).events
        .filter((e) => e.data !== '[DONE]')
        .map((e) => JSON.parse(e.data));
      expect(streamChunks.at(-1).choices[0].finish_reason).toBeNull();
    }
  });
});
