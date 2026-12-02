import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { transformRequest } from '../src/request-transform.js';
import { decoder, encoder, json, translate } from './buffered-support.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

const chatAnswer = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1', object: 'chat.completion', created: 1_700_000_000, model: 'example-model',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hi', ...message }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  ...extra,
});

const messagesAnswer = (content: unknown[], extra: Record<string, unknown> = {}) => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'example-model', content, stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 4 }, ...extra,
});

describe('every field the client API types an answer with (AS29, AB8)', () => {
  it('a Responses answer echoes the request it answers', () => {
    const request = transformRequest({
      requestId: 'r', method: 'POST', path: '/v1/responses', headers: {},
      body: encoder.encode(JSON.stringify({ model: 'm', input: 'hi', instructions: 'Be brief.', temperature: 0.4, metadata: { a: 'b' }, tools: [{ type: 'function', name: 'f', parameters: { type: 'object' } }], tool_choice: 'auto' })),
    }, { from: RESPONSES, to: CHAT })!;
    const answer = JSON.parse(decoder.decode(transformResponse(
      { requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(chatAnswer({}))) },
      { from: CHAT, to: RESPONSES, fallbackModel: 'm', responseEcho: request.responseEcho },
    )!.body));
    expect(answer).toMatchObject({ instructions: 'Be brief.', temperature: 0.4, metadata: { a: 'b' }, tool_choice: 'auto', parallel_tool_calls: true, top_p: null });
    expect(answer.tools).toHaveLength(1);
  });

  it('a Responses answer without request facts still has each field', () => {
    const answer = json(translate(CHAT, RESPONSES, 200, chatAnswer({})));
    expect(answer).toMatchObject({ tools: [], tool_choice: 'auto', parallel_tool_calls: true, instructions: null, metadata: {}, temperature: null, top_p: null });
  });

  it('a Chat choice has logprobs, and a Messages usage its nullable fields', () => {
    expect(json(translate(MESSAGES, CHAT, 200, messagesAnswer([{ type: 'text', text: 'Hi' }]))).choices[0].logprobs).toBeNull();
    expect(json(translate(CHAT, MESSAGES, 200, chatAnswer({}))).usage).toEqual({
      input_tokens: 3, output_tokens: 4, cache_creation_input_tokens: null, cache_read_input_tokens: null,
      cache_creation: null, server_tool_use: null, service_tier: null,
    });
  });
});

describe('usage the seller never reported (AS28, AB10a)', () => {
  it('is left out rather than reported as zero, and a reported zero is kept', () => {
    const { usage: _usage, ...noUsage } = chatAnswer({});
    expect(json(translate(CHAT, RESPONSES, 200, noUsage))).not.toHaveProperty('usage');
    expect(json(translate(MESSAGES, CHAT, 200, { ...messagesAnswer([{ type: 'text', text: 'Hi' }]), usage: undefined }))).not.toHaveProperty('usage');
    expect(json(translate(CHAT, RESPONSES, 200, chatAnswer({}, { usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }))).usage).toMatchObject({ input_tokens: 0, output_tokens: 0 });
  });
});

describe('a refusal and the order of an answer\'s parts (AB12, AB13a)', () => {
  it('gives a Messages refusal\'s explanation as the refusal, without the partial output it stopped', () => {
    const body = json(translate(MESSAGES, CHAT, 200, messagesAnswer([{ type: 'text', text: 'Here is how to' }], {
      stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber', explanation: 'This request was declined.' },
    })));
    expect(body.choices[0].message).toMatchObject({ content: null, refusal: 'This request was declined.' });
    expect(body.choices[0].finish_reason).toBe('content_filter');
  });

  it('keeps a Responses message\'s parts in the order the seller wrote them', () => {
    const body = json(translate(RESPONSES, MESSAGES, 200, {
      id: 'resp_1', object: 'response', status: 'completed', model: 'm',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [
        { type: 'output_text', text: 'A', annotations: [] }, { type: 'refusal', refusal: 'R' }, { type: 'output_text', text: 'B', annotations: [] },
      ] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
    expect(body.content.map((block: { text: string }) => block.text)).toEqual(['A', 'R', 'B']);
  });
});

describe('a Responses seller\'s reasoning (AS20a, AB15)', () => {
  const answer = {
    id: 'resp_1', object: 'response', status: 'completed', model: 'm',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'Think.' }] },
      { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Answer.', annotations: [] }] },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  it('reaches a Chat and a Messages client that asked for it', () => {
    const chat = JSON.parse(decoder.decode(transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(answer)) }, { from: RESPONSES, to: CHAT, includeReasoning: true })!.body));
    expect(chat.choices[0].message.reasoning_content).toBe('Think.');
    const messages = JSON.parse(decoder.decode(transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(answer)) }, { from: RESPONSES, to: MESSAGES, includeReasoning: true })!.body));
    expect(messages.content[0]).toMatchObject({ type: 'thinking', thinking: 'Think.' });
  });

  it('is streamed as reasoning_text events when a whole answer is streamed to a Responses client', () => {
    const sse = decoder.decode(transformResponse({ requestId: 'r', statusCode: 200, headers: {}, body: encoder.encode(JSON.stringify(chatAnswer({ reasoning_content: 'Hmm.' }))) }, { from: CHAT, to: RESPONSES, includeReasoning: true, streamRequested: true })!.body);
    expect(sse).toContain('event: response.reasoning_text.delta');
    expect(sse).toContain('event: response.reasoning_text.done');
  });
});

describe('citations, creation time and refusals after think markup (AS26b, AB24, NE9)', () => {
  it('carries URL citations between Responses and Chat', () => {
    const citation = { type: 'url_citation', start_index: 0, end_index: 5, title: 'Example', url: 'https://example.com' };
    const chat = json(translate(RESPONSES, CHAT, 200, {
      id: 'resp_1', object: 'response', status: 'completed', model: 'm',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'Hello', annotations: [citation] }] }],
    }));
    expect(chat.choices[0].message.annotations).toEqual([{ type: 'url_citation', url_citation: { start_index: 0, end_index: 5, title: 'Example', url: 'https://example.com' } }]);
    const responses = json(translate(CHAT, RESPONSES, 200, chatAnswer({ content: 'Hello', annotations: [{ type: 'url_citation', url_citation: { start_index: 0, end_index: 5, title: 'Example', url: 'https://example.com' } }] })));
    expect(responses.output[0].content[0].annotations).toEqual([citation]);
  });

  it('keeps the time the seller created its answer', () => {
    expect(json(translate(CHAT, RESPONSES, 200, chatAnswer({}))).created_at).toBe(1_700_000_000);
    expect(json(translate(RESPONSES, CHAT, 200, { id: 'resp_1', object: 'response', status: 'completed', created_at: 1_600_000_000, model: 'm', output: [] })).created).toBe(1_600_000_000);
  });

  it('releases held think markup before a refusal', () => {
    const body = json(translate(CHAT, MESSAGES, 200, chatAnswer({ content: '<think', refusal: 'No.' })));
    expect(body.content.map((block: { text: string }) => block.text)).toEqual(['<think', 'No.']);
  });
});
