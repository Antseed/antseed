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

/** Whether a client request in `from` is refused for a seller that speaks `to`. */
function refused(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>): boolean {
  return transformRequest({
    requestId: 'req-request-content',
    method: 'POST',
    path: PATHS[from]!,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ model: 'm', max_tokens: 256, ...body })),
  }, { from, to }) === null;
}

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
  // Messages itself takes a system message only after a user turn; one sent first is still read as an instruction.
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

  it('move to the head when they follow the last user turn, as Messages places them', () => {
    const request = {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'system', content: 'Answer in French.' },
      ],
    };

    expect(translate(MESSAGES, CHAT, request).messages).toEqual([
      { role: 'system', content: 'Answer in French.' },
      { role: 'user', content: 'hi' },
    ]);
    const responses = translate(MESSAGES, RESPONSES, request);
    expect(responses.instructions).toBe('Answer in French.');
    expect(responses.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }]);
  });

  it('stay the turn to answer when they end the request after an assistant turn', () => {
    expect(translate(MESSAGES, CHAT, {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Hello.' },
        { role: 'system', content: 'Now answer in French.' },
      ],
    }).messages).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello.' },
      { role: 'user', content: 'Now answer in French.' },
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

describe('instruction placement', () => {
  it('moves a Chat system message to the head after a user turn that carries only a file', () => {
    const body = translate(CHAT, MESSAGES, {
      messages: [
        { role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } }] },
        { role: 'system', content: 'Be brief.' },
      ],
    });

    expect(body.system).toBe('Be brief.');
    expect(body.messages).toEqual([{ role: 'user', content: [{ ...anthropicPdf, title: 'report.pdf' }] }]);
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

  it('is dropped when it carries nothing a seller can take', () => {
    // An image by file id is no longer dropped here: such a request is not translated (see native-only-requests).
    for (const empty of [{ role: 'user' }, { role: 'user', content: [{ type: 'input_image' }] }]) {
      const body = translate(RESPONSES, CHAT, { input: [{ role: 'user', content: 'hi' }, empty] });

      expect(body.messages).toEqual([{ role: 'user', content: 'hi' }]);
    }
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

  it('joins the text blocks of a Messages assistant turn into that content, adding nothing between them', () => {
    const body = translate(MESSAGES, RESPONSES, {
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'Checking.' }, { type: 'text', text: 'Done.' }] },
        { role: 'user', content: 'thanks' },
      ],
    });

    expect((body.input as unknown[])[1]).toEqual({ type: 'message', role: 'assistant', content: 'Checking.Done.' });
  });

  it('keep a Messages assistant turn split by citations as one text', () => {
    const body = translate(MESSAGES, RESPONSES, {
      messages: [
        { role: 'user', content: 'What is the answer?' },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'The answer is ' }, { type: 'text', text: '42' }, { type: 'text', text: '.' }],
        },
        { role: 'user', content: 'thanks' },
      ],
    });

    expect((body.input as unknown[])[1]).toEqual({ type: 'message', role: 'assistant', content: 'The answer is 42.' });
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

  it('drop a detail neither OpenAI API defines', () => {
    const fromChat = translate(CHAT, RESPONSES, {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'ultra' } }] }],
    });
    const fromResponses = translate(RESPONSES, CHAT, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'ultra' }] }],
    });

    expect(fromChat.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' }] },
    ]);
    expect(fromResponses.messages).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
    ]);
  });

  it('carry original, which both OpenAI APIs define', () => {
    const body = translate(RESPONSES, CHAT, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'original' }] }],
    });

    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'original' } }] },
    ]);
  });

  it('is dropped for a Messages seller, whose image has no detail', () => {
    const body = translate(RESPONSES, MESSAGES, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: pngDataUrl, detail: 'low' }] }],
    });

    expect(body.messages).toEqual([{ role: 'user', content: [anthropicImage] }]);
  });
});

describe('tool results that carry images', () => {
  const messagesWithImageResult = {
    messages: [
      { role: 'user', content: 'Take two screenshots.' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'toolu_1', name: 'screenshot', input: {} },
          { type: 'tool_use', id: 'toolu_2', name: 'screenshot', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'no window' },
          { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'Here it is.' }, anthropicImage] },
        ],
      },
    ],
  };

  it('keep the image in a Responses function_call_output', () => {
    const body = translate(MESSAGES, RESPONSES, messagesWithImageResult);
    const outputs = (body.input as Array<Record<string, unknown>>).filter((item) => item.type === 'function_call_output');

    expect(outputs).toEqual([
      { type: 'function_call_output', call_id: 'fc_toolu_1', output: 'no window' },
      {
        type: 'function_call_output',
        call_id: 'fc_toolu_2',
        output: [
          { type: 'input_text', text: 'Here it is.' },
          { type: 'input_image', image_url: pngDataUrl, detail: 'auto' },
        ],
      },
    ]);
  });

  it('keep the image of a Responses function_call_output in a Messages tool_result', () => {
    const body = translate(RESPONSES, MESSAGES, {
      input: [
        { type: 'message', role: 'user', content: 'Take a screenshot.' },
        { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: [{ type: 'input_text', text: 'Here it is.' }, { type: 'input_image', image_url: pngDataUrl, detail: 'low' }],
        },
      ],
    });
    const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;

    expect(messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'Here it is.' }, anthropicImage] }],
    });
  });

  it('send the text to a Chat tool message and the images in one user message after the run of tool messages', () => {
    const body = translate(MESSAGES, CHAT, messagesWithImageResult);

    expect((body.messages as unknown[]).slice(2)).toEqual([
      { role: 'tool', tool_call_id: 'toolu_1', content: 'no window' },
      { role: 'tool', tool_call_id: 'toolu_2', content: 'Here it is.' },
      // Each result's images are led by a line naming its call, so parallel results stay apart.
      { role: 'user', content: [{ type: 'text', text: 'The result of tool call toolu_2:' }, { type: 'image_url', image_url: { url: pngDataUrl } }] },
    ]);
  });

  it('send the images of every tool result in the run to a Chat seller in one user message after the last tool message', () => {
    const secondImage = { type: 'image', source: { type: 'url', url: 'https://example.com/second.png' } };
    const body = translate(MESSAGES, CHAT, {
      messages: [
        messagesWithImageResult.messages[0],
        messagesWithImageResult.messages[1],
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'First.' }, anthropicImage] },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: 'Second.' }, secondImage] },
          ],
        },
      ],
    });

    expect((body.messages as unknown[]).slice(2)).toEqual([
      { role: 'tool', tool_call_id: 'toolu_1', content: 'First.' },
      { role: 'tool', tool_call_id: 'toolu_2', content: 'Second.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'The result of tool call toolu_1:' },
          { type: 'image_url', image_url: { url: pngDataUrl } },
          { type: 'text', text: 'The result of tool call toolu_2:' },
          { type: 'image_url', image_url: { url: 'https://example.com/second.png' } },
        ],
      },
    ]);
  });

  it('send the images of a Responses function_call_output to a Chat seller after the tool message', () => {
    const body = translate(RESPONSES, CHAT, {
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: [{ type: 'input_image', image_url: 'https://example.com/shot.png', detail: 'high' }],
        },
        { type: 'message', role: 'user', content: 'What do you see?' },
      ],
    });

    expect((body.messages as unknown[]).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'call_1', content: '' },
      { role: 'user', content: [{ type: 'text', text: 'The result of tool call call_1:' }, { type: 'image_url', image_url: { url: 'https://example.com/shot.png', detail: 'high' } }] },
      { role: 'user', content: 'What do you see?' },
    ]);
  });

  it('stay plain text when they carry only text', () => {
    const body = translate(RESPONSES, MESSAGES, {
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'a' }, { type: 'input_text', text: 'b' }] },
      ],
    });

    expect((body.messages as Array<{ content: unknown[] }>).at(-1)!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'a\nb' },
    ]);
  });
});

describe('documents', () => {
  it('send a Messages plain-text document as text', () => {
    const document = { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'The grass is green.' } };
    const request = { messages: [{ role: 'user', content: [document, { type: 'text', text: 'What colour?' }] }] };

    expect(translate(MESSAGES, CHAT, request).messages).toEqual([
      { role: 'user', content: 'The grass is green.\nWhat colour?' },
    ]);
    expect(translate(MESSAGES, RESPONSES, request).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'The grass is green.' }, { type: 'input_text', text: 'What colour?' }],
    }]);
  });

  it('send a Messages content document as its text and images', () => {
    const document = { type: 'document', source: { type: 'content', content: [{ type: 'text', text: 'Page one.' }, anthropicImage] } };

    expect(translate(MESSAGES, RESPONSES, { messages: [{ role: 'user', content: [document] }] }).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Page one.' }, { type: 'input_image', image_url: pngDataUrl, detail: 'auto' }],
    }]);
    const stringDocument = { type: 'document', source: { type: 'content', content: 'Just text.' } };
    expect(translate(MESSAGES, CHAT, { messages: [{ role: 'user', content: [stringDocument] }] }).messages).toEqual([
      { role: 'user', content: 'Just text.' },
    ]);
  });

  it('send an inline Messages PDF as a Responses input_file and a Chat file part', () => {
    const request = { messages: [{ role: 'user', content: [{ ...anthropicPdf, title: 'report.pdf' }, { type: 'text', text: 'Summarise.' }] }] };

    expect(translate(MESSAGES, RESPONSES, request).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl },
        { type: 'input_text', text: 'Summarise.' },
      ],
    }]);
    expect(translate(MESSAGES, CHAT, request).messages).toEqual([{
      role: 'user',
      content: [
        { type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } },
        { type: 'text', text: 'Summarise.' },
      ],
    }]);
  });

  it('name an inline PDF without a title document.pdf for the OpenAI protocols', () => {
    expect(translate(MESSAGES, RESPONSES, { messages: [{ role: 'user', content: [anthropicPdf] }] }).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_file', filename: 'document.pdf', file_data: pdfDataUrl }],
    }]);
    expect(translate(MESSAGES, CHAT, { messages: [{ role: 'user', content: [anthropicPdf] }] }).messages).toEqual([{
      role: 'user',
      content: [{ type: 'file', file: { filename: 'document.pdf', file_data: pdfDataUrl } }],
    }]);
  });

  it('send a Messages URL PDF to a Responses seller as a file_url, and refuse it for a Chat seller', () => {
    const document = { type: 'document', source: { type: 'url', url: 'https://example.com/report.pdf' } };
    const request = { messages: [{ role: 'user', content: [document, { type: 'text', text: 'Summarise.' }] }] };

    expect(translate(MESSAGES, RESPONSES, request).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_file', file_url: 'https://example.com/report.pdf' }, { type: 'input_text', text: 'Summarise.' }],
    }]);
    expect(refused(MESSAGES, CHAT, request)).toBe(true);
  });

  it('send an inline Responses or Chat PDF to a Messages seller as a document', () => {
    const fromResponses = translate(RESPONSES, MESSAGES, {
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl }] }],
    });
    const fromChat = translate(CHAT, MESSAGES, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } }] }],
    });

    for (const body of [fromResponses, fromChat]) {
      expect(body.messages).toEqual([{ role: 'user', content: [{ ...anthropicPdf, title: 'report.pdf' }] }]);
    }
  });

  it('send a filename longer than the 500 characters of a Messages title as a document without a title', () => {
    const body = translate(CHAT, MESSAGES, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: `${'a'.repeat(600)}.pdf`, file_data: pdfDataUrl } }] }],
    });

    expect(body.messages).toEqual([{ role: 'user', content: [anthropicPdf] }]);
  });

  it('carry an inline PDF between Chat and Responses', () => {
    expect(translate(CHAT, RESPONSES, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } }] }],
    }).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl }],
    }]);
    expect(translate(RESPONSES, CHAT, {
      input: [{ role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl }] }],
    }).messages).toEqual([{
      role: 'user',
      content: [{ type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } }],
    }]);
  });

  it('read Chat file data without a data URL around it as a PDF, the only file type Chat takes', () => {
    expect(translate(CHAT, MESSAGES, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: PDF } }] }],
    }).messages).toEqual([{ role: 'user', content: [{ ...anthropicPdf, title: 'report.pdf' }] }]);
  });

  it('drop an inline PDF with no data', () => {
    expect(translate(RESPONSES, MESSAGES, {
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_file', filename: 'empty.pdf', file_data: 'data:application/pdf;base64,' }, { type: 'input_text', text: 'Read it.' }],
      }],
    }).messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Read it.' }] }]);
  });

  it('read a Chat file data URL whose scheme is upper case', () => {
    expect(translate(CHAT, RESPONSES, {
      messages: [{ role: 'user', content: [{ type: 'file', file: { filename: 'report.pdf', file_data: `DATA:application/pdf;base64,${PDF}` } }] }],
    }).input).toEqual([{
      type: 'message',
      role: 'user',
      content: [{ type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl }],
    }]);
  });


  it('keep a PDF in a Messages tool_result for a Responses seller', () => {
    const body = translate(MESSAGES, RESPONSES, {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'fetch', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [anthropicPdf] }] },
      ],
    });

    expect((body.input as unknown[]).at(-1)).toEqual({
      type: 'function_call_output',
      call_id: 'fc_toolu_1',
      output: [{ type: 'input_file', filename: 'document.pdf', file_data: pdfDataUrl }],
    });
  });

  it('send a PDF in a Messages tool_result to a Chat seller in the user message after the tool results', () => {
    const body = translate(MESSAGES, CHAT, {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'fetch', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Fetched.' }, anthropicPdf] }] },
      ],
    });

    expect((body.messages as unknown[]).slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'toolu_1', content: 'Fetched.' },
      { role: 'user', content: [{ type: 'text', text: 'The result of tool call toolu_1:' }, { type: 'file', file: { filename: 'document.pdf', file_data: pdfDataUrl } }] },
    ]);
  });

  it('refuse a tool result\'s URL PDF for a Chat seller, which takes no file by URL', () => {
    const urlPdf = { type: 'document', source: { type: 'url', url: 'https://example.com/report.pdf' } };
    expect(refused(MESSAGES, CHAT, {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'fetch', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'Fetched.' }, urlPdf] }] },
      ],
    })).toBe(true);
  });

  it('refuse a Messages turn that holds only a URL PDF for a Chat seller', () => {
    const urlPdf = { type: 'document', source: { type: 'url', url: 'https://example.com/report.pdf' } };
    expect(refused(MESSAGES, CHAT, {
      messages: [
        { role: 'user', content: 'Read the next file.' },
        { role: 'user', content: [urlPdf] },
      ],
    })).toBe(true);
  });

});

describe('a request to a seller of its own protocol', () => {
  const passthroughBodies: Array<[ServiceApiProtocol, Record<string, unknown>]> = [
    [MESSAGES, {
      model: 'm',
      max_tokens: 256,
      system: 'Be brief.',
      messages: [
        { role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Notes.' } }, anthropicPdf] },
        { role: 'system', content: [{ type: 'text', text: 'Answer in French.' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'fetch', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [anthropicImage, { type: 'document', source: { type: 'url', url: 'https://example.com/report.pdf' } }],
          }],
        },
      ],
    }],
    [CHAT, {
      model: 'm',
      messages: [
        { role: 'developer', content: 'Be brief.' },
        {
          role: 'user',
          content: [
            { type: 'file', file: { filename: 'report.pdf', file_data: pdfDataUrl } },
            { type: 'image_url', image_url: { url: pngDataUrl, detail: 'original' } },
          ],
        },
        { role: 'system', content: 'Answer in French.' },
      ],
    }],
    [RESPONSES, {
      model: 'm',
      input: [
        { role: 'user', content: [{ type: 'input_file', filename: 'report.pdf', file_data: pdfDataUrl }] },
        { role: 'developer', content: 'Answer in French.' },
        { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', image_url: pngDataUrl, detail: 'ultra' }] },
      ],
    }],
  ];

  it.each(passthroughBodies)('passes a %s request with system messages, documents and tool-result images byte for byte', (protocol, body) => {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const request: SerializedHttpRequest = {
      requestId: 'req-passthrough',
      method: 'POST',
      path: PATHS[protocol]!,
      headers: { 'content-type': 'application/json' },
      body: bytes,
    };

    expect(transformRequest(request, { from: protocol, to: protocol })!.request.body).toEqual(bytes);
  });
});

describe('tool call ids toward a Messages seller', () => {
  const MESSAGES_ID = /^[a-zA-Z0-9_-]+$/;

  /** Every tool_use id and tool_use_id of a Messages body, as [id, kind] pairs in order. */
  function toolIds(body: Record<string, unknown>): Array<{ kind: 'use' | 'result'; id: string }> {
    const ids: Array<{ kind: 'use' | 'result'; id: string }> = [];
    for (const message of body.messages as Array<{ content: Array<Record<string, unknown>> }>) {
      for (const block of message.content) {
        if (block.type === 'tool_use') ids.push({ kind: 'use', id: block.id as string });
        if (block.type === 'tool_result') ids.push({ kind: 'result', id: block.tool_use_id as string });
      }
    }
    return ids;
  }

  it('sends only ids Messages takes, the same for a call and its result, from a Chat or a Responses history', () => {
    const chat = translate(CHAT, MESSAGES, { messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'functions.get_weather:0', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
        { id: 'call:1/a', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'functions.get_weather:0', content: 'cold' },
      { role: 'tool', tool_call_id: 'call:1/a', content: 'warm' },
    ] });
    const responses = translate(RESPONSES, MESSAGES, { input: [
      { role: 'user', content: 'weather?' },
      { type: 'function_call', call_id: 'functions.get_weather:0', name: 'get_weather', arguments: '{}' },
      { type: 'function_call', call_id: 'call:1/a', name: 'get_weather', arguments: '{}' },
      { type: 'function_call_output', call_id: 'functions.get_weather:0', output: 'cold' },
      { type: 'function_call_output', call_id: 'call:1/a', output: 'warm' },
    ] });
    for (const [label, body] of [['chat', chat], ['responses', responses]] as const) {
      const ids = toolIds(body);
      expect(ids.length, label).toBe(4);
      for (const { id } of ids) expect(id, label).toMatch(MESSAGES_ID);
      const uses = ids.filter((entry) => entry.kind === 'use').map((entry) => entry.id);
      const results = ids.filter((entry) => entry.kind === 'result').map((entry) => entry.id);
      expect(results, label).toEqual(uses);
      expect(new Set(uses).size, label).toBe(2);
    }
  });

  it('keeps an id Messages takes as it is', () => {
    const body = translate(CHAT, MESSAGES, { messages: [
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_abc-1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_abc-1', content: 'ok' },
    ] });
    expect(toolIds(body).map((entry) => entry.id)).toEqual(['call_abc-1', 'call_abc-1']);
  });
});

describe('a cache breakpoint on an empty text part toward a Chat Completions seller', () => {
  it('sends no message with an empty content list, which Chat refuses (content parts: minItems 1)', () => {
    const body = translate(RESPONSES, CHAT, {
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: '', prompt_cache_breakpoint: { mode: 'explicit' } }] },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    });
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages.filter((message) => Array.isArray(message.content) && message.content.length === 0)).toEqual([]);
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'hi' });
  });
});
