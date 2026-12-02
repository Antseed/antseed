import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { sseEvents } from './chat-stream-support.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const event = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

const MESSAGE = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Answer', annotations: [] }] };

/** A Responses seller's stream: a reasoning item written as `reasoning` gives it, then a message. */
function sellerStream(reasoning: { text?: string[]; summary?: string[] }): string[] {
  const item = {
    type: 'reasoning',
    id: 'rs_1',
    summary: reasoning.summary ? [{ type: 'summary_text', text: reasoning.summary.join('') }] : [],
    ...(reasoning.text ? { content: [{ type: 'reasoning_text', text: reasoning.text.join('') }] } : {}),
  };
  const at = { output_index: 0, item_id: 'rs_1' };
  return [
    event('response.created', { response: { id: 'resp_1', model: 'example-model', status: 'in_progress', output: [] } }),
    event('response.output_item.added', { output_index: 0, item: { ...item, summary: [], content: [] } }),
    ...(reasoning.text ?? []).map((delta) => event('response.reasoning_text.delta', { ...at, content_index: 0, delta })),
    ...(reasoning.summary ?? []).map((delta) => event('response.reasoning_summary_text.delta', { ...at, summary_index: 0, delta })),
    event('response.output_item.done', { output_index: 0, item }),
    event('response.output_item.added', { output_index: 1, item: { ...MESSAGE, status: 'in_progress', content: [] } }),
    event('response.output_text.delta', { output_index: 1, item_id: 'msg_1', content_index: 0, delta: 'Answer' }),
    event('response.output_item.done', { output_index: 1, item: MESSAGE }),
    event('response.completed', { response: { id: 'resp_1', model: 'example-model', status: 'completed', output: [item, MESSAGE], usage: { input_tokens: 1, output_tokens: 2 } } }),
  ];
}

function streamed(to: ServiceApiProtocol, frames: string[]): Array<Record<string, any>> {
  const adapter = createStreamingAdapter({ from: 'openai-responses', to, fallbackModel: 'example-model', includeReasoning: true })!;
  let sse = '';
  for (const frame of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(frame), done: false })) sse += decoder.decode(out.data);
  for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
  return sseEvents(sse).map((e) => e.data);
}

function buffered(to: ServiceApiProtocol, frames: string[]): Record<string, any> {
  const result = transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': 'text/event-stream' }, body: encoder.encode(frames.join('')) },
    { from: 'openai-responses', to, streamRequested: false, fallbackModel: 'example-model', includeReasoning: true },
  )!;
  return JSON.parse(decoder.decode(result.body)) as Record<string, any>;
}

/** The thinking a Messages client's stream gave, and the order of its block types. */
function messagesThinking(events: Array<Record<string, any>>): { thinking: string; blocks: string[] } {
  const blocks = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type as string);
  const thinking = events.filter((e) => e.delta?.type === 'thinking_delta').map((e) => e.delta.thinking as string).join('');
  return { thinking, blocks };
}

function chatReasoning(events: Array<Record<string, any>>): string {
  return events.map((e) => e.choices?.[0]?.delta?.reasoning_content).filter((text): text is string => typeof text === 'string').join('');
}

describe('a Responses seller\'s streamed reasoning', () => {
  const both = sellerStream({ text: ['Step one, ', 'step two'], summary: ['Summary.'] });

  it('reaches a Messages client as a thinking block before the text: the reasoning text, not its summary, once', () => {
    const { thinking, blocks } = messagesThinking(streamed('anthropic-messages', both));
    expect(thinking).toBe('Step one, step two');
    expect(blocks).toEqual(['thinking', 'text']);
    // As the same answer buffered gives it.
    expect(buffered('anthropic-messages', both).content[0]).toMatchObject({ type: 'thinking', thinking: 'Step one, step two' });
  });

  it('reaches a Chat client as reasoning_content deltas that join to the same text', () => {
    expect(chatReasoning(streamed('openai-chat-completions', both))).toBe('Step one, step two');
    expect(buffered('openai-chat-completions', both).choices[0].message.reasoning_content).toBe('Step one, step two');
  });

  it('gives the summary when the seller streams only a summary', () => {
    const summaryOnly = sellerStream({ summary: ['Short ', 'summary.'] });
    expect(messagesThinking(streamed('anthropic-messages', summaryOnly)).thinking).toBe('Short summary.');
    expect(chatReasoning(streamed('openai-chat-completions', summaryOnly))).toBe('Short summary.');
  });

  it('gives the reasoning of an item that came only whole, at its end', () => {
    const wholeOnly = sellerStream({});
    const item = { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'Whole thought.' }] };
    wholeOnly[2] = event('response.output_item.done', { output_index: 0, item });
    expect(messagesThinking(streamed('anthropic-messages', wholeOnly)).thinking).toBe('Whole thought.');
  });
});
