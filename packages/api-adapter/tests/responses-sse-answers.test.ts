import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import { transformResponse } from '../src/response-transform.js';
import { decoder, encoder, json, responsesSse, translate } from './buffered-support.js';

describe('a Responses seller that streamed to a client that did not ask to stream', () => {
  const message = {
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'Hello there', annotations: [] }],
  };
  const completed = {
    id: 'resp_1',
    object: 'response',
    model: 'example-model',
    status: 'completed',
    output: [message],
    usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15, input_tokens_details: { cached_tokens: 8 } },
  };
  const sse = responsesSse([
    ['response.created', { response: { ...completed, status: 'in_progress', output: [] } }],
    ['response.output_item.added', { output_index: 0, item: { ...message, status: 'in_progress', content: [] } }],
    ['response.output_text.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'Hello there' }],
    ['response.output_item.done', { output_index: 0, item: message }],
    ['response.completed', { response: completed }],
  ]) + 'data: [DONE]\n\n';

  it('gets one JSON answer', () => {
    const chat = json(translate('openai-responses', 'openai-chat-completions', 200, sse, { contentType: 'text/event-stream' }));
    expect(chat.id).toBe('resp_1');
    expect(chat.choices[0].message.content).toBe('Hello there');
    expect(chat.choices[0].finish_reason).toBe('stop');
    expect(chat.usage).toMatchObject({ prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } });

    const messages = json(translate('openai-responses', 'anthropic-messages', 200, sse, { contentType: 'text/event-stream' }));
    expect(messages.content).toEqual([{ type: 'text', text: 'Hello there', citations: null }]);
    expect(messages.usage).toMatchObject({ input_tokens: 4, cache_read_input_tokens: 8, output_tokens: 3 });
  });

  it('takes the items from the stream when the final record lists none', () => {
    const bare = sse.replace(JSON.stringify({ type: 'response.completed', response: completed }), JSON.stringify({ type: 'response.completed', response: { ...completed, output: [] } }));
    const chat = json(translate('openai-responses', 'openai-chat-completions', 200, bare, { contentType: 'text/event-stream' }));
    expect(chat.choices[0].message.content).toBe('Hello there');
  });

  const textMessage = (id: string, text: string) => ({ ...message, id, content: [{ type: 'output_text', text, annotations: [] }] });

  it('keeps the stream\'s items in index order whatever indexes the seller sends', () => {
    const spread = responsesSse([
      ['response.output_item.done', { output_index: 500000000, item: textMessage('msg_2', 'second') }],
      ['response.output_item.done', { output_index: 7, item: textMessage('msg_1', 'first') }],
      ['response.completed', { response: { ...completed, output: [] } }],
    ]);
    // A test timeout cannot stop work that blocks the event loop, so the test times it.
    const started = performance.now();
    const messages = json(translate('openai-responses', 'anthropic-messages', 200, spread, { contentType: 'text/event-stream' }));
    expect(performance.now() - started).toBeLessThan(1000);
    expect(messages.content).toEqual([{ type: 'text', text: 'first', citations: null }, { type: 'text', text: 'second', citations: null }]);
  });

  it('keeps an item at a fractional index, as a live stream does', () => {
    const fractional = responsesSse([
      ['response.created', { response: { ...completed, status: 'in_progress', output: [] } }],
      ['response.output_item.added', { output_index: 0.5, item: { ...message, status: 'in_progress', content: [] } }],
      ['response.output_text.delta', { output_index: 0.5, item_id: 'msg_1', content_index: 0, delta: 'Hello there' }],
      ['response.output_item.done', { output_index: 0.5, item: message }],
      ['response.completed', { response: { ...completed, output: [] } }],
    ]);
    const chat = json(translate('openai-responses', 'openai-chat-completions', 200, fractional, { contentType: 'text/event-stream' }));
    expect(chat.choices[0].message.content).toBe('Hello there');

    const adapter = createStreamingAdapter({ from: 'openai-responses', to: 'openai-chat-completions', fallbackModel: 'example-model' })!;
    const streamed = [
      ...adapter.adaptChunk({ requestId: 'r', data: encoder.encode(fractional), done: false }),
      ...adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true }),
    ].map((chunk) => decoder.decode(chunk.data)).join('');
    const text = streamed.split('\n\n')
      .filter((block) => block.startsWith('data: {'))
      .map((block) => JSON.parse(block.slice('data: '.length)).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(text).toBe(chat.choices[0].message.content);
  });

  it('gets a cut answer as cut when the stream ended incomplete', () => {
    const incomplete = { ...completed, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } };
    const cutSse = sse.replace(JSON.stringify({ type: 'response.completed', response: completed }), JSON.stringify({ type: 'response.incomplete', response: incomplete }))
      .replace('event: response.completed', 'event: response.incomplete');
    const chat = json(translate('openai-responses', 'openai-chat-completions', 200, cutSse, { contentType: 'text/event-stream' }));
    expect(chat.choices[0].finish_reason).toBe('length');
  });

  it('gets an error when the seller sent an error event', () => {
    const errored = responsesSse([['error', { code: 'server_error', message: 'Something broke' }]]);
    const result = translate('openai-responses', 'openai-chat-completions', 200, errored, { contentType: 'text/event-stream' });
    expect(result.statusCode).toBe(502);
    expect(json(result).error).toMatchObject({ message: 'Something broke', code: 'server_error' });
  });

  it('gets an error when the stream ended before the answer finished', () => {
    const cut = responsesSse([
      ['response.created', { response: { ...completed, status: 'in_progress', output: [] } }],
      ['response.output_text.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: 'Hel' }],
    ]);
    const result = translate('openai-responses', 'anthropic-messages', 200, cut, { contentType: 'text/event-stream' });
    expect(result.statusCode).toBe(502);
    expect(json(result).type).toBe('error');
  });

  const failed = {
    id: 'resp_1',
    object: 'response',
    model: 'example-model',
    status: 'failed',
    error: { code: 'server_error', message: 'The model failed to answer' },
    output: [],
    usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
  };

  it("fails a buffered stream's response.failed the way a JSON failed answer fails", () => {
    // The stream's response.failed and the buffered answer read one failure.
    const sse = responsesSse([
      ['response.created', { response: { ...failed, status: 'in_progress', error: null } }],
      ['response.failed', { response: failed }],
    ]);
    const result = translate('openai-responses', 'openai-chat-completions', 200, sse, { contentType: 'text/event-stream' });
    expect(result.statusCode).toBe(502);
    expect(json(result).error).toMatchObject({ message: 'The model failed to answer', code: 'server_error' });
  });
});

describe('a Messages or Chat seller that streamed to a client that did not ask to stream', () => {
  const event = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...data })}\n\n`;
  const chatFrame = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: 'example-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const sseAnswer = (from: 'anthropic-messages' | 'openai-chat-completions', to: 'openai-chat-completions' | 'openai-responses' | 'anthropic-messages', sse: string) =>
    json(translate(from, to, 200, sse, { contentType: 'text/event-stream' }));

  it('a buffered Messages stream\'s call with no input reaches Chat and Responses with arguments {}', () => {
    // The streaming guide's own call opens with `input: {}` and a first delta of `partial_json: ""`; a call with
    // no parameters gets no other delta.
    const sse = [
      event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: {} } }),
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '' } }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
      event('message_stop', {}),
    ].join('');
    const chat = sseAnswer('anthropic-messages', 'openai-chat-completions', sse);
    expect(chat.choices[0].message.tool_calls[0].function).toEqual({ name: 'get_time', arguments: '{}' });
    expect(JSON.parse(chat.choices[0].message.tool_calls[0].function.arguments)).toEqual({});
    const responses = sseAnswer('anthropic-messages', 'openai-responses', sse);
    const call = responses.output.find((item: Record<string, unknown>) => item.type === 'function_call');
    expect(call).toMatchObject({ name: 'get_time', arguments: '{}' });
  });

  const messageStart = (usage: Record<string, unknown>) => event('message_start', {
    message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content: [], stop_reason: null, stop_sequence: null, usage },
  });
  const textBlock = [
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello' } }),
    event('content_block_stop', { index: 0 }),
  ].join('');

  it('a buffered Messages stream keeps the opening input and cache counts its message_delta reports as null', () => {
    // MessageDeltaUsage types the input and cache counts `number | null`; a null is no count, not a zero.
    const sse = [
      messageStart({ input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 5000, output_tokens: 1 }),
      textBlock,
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 42 } }),
      event('message_stop', {}),
    ].join('');
    const chat = sseAnswer('anthropic-messages', 'openai-chat-completions', sse);
    expect(chat.usage).toMatchObject({ prompt_tokens: 6500, completion_tokens: 42, prompt_tokens_details: { cached_tokens: 5000 } });
    const responses = sseAnswer('anthropic-messages', 'openai-responses', sse);
    expect(responses.usage).toMatchObject({ input_tokens: 6500, output_tokens: 42, input_tokens_details: { cached_tokens: 5000, cache_write_tokens: 300 } });
  });

  it('a buffered Messages stream takes its counts from the last message_delta, as each is cumulative', () => {
    const sse = [
      messageStart({ input_tokens: 1200, output_tokens: 1 }),
      textBlock,
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }),
      event('message_delta', { delta: {}, usage: { output_tokens: 42 } }),
      event('message_stop', {}),
    ].join('');
    const chat = sseAnswer('anthropic-messages', 'openai-chat-completions', sse);
    expect(chat.usage).toMatchObject({ prompt_tokens: 1200, completion_tokens: 42, total_tokens: 1242 });
    expect(chat.choices[0].message.content).toBe('Hello');
    // A stream that reported its stop_reason but sent no message_stop still answered.
    const unstopped = [messageStart({ input_tokens: 1200, output_tokens: 1 }), textBlock, event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } })].join('');
    const answer = sseAnswer('anthropic-messages', 'openai-chat-completions', unstopped);
    expect(answer.choices[0].message.content).toBe('Hello');
    expect(answer.usage).toMatchObject({ completion_tokens: 10 });
  });

  it('a buffered Chat stream that repeats a call\'s name in each delta keeps it once', () => {
    const sse = [
      chatFrame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
      chatFrame({ tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: '{"city":' } }] }),
      chatFrame({ tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: '"Oslo"}' } }] }),
      chatFrame({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ].join('');
    const messages = sseAnswer('openai-chat-completions', 'anthropic-messages', sse);
    expect(messages.content.find((block: Record<string, unknown>) => block.type === 'tool_use')).toMatchObject({ name: 'get_weather', input: { city: 'Oslo' } });
    const responses = sseAnswer('openai-chat-completions', 'openai-responses', sse);
    expect(responses.output.find((item: Record<string, unknown>) => item.type === 'function_call')).toMatchObject({ name: 'get_weather', arguments: '{"city":"Oslo"}' });
  });

  it('a buffered Chat stream reads reasoning as the JSON answer does: one field, and no encrypted reasoning', () => {
    // A client that takes the model's reasoning gets it as thinking.
    const reasoningOf = (body: string, contentType = 'text/event-stream'): string | undefined => {
      const result = transformResponse(
        { requestId: 'r', statusCode: 200, headers: { 'content-type': contentType }, body: encoder.encode(body) },
        { from: 'openai-chat-completions', to: 'anthropic-messages', streamRequested: false, fallbackModel: 'example-model', includeReasoning: true },
      )!;
      return json(result).content.find((block: Record<string, unknown>) => block.type === 'thinking')?.thinking;
    };
    // A server that sends both fields sends the same text twice.
    const both = [chatFrame({ role: 'assistant', reasoning_content: 'think', reasoning: 'think' }), chatFrame({ content: 'Hi' }), chatFrame({}, 'stop'), 'data: [DONE]\n\n'].join('');
    expect(reasoningOf(both)).toBe('think');
    // An encrypted reasoning item is never thinking text, flagged or marked.
    const flagged = [chatFrame({ role: 'assistant', reasoning_content: 'gAAAAblob', reasoning_encrypted: true }), chatFrame({ content: 'Hi' }), chatFrame({}, 'stop'), 'data: [DONE]\n\n'].join('');
    expect(reasoningOf(flagged)).toBeUndefined();
    const marked = [chatFrame({ role: 'assistant', reasoning: 'Plan first. __ENCRYPTED_' }), chatFrame({ reasoning: 'REASONING__gAAAAblob' }), chatFrame({ content: 'Hi' }), chatFrame({}, 'stop'), 'data: [DONE]\n\n'].join('');
    expect(reasoningOf(marked)).toBe('Plan first. ');
    // The same answers as one JSON body and as the live stream read alike.
    const jsonAnswer = { id: 'chatcmpl-1', object: 'chat.completion', model: 'example-model', choices: [{ index: 0, message: { role: 'assistant', content: 'Hi', reasoning_content: 'think', reasoning: 'think' }, finish_reason: 'stop' }] };
    expect(reasoningOf(JSON.stringify(jsonAnswer), 'application/json')).toBe('think');
  });
});
