import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/request-transform.js';
import type { SerializedHttpRequest, ServiceApiProtocol } from '../src/types.js';

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

const PATHS: Record<string, string> = {
  [CHAT]: '/v1/chat/completions',
  [RESPONSES]: '/v1/responses',
  [MESSAGES]: '/v1/messages',
};

function translate(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const request: SerializedHttpRequest = {
    requestId: 'req-request-content',
    method: 'POST',
    path: PATHS[from]!,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'm', max_tokens: 256, ...body })),
  };
  const result = transformRequest(request, { from, to });
  expect(result).not.toBeNull();
  return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, unknown>;
}

const PNG = 'aW1hZ2U=';
const PDF = 'JVBERi0xLjQ=';
const pngDataUrl = `data:image/png;base64,${PNG}`;
const pdfDataUrl = `data:application/pdf;base64,${PDF}`;
const anthropicImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
const anthropicPdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF } };

describe('system messages inside a Messages request', () => {
  const request = {
    messages: [
      { role: 'system', content: 'Answer in French.' },
      { role: 'user', content: 'hi' },
    ],
  };

  it('become the system message of a Chat request, not a user turn', () => {
    expect(translate(MESSAGES, CHAT, request).messages).toEqual([
      { role: 'system', content: 'Answer in French.' },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('follow the top-level system prompt in the instructions of a Responses request', () => {
    const body = translate(MESSAGES, RESPONSES, {
      system: 'Be brief.',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Bonjour.' },
        { role: 'system', content: [{ type: 'text', text: 'Answer in French.' }] },
        { role: 'user', content: 'and now?' },
      ],
    });

    expect(body.instructions).toBe('Be brief.\n\nAnswer in French.');
    expect((body.input as Array<Record<string, unknown>>).map((item) => item.role)).toEqual(['user', 'assistant', 'user']);
  });
});

describe('a Responses input item with a role and no type', () => {
  it('is a message, kept when it carries only an image', () => {
    const body = translate(RESPONSES, CHAT, {
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }],
    });

    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
    ]);
  });
});

describe('assistant history sent to a Responses seller', () => {
  it('is an input message with the text as its content, as EasyInputMessage declares', () => {
    const body = translate(CHAT, RESPONSES, {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Hello.' },
        { role: 'user', content: 'again' },
      ],
    });

    expect((body.input as unknown[])[1]).toEqual({ type: 'message', role: 'assistant', content: 'Hello.' });
  });

  it('joins the text blocks of a Messages assistant turn into that content', () => {
    const body = translate(MESSAGES, RESPONSES, {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'text', text: 'Done.' }] },
        { role: 'user', content: 'thanks' },
      ],
    });

    expect((body.input as unknown[])[1]).toEqual({ type: 'message', role: 'assistant', content: 'Checking.\nDone.' });
  });
});

describe('image detail', () => {
  it('carries a Chat image detail to a Responses input_image', () => {
    const body = translate(CHAT, RESPONSES, {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'low' } }] }],
    });

    expect(body.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'low' }] },
    ]);
  });

  it('carries a Responses image detail to a Chat image_url', () => {
    const body = translate(RESPONSES, CHAT, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'high' }] }],
    });

    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'high' } }] },
    ]);
  });

  it('writes the required Responses detail as auto when the source has none', () => {
    const body = translate(MESSAGES, RESPONSES, {
      messages: [{ role: 'user', content: [anthropicImage] }],
    });

    expect(body.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: pngDataUrl, detail: 'auto' }] },
    ]);
  });

  it('is dropped for a Messages seller, whose image has no detail', () => {
    const body = translate(RESPONSES, MESSAGES, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: pngDataUrl, detail: 'low' }] }],
    });

    expect(body.messages).toEqual([{ role: 'user', content: [anthropicImage] }]);
  });
});

