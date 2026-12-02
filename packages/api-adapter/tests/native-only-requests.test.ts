import { describe, it, expect } from 'vitest';
import type { SerializedHttpRequest, ServiceApiProtocol } from '../src/types.js';
import { transformRequest } from '../src/request-transform.js';
import { selectTargetProtocolForRequest } from '../src/detect.js';
import { untranslatableRequest } from '../src/index.js';

// Requests only a seller that speaks the client's API can serve: an endpoint other than the
// generation itself, a request that points at state the client's provider holds, a cache prewarm
// the target cannot express, and an output limit of zero.

function request(path: string, body: Record<string, unknown>, method = 'POST'): SerializedHttpRequest {
  return {
    requestId: 'req-native-only',
    method,
    path,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function decode(body: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
}

const RESPONSES = { model: 'gpt-x', input: 'hello' };
const CHAT = { model: 'gpt-x', messages: [{ role: 'user', content: 'hello' }] };
const MESSAGES = { model: 'claude-x', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] };

const OTHERS: Record<string, ServiceApiProtocol[]> = {
  'anthropic-messages': ['openai-chat-completions', 'openai-responses'],
  'openai-chat-completions': ['openai-responses', 'anthropic-messages'],
  'openai-responses': ['openai-chat-completions', 'anthropic-messages'],
};

function translate(from: ServiceApiProtocol, to: ServiceApiProtocol, req: SerializedHttpRequest) {
  return transformRequest(req, { from, to });
}

describe('an endpoint other than the generation is never translated into one', () => {
  const subPaths: Array<[ServiceApiProtocol, string, Record<string, unknown>]> = [
    ['openai-responses', '/v1/responses/input_tokens', RESPONSES],
    ['openai-responses', '/v1/responses/compact', RESPONSES],
    ['openai-responses', '/v1/responses/resp_123/cancel', {}],
    ['openai-chat-completions', '/v1/chat/completions/chatcmpl-123', { metadata: { a: 'b' } }],
    ['anthropic-messages', '/v1/messages/batches', { requests: [] }],
    ['anthropic-messages', '/v1/messages/batches?beta=true', { requests: [] }],
    ['anthropic-messages', '/v1/messages/count_tokens', MESSAGES],
  ];
  for (const [from, path, body] of subPaths) {
    for (const to of OTHERS[from]!) {
      it(`refuses ${path} from ${from} to ${to}`, () => {
        expect(translate(from, to, request(path, body))).toBeNull();
        expect(untranslatableRequest(from, to, request(path, body))).toMatchObject({ param: 'path' });
      });
    }
  }

  it('refuses a method other than POST on the generation path', () => {
    expect(untranslatableRequest('openai-chat-completions', 'anthropic-messages', { method: 'GET', path: '/v1/chat/completions' }))
      .toMatchObject({ param: 'method' });
  });

  it('still translates the generation path with a query string (Claude Code posts /v1/messages?beta=true)', () => {
    const result = translate('anthropic-messages', 'openai-chat-completions', request('/v1/messages?beta=true', MESSAGES));
    expect(result?.request.path).toBe('/v1/chat/completions');
    expect(untranslatableRequest('anthropic-messages', 'openai-chat-completions', request('/v1/messages?beta=true', MESSAGES))).toBeNull();
    expect(translate('openai-responses', 'anthropic-messages', request('/v1/responses/', RESPONSES))?.request.path).toBe('/v1/messages');
  });
});

describe('a request that points at state its provider holds is not translated', () => {
  const stateful: Array<[string, Record<string, unknown>]> = [
    ['previous_response_id', { ...RESPONSES, previous_response_id: 'resp_123' }],
    ['conversation', { ...RESPONSES, conversation: 'conv_123' }],
    ['conversation', { ...RESPONSES, conversation: { id: 'conv_123' } }],
    ['prompt', { ...RESPONSES, prompt: { id: 'pmpt_123', version: '2' } }],
    ['input', { ...RESPONSES, input: [{ type: 'item_reference', id: 'msg_123' }, { role: 'user', content: 'next' }] }],
    ['input', { ...RESPONSES, input: [{ id: 'msg_123' }, { role: 'user', content: 'next' }] }],
  ];
  for (const [param, body] of stateful) {
    for (const to of OTHERS['openai-responses']!) {
      it(`refuses Responses ${param} ${JSON.stringify(body[param])} to ${to}`, () => {
        expect(translate('openai-responses', to, request('/v1/responses', body))).toBeNull();
        expect(untranslatableRequest('openai-responses', to, request('/v1/responses', body))).toMatchObject({ param });
      });
    }
  }

  const storedFiles: Array<[ServiceApiProtocol, string, string, Record<string, unknown>]> = [
    ['openai-responses', '/v1/responses', 'input', { ...RESPONSES, input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-abc' }, { type: 'input_text', text: 'Read it.' }] }] }],
    ['openai-responses', '/v1/responses', 'input', { ...RESPONSES, input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file-abc' }] }] }],
    ['openai-responses', '/v1/responses', 'input', { ...RESPONSES, input: [{ type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_file', file_id: 'file-abc' }] }] }],
    ['openai-chat-completions', '/v1/chat/completions', 'messages', { ...CHAT, messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'file-abc' } }, { type: 'text', text: 'Read it.' }] }] }],
    ['anthropic-messages', '/v1/messages', 'messages', { ...MESSAGES, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_abc' } }, { type: 'text', text: 'Read it.' }] }] }],
  ];
  for (const [from, path, param, body] of storedFiles) {
    for (const to of OTHERS[from]!) {
      it(`refuses a ${from} request that names a stored file to ${to}`, () => {
        expect(translate(from, to, request(path, body))).toBeNull();
        expect(untranslatableRequest(from, to, request(path, body))).toMatchObject({ param, message: expect.stringMatching(/file_id/) });
      });
    }
  }

  for (const to of OTHERS['openai-responses']!) {
    it(`refuses a Responses background run to ${to}`, () => {
      const body = { ...RESPONSES, background: true };
      expect(translate('openai-responses', to, request('/v1/responses', body))).toBeNull();
      expect(untranslatableRequest('openai-responses', to, request('/v1/responses', body))).toMatchObject({ param: 'background' });
    });
  }

  it('still translates a Responses request that runs in the foreground', () => {
    expect(translate('openai-responses', 'openai-chat-completions', request('/v1/responses', { ...RESPONSES, background: false }))).not.toBeNull();
  });

  it('still translates a Responses request whose state fields are null', () => {
    const body = { ...RESPONSES, previous_response_id: null, conversation: null, prompt: null };
    expect(translate('openai-responses', 'openai-chat-completions', request('/v1/responses', body))).not.toBeNull();
  });

  for (const to of OTHERS['anthropic-messages']!) {
    it(`refuses a Messages thread continue to ${to}`, () => {
      const body = { ...MESSAGES, thread: { type: 'continue', previous_message_id: 'msg_123' } };
      expect(translate('anthropic-messages', to, request('/v1/messages', body))).toBeNull();
      expect(untranslatableRequest('anthropic-messages', to, request('/v1/messages', body))).toMatchObject({ param: 'thread' });
    });
  }

  it('translates a Messages thread create, which carries the whole conversation', () => {
    const body = { ...MESSAGES, thread: { type: 'create' } };
    expect(translate('anthropic-messages', 'openai-chat-completions', request('/v1/messages', body))).not.toBeNull();
  });

  it('passes the same state fields untouched when the seller speaks the API', () => {
    const req = request('/v1/responses', { ...RESPONSES, previous_response_id: 'resp_123' });
    expect(translate('openai-responses', 'openai-responses', req)?.request).toBe(req);
    const thread = request('/v1/messages', { ...MESSAGES, thread: { type: 'continue', previous_message_id: 'msg_1' }, max_tokens: 0 });
    expect(translate('anthropic-messages', 'anthropic-messages', thread)?.request).toBe(thread);
  });
});

describe('a Responses cache prewarm', () => {
  const prewarm = { ...RESPONSES, prompt_cache_options: { prewarm: true } };

  it('is not translated to Chat Completions, which cannot prewarm a cache', () => {
    expect(translate('openai-responses', 'openai-chat-completions', request('/v1/responses', prewarm))).toBeNull();
    expect(untranslatableRequest('openai-responses', 'openai-chat-completions', request('/v1/responses', prewarm)))
      .toMatchObject({ param: 'prompt_cache_options.prewarm' });
  });

  it('becomes a Messages max_tokens 0 request, which prewarms without generating', () => {
    const result = translate('openai-responses', 'anthropic-messages', request('/v1/responses', { ...prewarm, max_output_tokens: 500 }));
    expect(result).not.toBeNull();
    expect(decode(result!.request.body).max_tokens).toBe(0);
  });

  // Messages rejects max_tokens 0 with stream: true or a tool_choice that forces a tool call.
  const tools = [{ type: 'function', name: 'f', parameters: { type: 'object' } }];
  const rejectedWithZero: Array<[string, Record<string, unknown>, string]> = [
    ['streamed', { ...prewarm, stream: true }, 'stream'],
    ['forcing a tool call (required)', { ...prewarm, tools, tool_choice: 'required' }, 'tool_choice'],
    ['forcing a named tool call', { ...prewarm, tools, tool_choice: { type: 'function', name: 'f' } }, 'tool_choice'],
  ];
  for (const [label, body, param] of rejectedWithZero) {
    it(`is not translated to Messages when ${label}, which a max_tokens 0 request may not be`, () => {
      expect(translate('openai-responses', 'anthropic-messages', request('/v1/responses', body))).toBeNull();
      expect(untranslatableRequest('openai-responses', 'anthropic-messages', request('/v1/responses', body))).toMatchObject({ param });
    });
  }

  // The buyer proxy streams a reply the client asked for with Accept: text/event-stream, whatever the body says.
  it('is not translated to Messages when the caller streams it without stream in the body', () => {
    const result = transformRequest(request('/v1/responses', prewarm), {
      from: 'openai-responses', to: 'anthropic-messages', streamRequested: true,
    });
    expect(result).toBeNull();
  });

  it('is refused toward Messages when it is asked for as an event stream', () => {
    const streamed = { ...request('/v1/responses', prewarm), headers: { 'content-type': 'application/json', Accept: 'text/event-stream' } };
    expect(untranslatableRequest('openai-responses', 'anthropic-messages', streamed)).toMatchObject({ param: 'stream' });
    // The caller's own resolution wins: rendered without streaming, Messages takes it.
    expect(untranslatableRequest('openai-responses', 'anthropic-messages', streamed, undefined, { streamRequested: false })).toBeNull();
  });

  // Messages writes the cache only at a cache_control breakpoint, and writing it is all a prewarm is for.
  const cacheMarks = (body: Record<string, unknown>): string[] => {
    const marks: string[] = [];
    if (Array.isArray(body.system)) body.system.forEach((block, i) => { if ((block as Record<string, unknown>).cache_control) marks.push(`system.${i}`); });
    if (Array.isArray(body.tools)) body.tools.forEach((tool, i) => { if ((tool as Record<string, unknown>).cache_control) marks.push(`tools.${i}`); });
    return marks;
  };

  it('marks its shared prefix for caching even when the prompt is short', () => {
    const body = decode(translate('openai-responses', 'anthropic-messages', request('/v1/responses', {
      ...prewarm, instructions: 'You are a careful reviewer.',
    }))!.request.body);
    expect(body.max_tokens).toBe(0);
    expect(cacheMarks(body)).toEqual(['system.0']);
  });

  it('marks its shared prefix for caching when most of it is tool definitions', () => {
    const bigTools = Array.from({ length: 8 }, (_, i) => ({
      type: 'function', name: `tool_${i}`, description: 'x'.repeat(1_000), parameters: { type: 'object' },
    }));
    const withInstructions = decode(translate('openai-responses', 'anthropic-messages', request('/v1/responses', {
      ...prewarm, instructions: 'Short.', tools: bigTools,
    }))!.request.body);
    expect(cacheMarks(withInstructions)).toEqual(['system.0']);
    const toolsOnly = decode(translate('openai-responses', 'anthropic-messages', request('/v1/responses', {
      ...prewarm, tools: bigTools,
    }))!.request.body);
    expect(cacheMarks(toolsOnly)).toEqual([`tools.${bigTools.length - 1}`]);
  });

  it('still becomes max_tokens 0 when its tool_choice does not force a call', () => {
    const body = { ...prewarm, tools, tool_choice: 'auto', stream: false };
    expect(decode(translate('openai-responses', 'anthropic-messages', request('/v1/responses', body))!.request.body).max_tokens).toBe(0);
  });

  it('nor is a request that asks for no generation (generate: false)', () => {
    for (const to of OTHERS['openai-responses']!) {
      expect(translate('openai-responses', to, request('/v1/responses', { ...RESPONSES, generate: false }))).toBeNull();
    }
  });
});

describe('an output limit of zero keeps its meaning', () => {
  const zeroLimits: Array<[ServiceApiProtocol, string, string, Record<string, unknown>]> = [
    ['openai-chat-completions', '/v1/chat/completions', 'max_tokens', { ...CHAT, max_tokens: 0 }],
    ['openai-chat-completions', '/v1/chat/completions', 'max_completion_tokens', { ...CHAT, max_completion_tokens: 0 }],
    ['openai-responses', '/v1/responses', 'max_output_tokens', { ...RESPONSES, max_output_tokens: 0 }],
  ];
  for (const [from, path, param, body] of zeroLimits) {
    it(`does not turn an OpenAI ${param} of 0 into a Messages cache prewarm`, () => {
      expect(translate(from, 'anthropic-messages', request(path, body))).toBeNull();
      expect(untranslatableRequest(from, 'anthropic-messages', request(path, body))).toMatchObject({ param });
    });
  }

  it('keeps an OpenAI limit of 0 as 0 between the OpenAI APIs', () => {
    const result = translate('openai-chat-completions', 'openai-responses', request('/v1/chat/completions', { ...CHAT, max_tokens: 0 }));
    expect(decode(result!.request.body).max_output_tokens).toBe(0);
  });

  for (const to of OTHERS['anthropic-messages']!) {
    it(`does not turn a Messages max_tokens 0 into an OpenAI generation (${to})`, () => {
      const body = { ...MESSAGES, max_tokens: 0 };
      expect(translate('anthropic-messages', to, request('/v1/messages', body))).toBeNull();
      expect(untranslatableRequest('anthropic-messages', to, request('/v1/messages', body))).toMatchObject({ param: 'max_tokens' });
    });
  }

  it('says why a Messages prewarm is refused toward Responses, which has a prewarm of its own', () => {
    const body = { ...MESSAGES, max_tokens: 0 };
    const toResponses = untranslatableRequest('anthropic-messages', 'openai-responses', request('/v1/messages', body));
    expect(toResponses?.message).not.toMatch(/cannot express/);
    expect(toResponses?.message).toMatch(/does not translate/);
    expect(untranslatableRequest('anthropic-messages', 'openai-chat-completions', request('/v1/messages', body))?.message)
      .toMatch(/cannot express/);
  });
});

describe('selectTargetProtocolForRequest', () => {
  it('skips a translation the request cannot take and still prefers the native protocol', () => {
    const refusesChat = (target: ServiceApiProtocol) => target !== 'openai-chat-completions';
    expect(selectTargetProtocolForRequest('openai-responses', ['openai-chat-completions', 'anthropic-messages'], refusesChat))
      .toEqual({ targetProtocol: 'anthropic-messages', requiresTransform: true });
    expect(selectTargetProtocolForRequest('openai-responses', ['openai-chat-completions'], refusesChat)).toBeNull();
    expect(selectTargetProtocolForRequest('openai-responses', ['openai-responses'], () => false))
      .toEqual({ targetProtocol: 'openai-responses', requiresTransform: false });
  });
});
