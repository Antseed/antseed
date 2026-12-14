import { describe, expect, it } from 'vitest';
import { detectRequestServiceApiProtocol, selectTargetProtocolForRequest, transformRequest, untranslatableRequest } from '../src/index.js';

const paths = {
  'openai-responses': '/v1/responses',
  'openai-chat-completions': '/v1/chat/completions',
  'anthropic-messages': '/v1/messages',
};
type Protocol = keyof typeof paths;
const responses = 'openai-responses';
const chat = 'openai-chat-completions';
const messages = 'anthropic-messages';
const protocols = [responses, chat, messages] as const;
const user = (content: unknown) => [{ role: 'user', content }];
function request(from: Protocol, fields: Record<string, unknown>) {
  const prompt = from === responses ? { input: 'continue' } : { messages: user('continue') };
  return {
    requestId: 'request', method: 'POST', path: paths[from], headers: {},
    body: new TextEncoder().encode(JSON.stringify({ model: 'model-a', ...prompt, ...fields })),
  };
}
function bodyOf(result: ReturnType<typeof transformRequest>): Record<string, unknown> {
  expect(result).not.toBeNull();
  return JSON.parse(new TextDecoder().decode(result?.request.body)) as Record<string, unknown>;
}

const grammar = { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' };
const file = { type: 'input_file', file_id: 'file_a' };
const remoteFile = { type: 'input_file', file_url: 'https://example.com/remote.pdf' };
const remoteDocument = { type: 'document', source: { type: 'url', url: remoteFile.file_url } };
const nonPdf = 'data:text/plain;base64,YWJj';
const pdf = 'JVBERi0xLjQ=';
const pdfDataUrl = 'data:application/pdf;base64,JVBERi0=';
const storedDocument = { type: 'document', source: { type: 'file', file_id: 'file_a' } };
const inlinePdfDocument = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } };
const image = { type: 'image', source: { type: 'url', url: 'https://example.com/picture.png' } };
const fn = { type: 'function', name: 'read', parameters: { type: 'object' } };
const chatFn = { type: 'function', function: { name: 'read', parameters: { type: 'object' } } };
const schema = { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' } } };
const cases: [Protocol, string, Record<string, unknown>][] = [
  // Stored state the target cannot see.
  [responses, 'previous_response_id', { previous_response_id: 'resp_a' }],
  [responses, 'conversation', { conversation: { id: 'conv_a' } }],
  [responses, 'prompt', { prompt: { id: 'pmpt_a' } }],
  [responses, 'input', { input: [{ type: 'item_reference', id: 'msg_a' }] }],
  [responses, 'input', { input: [{ id: 'msg_a' }] }],
  [responses, 'input', { input: user([file]) }],
  [responses, 'input', { input: user([{ type: 'input_image', file_id: 'file_a' }]) }],
  [responses, 'input', { input: user([remoteFile]) }],
  [responses, 'input', { input: user([{ type: 'input_file', file_data: nonPdf }]) }],
  // Inline files and PDFs: no normalizer carries them yet.
  [responses, 'input', { input: user([{ type: 'input_file', file_data: pdf }]) }],
  [responses, 'input', { input: user([{ type: 'input_file', file_data: pdfDataUrl }]) }],
  // Tool outputs that are not a string become '' in the hub.
  [responses, 'input', { input: [{ type: 'function_call_output', call_id: 'a', output: [file] }] }],
  [responses, 'input', { input: [{ type: 'function_call_output', call_id: 'a', output: [remoteFile] }] }],
  [responses, 'input', { input: [{ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text: 'ok' }] }] }],
  [responses, 'input', { input: [{ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }] }],
  [responses, 'input', { input: [{ type: 'custom_tool_call_output', call_id: 'a', output: [{ type: 'input_file', file_data: 'YWJj' }] }] }],
  [responses, 'input', { input: [{ type: 'custom_tool_call_output', call_id: 'a', output: 'ok' }] }],
  [responses, 'input', { input: [{ type: 'custom_tool_call', call_id: 'a', name: 'write', input: 'text' }] }],
  [responses, 'background', { background: true }],
  [responses, 'store', { store: true }],
  [responses, 'generate', { generate: false }],
  [responses, 'prompt_cache_options.prewarm', { prompt_cache_options: { prewarm: true } }],
  [responses, 'prompt_cache_options.comparison_response_id', { prompt_cache_options: { comparison_response_id: 'resp_a' } }],
  [responses, 'include', { include: ['message.output_text.logprobs'] }],
  [responses, 'top_logprobs', { top_logprobs: 3 }],
  [responses, 'moderation', { moderation: 'auto' }],
  [responses, 'max_output_tokens', { max_output_tokens: 0 }],
  [responses, 'text.format', { text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' } } } }],
  [responses, 'grammar', { grammar }],
  // Tools the hub would strip.
  [responses, 'tools', { tools: [{ type: 'custom', name: 'write', format: grammar }] }],
  [responses, 'tools', { tools: [{ type: 'custom', name: 'write' }] }],
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', tools: [fn] }] }],
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', tools: [] }], tool_choice: 'required' }],
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', defer_loading: true, tools: [fn] }] }],
  [responses, 'tools', { tools: [{ ...fn, defer_loading: true }] }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'custom', name: 'write' } }],
  [responses, 'tool_choice', { tool_choice: { type: 'web_search' } }],
  [responses, 'tool_choice', { tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] } }],
  [responses, 'tool_choice', { tools: [{ type: 'web_search' }], tool_choice: 'required' }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_id: 'file_a' } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { filename: 'claimed.pdf', file_data: 'YWJj' } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_data: pdf } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_data: pdfDataUrl } }]) }],
  [chat, 'messages', { messages: [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'file', file: { file_data: nonPdf } }] }] }],
  [chat, 'messages', { messages: [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }],
  [chat, 'messages', { messages: user([{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }]) }],
  [chat, 'messages', { messages: [...user('hi'), { role: 'assistant', audio: { id: 'audio_a' } }] }],
  [chat, 'n', { n: 2 }],
  [chat, 'tools', { tools: [{ type: 'custom', custom: { name: 'write', format: grammar } }] }],
  [chat, 'tools', { tools: [{ type: 'custom', custom: { name: 'write' } }] }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: { type: 'custom', custom: { name: 'write' } } }],
  [chat, 'logit_bias', { logit_bias: { '42': -100 } }],
  [chat, 'logprobs', { logprobs: true }],
  [chat, 'top_logprobs', { top_logprobs: 2 }],
  [chat, 'web_search_options', { web_search_options: {} }],
  [chat, 'modalities', { modalities: ['text', 'audio'] }],
  [chat, 'audio', { audio: { voice: 'alloy', format: 'wav' } }],
  [chat, 'presence_penalty', { presence_penalty: 0.5 }],
  [chat, 'frequency_penalty', { frequency_penalty: -0.5 }],
  [chat, 'response_format', { response_format: schema }],
  [chat, 'store', { store: true }],
  [chat, 'max_tokens', { max_tokens: 0 }],
  [chat, 'max_completion_tokens', { max_completion_tokens: 0 }],
  [chat, 'max_completion_tokens', { max_completion_tokens: 0, max_tokens: 64 }],
  [messages, 'messages', { messages: user([remoteDocument]) }],
  [messages, 'messages', { messages: user([storedDocument]) }],
  [messages, 'messages', { messages: user([inlinePdfDocument]) }],
  [messages, 'messages', { messages: user([{ type: 'document', source: { type: 'base64', media_type: 'text/plain', data: 'YWJj' } }]) }],
  [messages, 'messages', { messages: user([{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'notes' } }]) }],
  [messages, 'messages', { messages: user(inlinePdfDocument) }],
  [messages, 'messages', { messages: user([{ type: 'image', source: { type: 'file', file_id: 'file_a' } }]) }],
  [messages, 'messages', { messages: user([{ type: 'tool_result', tool_use_id: 'a', content: [remoteDocument] }]) }],
  [messages, 'messages', { messages: user([{ type: 'tool_result', tool_use_id: 'a', content: [storedDocument] }]) }],
  [messages, 'messages', { messages: user([{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'see' }, image] }]) }],
  [messages, 'messages', { messages: user([{ type: 'tool_result', tool_use_id: 'a', content: image }]) }],
  [messages, 'messages', { messages: user([{ type: 'container_upload', file_id: 'file_a' }]) }],
  [messages, 'thread', { thread: { type: 'continue', previous_message_id: 'msg_a' } }],
  [messages, 'tools', { tools: [{ name: 'write', allowed_callers: ['code_execution'] }] }],
  [messages, 'tools', { tools: [{ name: 'write', input_schema: { type: 'object' }, defer_loading: true }] }],
  [messages, 'inference_geo', { inference_geo: 'us' }],
  [messages, 'top_k', { top_k: 5 }],
  [messages, 'container', { container: 'container_a' }],
  [messages, 'compaction', { compaction: { type: 'auto' } }],
  [messages, 'output_config.format', { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }],
  [messages, 'output_format', { output_format: { type: 'json_schema', schema: { type: 'object' } } }],
  [messages, 'max_tokens', { max_tokens: 0 }],
];

describe('native-only requests', () => {
  it.each(cases)('keeps %s %s on its original API (%#)', (from, param, fields) => {
    const req = request(from, fields);
    expect(untranslatableRequest(from, from, req)).toBeNull();
    expect(transformRequest(req, { from, to: from })?.request).toBe(req);
    for (const to of protocols) {
      if (from === to) continue;
      expect(untranslatableRequest(from, to, req)).toMatchObject({ code: 'native_protocol_required', param });
      expect(transformRequest(req, { from, to }), `${param} toward ${to}`).toBeNull();
    }
  });

  it('does not confuse client data with stored content or defaults with constraints', () => {
    const req = request(responses, { previous_response_id: null, background: false, store: false, input: [
      { type: 'function_call', name: 'read', call_id: 'a', arguments: JSON.stringify(file) },
      { type: 'function_call_output', call_id: 'a', output: 'ok' },
      ...user([{ type: 'input_image', image_url: 'https://example.com/picture.png' }]),
    ] });
    expect(transformRequest(req, { from: responses, to: chat })).not.toBeNull();
    expect(transformRequest(request(chat, { n: 1, logit_bias: {}, logprobs: false, top_logprobs: 0, presence_penalty: 0 }), { from: chat, to: messages })).not.toBeNull();
    const tool = { type: 'tool_use', id: 'a', name: 'read', input: { content: [storedDocument, remoteDocument] } };
    const tools = [{ name: 'read', input_schema: { type: 'object', examples: [remoteDocument] } }];
    const history = [{ role: 'assistant', content: [tool] }];
    expect(transformRequest(request(messages, { tools, messages: history }), { from: messages, to: chat })).not.toBeNull();
  });

  it('translates text tool results and function tools, which the hub carries', () => {
    const chatTool = [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'ok' }] }];
    const messagesTool = user([
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'ok' }] },
      { type: 'tool_result', tool_use_id: 'b', content: 'ok' },
      image,
    ]);
    for (const to of protocols) {
      if (to !== chat) expect(untranslatableRequest(chat, to, request(chat, { messages: chatTool, tools: [chatFn], tool_choice: { type: 'function', function: { name: 'read' } } }))).toBeNull();
      if (to !== messages) expect(untranslatableRequest(messages, to, request(messages, { messages: messagesTool }))).toBeNull();
      if (to !== responses) expect(untranslatableRequest(responses, to, request(responses, { tools: [fn], tool_choice: { type: 'function', name: 'read' } }))).toBeNull();
    }
  });

  it('reads the shorthand item reference only among top-level input items', () => {
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi', id: 'part_a' }, { id: 'part_b', text: 'there' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok', id: 'msg_a' }] },
      { type: 'function_call', call_id: 'a', name: 'read', arguments: '{}', id: 'fc_a' },
      { type: 'function_call_output', call_id: 'a', output: 'ok', id: 'fco_a' },
    ];
    expect(untranslatableRequest(responses, chat, request(responses, { input }))).toBeNull();
    expect(untranslatableRequest(responses, chat, request(responses, { input: [...input, { id: 'msg_b' }] })))
      .toMatchObject({ param: 'input' });
  });

  it('keeps every output limit above zero, and reads the limit the source API reads', () => {
    expect(untranslatableRequest(chat, messages, request(chat, { max_completion_tokens: 64, max_tokens: 0 }))).toBeNull();
    expect(bodyOf(transformRequest(request(chat, { max_completion_tokens: 64, max_tokens: 0 }), { from: chat, to: messages })).max_tokens).toBe(64);
    expect(bodyOf(transformRequest(request(chat, { max_tokens: 1 }), { from: chat, to: responses })).max_output_tokens).toBe(1);
    expect(bodyOf(transformRequest(request(responses, { max_output_tokens: 1 }), { from: responses, to: messages })).max_tokens).toBe(1);
    expect(bodyOf(transformRequest(request(messages, { max_tokens: 1 }), { from: messages, to: chat })).max_tokens).toBe(1);
  });

  it('refuses logprobs and moderation toward every fallback, Chat and Responses included', () => {
    for (const [from, to, fields] of [
      [responses, chat, { include: ['message.output_text.logprobs'] }],
      [responses, chat, { top_logprobs: 1 }],
      [responses, chat, { moderation: 'auto' }],
      [chat, responses, { logprobs: true }],
      [chat, responses, { top_logprobs: 1 }],
    ] as const) {
      expect(transformRequest(request(from, fields), { from, to }), JSON.stringify(fields)).toBeNull();
    }
  });

  it('checks each fallback with its own verdict and never filters the source API', () => {
    // A verdict that refuses only Responses moves the request to the next fallback that speaks it.
    expect(selectTargetProtocolForRequest(chat, [responses, messages], to => to !== responses))
      .toEqual({ targetProtocol: messages, requiresTransform: true });
    expect(selectTargetProtocolForRequest(chat, [responses, messages], to => to !== messages))
      .toEqual({ targetProtocol: responses, requiresTransform: true });
    expect(selectTargetProtocolForRequest(chat, [responses, messages], () => false)).toBeNull();
    expect(selectTargetProtocolForRequest(chat, [messages, chat], () => false))
      .toEqual({ targetProtocol: chat, requiresTransform: false });
  });

  it('never turns a subresource or a non-POST into a generation', () => {
    const req = request(responses, {});
    const pair = { from: responses, to: chat } as const;
    expect(transformRequest({ ...req, path: '/v1/responses/compact' }, pair)).toBeNull();
    expect(transformRequest({ ...req, method: 'GET' }, pair)).toBeNull();
    expect(transformRequest({ ...req, path: '/v1/responses?beta=true' }, pair)).not.toBeNull();
  });

  it.each([
    [responses, '/v1/responses/input_tokens'],
    [responses, '/v1/responses/resp_a/cancel'],
    [messages, '/v1/messages/count_tokens'],
    [messages, '/v1/messages/batches'],
    [chat, '/v1/chat/completions/foo'],
    [chat, '/V1/CHAT/COMPLETIONS/foo?x=1'],
  ] as const)('never translates the %s subresource %s as a generation', (from, path) => {
    const req = { ...request(from, {}), path };
    for (const to of protocols) {
      if (to === from) continue;
      expect(untranslatableRequest(from, to, req)).toMatchObject({ param: 'path' });
      expect(transformRequest(req, { from, to })).toBeNull();
    }
    // Detection still names the API, so the subresource can pass natively to a seller that speaks it.
    expect(detectRequestServiceApiProtocol({ path, headers: {} })).toBe(from);
    expect(transformRequest(req, { from, to: from })?.request).toBe(req);
  });

  it.each(['/V1/Responses', '/v1/RESPONSES/', '/v1/responses?beta=true'])('matches the generation path %s case-insensitively', path => {
    const req = { ...request(responses, {}), path };
    expect(detectRequestServiceApiProtocol({ path, headers: {} })).toBe(responses);
    expect(untranslatableRequest(responses, chat, req)).toBeNull();
    expect(transformRequest(req, { from: responses, to: chat })).not.toBeNull();
  });
});
