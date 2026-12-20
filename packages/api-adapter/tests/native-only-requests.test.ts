import { describe, expect, it } from 'vitest';
import { createRequestTranslationChecker, detectRequestServiceApiProtocol, renderRequestBodyAsOpenAIChat, selectTargetProtocolForRequest, transformRequest, transformRequestWithOutcome, untranslatableRequest } from '../src/index.js';
import { renderCanonicalRequestToOpenAIResponsesBody } from '../src/canonical.js';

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
const translate = (from: Protocol, fields: Record<string, unknown>, to: Protocol) => bodyOf(transformRequest(request(from, fields), { from, to }));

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
const searchResult = { type: 'search_result', source: 'https://example.com', title: 'Example', content: [{ type: 'text', text: 'fact' }] };
const refusal = { type: 'refusal', refusal: 'cannot comply' };
const fn = { type: 'function', name: 'read', parameters: { type: 'object' } };
const chatFn = { type: 'function', function: { name: 'read', parameters: { type: 'object' } } };
const schema = { type: 'json_schema', json_schema: { name: 'answer', schema: { type: 'object' } } };
const messagesFn = { name: 'read', input_schema: { type: 'object' } };
const hostedSearch = { type: 'web_search_20250305', name: 'web_search' };
const strictChatFn = { type: 'function', function: { name: 'write', parameters: { type: 'object' }, strict: true } };
const strictFn = { ...fn, name: 'write', strict: true };
const strictMessagesFn = { ...messagesFn, name: 'write', strict: true };
/** A finished tool turn in Chat history: the assistant's call and its result. */
const chatToolTurn = (call: Record<string, unknown>) => [
  ...user('write it'), { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: 'call_a', content: 'ok' },
];
const customCallHistory = chatToolTurn({ id: 'call_a', type: 'custom', custom: { name: 'write', input: 'freeform text' } });
/** Finished hosted-tool calls and their results, replayed with new calls disabled and no hosted tool declared. */
const hostedResponsesHistory = [
  ...['web_search_call', 'file_search_call', 'code_interpreter_call', 'computer_call', 'local_shell_call', 'shell_call', 'apply_patch_call',
    'image_generation_call', 'tool_search_call', 'tool_search_output'].map(type => ({ type, id: 'item_a', status: 'completed' })),
  { type: 'mcp_call', id: 'mc_1', server_label: 's', name: 'n', arguments: '{}', output: 'ok' },
  { type: 'mcp_list_tools', id: 'ml_1', server_label: 's', tools: [] },
  { type: 'mcp_approval_request', id: 'ma_1', server_label: 's', name: 'n', arguments: '{}' },
  { type: 'mcp_approval_response', approval_request_id: 'ma_1', approve: true },
];
const hostedMessagesHistory = [
  { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'news' } },
  { type: 'mcp_tool_use', id: 'mcptoolu_1', server_name: 's', name: 'n', input: {} },
  ...['web_search_tool_result', 'web_fetch_tool_result', 'code_execution_tool_result', 'bash_code_execution_tool_result',
    'text_editor_code_execution_tool_result', 'tool_search_tool_result', 'mcp_tool_result'].map(type => ({ type, tool_use_id: 'srvtoolu_1', content: [] })),
];
/** Each API's own spelling of "no tool calls" and of "call `read`". */
const disabledChoice: Record<Protocol, unknown> = { [chat]: 'none', [responses]: 'none', [messages]: { type: 'none' } };
const forcedReadChoice: Record<Protocol, unknown> = {
  [chat]: { type: 'function', function: { name: 'read' } },
  [responses]: { type: 'function', name: 'read' },
  [messages]: { type: 'tool', name: 'read' },
};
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
  [responses, 'input', { input: [{ type: 'custom_tool_call', call_id: 'a', name: 'apply_patch', input: { raw: true } }] }],
  [responses, 'input', { input: [{ type: 'local_shell_call_output', call_id: 'a', output: 'ok' }] }],
  [responses, 'input', { input: [{ type: 'compaction', encrypted_content: 'opaque' }] }],
  // The hub reads no `namespace` from a call and no refusal from the history.
  [responses, 'input', { input: [...user('read it'), { type: 'function_call', call_id: 'a', namespace: 'files', name: 'read', arguments: '{}' }, { type: 'function_call_output', call_id: 'a', output: 'ok' }], tool_choice: 'none' }],
  [responses, 'input', { input: [...user('hi'), { type: 'message', role: 'assistant', content: [refusal] }, ...user('continue')] }],
  [responses, 'background', { background: true }],
  [responses, 'truncation', { truncation: 'auto' }],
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
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', tools: [fn] }] }],
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', tools: [] }], tool_choice: 'required' }],
  [responses, 'tools', { tools: [{ type: 'namespace', name: 'files', defer_loading: true, tools: [fn] }] }],
  [responses, 'tools', { tools: [{ ...fn, defer_loading: true }] }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'custom', name: 'write' } }],
  [responses, 'tool_choice', { tool_choice: { type: 'web_search' } }],
  [responses, 'tool_choice', { tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] } }],
  [responses, 'tool_choice', { tools: [{ type: 'web_search' }], tool_choice: 'required' }],
  // An OpenAI `none` object is no `none` to the normalizers: they would drop it and allow calls.
  [chat, 'tool_choice', { tools: [strictChatFn], tool_choice: { type: 'none' } }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'none' } }],
  [responses, 'tool_choice', { tools: [{ type: 'web_search' }], tool_choice: { type: 'none' } }],
  // A choice that names no declared function, or is spelled for another API.
  [responses, 'tool_choice', { tools: [{ type: 'namespace', name: 'files', tools: [fn] }], tool_choice: { type: 'function', name: 'read' } }],
  [chat, 'tool_choice', { tools: [{ type: 'custom', custom: { name: 'write' } }], tool_choice: { type: 'function', function: { name: 'write' } } }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: { type: 'function', name: 'read' } }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'function', function: { name: 'read' } } }],
  [messages, 'tool_choice', { tools: [messagesFn], tool_choice: { type: 'tool' } }],
  // A blank or malformed name selects no declared function.
  [messages, 'tool_choice', { tools: [messagesFn], tool_choice: { type: 'tool', name: '  ' } }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: { type: 'function', function: [] } }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: { type: 'function', function: { name: '' } } }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: { type: 'function', function: { name: '  ' } } }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'function', name: '' } }],
  [responses, 'tool_choice', { tools: [fn], tool_choice: { type: 'function', name: '  ' } }],
  [chat, 'tool_choice', { tools: [chatFn], tool_choice: 'any' }],
  // A hosted or custom tool forced by `tool_choice`: the hub would drop it and lose the demand.
  [responses, 'tool_choice', { tools: [{ type: 'web_search' }, fn], tool_choice: 'required' }],
  [responses, 'tool_choice', { tools: [{ type: 'custom', name: 'apply_patch' }], tool_choice: 'required' }],
  [chat, 'tool_choice', { tools: [{ type: 'custom', custom: { name: 'write' } }], tool_choice: 'required' }],
  [messages, 'tool_choice', { tools: [hostedSearch, messagesFn], tool_choice: { type: 'any' } }],
  [messages, 'tool_choice', { tools: [hostedSearch, messagesFn], tool_choice: { type: 'tool', name: 'web_search' } }],
  // Versioned Anthropic client tools have no client schema and require native Messages whenever active.
  [messages, 'tools', { tools: [{ type: 'bash_20250124', name: 'bash' }] }],
  [messages, 'tools', { tools: [{ type: 'bash_20250124', name: 'bash' }, messagesFn], tool_choice: { type: 'auto' } }],
  [messages, 'tools', { tools: [{ type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' }] }],
  [messages, 'tools', { tools: [{ type: 'computer_20250124', name: 'computer', display_width_px: 1024, display_height_px: 768 }] }],
  [messages, 'tools', { tools: [{ type: 'memory_20250818', name: 'memory' }] }],
  [messages, 'tool_choice', { tools: [{ type: 'bash_20250124', name: 'bash' }], tool_choice: { type: 'tool', name: 'bash' } }],
  // A strict schema the model may use: no renderer carries `strict`.
  [chat, 'tools', { tools: [strictChatFn] }],
  [chat, 'tools', { tools: [strictChatFn], tool_choice: 'auto' }],
  [chat, 'tools', { tools: [strictChatFn], tool_choice: 'required' }],
  [chat, 'tools', { tools: [strictChatFn, chatFn], tool_choice: { type: 'function', function: { name: 'write' } } }],
  [responses, 'tools', { tools: [strictFn] }],
  [messages, 'tools', { tools: [strictMessagesFn] }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_id: 'file_a' } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { filename: 'claimed.pdf', file_data: 'YWJj' } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_data: pdf } }]) }],
  [chat, 'messages', { messages: user([{ type: 'file', file: { file_data: pdfDataUrl } }]) }],
  [chat, 'messages', { messages: [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'file', file: { file_data: nonPdf } }] }] }],
  [chat, 'messages', { messages: [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }],
  [chat, 'messages', { messages: user([{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }]) }],
  [chat, 'messages', { messages: [...user('hi'), { role: 'assistant', audio: { id: 'audio_a' } }] }],
  [chat, 'messages', { messages: [...user('hi'), { role: 'assistant', content: null, refusal: 'cannot comply' }, ...user('continue')] }],
  [chat, 'messages', { messages: [...user('hi'), { role: 'assistant', content: [refusal] }, ...user('continue')] }],
  // A historical custom tool call loses its name and freeform input, declared tool or not.
  [chat, 'messages', { messages: customCallHistory }],
  [chat, 'messages', { messages: customCallHistory, tools: [chatFn] }],
  [chat, 'messages', { messages: chatToolTurn({ id: 'call_a', custom: { name: 'write', input: 'freeform text' } }) }],
  // Legacy function calling, in the request or in history.
  [chat, 'functions', { functions: [chatFn.function] }],
  [chat, 'function_call', { function_call: 'auto' }],
  [chat, 'messages', { messages: [...user('read it'), { role: 'assistant', content: null, function_call: { name: 'read', arguments: '{}' } }] }],
  [chat, 'messages', { messages: [...user('read it'), { role: 'function', name: 'read', content: 'ok' }] }],
  [chat, 'n', { n: 2 }],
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
  [messages, 'messages', { messages: user([searchResult, { type: 'text', text: 'What does it say?' }]) }],
  [messages, 'messages', { messages: user([{ type: 'container_upload', file_id: 'file_a' }]) }],
  [messages, 'messages', { messages: [{ role: 'assistant', content: [{ type: 'compaction', content: 'summary' }] }] }],
  [messages, 'mcp_servers', { mcp_servers: [{ type: 'url', url: 'https://example.com/mcp', name: 'example' }] }],
  [messages, 'thread', { thread: { type: 'continue', previous_message_id: 'msg_a' } }],
  [messages, 'tools', { tools: [{ name: 'write', allowed_callers: ['code_execution'] }] }],
  [messages, 'tools', { tools: [{ name: 'write', input_schema: { type: 'object' }, defer_loading: true }] }],
  [messages, 'inference_geo', { inference_geo: 'us' }],
  [messages, 'top_k', { top_k: 5 }],
  [messages, 'container', { container: 'container_a' }],
  [messages, 'compaction', { compaction: { type: 'auto' } }],
  [messages, 'context_management.edits', { context_management: { edits: [{ type: 'compact_20260112' }] } }],
  [messages, 'context_management.edits', { context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }, { type: 'compact_20260112' }] } }],
  [messages, 'context_management.edits', { context_management: { edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }] } }],
  [responses, 'context_management', { context_management: [{ type: 'compaction', compact_threshold: 100000 }] }],
  [messages, 'output_config.format', { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }],
  [messages, 'output_format', { output_format: { type: 'json_schema', schema: { type: 'object' } } }],
  [messages, 'max_tokens', { max_tokens: 0 }],
  ...hostedResponsesHistory.map((item): [Protocol, string, Record<string, unknown>] =>
    [responses, 'input', { input: [...user('look it up'), item, ...user('continue')], tool_choice: 'none' }]),
  ...hostedMessagesHistory.map((block): [Protocol, string, Record<string, unknown>] =>
    [messages, 'messages', { messages: [...user('look it up'), { role: 'assistant', content: [block, { type: 'text', text: 'found' }] }, ...user('continue')], tool_choice: { type: 'none' } }]),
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
    // The image turn omits `type: 'message'` and has no text, and still reaches both targets.
    expect(bodyOf(transformRequest(req, { from: responses, to: chat })).messages)
      .toContainEqual({ role: 'user', content: [{ type: 'image_url', image_url: { url: image.source.url } }] });
    expect(JSON.stringify(bodyOf(transformRequest(req, { from: responses, to: messages })).messages)).toContain(JSON.stringify(image));
    expect(transformRequest(request(chat, { n: 1, logit_bias: {}, logprobs: false, top_logprobs: 0, presence_penalty: 0 }), { from: chat, to: messages })).not.toBeNull();
    expect(transformRequest(request(chat, { functions: [], function_call: 'none' }), { from: chat, to: messages })).not.toBeNull();
    expect(transformRequest(request(messages, { mcp_servers: [] }), { from: messages, to: chat })).not.toBeNull();
    const tool = { type: 'tool_use', id: 'a', name: 'read', input: { content: [storedDocument, remoteDocument] } };
    const tools = [{ name: 'read', input_schema: { type: 'object', examples: [remoteDocument] } }];
    const history = [{ role: 'assistant', content: [tool] }];
    expect(transformRequest(request(messages, { tools, messages: history }), { from: messages, to: chat })).not.toBeNull();
  });

  it('translates a Responses request that leaves truncation off', () => {
    for (const fields of [{}, { truncation: 'disabled' }, { truncation: null }]) {
      for (const to of [chat, messages] as const) {
        expect(untranslatableRequest(responses, to, request(responses, fields))).toBeNull();
        expect(transformRequest(request(responses, fields), { from: responses, to })).not.toBeNull();
      }
    }
  });

  it('translates text tool results and function tools, which the hub carries', () => {
    const chatTool = [{ role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'ok' }] }];
    const messagesTool = user([
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'ok' }] },
      { type: 'tool_result', tool_use_id: 'b', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'c', content: 'ok', is_error: false },
      image,
    ]);
    for (const to of protocols) {
      if (to !== chat) expect(untranslatableRequest(chat, to, request(chat, { messages: chatTool, tools: [chatFn], tool_choice: { type: 'function', function: { name: 'read' } } }))).toBeNull();
      if (to !== messages) expect(untranslatableRequest(messages, to, request(messages, { messages: messagesTool }))).toBeNull();
      if (to !== responses) expect(untranslatableRequest(responses, to, request(responses, { tools: [fn], tool_choice: { type: 'function', name: 'read' } }))).toBeNull();
    }
  });

  it('translates a message whose content is one block object like the same block in an array', () => {
    const toolUse = { type: 'tool_use', id: 'call_a', name: 'read', input: {} };
    const toolResult = { type: 'tool_result', tool_use_id: 'call_a', content: 'done', is_error: false };
    const turns = (wrap: (block: unknown) => unknown) => ({ messages: [
      ...user(wrap(image)), { role: 'assistant', content: wrap(toolUse) }, ...user(wrap(toolResult)), ...user(wrap({ type: 'text', text: 'continue' })),
    ] });
    for (const to of [chat, responses] as const) {
      expect(translate(messages, turns(block => block), to)).toEqual(translate(messages, turns(block => [block]), to));
    }
    expect(translate(messages, turns(block => block), chat).messages).toMatchObject([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: image.source.url } }] },
      { role: 'assistant', tool_calls: [{ id: 'call_a', function: { name: 'read' } }] },
      { role: 'tool', tool_call_id: 'call_a', content: 'done' },
      { role: 'user', content: 'continue' },
    ]);
  });

  it('translates an assistant message that carries no refusal', () => {
    for (const empty of [null, '']) {
      const history = [...user('hi'), { role: 'assistant', content: 'hello', refusal: empty }, ...user('continue')];
      for (const to of [responses, messages] as const) {
        expect(untranslatableRequest(chat, to, request(chat, { messages: history }))).toBeNull();
        expect(JSON.stringify(translate(chat, { messages: history }, to))).toContain('hello');
      }
    }
  });

  it('translates historical function tool calls, declared or not', () => {
    const history = chatToolTurn({ id: 'call_a', type: 'function', function: { name: 'read', arguments: '{}' } });
    for (const fields of [{ messages: history }, { messages: history, tools: [chatFn] }]) {
      for (const to of [responses, messages]) {
        expect(untranslatableRequest(chat, to, request(chat, fields))).toBeNull();
        expect(transformRequest(request(chat, fields), { from: chat, to })).not.toBeNull();
      }
    }
  });

  it('translates finished function calls and their results with new calls disabled', () => {
    const input = [...user('read it'), { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '{}' }, { type: 'function_call_output', call_id: 'call_a', output: 'ok' }];
    const turns = [...user('read it'), { role: 'assistant', content: [{ type: 'tool_use', id: 'call_a', name: 'read', input: {} }] }, ...user([{ type: 'tool_result', tool_use_id: 'call_a', content: 'ok' }])];
    for (const [from, fields] of [
      [responses, { input, tool_choice: 'none' }], [messages, { messages: turns, tool_choice: { type: 'none' } }],
    ] as const) {
      expect(translate(from, fields, chat).messages).toMatchObject([{ role: 'user' }, { role: 'assistant', tool_calls: [{ function: { name: 'read' } }] }, { role: 'tool', content: 'ok' }]);
    }
  });

  // The same tool choice in each API: Chat, Responses, Messages.
  it.each([
    [undefined, undefined, undefined],
    ['auto', 'auto', { type: 'auto' }],
    ['required', 'required', { type: 'any' }],
    [{ type: 'function', function: { name: 'read' } }, { type: 'function', name: 'read' }, { type: 'tool', name: 'read' }],
  ] as const)('preserves a one-call limit between every pair of APIs (%#)', (chatChoice, responsesChoice, messagesChoice) => {
    const limitedMessagesChoice = { ...(messagesChoice ?? { type: 'auto' }), disable_parallel_tool_use: true };
    const fromChat = { tools: [chatFn], tool_choice: chatChoice, parallel_tool_calls: false };
    const fromResponses = { tools: [fn], tool_choice: responsesChoice, parallel_tool_calls: false };
    const expectLimited = (body: Record<string, unknown>, choice: unknown) => {
      expect(body.tool_choice).toEqual(choice);
      expect(body.parallel_tool_calls).toBe(false);
    };
    expectLimited(translate(chat, fromChat, responses), responsesChoice);
    expectLimited(translate(responses, fromResponses, chat), chatChoice);
    for (const [from, fields] of [[chat, fromChat], [responses, fromResponses]] as const) {
      const body = translate(from, fields, messages);
      expect(body.tool_choice).toEqual(limitedMessagesChoice);
      expect(body).not.toHaveProperty('parallel_tool_calls');
    }
    // An omitted Messages choice cannot carry the limit, so the source says `auto`.
    const fromMessages = { tools: [messagesFn], tool_choice: limitedMessagesChoice };
    expectLimited(translate(messages, fromMessages, chat), chatChoice ?? 'auto');
    expectLimited(translate(messages, fromMessages, responses), responsesChoice ?? 'auto');
  });

  it('sends only the chosen function, with its one-call limit, when hosted tools sit beside it', () => {
    const fromMessages = { tools: [hostedSearch, messagesFn], tool_choice: { type: 'tool', name: 'read', disable_parallel_tool_use: true } };
    const fromResponses = { tools: [{ type: 'web_search' }, fn], tool_choice: { type: 'function', name: 'read' } };
    expect(translate(messages, fromMessages, chat)).toMatchObject({ tools: [{ type: 'function', function: { name: 'read' } }], parallel_tool_calls: false });
    expect(translate(messages, fromMessages, responses)).toMatchObject({ tools: [{ type: 'function', name: 'read' }], parallel_tool_calls: false });
    expect(translate(responses, fromResponses, chat).tools).toMatchObject([{ type: 'function', function: { name: 'read' } }]);
    expect(translate(responses, fromResponses, messages).tools).toMatchObject([{ name: 'read' }]);
  });

  it('translates hosted tools under `none`, and sends none of them', () => {
    for (const [from, fields] of [
      [responses, { tools: [{ type: 'web_search' }], tool_choice: 'none' }],
      [messages, { tools: [hostedSearch], tool_choice: { type: 'none' } }],
    ] as const) {
      for (const to of protocols) {
        if (to !== from) expect(translate(from, fields, to).tools).toBeUndefined();
      }
    }
  });

  it('translates `strict: false`, and strict tools the model may not call', () => {
    for (const [from, fields] of [
      [chat, { tools: [{ ...chatFn, function: { ...chatFn.function, strict: false } }] }],
      [responses, { tools: [{ ...fn, strict: false }] }],
      [messages, { tools: [{ ...messagesFn, strict: false }] }],
      [chat, { tools: [strictChatFn, chatFn], tool_choice: 'none' }],
      [chat, { tools: [strictChatFn, chatFn], tool_choice: { type: 'function', function: { name: 'read' } } }],
      [responses, { tools: [strictFn, fn], tool_choice: 'none' }],
      [responses, { tools: [strictFn, fn], tool_choice: { type: 'function', name: 'read' } }],
      [messages, { tools: [strictMessagesFn, messagesFn], tool_choice: { type: 'none' } }],
      [messages, { tools: [strictMessagesFn, messagesFn], tool_choice: { type: 'tool', name: 'read' } }],
    ] as const) {
      const choice: unknown = 'tool_choice' in fields ? fields.tool_choice : undefined;
      const disabled = choice === 'none' || JSON.stringify(choice) === JSON.stringify({ type: 'none' });
      for (const to of protocols) {
        if (to === from) continue;
        expect(untranslatableRequest(from, to, request(from, fields)), `${JSON.stringify(fields)} toward ${to}`).toBeNull();
        expect(transformRequest(request(from, fields), { from, to })).not.toBeNull();
        // The target must still disable calls, or force the loose `read`, never the strict `write`.
        if (choice !== undefined) {
          expect(translate(from, fields, to).tool_choice, `${JSON.stringify(fields)} toward ${to}`)
            .toEqual(disabled ? disabledChoice[to] : forcedReadChoice[to]);
        }
      }
    }
  });

  it('sends Chat and Messages tools to Responses as `strict: false`, with optional properties unchanged', () => {
    const parameters = { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'] };
    for (const strict of [{}, { strict: false }]) {
      for (const [from, tool] of [
        [chat, { type: 'function', function: { name: 'read', parameters, ...strict } }],
        [messages, { name: 'read', input_schema: parameters, ...strict }],
      ] as const) {
        expect(untranslatableRequest(from, responses, request(from, { tools: [tool] }))).toBeNull();
        expect(translate(from, { tools: [tool] }, responses).tools).toEqual([{ type: 'function', name: 'read', parameters, strict: false }]);
      }
    }
  });

  it('translates Responses tools omitting `strict` or setting `strict: null` or `false`, while refusing explicit `strict: true`', () => {
    const parameters = { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer' } }, required: ['path'] };
    for (const tool of [{ ...fn, parameters }, { ...fn, parameters, strict: null }, { ...fn, parameters, strict: false }]) {
      for (const to of [chat, messages] as const) {
        expect(untranslatableRequest(responses, to, request(responses, { tools: [tool] }))).toBeNull();
        expect(JSON.stringify(translate(responses, { tools: [tool] }, to).tools)).toContain(JSON.stringify(parameters));
      }
    }
    for (const to of [chat, messages] as const) {
      expect(untranslatableRequest(responses, to, request(responses, { tools: [{ ...fn, parameters, strict: true }] })))
        .toMatchObject({ code: 'native_protocol_required', param: 'tools' });
    }
  });

  it('still translates Codex Responses requests and preserves completed custom tool history', () => {
    const codexFields = {
      reasoning: { effort: 'high', summary: 'auto' },
      tool_choice: 'auto',
      tools: [
        { type: 'web_search' },
        { type: 'custom', name: 'apply_patch', format: grammar },
        { type: 'function', name: 'shell_command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
      ],
      input: [
        ...user('patch the file'),
        { type: 'custom_tool_call', call_id: 'call_p', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
        { type: 'custom_tool_call_output', call_id: 'call_p', output: 'Patched file.ts' },
        ...user('run tests'),
      ],
    };
    const req = request(responses, codexFields);
    expect(untranslatableRequest(responses, chat, req)).toBeNull();
    const chatBody = translate(responses, codexFields, chat);
    expect(chatBody.reasoning_effort).toBe('high');
    expect(chatBody.tools).toMatchObject([{ type: 'function', function: { name: 'shell_command' } }]);
    expect(chatBody.messages).toEqual([
      { role: 'user', content: 'patch the file' },
      { role: 'assistant', content: '[Tool call: apply_patch]\n*** Begin Patch\n*** End Patch' },
      { role: 'user', content: '[Tool result: apply_patch]\nPatched file.ts' },
      { role: 'user', content: 'run tests' },
    ]);
    expect(untranslatableRequest(responses, messages, req)).toBeNull();
    const messagesBody = translate(responses, codexFields, messages);
    expect(JSON.stringify(messagesBody.messages)).toContain('[Tool call: apply_patch]\\n*** Begin Patch\\n*** End Patch');
    expect(JSON.stringify(messagesBody.messages)).toContain('[Tool result: apply_patch]\\nPatched file.ts');
  });

  it('orders pending function_call_output ahead of custom_tool_call_output in parallel turns for Chat and Messages', () => {
    const parallel = {
      input: [
        ...user('patch and test'),
        { type: 'custom_tool_call', call_id: 'call_b', name: 'apply_patch', input: '*** Begin Patch' },
        { type: 'function_call', call_id: 'call_a', name: 'shell_command', arguments: '{"cmd":"npm test"}' },
        { type: 'custom_tool_call_output', call_id: 'call_b', output: 'Patched' },
        { type: 'function_call_output', call_id: 'call_a', output: 'All passed' },
      ],
    };
    const chatBody = translate(responses, parallel, chat);
    expect(chatBody.messages).toEqual([
      { role: 'user', content: 'patch and test' },
      {
        role: 'assistant',
        content: '[Tool call: apply_patch]\n*** Begin Patch',
        tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'shell_command', arguments: '{"cmd":"npm test"}' } }],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'All passed' },
      { role: 'user', content: '[Tool result: apply_patch]\nPatched' },
    ]);
    const messagesBody = translate(responses, parallel, messages);
    const turns = messagesBody.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(turns[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_a', content: 'All passed' },
        { type: 'text', text: '[Tool result: apply_patch]\nPatched' },
      ],
    });
  });

  it('translates versioned Anthropic client tools only when inactive, and drops server-hosted tools under auto', () => {
    const bash = { type: 'bash_20250124', name: 'bash' };
    for (const fields of [
      { tools: [bash], tool_choice: { type: 'none' } },
      { tools: [bash, messagesFn], tool_choice: { type: 'tool', name: 'read' } },
      { tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }, { type: 'code_execution_20250825', name: 'code_execution' }, { type: 'mcp_toolset', mcp_server_name: 's' }, messagesFn], tool_choice: { type: 'auto' } },
    ]) {
      for (const to of [chat, responses] as const) {
        expect(untranslatableRequest(messages, to, request(messages, fields))).toBeNull();
      }
    }
  });

  it('distinguishes failed Messages tool_result (is_error: true) from success on OpenAI targets even with identical content', () => {
    const turn = (content: string, isError: boolean) => ({
      tools: [hostedSearch, messagesFn],
      tool_choice: { type: 'auto' },
      messages: [
        ...user('run tests'),
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'read', input: {} }] },
        ...user([{ type: 'tool_result', tool_use_id: 'toolu_1', content, ...(isError ? { is_error: true } : {}) }]),
      ],
    });
    for (const content of ['', 'done']) {
      const expectedErr = content.length > 0 ? `[Tool Error] ${content}` : '[Tool Error]';
      for (const to of [chat, responses] as const) {
        expect(untranslatableRequest(messages, to, request(messages, turn(content, true)))).toBeNull();
        const okBody = translate(messages, turn(content, false), to);
        const errBody = translate(messages, turn(content, true), to);
        const toolContent = (body: Record<string, unknown>) => to === chat
          ? (body.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'tool')?.content
          : (body.input as Array<{ type: string; output: string }>).find((item) => item.type === 'function_call_output')?.output;
        expect(toolContent(okBody)).toBe(content);
        expect(toolContent(errBody)).toBe(expectedErr);
        expect(toolContent(errBody)).not.toBe(toolContent(okBody));
      }
    }
  });

  it('still translates foreign native reasoning and provider-signed or redacted thinking by contract', () => {
    const foreignReasoning = request(responses, {
      input: [
        ...user('check status'),
        { type: 'reasoning', id: 'rs_provider', summary: [], encrypted_content: 'gAAAA-opaque' },
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      ],
    });
    expect(untranslatableRequest(responses, chat, foreignReasoning)).toBeNull();
    expect(transformRequest(foreignReasoning, { from: responses, to: chat })).not.toBeNull();

    const signedThinking = request(messages, {
      messages: [
        ...user('check status'),
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'earlier thoughts', signature: 'EqQBCkYIBxgCKkA2b3Vy' },
            { type: 'redacted_thinking', data: 'opaque' },
            { type: 'text', text: 'Done.' },
          ],
        },
        ...user('next'),
      ],
    });
    expect(untranslatableRequest(messages, chat, signedThinking)).toBeNull();
    expect(transformRequest(signedThinking, { from: messages, to: chat })).not.toBeNull();
  });

  describe('image detail', () => {
    const url = 'https://example.com/picture.png';
    const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
    const responsesImage = (image: string, detail?: string) => ({ type: 'input_image', image_url: image, ...(detail === undefined ? {} : { detail }) });
    const chatImage = (image: string, detail?: string) => ({ type: 'image_url', image_url: { url: image, ...(detail === undefined ? {} : { detail }) } });
    const chatInputImage = (image: string, detail?: string) => ({ ...responsesImage(image, detail) });
    const responsesTurns = (part: Record<string, unknown>) => [
      [{ type: 'message', role: 'user', content: [part] }],
      user([part]),
    ];

    it('keeps an explicit detail between Chat and Responses', () => {
      for (const detail of ['high', 'low', 'auto']) {
        for (const image of [url, dataUrl]) {
          for (const input of responsesTurns(responsesImage(image, detail))) {
            expect(untranslatableRequest(responses, chat, request(responses, { input }))).toBeNull();
            expect(translate(responses, { input }, chat).messages).toEqual([{ role: 'user', content: [chatImage(image, detail)] }]);
          }
          for (const part of [chatImage(image, detail), chatInputImage(image, detail)]) {
            const fields = { messages: user([part]) };
            expect(untranslatableRequest(chat, responses, request(chat, fields))).toBeNull();
            expect(translate(chat, fields, responses).input).toEqual([{ type: 'message', role: 'user', content: [responsesImage(image, detail)] }]);
          }
        }
      }
    });

    it('keeps a `low` or `high` detail off Anthropic Messages, which has no detail', () => {
      for (const detail of ['high', 'low']) {
        for (const input of responsesTurns(responsesImage(url, detail))) {
          expect(untranslatableRequest(responses, messages, request(responses, { input }))).toMatchObject({ code: 'native_protocol_required', param: 'input' });
          expect(transformRequest(request(responses, { input }), { from: responses, to: messages })).toBeNull();
        }
        for (const part of [chatImage(url, detail), chatInputImage(url, detail)]) {
          const fields = { messages: user([part]) };
          expect(untranslatableRequest(chat, messages, request(chat, fields))).toMatchObject({ code: 'native_protocol_required', param: 'messages' });
          expect(transformRequest(request(chat, fields), { from: chat, to: messages })).toBeNull();
        }
      }
    });

    it('sends an `auto` or omitted detail to Anthropic Messages', () => {
      for (const detail of ['auto', undefined, '']) {
        for (const input of responsesTurns(responsesImage(url, detail))) {
          expect(untranslatableRequest(responses, messages, request(responses, { input }))).toBeNull();
          expect(JSON.stringify(translate(responses, { input }, messages).messages)).toContain(JSON.stringify(image));
        }
        expect(untranslatableRequest(chat, messages, request(chat, { messages: user([chatImage(url, detail)]) }))).toBeNull();
      }
      expect(untranslatableRequest(chat, messages, request(chat, { messages: user([{ type: 'image_url', image_url: { url, detail: null } }]) }))).toBeNull();
    });

    it('keeps a detail no other API knows on its original API', () => {
      for (const detail of ['original', 'ultra']) {
        for (const input of responsesTurns(responsesImage(url, detail))) {
          const req = request(responses, { input });
          expect(transformRequest(req, { from: responses, to: responses })?.request).toBe(req);
          for (const to of [chat, messages] as const) {
            expect(untranslatableRequest(responses, to, req), `${detail} toward ${to}`).toMatchObject({ code: 'native_protocol_required', param: 'input' });
            expect(transformRequest(req, { from: responses, to })).toBeNull();
          }
        }
        for (const to of [responses, messages] as const) {
          expect(untranslatableRequest(chat, to, request(chat, { messages: user([chatImage(url, detail)]) }))).toMatchObject({ param: 'messages' });
        }
      }
    });

    it('finds the strictest detail in a later image', () => {
      const input = (first: string, second: string) => user([responsesImage(url, first), { type: 'input_text', text: 'compare' }, responsesImage(dataUrl, second)]);
      expect(untranslatableRequest(responses, messages, request(responses, { input: input('auto', 'high') }))).toMatchObject({ param: 'input' });
      expect(untranslatableRequest(responses, chat, request(responses, { input: input('auto', 'high') }))).toBeNull();
      for (const first of ['auto', 'high']) {
        for (const to of [chat, messages] as const) {
          expect(untranslatableRequest(responses, to, request(responses, { input: input(first, 'original') })), `${first} then original toward ${to}`)
            .toMatchObject({ param: 'input' });
        }
      }
      const later = [...user([chatImage(url, 'high')]), { role: 'assistant', content: 'ok' }, ...user([chatImage(url, 'original')])];
      expect(untranslatableRequest(chat, responses, request(chat, { messages: later }))).toMatchObject({ param: 'messages' });
    });

    it('reads the request once and gives each target its own verdict', () => {
      const req = request(responses, { input: user([responsesImage(url, 'high')]) });
      for (const order of [[chat, messages, chat], [messages, chat, messages]] as const) {
        let reads = 0;
        const check = createRequestTranslationChecker(responses, { path: req.path, method: req.method, get body() { reads++; return req.body; } });
        for (const to of order) {
          expect(check(to)).toEqual(to === messages ? expect.objectContaining({ code: 'native_protocol_required', param: 'input' }) : null);
        }
        expect(reads).toBe(1);
      }
    });
  });

  describe('stop sequences', () => {
    it('keeps a Chat `stop` off Responses, which has no stop sequences', () => {
      for (const stop of ['END', ['END', 'DONE'], '\n', ['', 'END']]) {
        const req = request(chat, { stop });
        expect(untranslatableRequest(chat, responses, req), JSON.stringify(stop)).toMatchObject({ code: 'native_protocol_required', param: 'stop' });
        expect(transformRequest(req, { from: chat, to: responses })).toBeNull();
        expect(transformRequest(req, { from: chat, to: chat })?.request).toBe(req);
        expect(untranslatableRequest(chat, messages, req)).toBeNull();
        expect(translate(chat, { stop }, messages).stop_sequences).toEqual(Array.isArray(stop) ? stop : [stop]);
      }
    });

    it('keeps Messages `stop_sequences` off Responses', () => {
      const req = request(messages, { stop_sequences: ['END'] });
      expect(untranslatableRequest(messages, responses, req)).toMatchObject({ code: 'native_protocol_required', param: 'stop_sequences' });
      expect(transformRequest(req, { from: messages, to: responses })).toBeNull();
      expect(transformRequest(req, { from: messages, to: messages })?.request).toBe(req);
      expect(untranslatableRequest(messages, chat, req)).toBeNull();
      expect(translate(messages, { stop_sequences: ['END'] }, chat).stop).toEqual(['END']);
    });

    it('moves a Chat request with `stop` past a Responses fallback to Messages', () => {
      const req = request(chat, { stop: ['END'] });
      const check = createRequestTranslationChecker(chat, req);
      const selected = selectTargetProtocolForRequest(chat, [responses, messages], to => check(to) === null);
      expect(selected).toEqual({ targetProtocol: messages, requiresTransform: true });
      expect(translate(chat, { stop: ['END'] }, messages).stop_sequences).toEqual(['END']);
    });

    it('translates an empty stop to Responses without a `stop`', () => {
      for (const [from, fields] of [
        [chat, { stop: null }], [chat, { stop: '' }], [chat, { stop: [] }], [chat, { stop: [''] }],
        [messages, { stop_sequences: [] }], [messages, {}],
      ] as const) {
        expect(untranslatableRequest(from, responses, request(from, fields)), JSON.stringify(fields)).toBeNull();
        expect(translate(from, fields, responses)).not.toHaveProperty('stop');
      }
    });

    it('holds the Responses and the Messages verdicts from one read', () => {
      const req = request(chat, { stop: ['END'], messages: user([{ type: 'image_url', image_url: { url: 'https://example.com/picture.png', detail: 'high' } }]) });
      for (const order of [[responses, messages, responses], [messages, responses, messages]] as const) {
        let reads = 0;
        const check = createRequestTranslationChecker(chat, { path: req.path, method: req.method, get body() { reads++; return req.body; } });
        for (const to of order) {
          expect(check(to)).toMatchObject({ code: 'native_protocol_required', param: to === responses ? 'stop' : 'messages' });
        }
        expect(reads).toBe(1);
      }
    });

    it('never renders `stop` into a Responses body', () => {
      expect(renderCanonicalRequestToOpenAIResponsesBody({ model: 'model-a', stream: false, input: [], stop: ['END'] })).not.toHaveProperty('stop');
    });
  });

  describe('verbosity', () => {
    it('preserves explicit verbosity between Responses and Chat, with or without plain text format', () => {
      for (const level of ['low', 'medium', 'high']) {
        for (const text of [{ verbosity: level }, { format: { type: 'text' }, verbosity: level }]) {
          expect(untranslatableRequest(responses, chat, request(responses, { text }))).toBeNull();
          expect(translate(responses, { text }, chat).verbosity).toBe(level);
          expect(renderRequestBodyAsOpenAIChat(responses, { model: 'model-a', input: 'continue', text })?.verbosity).toBe(level);
        }
        for (const fields of [{ verbosity: level }, { verbosity: level, response_format: { type: 'text' } }]) {
          expect(untranslatableRequest(chat, responses, request(chat, fields))).toBeNull();
          expect(translate(chat, fields, responses).text).toEqual({ verbosity: level });
        }
      }
    });

    it('keeps explicit verbosity off Anthropic Messages, which has no equivalent', () => {
      for (const level of ['low', 'medium', 'high']) {
        for (const text of [{ verbosity: level }, { format: { type: 'text' }, verbosity: level }]) {
          const req = request(responses, { text });
          expect(transformRequest(req, { from: responses, to: responses })?.request).toBe(req);
          expect(untranslatableRequest(responses, messages, req)).toMatchObject({ code: 'native_protocol_required', param: 'text.verbosity' });
          expect(transformRequest(req, { from: responses, to: messages })).toBeNull();
        }
        for (const fields of [{ verbosity: level }, { verbosity: level, response_format: { type: 'text' } }]) {
          const req = request(chat, fields);
          expect(transformRequest(req, { from: chat, to: chat })?.request).toBe(req);
          expect(untranslatableRequest(chat, messages, req)).toMatchObject({ code: 'native_protocol_required', param: 'verbosity' });
          expect(transformRequest(req, { from: chat, to: messages })).toBeNull();
        }
      }
    });

    it('ignores omitted, null, empty, whitespace and non-string verbosity values', () => {
      for (const text of [undefined, null, 'low', {}, { format: { type: 'text' } }, { verbosity: null }, { verbosity: '' }, { verbosity: '   ' }, { verbosity: 3 }]) {
        const fields = text === undefined ? {} : { text };
        for (const to of [chat, messages] as const) {
          expect(untranslatableRequest(responses, to, request(responses, fields)), JSON.stringify(fields)).toBeNull();
          expect(translate(responses, fields, to)).not.toHaveProperty('verbosity');
        }
      }
      for (const verbosity of [undefined, null, '', '   ', 3, true, {}]) {
        const fields = verbosity === undefined ? {} : { verbosity };
        for (const to of [responses, messages] as const) {
          expect(untranslatableRequest(chat, to, request(chat, fields)), JSON.stringify(fields)).toBeNull();
          expect(translate(chat, fields, to)).not.toHaveProperty('text');
        }
      }
    });

    it('keeps structured output-format refusals ahead of verbosity', () => {
      const responsesReq = request(responses, { text: { format: { type: 'json_schema', name: 'answer', schema: { type: 'object' } }, verbosity: 'low' } });
      for (const to of [chat, messages] as const) {
        expect(untranslatableRequest(responses, to, responsesReq)).toMatchObject({ code: 'native_protocol_required', param: 'text.format' });
      }
      const chatReq = request(chat, { response_format: { type: 'json_object' }, verbosity: 'low' });
      for (const to of [responses, messages] as const) {
        expect(untranslatableRequest(chat, to, chatReq)).toMatchObject({ code: 'native_protocol_required', param: 'response_format' });
      }
    });
  });

  it('opts a request translated to Responses out of storage, and sends Chat no `store`', () => {
    for (const [from, fields] of [[chat, { store: false }], [chat, {}], [messages, {}]] as const) {
      expect(translate(from, fields, responses).store).toBe(false);
    }
    for (const to of [chat, messages] as const) {
      expect(translate(responses, { store: false }, to)).not.toHaveProperty('store');
    }
  });

  it.each([
    [chat, {}], [chat, { tools: [] }],
    [responses, {}], [responses, { tools: [] }], [responses, { tools: [{ type: 'web_search' }], tool_choice: 'none' }],
    [messages, {}], [messages, { tools: [] }],
  ] as const)('sends no tools, choice or limit when %s has no callable tool (%#)', (from, fields) => {
    const limit = from === messages ? { tool_choice: { type: 'auto', disable_parallel_tool_use: true } } : { parallel_tool_calls: false };
    for (const to of protocols) {
      if (to === from) continue;
      const body = translate(from, { ...fields, ...limit }, to);
      for (const field of ['tools', 'tool_choice', 'parallel_tool_calls']) expect(body).not.toHaveProperty(field);
    }
  });

  it('keeps `none` without a limit, and adds none for a limit the client did not set', () => {
    for (const [from, fields] of [
      [chat, { tools: [chatFn], tool_choice: 'none', parallel_tool_calls: false }],
      [responses, { tools: [fn], tool_choice: 'none', parallel_tool_calls: false }],
      [messages, { tools: [messagesFn], tool_choice: { type: 'none', disable_parallel_tool_use: true } }],
    ] as const) {
      for (const to of protocols) {
        if (to === from) continue;
        const body = translate(from, fields, to);
        expect(body.tool_choice).toEqual(to === messages ? { type: 'none' } : 'none');
        expect(body).not.toHaveProperty('parallel_tool_calls');
      }
    }
    for (const [from, fields] of [
      [chat, { tools: [chatFn], parallel_tool_calls: true }],
      [responses, { tools: [fn], parallel_tool_calls: true }],
      [messages, { tools: [messagesFn], tool_choice: { type: 'auto', disable_parallel_tool_use: false } }],
    ] as const) {
      for (const to of protocols) {
        if (to === from) continue;
        const body = translate(from, fields, to);
        expect(body).not.toHaveProperty('parallel_tool_calls');
        expect(body.tool_choice).toEqual(from === messages ? 'auto' : undefined);
      }
    }
  });

  it('says whether a request is refused, transformed or cannot be transformed', () => {
    const pair = { from: responses, to: chat } as const;
    const empty = new Uint8Array();
    const invalid = new TextEncoder().encode('{not json');
    const req = request(responses, {});
    // Path and method refusals hold whatever the body is.
    expect(transformRequestWithOutcome({ ...req, path: '/v1/responses/compact', body: empty }, pair))
      .toMatchObject({ kind: 'native-only', refusal: { code: 'native_protocol_required', param: 'path' } });
    expect(transformRequestWithOutcome({ ...req, method: 'GET', body: invalid }, pair))
      .toMatchObject({ kind: 'native-only', refusal: { param: 'method' } });
    expect(transformRequestWithOutcome(request(responses, { previous_response_id: 'resp_a' }), pair))
      .toMatchObject({ kind: 'native-only', refusal: { param: 'previous_response_id' } });
    // A generation POST whose body is no JSON object is not refused: it just cannot be transformed.
    expect(transformRequestWithOutcome({ ...req, body: invalid }, pair)).toEqual({ kind: 'unavailable' });
    expect(transformRequestWithOutcome({ ...req, body: empty }, pair)).toEqual({ kind: 'unavailable' });
    const transformed = transformRequestWithOutcome(req, pair);
    expect(transformed.kind === 'transformed' && transformed.result.request.path).toBe(paths[chat]);
    const native = transformRequestWithOutcome(req, { from: responses, to: responses });
    expect(native.kind === 'transformed' && native.result.request).toBe(req);
  });

  it('judges a request once for every target API, path before method before body', () => {
    const stored = request(responses, { previous_response_id: 'resp_a' });
    for (const [req, param] of [
      [{ ...stored, path: '/v1/responses/compact', method: 'GET' }, 'path'], [{ ...stored, method: 'GET' }, 'method'], [stored, 'previous_response_id'],
    ] as const) {
      let reads = 0;
      const check = createRequestTranslationChecker(responses, { path: req.path, method: req.method, get body() { reads++; return req.body; } });
      expect(check(responses)).toBeNull();
      expect(reads).toBe(0);
      for (const to of [chat, messages, chat] as const) {
        expect(check(to)).toEqual(untranslatableRequest(responses, to, req));
        expect(check(to)).toMatchObject({ code: 'native_protocol_required', param, message: expect.stringContaining(`The ${to} API`) });
      }
      expect(reads).toBe(param === 'previous_response_id' ? 1 : 0);
    }
    let reads = 0;
    const plain = request(responses, {});
    const check = createRequestTranslationChecker(responses, { path: plain.path, method: plain.method, get body() { reads++; return plain.body; } });
    expect([check(chat), check(messages), check('openai-images')]).toEqual([null, null, null]);
    expect(reads).toBe(1);
    expect(createRequestTranslationChecker(null, stored)(chat)).toBeNull();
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
    expect(bodyOf(transformRequest(request(chat, { max_tokens: 16 }), { from: chat, to: responses })).max_output_tokens).toBe(16);
    expect(bodyOf(transformRequest(request(responses, { max_output_tokens: 1 }), { from: responses, to: messages })).max_tokens).toBe(1);
    expect(bodyOf(transformRequest(request(messages, { max_tokens: 1 }), { from: messages, to: chat })).max_tokens).toBe(1);
  });

  describe('output limits below the Responses minimum of 16', () => {
    const limits = [
      [chat, 'max_tokens', messages, 'max_tokens'],
      [chat, 'max_completion_tokens', messages, 'max_tokens'],
      [messages, 'max_tokens', chat, 'max_tokens'],
    ] as const;

    it.each(limits.flatMap(([from, field, other, otherField]) => [1, 15].map(cap => [from, field, cap, other, otherField] as const)))(
      'keeps %s %s: %i off Responses and translates it unchanged elsewhere', (from, field, cap, other, otherField) => {
        const req = request(from, { [field]: cap });
        expect(untranslatableRequest(from, responses, req)).toMatchObject({ code: 'native_protocol_required', param: field });
        expect(transformRequest(req, { from, to: responses })).toBeNull();
        expect(transformRequest(req, { from, to: from })?.request).toBe(req);
        expect(untranslatableRequest(from, other, req)).toBeNull();
        expect(translate(from, { [field]: cap }, other)[otherField]).toBe(cap);
      });

    it.each(limits)('translates %s %s: 16 to Responses', (from, field) => {
      expect(untranslatableRequest(from, responses, request(from, { [field]: 16 }))).toBeNull();
      expect(translate(from, { [field]: 16 }, responses).max_output_tokens).toBe(16);
    });

    it('judges the Chat limit the hub reads, `max_completion_tokens` first', () => {
      expect(untranslatableRequest(chat, responses, request(chat, { max_tokens: 1, max_completion_tokens: 16 }))).toBeNull();
      expect(translate(chat, { max_tokens: 1, max_completion_tokens: 16 }, responses).max_output_tokens).toBe(16);
      expect(untranslatableRequest(chat, responses, request(chat, { max_tokens: 64, max_completion_tokens: 1 })))
        .toMatchObject({ param: 'max_completion_tokens' });
    });

    it('skips Responses for the next fallback', () => {
      const check = createRequestTranslationChecker(chat, request(chat, { max_completion_tokens: 1 }));
      expect(selectTargetProtocolForRequest(chat, [responses, messages], to => check(to) === null))
        .toEqual({ targetProtocol: messages, requiresTransform: true });
    });
  });

  it('translates context management that asks for no edits', () => {
    for (const [from, values] of [
      // Claude Code's default with thinking on: keeping every thinking block clears nothing.
      [messages, [null, {}, { edits: [] }, { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }]],
      [responses, [null, []]],
    ] as const) {
      for (const context_management of values) {
        for (const to of protocols) {
          if (to === from) continue;
          const req = request(from, { context_management });
          expect(untranslatableRequest(from, to, req), `${JSON.stringify(context_management)} toward ${to}`).toBeNull();
          expect(transformRequest(req, { from, to })).not.toBeNull();
        }
      }
    }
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
