import { describe, expect, it } from 'vitest';
import { transformRequest } from '../src/index.js';
import type { ServiceApiProtocol } from '../src/types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
type Json = Record<string, any>;

const RESPONSES = 'openai-responses';
const CHAT = 'openai-chat-completions';
const MESSAGES = 'anthropic-messages';
const PATHS: Record<ServiceApiProtocol, string> = { [RESPONSES]: '/v1/responses', [CHAT]: '/v1/chat/completions', [MESSAGES]: '/v1/messages' } as Record<ServiceApiProtocol, string>;

// The base64 of a PDF begins with `%PDF-`.
const PDF_BASE64 = 'JVBERi0xLjQKJcfsj6IK';

function request(from: ServiceApiProtocol, body: Json) {
  return { requestId: 'r', method: 'POST', path: PATHS[from], headers: { 'content-type': 'application/json' }, body: encoder.encode(JSON.stringify(body)) };
}

function translated(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Json): Json | null {
  const result = transformRequest(request(from, body), { from, to });
  return result ? JSON.parse(decoder.decode(result.request.body)) as Json : null;
}

const responsesWith = (file: Json): Json => ({ model: 'example-model', input: [{ role: 'user', content: [file, { type: 'input_text', text: 'Read it.' }] }] });

describe('a Responses input_file', () => {
  it('in plain base64 that holds a PDF reaches a Messages seller as a PDF document', () => {
    const body = translated(RESPONSES, MESSAGES, responsesWith({ type: 'input_file', filename: 'report.pdf', file_data: PDF_BASE64 }))!;
    expect(body.messages[0].content[0]).toMatchObject({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF_BASE64 } });
  });

  it('in plain base64 that holds a PDF reaches a Chat seller as a PDF file', () => {
    const body = translated(RESPONSES, CHAT, responsesWith({ type: 'input_file', filename: 'report.pdf', file_data: PDF_BASE64 }))!;
    expect(body.messages[0].content[0]).toEqual({ type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF_BASE64}` } });
  });

  it('by the URL of a PDF reaches a Messages seller as a URL document', () => {
    const body = translated(RESPONSES, MESSAGES, responsesWith({ type: 'input_file', file_url: 'https://example.com/files/report.pdf' }))!;
    expect(body.messages[0].content[0]).toMatchObject({ type: 'document', source: { type: 'url', url: 'https://example.com/files/report.pdf' } });
  });

  it('by the URL of a PDF reaches a Chat seller, which takes no file by URL, without it', () => {
    const body = translated(RESPONSES, CHAT, responsesWith({ type: 'input_file', file_url: 'https://example.com/files/report.pdf' }))!;
    expect(body.messages[0].content).toBe('Read it.');
  });

  it('by a URL that names no PDF is not sent as one', () => {
    const body = translated(RESPONSES, MESSAGES, responsesWith({ type: 'input_file', file_url: 'https://example.com/files/notes.docx' }))!;
    expect(body.messages[0].content).toEqual([{ type: 'text', text: 'Read it.' }]);
  });
});
