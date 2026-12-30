import { describe, expect, it } from 'vitest';
import { WorkerStreamEndHold, workerStreamFailedEvent } from './worker-e2e.js';

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function hold(events: string[]): { passed: string; held: string } {
  const gate = new WorkerStreamEndHold();
  const passed = events.map((event) => dec(gate.push(enc(event)))).join('');
  return { passed, held: dec(gate.release()) };
}

describe('WorkerStreamEndHold', () => {
  it('passes deltas at once and holds a chat stream from its finish reason on', () => {
    const { passed, held } = hold([
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"completion_tokens":1}}\n\n',
      'data: [DONE]\n\n',
    ]);
    expect(passed).toBe('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    expect(held).toBe('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });

  it('holds the end of Anthropic and Responses streams, and errors', () => {
    expect(hold(['event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n', 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n', 'event: message_stop\ndata: {"type":"message_stop"}\n\n']))
      .toEqual({ passed: 'event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n', held: 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' });
    expect(hold(['data: {"type":"response.output_text.delta"}\n\n', 'data: {"type":"response.completed"}\n\n']).held).toBe('data: {"type":"response.completed"}\n\n');
    expect(hold(['data: {"error":{"message":"x"}}\n\n']).passed).toBe('');
  });

  it('splits events where a client would, whatever line breaks the worker used', () => {
    // A bare CR ends a line for SSE clients: [DONE] after one is still held.
    const { passed, held } = hold(['data: {"choices":[{"delta":{"content":"a"}}]}\r\rdata: [DONE]\r\r']);
    expect(passed).toBe('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
    expect(held).toBe('data: [DONE]\n\n');
    // A CRLF split across chunks is one line break.
    expect(hold(['event: message_stop\r', '\ndata: {}\r', '\n\r', '\n'])).toEqual({ passed: '', held: 'event: message_stop\ndata: {}\n\n' });
  });

  it('builds an error event every stream parser reads as a failure', () => {
    expect(dec(workerStreamFailedEvent('bad'))).toBe('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"bad"}}\n\n');
  });

  it('holds event-name-only terminal SSE frames matching the stream adapter', () => {
    const delta = 'event: response.output_text.delta\ndata: {"delta":"hi"}\n\n';
    const completedByEvent = 'event: response.completed\ndata: {"response":{"id":"resp_1","status":"completed"}}\n\n';
    expect(hold([delta, completedByEvent])).toEqual({ passed: delta, held: completedByEvent });

    const incompleteByEvent = 'event: response.incomplete\ndata: {"response":{"id":"resp_1","status":"incomplete"}}\n\n';
    expect(hold([delta, incompleteByEvent])).toEqual({ passed: delta, held: incompleteByEvent });

    const failedByEvent = 'event: response.failed\ndata: {"response":{"id":"resp_1","status":"failed"}}\n\n';
    expect(hold([delta, failedByEvent])).toEqual({ passed: delta, held: failedByEvent });

    const failedPlainText = 'event: response.failed\ndata: upstream died\n\n';
    expect(hold([delta, failedPlainText])).toEqual({ passed: delta, held: failedPlainText });

    const messageDeltaByEvent = 'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"}}\n\n';
    expect(hold(['event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hi"}}\n\n', messageDeltaByEvent])).toEqual({
      passed: 'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hi"}}\n\n',
      held: messageDeltaByEvent,
    });

    const stringError = 'data: {"error":"rate limited"}\n\n';
    expect(hold([delta, stringError])).toEqual({ passed: delta, held: stringError });

    for (const error of [null, {}, [], '']) {
      const emptyError = `data: ${JSON.stringify({ error })}\n\n`;
      expect(hold([delta, emptyError])).toEqual({ passed: delta, held: emptyError });
    }

    const nonTerminalDeltas = [
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}],"error":null}\n\n',
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}],"error":""}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":null}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":""}}\n\n',
    ];
    expect(hold(nonTerminalDeltas)).toEqual({ passed: nonTerminalDeltas.join(''), held: '' });
  });
});
