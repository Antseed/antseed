import { describe, expect, it } from 'vitest';
import {
  createRequestTranslationChecker,
  selectTargetProtocolForRequest,
  transformRequest,
  transformRequestWithOutcome,
  untranslatableRequest,
  type SerializedHttpRequest,
  type ServiceApiProtocol,
} from '../src/index.js';
import type { TranslatedProtocol } from '../src/detect.js';

const PATHS: Record<TranslatedProtocol, string> = {
  'openai-responses': '/v1/responses',
  'anthropic-messages': '/v1/messages',
  'openai-chat-completions': '/v1/chat/completions',
};

const OTHER_TARGETS: Record<TranslatedProtocol, TranslatedProtocol[]> = {
  'openai-responses': ['openai-chat-completions', 'anthropic-messages'],
  'anthropic-messages': ['openai-chat-completions', 'openai-responses'],
  'openai-chat-completions': ['openai-responses', 'anthropic-messages'],
};

function makeRequest(
  protocol: TranslatedProtocol,
  body: Record<string, unknown> | Uint8Array,
  overrides: Partial<Pick<SerializedHttpRequest, 'method' | 'path' | 'headers'>> = {},
): SerializedHttpRequest {
  return {
    requestId: 'req-native',
    method: overrides.method ?? 'POST',
    path: overrides.path ?? PATHS[protocol],
    headers: {
      'content-type': 'application/json',
      ...(protocol === 'anthropic-messages' ? { 'anthropic-version': '2023-06-01' } : {}),
      ...overrides.headers,
    },
    body: body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)),
  };
}

function baseBody(protocol: TranslatedProtocol, extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (protocol === 'openai-responses') return { model: 'example-model', input: 'hello', ...extra };
  if (protocol === 'anthropic-messages') {
    return { model: 'example-model', max_tokens: 128, messages: [{ role: 'user', content: 'hello' }], ...extra };
  }
  return { model: 'example-model', messages: [{ role: 'user', content: 'hello' }], ...extra };
}

describe('untranslatableRequest — paths and methods', () => {
  it.each<[TranslatedProtocol, string, string, string]>([
    ['openai-responses', 'POST', '/v1/responses/input_tokens', 'path'],
    ['openai-responses', 'POST', '/v1/responses/compact', 'path'],
    ['openai-responses', 'GET', '/v1/responses/resp_123', 'path'],
    ['openai-responses', 'DELETE', '/v1/responses/resp_123', 'path'],
    ['openai-responses', 'GET', '/v1/responses', 'method'],
    ['anthropic-messages', 'POST', '/v1/messages/count_tokens', 'path'],
    ['anthropic-messages', 'POST', '/v1/messages/batches', 'path'],
    ['anthropic-messages', 'POST', '/v1/complete', 'path'],
    ['anthropic-messages', 'GET', '/v1/messages', 'method'],
    ['openai-chat-completions', 'GET', '/v1/chat/completions/chatcmpl_123', 'path'],
    ['openai-chat-completions', 'GET', '/v1/chat/completions', 'method'],
  ])('refuses %s %s %s as %s across every other protocol', (from, method, path, expectedParam) => {
    const req = makeRequest(from, new Uint8Array(0), { method, path });
    for (const to of OTHER_TARGETS[from]) {
      const refusal = untranslatableRequest(from, to, req);
      expect(refusal?.code).toBe('native_protocol_required');
      expect(refusal?.param).toBe(expectedParam);
      expect(transformRequestWithOutcome(req, { from, to })).toEqual({ kind: 'native-only', refusal });
    }
    expect(untranslatableRequest(from, from, req)).toBeNull();
  });

  it('allows trailing slash and query string on generation endpoints', () => {
    const req = makeRequest('openai-responses', baseBody('openai-responses'), { path: '/v1/responses/?beta=1' });
    for (const to of OTHER_TARGETS['openai-responses']) {
      expect(untranslatableRequest('openai-responses', to, req)).toBeNull();
    }
  });
});

describe('untranslatableRequest — native-only parameters', () => {
  it.each<[TranslatedProtocol, Record<string, unknown>, string]>([
    ['openai-responses', { previous_response_id: 'resp_1' }, 'previous_response_id'],
    ['openai-responses', { conversation: 'conv_1' }, 'conversation'],
    ['openai-responses', { prompt: { id: 'pmpt_1' } }, 'prompt'],
    ['openai-responses', { background: true }, 'background'],
    ['openai-responses', { truncation: 'auto' }, 'truncation'],
    ['openai-responses', { generate: false }, 'generate'],
    ['openai-responses', { prompt_cache_options: { prewarm: true } }, 'prompt_cache_options.prewarm'],
    ['openai-responses', { prompt_cache_options: { comparison_response_id: 'resp_0' } }, 'prompt_cache_options.comparison_response_id'],
    ['openai-responses', { context_management: [{ type: 'compaction' }] }, 'context_management'],
    ['openai-responses', { store: true }, 'store'],
    ['openai-responses', { include: ['message.output_text.logprobs'] }, 'include'],
    ['openai-responses', { top_logprobs: 3 }, 'top_logprobs'],
    ['openai-responses', { moderation: 'strict' }, 'moderation'],
    ['openai-responses', { grammar: 'root ::= "ok"' }, 'grammar'],
    ['openai-responses', { text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } } } }, 'text.format'],
    ['openai-responses', { max_output_tokens: 0 }, 'max_output_tokens'],
    ['anthropic-messages', { thread: { type: 'continue' } }, 'thread'],
    ['anthropic-messages', { thread: { previous_message_id: 'msg_1' } }, 'thread'],
    ['anthropic-messages', { container: 'cntr_1' }, 'container'],
    ['anthropic-messages', { compaction: { trigger: 'auto' } }, 'compaction'],
    ['anthropic-messages', { inference_geo: 'us' }, 'inference_geo'],
    ['anthropic-messages', { mcp_servers: [{ name: 'docs', url: 'https://example.com' }] }, 'mcp_servers'],
    ['anthropic-messages', { context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } }, 'context_management.edits'],
    ['anthropic-messages', { output_config: { format: { type: 'json_schema', schema: { type: 'object' } } } }, 'output_config.format'],
    ['anthropic-messages', { output_format: { type: 'json_schema', schema: { type: 'object' } } }, 'output_format'],
    ['anthropic-messages', { top_k: 40 }, 'top_k'],
    ['anthropic-messages', { grammar: 'root ::= "ok"' }, 'grammar'],
    ['anthropic-messages', { max_tokens: 0 }, 'max_tokens'],
    ['openai-chat-completions', { store: true }, 'store'],
    ['openai-chat-completions', { n: 2 }, 'n'],
    ['openai-chat-completions', { functions: [{ name: 'legacy' }] }, 'functions'],
    ['openai-chat-completions', { function_call: { name: 'legacy' } }, 'function_call'],
    ['openai-chat-completions', { web_search_options: { search_context_size: 'low' } }, 'web_search_options'],
    ['openai-chat-completions', { modalities: ['text', 'audio'] }, 'modalities'],
    ['openai-chat-completions', { audio: { voice: 'alloy', format: 'wav' } }, 'audio'],
    ['openai-chat-completions', { logprobs: true }, 'logprobs'],
    ['openai-chat-completions', { top_logprobs: 2 }, 'top_logprobs'],
    ['openai-chat-completions', { logit_bias: { '42': -10 } }, 'logit_bias'],
    ['openai-chat-completions', { presence_penalty: 0.5 }, 'presence_penalty'],
    ['openai-chat-completions', { frequency_penalty: -0.2 }, 'frequency_penalty'],
    ['openai-chat-completions', { moderation: true }, 'moderation'],
    ['openai-chat-completions', { grammar: 'root ::= "ok"' }, 'grammar'],
    ['openai-chat-completions', { response_format: { type: 'json_object' } }, 'response_format'],
    ['openai-chat-completions', { max_completion_tokens: 0 }, 'max_completion_tokens'],
    ['openai-chat-completions', { max_tokens: 0 }, 'max_tokens'],
  ])('refuses %s %j as %s', (from, extra, expectedParam) => {
    const req = makeRequest(from, baseBody(from, extra));
    for (const to of OTHER_TARGETS[from]) {
      expect(untranslatableRequest(from, to, req)?.param).toBe(expectedParam);
    }
  });
});

describe('untranslatableRequest — native-only conversation content', () => {
  it.each<[TranslatedProtocol, Record<string, unknown>, string]>([
    ['openai-responses', { input: [{ id: 'item_1' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'item_reference', id: 'item_1' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'compaction', encrypted_content: 'x' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'mcp_approval_request', id: 'm1' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: 'diff' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'image_generation_call', id: 'ig_1', status: 'completed' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }] }, 'input'],
    ['openai-responses', { input: [{ type: 'function_call', call_id: 'c1', name: 'read', namespace: 'fs', arguments: '{}' }] }, 'input'],
    ['openai-responses', { input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file_1' }] }] }, 'input'],
    ['openai-responses', { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_1' }] }] }, 'input'],
    ['openai-responses', { input: [{ role: 'user', content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=' }] }] }, 'input'],
    ['openai-responses', { input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }] }] }, 'input'],
    ['openai-responses', { input: [{ type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] }] }, 'input'],
    ['openai-responses', { input: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] }] }, 'input'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'container_upload', file_id: 'f1' }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'assistant', content: [{ type: 'compaction', content: 'summary' }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'search_result', source: 'https://example.com', title: 'Ex', content: [] }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'assistant', content: [{ type: 'server_tool_use', id: 'st1', name: 'web_search', input: {} }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'assistant', content: [{ type: 'web_search_tool_result', tool_use_id: 'st1', content: [] }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'file_1' } }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_1' } }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'file', file_id: 'file_1' } }] }] }] }, 'messages'],
    ['anthropic-messages', { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'function', name: 'f', content: 'ok' }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'tool', tool_call_id: 'c1', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'assistant', content: null, function_call: { name: 'f', arguments: '{}' } }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'assistant', audio: { id: 'audio_1' } }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'assistant', content: null, refusal: 'cannot comply' }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'cannot comply' }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'assistant', tool_calls: [{ id: 'c1', type: 'custom', custom: { name: 'patch', input: 'x' } }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'file_1' } }] }] }, 'messages'],
    ['openai-chat-completions', { messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=' } }] }] }, 'messages'],
  ])('refuses %s %j as %s', (from, extra, expectedParam) => {
    const req = makeRequest(from, baseBody(from, extra));
    for (const to of OTHER_TARGETS[from]) {
      expect(untranslatableRequest(from, to, req)?.param).toBe(expectedParam);
    }
  });
});

describe('untranslatableRequest — tools, tool_choice, and real-world compatibility', () => {
  it.each<[TranslatedProtocol, Record<string, unknown>, string]>([
    ['openai-responses', { tools: [{ type: 'image_generation' }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'namespace', name: 'fs', tools: [] }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'mcp', server_label: 'docs' }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'code_interpreter' }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'file_search' }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'computer_use_preview' }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'function', name: 'search', defer_loading: true }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'function', name: 'search', allowed_callers: ['code_execution'] }] }, 'tools'],
    ['openai-responses', { tools: [{ type: 'custom', name: 'apply_patch' }], tool_choice: 'required' }, 'tool_choice'],
    ['openai-responses', { tools: [{ type: 'web_search' }], tool_choice: 'required' }, 'tool_choice'],
    ['openai-responses', { tools: [{ type: 'web_search' }], tool_choice: { type: 'web_search' } }, 'tool_choice'],
    ['openai-responses', { tools: [{ type: 'custom', name: 'apply_patch' }], tool_choice: { type: 'custom', name: 'apply_patch' } }, 'tool_choice'],
    ['openai-responses', { tools: [{ type: 'function', name: 'search' }], tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [] } }, 'tool_choice'],
    ['openai-responses', { tools: [{ type: 'function', name: 'search' }], tool_choice: { type: 'function', name: 'missing' } }, 'tool_choice'],
    ['anthropic-messages', { tools: [{ type: 'bash_20250124', name: 'bash' }] }, 'tools'],
    ['anthropic-messages', { tools: [{ type: 'text_editor_20250429', name: 'str_replace_based_edit_tool' }] }, 'tools'],
    ['anthropic-messages', { tools: [{ type: 'computer_20250124', name: 'computer' }] }, 'tools'],
    ['anthropic-messages', { tools: [{ type: 'memory_20250818', name: 'memory' }] }, 'tools'],
    ['anthropic-messages', { tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' } }, 'tool_choice'],
    ['anthropic-messages', { tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'tool', name: 'web_search' } }, 'tool_choice'],
    ['openai-chat-completions', { tools: [{ type: 'custom', custom: { name: 'apply_patch' } }] }, 'tools'],
    ['openai-chat-completions', { tools: [{ type: 'function', function: { name: 'search' } }], tool_choice: 'bogus' }, 'tool_choice'],
  ])('refuses %s %j as %s', (from, extra, expectedParam) => {
    const req = makeRequest(from, baseBody(from, extra));
    for (const to of OTHER_TARGETS[from]) {
      expect(untranslatableRequest(from, to, req)?.param).toBe(expectedParam);
    }
  });

  it('keeps realistic Codex, Claude Code, and translatable requests allowed', () => {
    const codex = makeRequest('openai-responses', baseBody('openai-responses', {
      reasoning: { effort: 'high', summary: 'auto' },
      tools: [
        { type: 'function', name: 'shell', parameters: { type: 'object' } },
        { type: 'custom', name: 'apply_patch' },
        { type: 'web_search' },
      ],
      tool_choice: 'auto',
      text: { format: { type: 'text' } },
    }));
    const claudeCode = makeRequest('anthropic-messages', baseBody('anthropic-messages', {
      context_management: {
        edits: [
          { type: 'clear_thinking_20251015', keep: 'all' },
          { type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } },
        ],
      },
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: { cmd: 'false' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'exit 1' }] },
      ],
      tools: [
        { name: 'bash', input_schema: { type: 'object' } },
        { type: 'web_search_20250305', name: 'web_search' },
      ],
      tool_choice: { type: 'auto' },
    }));
    const imageDetailAndStrict = makeRequest('openai-chat-completions', baseBody('openai-chat-completions', {
      messages: [
        { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png', detail: 'high' } }] },
        { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'tool text result' }] },
      ],
      tools: [{ type: 'function', function: { name: 'search', strict: true, parameters: { type: 'object' } } }],
      response_format: { type: 'text' },
      max_completion_tokens: 128,
      max_tokens: 0,
    }));
    const toolsDisabled = makeRequest('openai-responses', baseBody('openai-responses', {
      tools: [{ type: 'image_generation' }],
      tool_choice: 'none',
    }));

    for (const [from, req] of [
      ['openai-responses', codex],
      ['anthropic-messages', claudeCode],
      ['openai-chat-completions', imageDetailAndStrict],
      ['openai-responses', toolsDisabled],
    ] as const) {
      for (const to of OTHER_TARGETS[from]) {
        expect(untranslatableRequest(from, to, req)).toBeNull();
      }
    }
  });

  it('drops optional Anthropic server-hosted tools during translation instead of emitting client functions', () => {
    const req = makeRequest('anthropic-messages', baseBody('anthropic-messages', {
      tools: [
        { type: 'web_search_20250305', name: 'web_search', max_uses: 3 },
        { name: 'get_weather', description: 'Weather lookup', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'auto' },
    }));

    const chat = transformRequest(req, { from: 'anthropic-messages', to: 'openai-chat-completions' });
    expect(chat).not.toBeNull();
    const chatBody = JSON.parse(new TextDecoder().decode(chat?.request.body)) as {
      tools?: Array<{ type: string; function?: { name?: string } }>;
    };
    expect(chatBody.tools?.map((tool) => tool.function?.name)).toEqual(['get_weather']);

    const responses = transformRequest(req, { from: 'anthropic-messages', to: 'openai-responses' });
    expect(responses).not.toBeNull();
    const responsesBody = JSON.parse(new TextDecoder().decode(responses?.request.body)) as {
      tools?: Array<{ type: string; name?: string }>;
    };
    expect(responsesBody.tools?.map((tool) => tool.name)).toEqual(['get_weather']);

    const forced = makeRequest('anthropic-messages', baseBody('anthropic-messages', {
      tools: [
        { type: 'web_search_20250305', name: 'web_search' },
        { name: 'get_weather', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'tool', name: 'web_search' },
    }));
    for (const to of OTHER_TARGETS['anthropic-messages']) {
      expect(transformRequestWithOutcome(forced, { from: 'anthropic-messages', to }).kind).toBe('native-only');
    }
  });

  it('refuses inline files, structured tool outputs, and structured-output constraints cross-protocol while keeping native passthrough intact', () => {
    const inlineFileChat = makeRequest('openai-chat-completions', baseBody('openai-chat-completions', {
      messages: [{
        role: 'user',
        content: [{ type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0=' } }],
      }],
    }));
    const textArrayToolOut = makeRequest('openai-responses', baseBody('openai-responses', {
      input: [
        { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'hello' }] },
      ],
    }));
    const imageToolOut = makeRequest('openai-responses', baseBody('openai-responses', {
      input: [
        { type: 'function_call', call_id: 'c1', name: 'snap', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'https://example.com/a.png' }] },
      ],
    }));
    const chatResponseFormat = makeRequest('openai-chat-completions', baseBody('openai-chat-completions', {
      response_format: { type: 'json_object' },
    }));
    const responsesTextFormat = makeRequest('openai-responses', baseBody('openai-responses', {
      text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } } },
    }));
    const messagesOutputFormat = makeRequest('anthropic-messages', baseBody('anthropic-messages', {
      output_config: { format: { type: 'json_schema', schema: { type: 'object' } } },
    }));

    for (const [from, req] of [
      ['openai-chat-completions', inlineFileChat],
      ['openai-responses', textArrayToolOut],
      ['openai-responses', imageToolOut],
      ['openai-chat-completions', chatResponseFormat],
      ['openai-responses', responsesTextFormat],
      ['anthropic-messages', messagesOutputFormat],
    ] as const) {
      for (const to of OTHER_TARGETS[from]) {
        expect(transformRequestWithOutcome(req, { from, to }).kind).toBe('native-only');
        expect(transformRequest(req, { from, to })).toBeNull();
      }
      const native = transformRequest(req, { from, to: from });
      expect(native?.request.body).toEqual(req.body);
    }
  });

  it('caches native-only inspection across targets and filters fallbacks in selectTargetProtocolForRequest', () => {
    const req = makeRequest('openai-responses', baseBody('openai-responses', { previous_response_id: 'resp_1' }));
    const check = createRequestTranslationChecker('openai-responses', req);
    expect(check('openai-responses')).toBeNull();
    expect(check('openai-chat-completions')?.param).toBe('previous_response_id');
    expect(check('anthropic-messages')?.param).toBe('previous_response_id');

    const canTranslateTo = (target: ServiceApiProtocol) => !check(target);
    expect(selectTargetProtocolForRequest('openai-responses', ['openai-chat-completions'], canTranslateTo)).toBeNull();
    expect(selectTargetProtocolForRequest('openai-responses', ['openai-chat-completions', 'openai-responses'], canTranslateTo))
      .toEqual({ targetProtocol: 'openai-responses', requiresTransform: false });

    const outcome = transformRequestWithOutcome(req, { from: 'openai-responses', to: 'openai-chat-completions' });
    expect(outcome.kind).toBe('native-only');
    expect(transformRequest(req, { from: 'openai-responses', to: 'openai-chat-completions' })).toBeNull();
    expect(transformRequestWithOutcome(req, { from: 'openai-responses', to: 'openai-responses' }).kind).toBe('transformed');
  });
});
