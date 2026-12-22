import { describe, expect, it } from 'vitest';
import { transformRequest, untranslatableField, type ServiceApiProtocol } from '../src/index.js';

const PATHS: Partial<Record<ServiceApiProtocol, string>> = {
  'openai-responses': '/v1/responses',
  'openai-chat-completions': '/v1/chat/completions',
  'anthropic-messages': '/v1/messages',
};

function request(from: ServiceApiProtocol, fields: Record<string, unknown>, path = PATHS[from]!) {
  const turn = from === 'openai-responses' ? { input: 'hi' } : { messages: [{ role: 'user', content: 'hi' }] };
  const body = new TextEncoder().encode(JSON.stringify({ model: 'example-model', ...turn, ...fields }));
  return { requestId: 'req-1', method: 'POST', path, headers: {}, body };
}

function toChat(from: ServiceApiProtocol, fields: Record<string, unknown>): Record<string, unknown> {
  const result = transformRequest(request(from, fields), { from, to: 'openai-chat-completions' });
  return JSON.parse(new TextDecoder().decode(result!.request.body)) as Record<string, unknown>;
}

const fn = { type: 'function', name: 'read', parameters: { type: 'object' } };
const clientTool = { name: 'read', input_schema: { type: 'object' } };
const webSearch = { type: 'web_search_20250305', name: 'web_search' };
const user = (content: unknown) => [{ role: 'user', content }];

describe('untranslatableField', () => {
  it.each<[ServiceApiProtocol, string, Record<string, unknown>]>([
    ['openai-responses', 'previous_response_id', { previous_response_id: 'resp_1' }],
    ['openai-responses', 'conversation', { conversation: 'conv_1' }],
    ['openai-responses', 'background', { background: true }],
    ['openai-responses', 'include', { include: ['message.output_text.logprobs'] }],
    ['openai-responses', 'include', { include: ['web_search_call.action.sources'], tools: [fn, { type: 'web_search' }] }],
    ['openai-responses', 'include', { include: ['web_search_call.results'], tools: [fn, { type: 'web_search' }] }],
    ['openai-responses', 'text.format', { text: { format: { type: 'json_schema', name: 'out', schema: {} } } }],
    ['openai-responses', 'input', { input: [{ id: 'msg_1' }] }],
    ['openai-responses', 'input', { input: [{ type: 'compaction', encrypted_content: 'x' }] }],
    ['openai-responses', 'input', { input: [{ type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }] }],
    ['openai-responses', 'input', { input: user([{ type: 'input_file', file_id: 'file_1' }]) }],
    ['openai-responses', 'input', { input: user([{ type: 'input_image', file_id: 'file_1' }]) }],
    ['openai-responses', 'input', { input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }] }] }],
    ['openai-responses', 'tools', { tools: [{ type: 'web_search' }] }],
    ['openai-responses', 'tools', { tools: [fn, { type: 'file_search', vector_store_ids: ['vs_1'] }] }],
    ['openai-responses', 'tool_choice', { tools: [fn, { type: 'web_search' }], tool_choice: 'required' }],
    ['openai-responses', 'tool_choice', { tools: [fn, { type: 'web_search' }], tool_choice: { type: 'web_search' } }],
    ['openai-chat-completions', 'n', { n: 2 }],
    ['openai-chat-completions', 'functions', { functions: [{ name: 'read' }] }],
    ['openai-chat-completions', 'web_search_options', { web_search_options: {} }],
    ['openai-chat-completions', 'modalities', { modalities: ['text', 'audio'] }],
    ['openai-chat-completions', 'logprobs', { logprobs: true }],
    ['openai-chat-completions', 'logit_bias', { logit_bias: { 42: -100 } }],
    ['openai-chat-completions', 'response_format', { response_format: { type: 'json_object' } }],
    ['openai-chat-completions', 'messages', { messages: user([{ type: 'file', file: { file_id: 'file_1' } }]) }],
    ['openai-chat-completions', 'messages', { messages: [{ role: 'assistant', tool_calls: [{ id: 'c1', type: 'custom', custom: { name: 'patch', input: 'x' } }] }] }],
    ['openai-chat-completions', 'messages', { messages: [{ role: 'tool', tool_call_id: 'c1', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }],
    ['anthropic-messages', 'thread', { thread: { type: 'continue', previous_message_id: 'msg_1' } }],
    ['anthropic-messages', 'mcp_servers', { mcp_servers: [{ type: 'url', name: 'docs', url: 'https://example.com' }] }],
    ['anthropic-messages', 'inference_geo', { inference_geo: 'us' }],
    ['anthropic-messages', 'output_config.format', { output_config: { format: { type: 'json_schema', schema: {} } } }],
    ['anthropic-messages', 'messages', { messages: user([{ type: 'document', source: { type: 'file', file_id: 'file_1' } }]) }],
    ['anthropic-messages', 'messages', { messages: user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] }]) }],
    ['anthropic-messages', 'tools', { tools: [webSearch] }],
    ['anthropic-messages', 'tools', { tools: [clientTool, { type: 'bash_20250124', name: 'bash' }] }],
    ['anthropic-messages', 'tool_choice', { tools: [clientTool, webSearch], tool_choice: { type: 'tool', name: 'web_search' } }],
  ])('%s: names %s for %j', (from, field, fields) => {
    expect(untranslatableField(from, request(from, fields))).toBe(field);
  });

  it('names the path of another operation, whatever its body', () => {
    expect(untranslatableField('openai-responses', request('openai-responses', {}, '/v1/responses/compact'))).toBe('path');
    expect(untranslatableField('openai-responses', request('openai-responses', {}, '/v1/responses/?beta=1'))).toBeNull();
  });

  it.each<[string, ServiceApiProtocol, Record<string, unknown>]>([
    ['a Codex turn', 'openai-responses', {
      store: false,
      include: ['reasoning.encrypted_content'],
      text: { verbosity: 'low', format: { type: 'text' } },
      tools: [fn, { type: 'custom', name: 'apply_patch' }, { type: 'web_search' }],
      tool_choice: 'auto',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: 'https://example.com/a.png' }] },
        { type: 'reasoning', summary: [] },
        { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      ],
    }],
    ['a Claude Code turn', 'anthropic-messages', {
      top_k: 40,
      inference_geo: 'global',
      context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
      tools: [clientTool, webSearch],
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }, { type: 'tool_use', id: 't1', name: 'read', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }, { type: 'tool_reference', tool_name: 'read' }] }] },
      ],
    }],
    ['a Chat turn', 'openai-chat-completions', {
      n: 1,
      store: true,
      presence_penalty: 0.5,
      response_format: { type: 'text' },
      messages: [
        ...user([{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]),
        { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'ok' }] },
      ],
    }],
    ['hosted tools switched off', 'openai-responses', { tools: [{ type: 'image_generation' }], tool_choice: 'none' }],
  ])('lets %s be translated', (_name, from, fields) => {
    expect(untranslatableField(from, request(from, fields))).toBeNull();
  });
});

describe('requests that are translated', () => {
  it('leave out a hosted Anthropic tool instead of making up a function for it', () => {
    expect(toChat('anthropic-messages', { tools: [clientTool, webSearch] }).tools)
      .toEqual([{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }]);
  });

  it('keep an image sent alone in a Responses message without a type', () => {
    expect(toChat('openai-responses', { input: user([{ type: 'input_image', image_url: 'https://example.com/a.png' }]) }).messages)
      .toEqual([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }]);
  });
});
