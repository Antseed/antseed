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

  it('keeps a Responses limit of 0 as 0 toward Chat Completions, and refuses a Chat limit of 0 toward Responses, whose minimum is 16', () => {
    const result = translate('openai-responses', 'openai-chat-completions', request('/v1/responses', { ...RESPONSES, max_output_tokens: 0 }));
    expect(decode(result!.request.body).max_tokens).toBe(0);
    expect(translate('openai-chat-completions', 'openai-responses', request('/v1/chat/completions', { ...CHAT, max_tokens: 0 }))).toBeNull();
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

// A request that needs something the target API cannot carry is refused, so a native seller takes it or the
// client gets a 400, instead of a silently weaker generation.
function refusedFor(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>, init: Partial<SerializedHttpRequest> = {}) {
  const path = from === 'openai-responses' ? '/v1/responses' : from === 'openai-chat-completions' ? '/v1/chat/completions' : '/v1/messages';
  const req = { ...request(path, body), ...init };
  return { refusal: untranslatableRequest(from, to, req), translated: translate(from, to, req) };
}

function expectRefused(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>, param: string, init: Partial<SerializedHttpRequest> = {}) {
  const { refusal, translated } = refusedFor(from, to, body, init);
  expect(refusal).toMatchObject({ param, code: 'native_protocol_required' });
  expect(translated).toBeNull();
}

function expectTranslated(from: ServiceApiProtocol, to: ServiceApiProtocol, body: Record<string, unknown>) {
  const { refusal, translated } = refusedFor(from, to, body);
  expect(refusal).toBeNull();
  expect(translated).not.toBeNull();
}

describe('a stored file is recognised only in the slots that hold one', () => {
  it('translates a history whose tool call argument or citation is named file_id', () => {
    const responses = {
      ...RESPONSES,
      input: [
        { role: 'user', content: 'Open the file.' },
        { type: 'function_call', call_id: 'call_1', name: 'open_file', arguments: '{"file_id":"file-abc"}' },
        { type: 'function_call_output', call_id: 'call_1', output: '{"file_id":"file-abc","text":"ok"}' },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Done.', annotations: [{ type: 'file_citation', file_id: 'file-abc', index: 0, filename: 'a.txt' }] }] },
        { role: 'user', content: 'Thanks.' },
      ],
    };
    for (const to of OTHERS['openai-responses']!) expectTranslated('openai-responses', to, responses);
    const messages = {
      ...MESSAGES,
      messages: [
        { role: 'user', content: 'Open it.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'open_file', input: { file_id: 'file_abc' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
    };
    for (const to of OTHERS['anthropic-messages']!) expectTranslated('anthropic-messages', to, messages);
  });

  it('still refuses a typed file_id inside a Messages tool result and a container upload', () => {
    const inResult = {
      ...MESSAGES,
      messages: [
        { role: 'user', content: 'Open it.' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'open_file', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'image', source: { type: 'file', file_id: 'file_abc' } }] }] },
      ],
    };
    expectRefused('anthropic-messages', 'openai-chat-completions', inResult, 'messages');
    const upload = { ...MESSAGES, messages: [{ role: 'user', content: [{ type: 'container_upload', file_id: 'file_abc' }, { type: 'text', text: 'Use it.' }] }] };
    expectRefused('anthropic-messages', 'openai-responses', upload, 'messages');
  });
});

describe('tools only a native seller can offer as the client defined them', () => {
  const fn = { type: 'function', name: 'f', parameters: { type: 'object' } };
  it('refuses a Responses function only code may call, or one loaded on demand (AR2)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, tools: [{ ...fn, allowed_callers: ['programmatic'] }] }, 'tools');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, tools: [{ ...fn, defer_loading: true }] }, 'tools');
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, tools: [{ name: 'f', input_schema: { type: 'object' }, allowed_callers: ['code_execution_20250825'] }] }, 'tools');
    expectTranslated('openai-responses', 'openai-chat-completions', { ...RESPONSES, tools: [{ ...fn, allowed_callers: ['direct', 'programmatic'] }] });
  });

  it('refuses a forced hosted or server tool (AR6a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }], tool_choice: { type: 'file_search' } }, 'tool_choice');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, tools: [{ type: 'web_search' }], tool_choice: 'required' }, 'tool_choice');
    expectRefused('anthropic-messages', 'openai-responses', { ...MESSAGES, tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'tool', name: 'web_search' } }, 'tool_choice');
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' } }, 'tool_choice');
    // Offered but not forced, a hosted tool may go unused: the request still translates.
    expectTranslated('openai-responses', 'openai-chat-completions', { ...RESPONSES, tools: [{ type: 'web_search' }, fn], tool_choice: 'auto' });
  });

  it('refuses a history that holds a hosted or server tool call, or changes the tools mid-conversation (AR6a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', {
      ...RESPONSES,
      input: [{ role: 'user', content: 'Draw a cat.' }, { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'aGVsbG8=' }, { role: 'user', content: 'Bluer.' }],
    }, 'input');
    expectRefused('anthropic-messages', 'openai-chat-completions', {
      ...MESSAGES,
      messages: [
        { role: 'user', content: 'Search.' },
        { role: 'assistant', content: [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } }, { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] }, { type: 'text', text: 'Found.' }] },
        { role: 'user', content: 'More.' },
      ],
    }, 'messages');
    expectRefused('anthropic-messages', 'openai-responses', {
      ...MESSAGES,
      messages: [{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Hello.' }, { role: 'system', content: [{ type: 'tool_removal', name: 'f' }] }, { role: 'user', content: 'Go.' }],
    }, 'messages');
  });

  it('refuses a forced custom tool prewarm toward Messages (AR32)', () => {
    const body = { ...RESPONSES, prompt_cache_options: { prewarm: true }, tools: [{ type: 'custom', name: 'apply_patch' }], tool_choice: { type: 'custom', name: 'apply_patch' } };
    expectRefused('openai-responses', 'anthropic-messages', body, 'tool_choice');
  });

  it('decides a prewarm\'s streaming by its Accept header in transformRequest too (AR32)', () => {
    const prewarm = { ...RESPONSES, prompt_cache_options: { prewarm: true } };
    const req = { ...request('/v1/responses', prewarm), headers: { 'content-type': 'application/json', accept: 'text/event-stream' } };
    expect(transformRequest(req, { from: 'openai-responses', to: 'anthropic-messages' })).toBeNull();
  });
});

describe('state and placement only the client\'s provider holds', () => {
  it('refuses a Messages inference_geo (AR4)', () => {
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, inference_geo: 'us' }, 'inference_geo');
    expectTranslated('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, inference_geo: null });
  });

  it('refuses compaction items, a code-execution container and a cache comparison response (AR5a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, input: [{ type: 'compaction', encrypted_content: 'gAAA' }, { role: 'user', content: 'Go on.' }] }, 'input');
    expectRefused('anthropic-messages', 'openai-responses', {
      ...MESSAGES,
      messages: [{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: [{ type: 'compaction', content: 'Summary.' }] }, { role: 'user', content: 'Go on.' }],
    }, 'messages');
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, container: 'container_1' }, 'container');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, prompt_cache_options: { comparison_response_id: 'resp_1' } }, 'prompt_cache_options.comparison_response_id');
  });

  it('refuses an explicit store: true (AR23a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, store: true }, 'store');
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, store: true }, 'store');
    expectTranslated('openai-responses', 'openai-chat-completions', { ...RESPONSES, store: false });
  });

  it('refuses moderation toward Messages, which has none (AR3)', () => {
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, moderation: { model: 'omni-moderation-latest' } }, 'moderation');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, moderation: { model: 'omni-moderation-latest' } }, 'moderation');
  });
});

describe('an output contract Messages cannot keep', () => {
  it('refuses JSON mode, an unsupported schema, or a format beside a final assistant turn (AR8)', () => {
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, response_format: { type: 'json_object' } }, 'response_format');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, text: { format: { type: 'json_schema', name: 'x', schema: { type: 'string', pattern: '^(a|b)+$' } } } }, 'text.format');
    expectRefused('openai-chat-completions', 'anthropic-messages', {
      ...CHAT,
      messages: [{ role: 'user', content: 'JSON please' }, { role: 'assistant', content: '{"a":' }],
      response_format: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object', properties: {}, additionalProperties: false } } },
    }, 'response_format');
    expectTranslated('openai-chat-completions', 'openai-responses', { ...CHAT, response_format: { type: 'json_object' } });
  });

  it('refuses a request that ends with an assistant turn toward Messages, which would continue it (AR22b)', () => {
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] }, 'messages');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, input: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] }, 'input');
    expectTranslated('openai-chat-completions', 'openai-responses', { ...CHAT, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }] });
  });

  it('refuses a Messages request that ends with a prefill toward Chat Completions and Responses', () => {
    // A Messages prefill is the start of the answer, which the model continues; the OpenAI APIs would take it as a
    // finished assistant turn and answer after it.
    const prefill = { ...MESSAGES, messages: [{ role: 'user', content: 'Give me a JSON object with a name.' }, { role: 'assistant', content: '{"name": "' }] };
    const blocks = { ...MESSAGES, messages: [{ role: 'user', content: 'Go on.' }, { role: 'assistant', content: [{ type: 'text', text: 'Once upon' }] }] };
    for (const to of OTHERS['anthropic-messages']!) {
      expectRefused('anthropic-messages', to, prefill, 'messages');
      expectRefused('anthropic-messages', to, blocks, 'messages');
      // The same conversation ending with a user turn still translates.
      expectTranslated('anthropic-messages', to, { ...MESSAGES, messages: [...prefill.messages, { role: 'user', content: 'Thanks.' }] });
    }
  });
});

describe('media the target cannot carry', () => {
  it('refuses a file of another type than PDF, or a PDF by URL toward Chat Completions (AR19)', () => {
    const textFile = { ...RESPONSES, input: [{ role: 'user', content: [{ type: 'input_file', filename: 'notes.txt', file_data: 'data:text/plain;base64,aGVsbG8=' }, { type: 'input_text', text: 'Summarise.' }] }] };
    for (const to of OTHERS['openai-responses']!) expectRefused('openai-responses', to, textFile, 'input');
    const pdfUrl = { ...RESPONSES, input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/files/report' }] }] };
    expectRefused('openai-responses', 'anthropic-messages', pdfUrl, 'input');
    const messagesUrl = { ...MESSAGES, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] };
    expectRefused('anthropic-messages', 'openai-chat-completions', messagesUrl, 'messages');
    expectTranslated('anthropic-messages', 'openai-responses', messagesUrl);
  });

  it('refuses a Messages document with citations enabled (AR20)', () => {
    const body = { ...MESSAGES, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'Fact.' }, citations: { enabled: true } }, { type: 'text', text: 'Cite it.' }] }] };
    expectRefused('anthropic-messages', 'openai-chat-completions', body, 'messages');
  });

  it('refuses audio input and output (AR21)', () => {
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'wav' } }, 'modalities');
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }] }, 'messages');
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: null, audio: { id: 'audio_1' } }, { role: 'user', content: 'Again' }] }, 'messages');
  });
});

describe('limits and sampling the target cannot keep', () => {
  it('refuses stop sequences toward Responses, and more than 4 toward Chat Completions (AR24a)', () => {
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, stop: ['END'] }, 'stop');
    expectRefused('anthropic-messages', 'openai-responses', { ...MESSAGES, stop_sequences: ['END'] }, 'stop_sequences');
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, stop_sequences: ['a', 'b', 'c', 'd', 'e'] }, 'stop_sequences');
    expectTranslated('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, stop_sequences: ['a', 'b', 'c', 'd'] });
    expectTranslated('openai-chat-completions', 'openai-responses', { ...CHAT, stop: [] });
  });

  it('refuses an output limit below the Responses minimum of 16 (AR25b)', () => {
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, max_tokens: 0 }, 'max_tokens');
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, max_completion_tokens: 5 }, 'max_completion_tokens');
    expectRefused('anthropic-messages', 'openai-responses', { ...MESSAGES, max_tokens: 10 }, 'max_tokens');
    expectTranslated('openai-chat-completions', 'openai-responses', { ...CHAT, max_tokens: 16 });
  });

  it('refuses a temperature above the Messages maximum of 1 (AR26a)', () => {
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, temperature: 1.8 }, 'temperature');
    expectTranslated('openai-chat-completions', 'anthropic-messages', { ...CHAT, temperature: 1 });
  });

  it('refuses several choices, logprobs, logit bias, penalties and top_k where the target has none (AR28a)', () => {
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, n: 2 }, 'n');
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, logprobs: true }, 'logprobs');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, top_logprobs: 3 }, 'top_logprobs');
    expectRefused('openai-responses', 'anthropic-messages', { ...RESPONSES, include: ['message.output_text.logprobs'] }, 'include');
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, logit_bias: { '50256': -100 } }, 'logit_bias');
    expectRefused('openai-chat-completions', 'anthropic-messages', { ...CHAT, presence_penalty: 0.5 }, 'presence_penalty');
    expectRefused('openai-chat-completions', 'openai-responses', { ...CHAT, frequency_penalty: -1 }, 'frequency_penalty');
    expectRefused('anthropic-messages', 'openai-chat-completions', { ...MESSAGES, top_k: 40 }, 'top_k');
    expectTranslated('openai-chat-completions', 'anthropic-messages', { ...CHAT, n: 1, logit_bias: {}, presence_penalty: 0, frequency_penalty: 0, logprobs: false });
  });
});

describe('the generation endpoint is matched exactly', () => {
  it('refuses an upper-case path, which names another resource (AR35)', () => {
    expect(untranslatableRequest('openai-responses', 'openai-chat-completions', request('/V1/RESPONSES', RESPONSES))).toMatchObject({ param: 'path' });
  });
});

describe('a conversation that is not the list its API requires', () => {
  it('is not translated into an empty one (AR36)', () => {
    expectRefused('openai-chat-completions', 'openai-responses', { model: 'gpt-x', messages: 'hello' }, 'messages');
    expectRefused('anthropic-messages', 'openai-chat-completions', { model: 'claude-x', max_tokens: 64, messages: { role: 'user', content: 'hi' } }, 'messages');
    expectRefused('openai-responses', 'anthropic-messages', { model: 'gpt-x', input: 42 }, 'input');
  });
});

describe('tool state a translation cannot place', () => {
  it('refuses a function_call_output that names no call this request holds (AR15a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, input: [{ role: 'user', content: 'go' }, { type: 'function_call_output', name: 'f', output: 'done' }] }, 'input');
  });

  it('refuses allowed_tools that require a call but allow only hosted tools (AR6a)', () => {
    expectRefused('openai-responses', 'openai-chat-completions', { ...RESPONSES, tools: [{ type: 'web_search' }, { type: 'function', name: 'f', parameters: { type: 'object' } }], tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] } }, 'tool_choice');
  });
});

describe('an Accept header that refuses event streams (AP7)', () => {
  it('does not ask for one', () => {
    const prewarm = { ...RESPONSES, prompt_cache_options: { prewarm: true } };
    const req = { ...request('/v1/responses', prewarm), headers: { 'content-type': 'application/json', accept: 'text/event-stream;q=0, application/json' } };
    expect(untranslatableRequest('openai-responses', 'anthropic-messages', req)).toBeNull();
  });
});

describe('a conversation whose last turn is an empty user turn', () => {
  it('is refused toward Messages, where the assistant turn before it would become a prefill', () => {
    const chat = { ...CHAT, messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }, { role: 'user', content: '' }] };
    const responses = { ...RESPONSES, input: [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '' }] },
    ] };
    for (const [from, body, param] of [['openai-chat-completions', chat, 'messages'], ['openai-responses', responses, 'input']] as const) {
      const refusal = untranslatableRequest(from, 'anthropic-messages', request(from === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions', body));
      const result = translate(from, 'anthropic-messages', request(from === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions', body));
      // Refused for the assistant ending, or translated with a user turn last: never a prefill.
      if (refusal) {
        expect(refusal, from).toMatchObject({ param, code: 'native_protocol_required' });
        expect(refusal.message, from).toMatch(/ends with an assistant turn/);
        expect(result, from).toBeNull();
      } else {
        const messages = decode(result!.request.body).messages as Array<{ role: string }>;
        expect(messages.at(-1)?.role, from).toBe('user');
      }
    }
  });
});

describe('a Responses prewarm sent with stream false', () => {
  it('is not streamed whatever its Accept header says, so Messages takes it as a prewarm', () => {
    const prewarm = { ...RESPONSES, stream: false, prompt_cache_options: { prewarm: true } };
    for (const accept of ['text/event-stream', 'application/json, text/event-stream']) {
      const req = { ...request('/v1/responses', prewarm), headers: { 'content-type': 'application/json', accept } };
      expect(untranslatableRequest('openai-responses', 'anthropic-messages', req), accept).toBeNull();
      const result = transformRequest(req, { from: 'openai-responses', to: 'anthropic-messages' });
      expect(result, accept).not.toBeNull();
      expect(result!.streamRequested, accept).toBe(false);
      expect(decode(result!.request.body), accept).toMatchObject({ max_tokens: 0, stream: false });
    }
  });
});

describe('a request whose answer only a seller of its own API gives', () => {
  it('refuses a Chat Completions web_search_options, a search Chat search models always run before answering', () => {
    const body = { ...CHAT, web_search_options: { search_context_size: 'high' } };
    for (const to of OTHERS['openai-chat-completions']!) expectRefused('openai-chat-completions', to, body, 'web_search_options');
    // A Chat seller takes it as it is.
    expect(untranslatableRequest('openai-chat-completions', 'openai-chat-completions', request('/v1/chat/completions', body))).toBeNull();
    for (const to of OTHERS['openai-chat-completions']!) expectTranslated('openai-chat-completions', to, { ...CHAT, web_search_options: null });
  });

  it('refuses a Messages compaction request, which asks for a summary in place of a reply', () => {
    const body = { ...MESSAGES, compaction: { type: 'summarize' } };
    for (const to of OTHERS['anthropic-messages']!) expectRefused('anthropic-messages', to, body, 'compaction');
    for (const to of OTHERS['anthropic-messages']!) expectTranslated('anthropic-messages', to, { ...MESSAGES, compaction: null });
  });
});
