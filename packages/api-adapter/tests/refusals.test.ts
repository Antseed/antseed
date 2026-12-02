import { describe, expect, it } from 'vitest';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { json, responsesSse, translate } from './buffered-support.js';
import { sseEvents, translateChatStream, type TranslatedEvent } from './chat-stream-support.js';

const MESSAGES = 'anthropic-messages';
const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const REFUSAL = "I'm sorry, I can't help with that.";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const chatRefusal = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: REFUSAL }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
};

const responsesRefusal = {
  id: 'resp_1', object: 'response', model: 'example-model', status: 'completed', error: null, incomplete_details: null,
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: REFUSAL }] }],
  usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
};

const chunk = (delta: Record<string, unknown>, finishReason: string | null = null): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'example-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/** A Responses seller's stream that refuses, translated for a `to` client. */
function translateResponsesStream(to: ServiceApiProtocol, sse: string): TranslatedEvent[] {
  const adapter = createStreamingAdapter({ from: RESPONSES, to, fallbackModel: 'example-model' })!;
  let out = '';
  for (const piece of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(sse), done: true })) out += decoder.decode(piece.data);
  return sseEvents(out);
}

const responsesRefusalStream = responsesSse([
  ['response.created', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'in_progress', output: [] } }],
  ['response.output_item.added', { output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } }],
  ['response.content_part.added', { output_index: 0, item_id: 'msg_1', content_index: 0, part: { type: 'refusal', refusal: '' } }],
  ['response.refusal.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: "I'm sorry, " }],
  ['response.refusal.delta', { output_index: 0, item_id: 'msg_1', content_index: 0, delta: "I can't help with that." }],
  ['response.refusal.done', { output_index: 0, item_id: 'msg_1', content_index: 0, refusal: REFUSAL }],
  ['response.output_item.done', { output_index: 0, item: responsesRefusal.output[0] }],
  ['response.completed', { response: responsesRefusal }],
]);

describe('a model refusal reaches the client as a refusal, never as an empty answer', () => {
  it('a Chat seller\'s refusal reaches a Responses client as a refusal part', () => {
    const body = json(translate(CHAT, RESPONSES, 200, chatRefusal));
    expect(body.status).toBe('completed');
    expect(body.output).toEqual([expect.objectContaining({ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: REFUSAL }] })]);
  });

  it('a Chat seller\'s refusal reaches a Messages client as text that stops with refusal', () => {
    const body = json(translate(CHAT, MESSAGES, 200, chatRefusal));
    expect(body.content).toEqual([{ type: 'text', text: REFUSAL, citations: null }]);
    expect(body.stop_reason).toBe('refusal');
  });

  it('a Responses seller\'s refusal part reaches a Chat client as the message\'s refusal', () => {
    const body = json(translate(RESPONSES, CHAT, 200, responsesRefusal));
    expect(body.choices[0].message).toMatchObject({ content: null, refusal: REFUSAL });
    expect(body.choices[0].finish_reason).toBe('stop');
  });

  it('a Responses seller\'s refusal part reaches a Messages client as text that stops with refusal', () => {
    const body = json(translate(RESPONSES, MESSAGES, 200, responsesRefusal));
    expect(body.content).toEqual([{ type: 'text', text: REFUSAL, citations: null }]);
    expect(body.stop_reason).toBe('refusal');
  });

  it('a Chat answer message has refusal null when the model answered', () => {
    const body = json(translate(RESPONSES, CHAT, 200, {
      ...responsesRefusal,
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi.', annotations: [] }] }],
    }));
    expect(body.choices[0].message).toMatchObject({ content: 'Hi.', refusal: null });
  });

  it('a Chat stream built from a refusing JSON answer carries the refusal delta', () => {
    const response = translate(RESPONSES, CHAT, 200, responsesRefusal, { streamRequested: true });
    const deltas = sseEvents(decoder.decode(response.body)).map((event) => event.data.choices?.[0]?.delta ?? {});
    expect(deltas.map((delta) => delta.refusal ?? '').join('')).toBe(REFUSAL);
  });

  it('a Responses stream built from a refusing JSON answer streams the refusal part', () => {
    const response = translate(CHAT, RESPONSES, 200, chatRefusal, { streamRequested: true });
    const events = sseEvents(decoder.decode(response.body));
    expect(events.filter((event) => event.event === 'response.refusal.delta').map((event) => event.data.delta).join('')).toBe(REFUSAL);
    expect(events.find((event) => event.event === 'response.refusal.done')?.data.refusal).toBe(REFUSAL);
    expect(events.at(-1)?.data.response.output[0].content).toEqual([{ type: 'refusal', refusal: REFUSAL }]);
  });

  it('a Chat seller\'s streamed refusal reaches a Responses client as refusal events and a refusal part', () => {
    const events = translateChatStream(RESPONSES, [
      chunk({ role: 'assistant', content: null, refusal: '' }),
      chunk({ refusal: "I'm sorry, " }),
      chunk({ refusal: "I can't help with that." }),
      chunk({}, 'stop'),
    ]);
    expect(events.filter((event) => event.event === 'response.refusal.delta').map((event) => event.data.delta).join('')).toBe(REFUSAL);
    expect(events.find((event) => event.event === 'response.content_part.added')?.data.part).toEqual({ type: 'refusal', refusal: '' });
    expect(events.find((event) => event.event === 'response.refusal.done')?.data.refusal).toBe(REFUSAL);
    const completed = events.find((event) => event.event === 'response.completed')!;
    expect(completed.data.response.output).toEqual([expect.objectContaining({ type: 'message', content: [{ type: 'refusal', refusal: REFUSAL }] })]);
  });

  it('a Chat seller\'s streamed refusal reaches a Messages client as text that stops with refusal', () => {
    const events = translateChatStream(MESSAGES, [
      chunk({ role: 'assistant', content: null, refusal: '' }),
      chunk({ refusal: REFUSAL }),
      chunk({}, 'stop'),
    ]);
    const text = events.filter((event) => event.data.delta?.type === 'text_delta').map((event) => event.data.delta.text).join('');
    expect(text).toBe(REFUSAL);
    expect(events.find((event) => event.event === 'message_delta')?.data.delta.stop_reason).toBe('refusal');
  });

  it('a Responses seller\'s streamed refusal reaches a Chat client as refusal deltas', () => {
    const events = translateResponsesStream(CHAT, responsesRefusalStream);
    const deltas = events.map((event) => event.data.choices?.[0]?.delta ?? {});
    expect(deltas.map((delta) => delta.refusal ?? '').join('')).toBe(REFUSAL);
    expect(deltas.map((delta) => delta.content ?? '').join('')).toBe('');
  });

  it('a Responses seller\'s refusal sent only in its final response still reaches a Chat client', () => {
    const events = translateResponsesStream(CHAT, responsesSse([
      ['response.created', { response: { id: 'resp_1', object: 'response', model: 'example-model', status: 'in_progress', output: [] } }],
      ['response.completed', { response: responsesRefusal }],
    ]));
    const deltas = events.map((event) => event.data.choices?.[0]?.delta ?? {});
    expect(deltas.map((delta) => delta.refusal ?? '').join('')).toBe(REFUSAL);
  });

  it('a Responses seller\'s streamed refusal reaches a Messages client as text that stops with refusal', () => {
    const events = translateResponsesStream(MESSAGES, responsesRefusalStream);
    const text = events.filter((event) => event.data.delta?.type === 'text_delta').map((event) => event.data.delta.text).join('');
    expect(text).toBe(REFUSAL);
    expect(events.find((event) => event.event === 'message_delta')?.data.delta.stop_reason).toBe('refusal');
  });
});

describe('a Chat seller whose answer content is a list of parts', () => {
  it('reaches the client as the parts joined as they are, with no separator added', () => {
    const body = json(translate(CHAT, MESSAGES, 200, {
      ...chatRefusal,
      choices: [{ index: 0, message: { role: 'assistant', content: [{ type: 'text', text: 'Hel' }, { type: 'text', text: 'lo.' }] }, finish_reason: 'stop' }],
    }));
    expect(body.content).toEqual([{ type: 'text', text: 'Hello.', citations: null }]);
  });

  it('keeps a refusal part a refusal', () => {
    const body = json(translate(CHAT, RESPONSES, 200, {
      ...chatRefusal,
      choices: [{ index: 0, message: { role: 'assistant', content: [{ type: 'refusal', refusal: REFUSAL }] }, finish_reason: 'stop' }],
    }));
    expect(body.output[0].content).toEqual([{ type: 'refusal', refusal: REFUSAL }]);
  });
});
