import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import { encoder, decoder, json, translate } from './buffered-support.js';

describe('tool arguments that are empty or not a JSON object', () => {
  const chatAnswer = (args: string) => ({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'example-model',
    choices: [{
      index: 0,
      finish_reason: 'tool_calls',
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: args } }] },
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });

  it('reach a Messages client as an empty input object in a whole answer', () => {
    for (const args of ['', '   ', '[1,2]', '"text"', '42', 'null']) {
      const body = json(translate('openai-chat-completions', 'anthropic-messages', 200, chatAnswer(args)));
      expect(body.content).toEqual([{ type: 'tool_use', id: 'call_1', name: 'look', input: {} }]);
    }
  });

  it('that are not JSON at all, in an answer nothing cut, reach a Messages client as a failure, never as a call', () => {
    const res = translate('openai-chat-completions', 'anthropic-messages', 200, chatAnswer('not json'));
    expect(res.statusCode).toBe(502);
    expect(json(res).type).toBe('error');
  });

  it('go to a Messages seller as an empty input object', () => {
    for (const args of ['', 'not json', '[1,2]']) {
      const transformed = transformRequest({
        requestId: 'r',
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json' },
        body: encoder.encode(JSON.stringify({
          model: 'example-model',
          messages: [
            { role: 'user', content: 'Look' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: args } }] },
            { role: 'tool', tool_call_id: 'call_1', content: 'done' },
          ],
        })),
      }, { from: 'openai-chat-completions', to: 'anthropic-messages' });
      const sent = JSON.parse(decoder.decode(transformed!.request.body)) as Record<string, any>;
      const toolUse = sent.messages.flatMap((m: Record<string, any>) => Array.isArray(m.content) ? m.content : [])
        .find((block: Record<string, any>) => block.type === 'tool_use');
      expect(toolUse.input).toEqual({});
    }
  });
});
