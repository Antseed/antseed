import { describe, expect, it } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import { createStreamingAdapter } from '../src/stream-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';
import { sseEvents } from './chat-stream-support.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';

// The log probabilities of the answer `Hi!`, as both OpenAI APIs give them (the same fields in each).
const LOGPROBS = [
  { token: 'Hi', logprob: -0.1, bytes: [72, 105], top_logprobs: [{ token: 'Hi', logprob: -0.1, bytes: [72, 105] }, { token: 'Hello', logprob: -2.5, bytes: [72, 101, 108, 108, 111] }] },
  { token: '!', logprob: -0.01, bytes: [33], top_logprobs: [{ token: '!', logprob: -0.01, bytes: [33] }] },
];

const CHAT_ANSWER = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hi!', refusal: null }, logprobs: { content: LOGPROBS, refusal: null } }],
  usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
};

const RESPONSES_ANSWER = {
  id: 'resp_1', object: 'response', created_at: 1, model: 'example-model', status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hi!', annotations: [], logprobs: LOGPROBS }] }],
  usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
};

const chatFrame = (choice: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'example-model', choices: [{ index: 0, finish_reason: null, ...choice }] })}\n\n`;

const CHAT_SSE = [
  chatFrame({ delta: { role: 'assistant', content: '' } }),
  chatFrame({ delta: { content: 'Hi' }, logprobs: { content: [LOGPROBS[0]], refusal: null } }),
  chatFrame({ delta: { content: '!' }, logprobs: { content: [LOGPROBS[1]], refusal: null } }),
  chatFrame({ delta: {}, finish_reason: 'stop' }),
  'data: [DONE]\n\n',
];

const responsesEvent = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const at = { output_index: 0, item_id: 'msg_1', content_index: 0 };
const RESPONSES_SSE = [
  responsesEvent('response.created', { response: { ...RESPONSES_ANSWER, status: 'in_progress', output: [] } }),
  responsesEvent('response.output_item.added', { output_index: 0, item: { ...RESPONSES_ANSWER.output[0], status: 'in_progress', content: [] } }),
  responsesEvent('response.content_part.added', { ...at, part: { type: 'output_text', text: '', annotations: [], logprobs: [] } }),
  responsesEvent('response.output_text.delta', { ...at, delta: 'Hi', logprobs: [LOGPROBS[0]] }),
  responsesEvent('response.output_text.delta', { ...at, delta: '!', logprobs: [LOGPROBS[1]] }),
  responsesEvent('response.output_text.done', { ...at, text: 'Hi!', logprobs: LOGPROBS }),
  responsesEvent('response.output_item.done', { output_index: 0, item: RESPONSES_ANSWER.output[0] }),
  responsesEvent('response.completed', { response: RESPONSES_ANSWER }),
];

function buffered(from: ServiceApiProtocol, to: ServiceApiProtocol, body: string, streamRequested = false): Uint8Array {
  const result = transformResponse(
    { requestId: 'r', statusCode: 200, headers: { 'content-type': body.startsWith('{') ? 'application/json' : 'text/event-stream' }, body: encoder.encode(body) },
    { from, to, streamRequested, fallbackModel: 'example-model' },
  );
  expect(result).not.toBeNull();
  expect(result!.statusCode).toBe(200);
  return result!.body;
}

function live(from: ServiceApiProtocol, to: ServiceApiProtocol, frames: string[]): Array<Record<string, any>> {
  const adapter = createStreamingAdapter({ from, to, fallbackModel: 'example-model' })!;
  let sse = '';
  for (const frame of frames) for (const out of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(frame), done: false })) sse += decoder.decode(out.data);
  for (const out of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) sse += decoder.decode(out.data);
  return sseEvents(sse).map((e) => e.data);
}

const parsed = (body: Uint8Array): Record<string, any> => JSON.parse(decoder.decode(body)) as Record<string, any>;
const responsesOutputLogprobs = (answer: Record<string, any>): unknown => answer.output.find((item: { type: string }) => item.type === 'message').content[0].logprobs;

describe('the log probabilities a client asked for', () => {
  it('reach a Chat client from a Responses seller\'s JSON answer', () => {
    expect(parsed(buffered(RESPONSES, CHAT, JSON.stringify(RESPONSES_ANSWER))).choices[0].logprobs).toEqual({ content: LOGPROBS, refusal: null });
  });

  it('reach a Responses client from a Chat seller\'s JSON answer', () => {
    expect(responsesOutputLogprobs(parsed(buffered(CHAT, RESPONSES, JSON.stringify(CHAT_ANSWER))))).toEqual(LOGPROBS);
  });

  it('reach a Chat client from a Responses seller\'s stream read whole', () => {
    expect(parsed(buffered(RESPONSES, CHAT, RESPONSES_SSE.join(''))).choices[0].logprobs).toEqual({ content: LOGPROBS, refusal: null });
  });

  it('reach a Responses client from a Chat seller\'s stream read whole', () => {
    expect(responsesOutputLogprobs(parsed(buffered(CHAT, RESPONSES, CHAT_SSE.join(''))))).toEqual(LOGPROBS);
  });

  it('reach a streaming client from a whole answer', () => {
    const chatEvents = sseEvents(decoder.decode(buffered(RESPONSES, CHAT, JSON.stringify(RESPONSES_ANSWER), true))).map((e) => e.data);
    expect(chatEvents.flatMap((e) => e.choices?.[0]?.logprobs?.content ?? [])).toEqual(LOGPROBS);
    const responsesEvents = sseEvents(decoder.decode(buffered(CHAT, RESPONSES, JSON.stringify(CHAT_ANSWER), true))).map((e) => e.data);
    expect(responsesEvents.filter((e) => e.type === 'response.output_text.delta').flatMap((e) => e.logprobs)).toEqual(LOGPROBS);
    expect(responsesOutputLogprobs(responsesEvents.find((e) => e.type === 'response.completed')!.response)).toEqual(LOGPROBS);
  });

  it('reach a client of the other API from a live stream', () => {
    const chatEvents = live(RESPONSES, CHAT, RESPONSES_SSE);
    expect(chatEvents.flatMap((e) => e.choices?.[0]?.logprobs?.content ?? [])).toEqual(LOGPROBS);
    const responsesEvents = live(CHAT, RESPONSES, CHAT_SSE);
    expect(responsesEvents.filter((e) => e.type === 'response.output_text.delta').flatMap((e) => e.logprobs)).toEqual(LOGPROBS);
    expect(responsesOutputLogprobs(responsesEvents.find((e) => e.type === 'response.completed')!.response)).toEqual(LOGPROBS);
  });
});

describe('log probabilities of a Chat stream that leaks think markup, toward a Responses client', () => {
  const token = (text: string) => ({ token: text, logprob: -0.5, bytes: [...encoder.encode(text)], top_logprobs: [] });
  const frames = (tokens: string[]) => [
    chatFrame({ delta: { role: 'assistant', content: '' } }),
    ...tokens.map((text) => chatFrame({ delta: { content: text }, logprobs: { content: [token(text)], refusal: null } })),
    chatFrame({ delta: {}, finish_reason: 'stop' }),
    'data: [DONE]\n\n',
  ];
  // Frame by frame, or all in one chunk, as a seller's bytes may arrive.
  const translateStream = (sse: string[], whole: boolean) => {
    const adapter = createStreamingAdapter({ from: CHAT, to: RESPONSES, fallbackModel: 'example-model', includeReasoning: true })!;
    let out = '';
    for (const frame of whole ? [sse.join('')] : sse) for (const piece of adapter.adaptChunk({ requestId: 'r', data: encoder.encode(frame), done: false })) out += decoder.decode(piece.data);
    for (const piece of adapter.adaptChunk({ requestId: 'r', data: new Uint8Array(0), done: true })) out += decoder.decode(piece.data);
    return sseEvents(out);
  };
  const tokensOf = (logprobs: Array<{ token: string }>) => logprobs.map((entry) => entry.token);

  for (const [name, tokens] of [
    ['a leading think block', ['<think>', 'plan', '</think>', '\n\n', 'Answer']],
    ['a lone leading closing tag', ['</think>', '\n\n', 'Answer']],
  ] as const) {
    for (const whole of [false, true]) it(`gives the answer text only its own tokens after ${name}${whole ? ', all in one chunk' : ''}`, () => {
      const events = translateStream(frames([...tokens]), whole);
      const deltas = events.filter((e) => e.data.type === 'response.output_text.delta');
      expect(deltas.map((e) => e.data.delta).join('')).toBe('Answer');
      expect(deltas.flatMap((e) => tokensOf(e.data.logprobs))).toEqual(['Answer']);
      const done = events.find((e) => e.data.type === 'response.output_text.done')!;
      expect(tokensOf(done.data.logprobs)).toEqual(['Answer']);
      const completed = events.find((e) => e.data.type === 'response.completed')!;
      const part = completed.data.response.output.find((item: Record<string, any>) => item.type === 'message').content[0];
      expect(tokensOf(part.logprobs)).toEqual(['Answer']);
    });
  }

  for (const whole of [false, true]) {
    it(`keeps the tokens of text held while it could have been a tag${whole ? ', all in one chunk' : ''}`, () => {
      const events = translateStream(frames(['<', 'b>', ' bold']), whole);
      const deltas = events.filter((e) => e.data.type === 'response.output_text.delta');
      expect(deltas.map((e) => e.data.delta).join('')).toBe('<b> bold');
      expect(deltas.flatMap((e) => tokensOf(e.data.logprobs))).toEqual(['<', 'b>', ' bold']);
    });
  }
});

describe('log probabilities of a whole Chat answer that leaks think markup, toward a Responses client', () => {
  it('gives the answer text its own tokens only', () => {
    const token = (text: string) => ({ token: text, logprob: -0.5, bytes: [...encoder.encode(text)], top_logprobs: [] });
    const body = {
      id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'example-model',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '<think>plan</think>\n\nAnswer' }, logprobs: { content: ['<think>', 'plan', '</think>', '\n\n', 'Answer'].map(token), refusal: null } }],
      usage: { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 },
    };
    const out = transformResponse({ requestId: 'r', statusCode: 200, headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) }, { from: CHAT, to: RESPONSES, includeReasoning: true });
    const json = JSON.parse(decoder.decode(out.body)) as Record<string, any>;
    const part = json.output.find((item: Record<string, any>) => item.type === 'message').content[0];
    expect(part.text).toBe('Answer');
    expect(part.logprobs.map((entry: { token: string }) => entry.token)).toEqual(['Answer']);
  });
});
