import { describe, expect, it } from 'vitest';
import { json, responsesSse, translate } from './buffered-support.js';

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
    expect(messages.content).toEqual([{ type: 'text', text: 'Hello there' }]);
    expect(messages.usage).toMatchObject({ input_tokens: 4, cache_read_input_tokens: 8, output_tokens: 3 });
  });

  it('takes the items from the stream when the final record lists none', () => {
    const bare = sse.replace(JSON.stringify({ type: 'response.completed', response: completed }), JSON.stringify({ type: 'response.completed', response: { ...completed, output: [] } }));
    const chat = json(translate('openai-responses', 'openai-chat-completions', 200, bare, { contentType: 'text/event-stream' }));
    expect(chat.choices[0].message.content).toBe('Hello there');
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

  it('fails the same way streamed', () => {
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
