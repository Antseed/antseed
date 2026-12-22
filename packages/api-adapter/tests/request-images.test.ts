import { describe, expect, it } from 'vitest';
import { renderRequestBodyAsOpenAIChat, transformRequest } from '../src/request-transform.js';
import type { ServiceApiProtocol } from '../src/types.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

function translate(from: ServiceApiProtocol, to: ServiceApiProtocol, body: unknown, options: { toolResultImages?: boolean } = {}): unknown[] {
  const result = transformRequest(
    { requestId: 'req-images', method: 'POST', path: '/', headers: {}, body: new TextEncoder().encode(JSON.stringify(body)) },
    { from, to, ...options },
  );
  const translated = JSON.parse(new TextDecoder().decode(result!.request.body));
  return translated.input ?? translated.messages;
}

const user = (content: unknown) => ({ role: 'user', content });
const text = (value: string) => ({ type: 'text', text: value });
const inputText = (value: string) => ({ type: 'input_text', text: value });
const url = 'https://example.com/a.png';
const png = 'data:image/png;base64,aW1hZ2U=';
const chatImage = (source: string, detail?: string) => ({ type: 'image_url', image_url: { url: source, ...(detail ? { detail } : {}) } });
const inputImage = (source: string, detail?: string) => ({ type: 'input_image', image_url: source, ...(detail ? { detail } : {}) });
const urlImage = { type: 'image', source: { type: 'url', url } };
const pngImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW1hZ2U=' } };

// Two parallel calls whose results hold text and images in different orders, then the user's next turn.
const responsesTools = [
  { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
  { type: 'function_call', call_id: 'c2', name: 'read', arguments: '{}' },
  { type: 'function_call_output', call_id: 'c1', output: [inputText('one'), inputText('two')] },
  { type: 'function_call_output', call_id: 'c2', output: [inputImage(png, 'high'), inputText('second')] },
  { type: 'message', ...user([inputText('Compare.')]) },
];
const messagesTools = [
  { role: 'assistant', content: ['c1', 'c2'].map((id) => ({ type: 'tool_use', id, name: 'read', input: {} })) },
  user([
    { type: 'tool_result', tool_use_id: 'c1', content: [text('first'), urlImage] },
    { type: 'tool_result', tool_use_id: 'c2', content: [pngImage] },
    text('Compare.'),
  ]),
];

describe('images in translated requests', () => {
  it('preserves an image-only shorthand Responses turn and still skips empty items', () => {
    const body = { input: [user([]), { type: 'web_search_call' }, user([inputImage(url)])] };
    expect(translate(RESPONSES, CHAT, body)).toEqual([user([chatImage(url)])]);
    expect(translate(RESPONSES, MESSAGES, body)).toEqual([user([urlImage])]);
  });

  it('preserves image detail between the OpenAI protocols, but sends Chat only auto, low and high', () => {
    for (const detail of ['auto', 'low', 'high', 'original']) {
      expect(translate(CHAT, RESPONSES, { messages: [user([chatImage(png, detail)])] }))
        .toEqual([{ type: 'message', ...user([inputImage(png, detail)]) }]);
      expect(translate(RESPONSES, CHAT, { input: [{ type: 'message', ...user([inputImage(url, detail)]) }] }))
        .toEqual([user([chatImage(url, detail === 'original' ? undefined : detail)])]);
    }
  });

  it('keeps an image but leaves out a detail value the Responses API does not list', () => {
    expect(translate(CHAT, RESPONSES, { messages: [user([chatImage(url, 'medium')])] }))
      .toEqual([{ type: 'message', ...user([inputImage(url)]) }]);
  });

  it('preserves text and images inside Responses tool results sent to Messages', () => {
    expect(translate(RESPONSES, MESSAGES, { input: responsesTools }, { toolResultImages: true }).at(-1)).toEqual(user([
      { type: 'tool_result', tool_use_id: 'c1', content: 'one\ntwo' },
      { type: 'tool_result', tool_use_id: 'c2', content: [pngImage, text('second')] },
      text('Compare.'),
    ]));
  });

  it('preserves text and images inside Messages tool results sent to Responses', () => {
    expect(translate(MESSAGES, RESPONSES, { messages: messagesTools }, { toolResultImages: true }).slice(2, 4)).toEqual([
      { type: 'function_call_output', call_id: 'fc_c1', output: [inputText('first'), inputImage(url)] },
      { type: 'function_call_output', call_id: 'fc_c2', output: [inputImage(png)] },
    ]);
  });

  it('sends tool-result images to Chat in one user message after all adjacent tool replies', () => {
    expect(translate(MESSAGES, CHAT, { messages: messagesTools }, { toolResultImages: true }).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: 'first' },
      { role: 'tool', tool_call_id: 'c2', content: '' },
      user([text('Images from tool result 1:'), chatImage(url), text('Images from tool result 2:'), chatImage(png)]),
      user('Compare.'),
    ]);
    expect(translate(RESPONSES, CHAT, { input: responsesTools }, { toolResultImages: true }).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: 'one\ntwo' },
      { role: 'tool', tool_call_id: 'c2', content: 'second' },
      user([text('Images from tool result 2:'), chatImage(png, 'high')]),
      user('Compare.'),
    ]);
  });

  it('keeps only the text of tool results for ranking and unless the caller asks for the images', () => {
    const textOnly = [
      { role: 'tool', tool_call_id: 'c1', content: 'one\ntwo' },
      { role: 'tool', tool_call_id: 'c2', content: 'second' },
      user('Compare.'),
    ];
    const ranked = renderRequestBodyAsOpenAIChat(RESPONSES, { input: responsesTools })!.messages as unknown[];
    expect(ranked.slice(1)).toEqual(textOnly);
    expect(translate(RESPONSES, CHAT, { input: responsesTools }).slice(1)).toEqual(textOnly);
    expect(translate(RESPONSES, CHAT, { input: responsesTools }, { toolResultImages: false }).slice(1)).toEqual(textOnly);
  });
});
