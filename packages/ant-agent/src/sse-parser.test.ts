import { describe, expect, it } from 'vitest';
import { parseSSEResponse } from './sse-parser.js';

const encode = (text: string) => new TextEncoder().encode(text);

// The SSE format makes the space after a field's colon optional, and a field
// may span several `data` lines that join with a line feed.
describe('parseSSEResponse reads fields with or without a space after the colon', () => {
  it('reads a Chat Completions stream without the space', () => {
    const body = parseSSEResponse(encode(
      'data:{"id":"c1","model":"m","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n'
        + 'data:{"id":"c1","model":"m","choices":[{"index":0,"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n'
        + 'data:[DONE]\n\n',
    ), 'openai');
    expect(body).toEqual({
      id: 'c1',
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
    });
  });

  it('reads an Anthropic Messages stream without the space', () => {
    const body = parseSSEResponse(encode(
      'event:message_start\ndata:{"type":"message_start","message":{"id":"msg_1","model":"m"}}\n\n'
        + 'event:content_block_start\ndata:{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
        + 'event:content_block_delta\ndata:{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n'
        + 'event:content_block_stop\ndata:{"type":"content_block_stop","index":0}\n\n'
        + 'event:message_delta\ndata:{"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
        + 'event:message_stop\ndata:{"type":"message_stop"}\n\n',
    ), 'anthropic');
    expect(body.id).toBe('msg_1');
    expect(body.content).toEqual([{ type: 'text', text: 'Hi' }]);
    expect(body.stop_reason).toBe('end_turn');
  });

  it('reads a Responses stream without the space', () => {
    const completed = { id: 'resp_1', object: 'response', model: 'm', status: 'completed', output: [{ type: 'message', content: [] }] };
    const body = parseSSEResponse(encode(
      `event:response.completed\ndata:${JSON.stringify({ type: 'response.completed', sequence_number: 3, response: completed })}\n\n`,
    ), 'openai-responses');
    expect(body.id).toBe('resp_1');
    expect(body.status).toBe('completed');
  });

  it('joins an event whose data spans several lines', () => {
    const body = parseSSEResponse(encode(
      'event: message_start\ndata: {"type":"message_start",\ndata: "message":{"id":"msg_2","model":"m"}}\n\n'
        + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    ), 'anthropic');
    expect(body.id).toBe('msg_2');
    expect(body.stop_reason).toBe('end_turn');
  });
});
