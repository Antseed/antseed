import { describe, expect, it } from 'vitest';
import { json, translate } from './buffered-support.js';

describe('the text of one Responses message', () => {
  it('is its parts joined as they are, without inserted newlines', () => {
    const body = {
      id: 'resp_1',
      object: 'response',
      model: 'example-model',
      status: 'completed',
      output: [{
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [
          { type: 'output_text', text: 'Hello, ', annotations: [] },
          { type: 'output_text', text: 'world', annotations: [] },
        ],
      }],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    };
    expect(json(translate('openai-responses', 'openai-chat-completions', 200, body)).choices[0].message.content).toBe('Hello, world');
    expect(json(translate('openai-responses', 'anthropic-messages', 200, body)).content).toEqual([{ type: 'text', text: 'Hello, world', citations: null }]);
  });
});
