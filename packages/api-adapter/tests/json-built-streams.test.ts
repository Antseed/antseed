import { describe, expect, it } from 'vitest';
import { sseEvents } from './chat-stream-support.js';
import { decoder, json, translate } from './buffered-support.js';

describe('a stream built from a seller\'s JSON answer', () => {
  const responsesAnswer = {
    id: 'resp_1',
    object: 'response',
    model: 'example-model',
    status: 'completed',
    output: [
      { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Looking', annotations: [] }] },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'look', arguments: '{"at":"x"}', status: 'completed' },
    ],
    usage: { input_tokens: 100, output_tokens: 7, total_tokens: 107, input_tokens_details: { cached_tokens: 60 } },
  };

  it('carries the Chat answer\'s id, finish_reason and usage with the cache split', () => {
    const answer = json(translate('openai-responses', 'openai-chat-completions', 200, responsesAnswer));
    const events = sseEvents(decoder.decode(translate('openai-responses', 'openai-chat-completions', 200, responsesAnswer, { streamRequested: true }).body));
    const last = events.at(-1)!.data;
    for (const { data } of events) {
      expect(data.id).toBe(answer.id);
      expect(data.model).toBe(answer.model);
    }
    expect(last.choices[0].finish_reason).toBe(answer.choices[0].finish_reason);
    expect(last.usage).toEqual(answer.usage);
    expect(last.usage.prompt_tokens_details).toEqual({ cached_tokens: 60 });
  });

  it('carries the Messages answer\'s id, stop_reason and usage with the cache split', () => {
    const answer = json(translate('openai-responses', 'anthropic-messages', 200, responsesAnswer));
    const events = sseEvents(decoder.decode(translate('openai-responses', 'anthropic-messages', 200, responsesAnswer, { streamRequested: true }).body));
    const start = events.find((e) => e.event === 'message_start')!.data.message;
    const delta = events.find((e) => e.event === 'message_delta')!.data;
    expect(start.id).toBe(answer.id);
    // The output's breakdown comes with the end.
    const { output_tokens_details: _outputDetails, ...inputUsage } = answer.usage;
    expect(start.usage).toEqual({ ...inputUsage, output_tokens: 0 });
    expect(delta.delta.stop_reason).toBe(answer.stop_reason);
    expect(delta.usage).toEqual(answer.usage);
    expect(answer.usage).toMatchObject({ input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 7 });
  });

  it('ends a Chat stream with the finish_reason its JSON answer has when the seller named none', () => {
    const messagesAnswer = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'example-model',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'look', input: {} }],
      stop_reason: null,
      usage: { input_tokens: 5, output_tokens: 2 },
    };
    const answer = json(translate('anthropic-messages', 'openai-chat-completions', 200, messagesAnswer));
    const events = sseEvents(decoder.decode(translate('anthropic-messages', 'openai-chat-completions', 200, messagesAnswer, { streamRequested: true }).body));
    expect(answer.choices[0].finish_reason).toBe('tool_calls');
    expect(events.at(-1)!.data.choices[0].finish_reason).toBe(answer.choices[0].finish_reason);
  });
});

