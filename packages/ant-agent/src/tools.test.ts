import { describe, it, expect } from 'vitest';
import type { KnowledgeModule } from './loader.js';
import {
  type AntAgentTool,
  knowledgeTool,
  injectTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
  stripInternalToolCalls,
  stripBuyerToolCalls,
  dropForcedToolChoice,
  DROPPED_TOOL_CALL_NOTICE,
  UNFINISHED_ANSWER_NOTICE,
  stripUnrunToolCalls,
  resolveBuyerTools,
  TOOL_PREFIX,
} from './tools.js';

const testModules: KnowledgeModule[] = [
  { name: 'pricing', description: 'Pricing info', content: 'Price is $10/mo' },
  { name: 'faq', description: 'Frequently asked questions', content: 'Q: What? A: That.' },
];

const testTools: AntAgentTool[] = [knowledgeTool(testModules)];

describe('knowledgeTool', () => {
  it('creates a tool with load_knowledge name', () => {
    const tool = knowledgeTool(testModules);
    expect(tool.name).toBe('load_knowledge');
  });

  it('embeds catalog in description', () => {
    const tool = knowledgeTool(testModules);
    expect(tool.description).toContain('- pricing: Pricing info');
    expect(tool.description).toContain('- faq: Frequently asked questions');
  });

  it('execute returns module content', () => {
    const tool = knowledgeTool(testModules);
    expect(tool.execute({ name: 'pricing' })).toBe('Price is $10/mo');
  });

  it('execute throws for unknown module', () => {
    const tool = knowledgeTool(testModules);
    expect(() => tool.execute({ name: 'nonexistent' })).toThrow('not found');
  });
});

describe('injectTools', () => {
  it('appends internal tools to existing buyer tools (Anthropic)', () => {
    const body = { tools: [{ name: 'buyer_tool' }], messages: [] };
    const result = injectTools(body, testTools, 'anthropic');
    const tools = result.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    expect(tools[0]).toEqual({ name: 'buyer_tool' });
    expect(tools[1].name).toBe('antseed_load_knowledge');
  });

  it('injects multiple tools', () => {
    const customTool: AntAgentTool = {
      name: 'fetch_price',
      description: 'Fetch price',
      parameters: { type: 'object', properties: {} },
      execute: async () => '$10',
    };
    const body = { messages: [] };
    const result = injectTools(body, [...testTools, customTool], 'anthropic');
    const tools = result.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(2);
    expect(tools[0].name).toBe('antseed_load_knowledge');
    expect(tools[1].name).toBe('antseed_fetch_price');
  });

  it('returns body unchanged when no tools', () => {
    const body = { tools: [{ name: 'buyer_tool' }], messages: [] };
    const result = injectTools(body, [], 'anthropic');
    expect(result).toBe(body);
  });

  it('injects whatever tool_choice says: the choice is dropped earlier, by dropForcedToolChoice', () => {
    const body = {
      tools: [{ name: 'buyer_tool' }],
      tool_choice: { type: 'tool', name: 'buyer_tool' },
      messages: [],
    };
    const tools = injectTools(body, testTools, 'anthropic').tools as Record<string, unknown>[];
    expect(tools.map(t => t.name)).toEqual(['buyer_tool', 'antseed_load_knowledge']);
  });

  it('creates tools array when body has no tools', () => {
    const body = { messages: [] };
    const result = injectTools(body, testTools, 'anthropic');
    const tools = result.tools as Record<string, unknown>[];
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('antseed_load_knowledge');
  });

  it('uses OpenAI format when specified', () => {
    const body = { messages: [] };
    const result = injectTools(body, testTools, 'openai');
    const tools = result.tools as Record<string, unknown>[];
    expect(tools[0].type).toBe('function');
    const fn = tools[0].function as Record<string, unknown>;
    expect(fn.name).toBe('antseed_load_knowledge');
  });

  it('uses OpenAI Responses format (flat function)', () => {
    const body = { input: 'hello' };
    const result = injectTools(body, testTools, 'openai-responses');
    const tools = result.tools as Record<string, unknown>[];
    expect(tools[0].type).toBe('function');
    expect(tools[0].name).toBe('antseed_load_knowledge');
    expect(tools[0].function).toBeUndefined(); // flat, not nested
  });
});

describe('inspectResponse', () => {
  it('returns done for text-only response (Anthropic)', () => {
    const response = { content: [{ type: 'text', text: 'hi' }] };
    expect(inspectResponse(response, 'anthropic').type).toBe('done');
  });

  it('returns done for text-only response (OpenAI)', () => {
    const response = { choices: [{ message: { content: 'hi' } }] };
    expect(inspectResponse(response, 'openai').type).toBe('done');
  });

  it('returns done for buyer-only tool calls (Anthropic)', () => {
    const response = {
      content: [{ type: 'tool_use', id: 'tc1', name: 'buyer_search', input: {} }],
    };
    expect(inspectResponse(response, 'anthropic').type).toBe('done');
  });

  it('returns done for buyer-only tool calls (OpenAI)', () => {
    const response = {
      choices: [{
        message: { tool_calls: [{ id: 'tc1', function: { name: 'buyer_search', arguments: '{}' } }] },
      }],
    };
    expect(inspectResponse(response, 'openai').type).toBe('done');
  });

  it('returns continue for antseed_* calls (Anthropic)', () => {
    const response = {
      content: [{ type: 'tool_use', id: 'tc1', name: 'antseed_load_knowledge', input: { name: 'pricing' } }],
    };
    const action = inspectResponse(response, 'anthropic');
    expect(action.type).toBe('continue');
    if (action.type === 'continue') {
      expect(action.internalCalls).toHaveLength(1);
    }
  });

  it('returns continue for antseed_* calls (OpenAI)', () => {
    const response = {
      choices: [{
        message: { tool_calls: [{ id: 'tc1', function: { name: 'antseed_load_knowledge', arguments: '{"name":"pricing"}' } }] },
      }],
    };
    const action = inspectResponse(response, 'openai');
    expect(action.type).toBe('continue');
  });

  it('returns done when mixed — buyer calls prevent re-prompt (Anthropic)', () => {
    const response = {
      content: [
        { type: 'tool_use', id: 'tc1', name: 'buyer_search', input: {} },
        { type: 'tool_use', id: 'tc2', name: 'antseed_load_knowledge', input: { name: 'faq' } },
      ],
    };
    expect(inspectResponse(response, 'anthropic').type).toBe('done');
  });

  it('returns done when mixed — buyer calls prevent re-prompt (OpenAI)', () => {
    const response = {
      choices: [{
        message: {
          tool_calls: [
            { id: 'tc1', function: { name: 'buyer_search', arguments: '{}' } },
            { id: 'tc2', function: { name: 'antseed_load_knowledge', arguments: '{"name":"faq"}' } },
          ],
        },
      }],
    };
    expect(inspectResponse(response, 'openai').type).toBe('done');
  });

  it('returns done for text-only response (Responses)', () => {
    const response = {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
    };
    expect(inspectResponse(response, 'openai-responses').type).toBe('done');
  });

  it('returns continue for antseed_* calls (Responses)', () => {
    const response = {
      output: [{
        type: 'function_call',
        call_id: 'call-1',
        name: 'antseed_load_knowledge',
        arguments: '{"name":"pricing"}',
      }],
    };
    const action = inspectResponse(response, 'openai-responses');
    expect(action.type).toBe('continue');
    if (action.type === 'continue') {
      expect(action.internalCalls).toHaveLength(1);
      expect(action.internalCalls[0].id).toBe('call-1');
      expect(action.internalCalls[0].arguments).toEqual({ name: 'pricing' });
    }
  });

  it('returns done for buyer-only function calls (Responses)', () => {
    const response = {
      output: [{ type: 'function_call', call_id: 'call-1', name: 'search_web', arguments: '{}' }],
    };
    expect(inspectResponse(response, 'openai-responses').type).toBe('done');
  });

  it('returns done when mixed — buyer calls prevent re-prompt (Responses)', () => {
    const response = {
      output: [
        { type: 'function_call', call_id: 'call-1', name: 'search_web', arguments: '{}' },
        { type: 'function_call', call_id: 'call-2', name: 'antseed_load_knowledge', arguments: '{"name":"faq"}' },
      ],
    };
    expect(inspectResponse(response, 'openai-responses').type).toBe('done');
  });
});

describe('executeTools', () => {
  it('returns module content for valid knowledge load', async () => {
    const calls = [{ id: 'tc1', name: 'antseed_load_knowledge', arguments: { name: 'pricing' } }];
    const results = await executeTools(calls, testTools);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('Price is $10/mo');
    expect(results[0].isError).toBe(false);
  });

  it('returns error for unknown module', async () => {
    const calls = [{ id: 'tc1', name: 'antseed_load_knowledge', arguments: { name: 'nonexistent' } }];
    const results = await executeTools(calls, testTools);
    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toContain('not found');
  });

  it('returns error for unknown tool name', async () => {
    const calls = [{ id: 'tc1', name: 'antseed_unknown', arguments: {} }];
    const results = await executeTools(calls, testTools);
    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toContain('Unknown tool');
  });

  it('executes async custom tools', async () => {
    const customTool: AntAgentTool = {
      name: 'fetch_data',
      description: 'Fetch data',
      parameters: { type: 'object', properties: {} },
      execute: async () => 'fetched result',
    };
    const calls = [{ id: 'tc1', name: 'antseed_fetch_data', arguments: {} }];
    const results = await executeTools(calls, [customTool]);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('fetched result');
    expect(results[0].isError).toBe(false);
  });

  it('catches tool execution errors', async () => {
    const failingTool: AntAgentTool = {
      name: 'broken',
      description: 'Broken tool',
      parameters: { type: 'object', properties: {} },
      execute: async () => { throw new Error('connection failed'); },
    };
    const calls = [{ id: 'tc1', name: 'antseed_broken', arguments: {} }];
    const results = await executeTools(calls, [failingTool]);
    expect(results).toHaveLength(1);
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toContain('connection failed');
  });
});

describe('appendToolLoop', () => {
  it('appends correctly in Anthropic format', () => {
    const body = { messages: [{ role: 'user', content: 'hello' }] };
    const assistantResponse = {
      content: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'tc1', name: 'antseed_load_knowledge', input: { name: 'pricing' } },
      ],
    };
    const results = [{ id: 'tc1', content: 'Price is $10/mo', isError: false }];
    const updated = appendToolLoop(body, assistantResponse, results, 'anthropic');
    const msgs = updated.messages as Record<string, unknown>[];
    expect(msgs).toHaveLength(3);
    expect(msgs[1]).toEqual({ role: 'assistant', content: assistantResponse.content });
    const resultBlocks = (msgs[2] as Record<string, unknown>).content as Record<string, unknown>[];
    expect(resultBlocks[0].type).toBe('tool_result');
  });

  it('appends correctly in OpenAI format', () => {
    const body = { messages: [{ role: 'user', content: 'hello' }] };
    const assistantResponse = {
      choices: [{
        message: {
          role: 'assistant',
          tool_calls: [{ id: 'tc1', function: { name: 'antseed_load_knowledge', arguments: '{}' } }],
        },
      }],
    };
    const results = [{ id: 'tc1', content: 'Price is $10/mo', isError: false }];
    const updated = appendToolLoop(body, assistantResponse, results, 'openai');
    const msgs = updated.messages as Record<string, unknown>[];
    expect(msgs).toHaveLength(3);
    expect(msgs[2]).toEqual({ role: 'tool', tool_call_id: 'tc1', content: 'Price is $10/mo' });
  });

  it('appends correctly in Responses format', () => {
    const body = { input: [{ role: 'user', content: 'hello' }] };
    const assistantResponse = {
      output: [
        { type: 'function_call', call_id: 'call-1', name: 'antseed_load_knowledge', arguments: '{"name":"pricing"}' },
      ],
    };
    const results = [{ id: 'call-1', content: 'Price is $10/mo', isError: false }];
    const updated = appendToolLoop(body, assistantResponse, results, 'openai-responses');
    const input = updated.input as Record<string, unknown>[];
    expect(input).toHaveLength(3); // original + function_call + function_call_output
    expect(input[1]).toEqual(assistantResponse.output[0]);
    expect(input[2]).toEqual({ type: 'function_call_output', call_id: 'call-1', output: 'Price is $10/mo' });
  });
});

describe('stripInternalToolCalls', () => {
  it('strips antseed_* calls, keeps buyer calls (Anthropic)', () => {
    const response = {
      content: [
        { type: 'text', text: 'Here you go' },
        { type: 'tool_use', id: 'tc1', name: 'buyer_search', input: {} },
        { type: 'tool_use', id: 'tc2', name: 'antseed_load_knowledge', input: { name: 'faq' } },
      ],
    };
    const stripped = stripInternalToolCalls(response, 'anthropic');
    const content = stripped.content as Record<string, unknown>[];
    expect(content).toHaveLength(2);
    expect((content[1] as Record<string, unknown>).name).toBe('buyer_search');
  });

  it('strips antseed_* calls, keeps buyer calls (OpenAI)', () => {
    const response = {
      choices: [{
        message: {
          tool_calls: [
            { id: 'tc1', function: { name: 'buyer_search', arguments: '{}' } },
            { id: 'tc2', function: { name: 'antseed_load_knowledge', arguments: '{}' } },
          ],
        },
      }],
    };
    const stripped = stripInternalToolCalls(response, 'openai');
    const choices = stripped.choices as { message: Record<string, unknown> }[];
    const toolCalls = choices[0].message.tool_calls as { function: { name: string } }[];
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].function.name).toBe('buyer_search');
  });

  it('preserves stop_reason when nothing is stripped (Anthropic)', () => {
    const response = {
      content: [{ type: 'text', text: 'truncated' }],
      stop_reason: 'max_tokens',
    };
    const stripped = stripInternalToolCalls(response, 'anthropic');
    expect(stripped.stop_reason).toBe('max_tokens');
  });

  it('no-op for text-only response', () => {
    const response = { content: [{ type: 'text', text: 'hello' }] };
    const stripped = stripInternalToolCalls(response, 'anthropic');
    expect((stripped.content as unknown[]).length).toBe(1);
  });

  it('sets finish_reason to stop when all tool_calls removed (OpenAI)', () => {
    const response = {
      choices: [{
        message: { tool_calls: [{ id: 'tc1', function: { name: 'antseed_load_knowledge', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      }],
    };
    const stripped = stripInternalToolCalls(response, 'openai');
    const choices = stripped.choices as { message: Record<string, unknown>; finish_reason: string }[];
    expect(choices[0].message.tool_calls).toBeUndefined();
    expect(choices[0].finish_reason).toBe('stop');
  });

  it('sets stop_reason to end_turn when all tool_use removed (Anthropic)', () => {
    const response = {
      content: [{ type: 'tool_use', id: 'tc1', name: 'antseed_load_knowledge', input: {} }],
      stop_reason: 'tool_use',
    };
    const stripped = stripInternalToolCalls(response, 'anthropic');
    expect(stripped.stop_reason).toBe('end_turn');
  });

  it('strips antseed_* calls, keeps buyer calls (Responses)', () => {
    const response = {
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Here you go' }] },
        { type: 'function_call', call_id: 'call-1', name: 'search_web', arguments: '{}' },
        { type: 'function_call', call_id: 'call-2', name: 'antseed_load_knowledge', arguments: '{}' },
      ],
    };
    const stripped = stripInternalToolCalls(response, 'openai-responses');
    const output = stripped.output as Record<string, unknown>[];
    expect(output).toHaveLength(2);
    expect((output[1] as Record<string, unknown>).name).toBe('search_web');
  });

  it('sets status to completed when all function_calls removed (Responses)', () => {
    const response = {
      output: [{ type: 'function_call', call_id: 'call-1', name: 'antseed_load_knowledge', arguments: '{}' }],
      status: 'requires_action',
    };
    const stripped = stripInternalToolCalls(response, 'openai-responses');
    const output = stripped.output as unknown[];
    expect(output).toHaveLength(0);
    expect(stripped.status).toBe('completed');
  });
});

describe('dropForcedToolChoice', () => {
  it.each([
    ['a named tool (Anthropic)', { type: 'tool', name: 'buyer_tool' }],
    ['any (Anthropic)', { type: 'any' }],
    ['none (Anthropic)', { type: 'none' }],
    ['a named function (OpenAI)', { type: 'function', function: { name: 'buyer_tool' } }],
    ['a named function (Responses)', { type: 'function', name: 'buyer_tool' }],
    ['required (OpenAI)', 'required'],
    ['none (OpenAI)', 'none'],
  ])('removes %s', (_label, toolChoice) => {
    const body = { messages: [], tool_choice: toolChoice };
    const result = dropForcedToolChoice(body, 'anthropic');
    expect(result).not.toHaveProperty('tool_choice');
    expect(result.messages).toBe(body.messages);
    expect(body).toHaveProperty('tool_choice'); // the request object is not mutated
  });

  it.each([
    ['auto (OpenAI)', 'auto'],
    ['auto (Anthropic)', { type: 'auto' }],
    ['auto without parallel calls (Anthropic)', { type: 'auto', disable_parallel_tool_use: true }],
  ])('keeps %s', (_label, toolChoice) => {
    const body = { messages: [], tool_choice: toolChoice };
    expect(dropForcedToolChoice(body, 'anthropic')).toBe(body);
  });

  it('returns the body unchanged when there is no tool_choice', () => {
    const body = { messages: [] };
    expect(dropForcedToolChoice(body, 'anthropic')).toBe(body);
  });

  it.each([
    ['a named function', { name: 'buyer_fn' }],
    ['none', 'none'],
  ])('removes the older Chat Completions function_call: %s', (_label, functionCall) => {
    const body = { messages: [], function_call: functionCall };
    expect(dropForcedToolChoice(body, 'openai')).not.toHaveProperty('function_call');
  });

  it('keeps function_call "auto", and any function_call outside Chat Completions', () => {
    const auto = { messages: [], function_call: 'auto' };
    expect(dropForcedToolChoice(auto, 'openai')).toBe(auto);
    const other = { messages: [], function_call: { name: 'x' } };
    expect(dropForcedToolChoice(other, 'anthropic')).toBe(other);
  });
});

describe('resolveBuyerTools', () => {
  const base = { name: 'a', persona: '', knowledge: [] };

  it('defaults to drop when the agent declares guardrails', () => {
    expect(resolveBuyerTools({ ...base, guardrails: ['Stay on topic'] })).toBe('drop');
  });

  it('defaults to allow when the agent declares no guardrails', () => {
    expect(resolveBuyerTools({ ...base, guardrails: [] })).toBe('allow');
  });

  it('an explicit setting wins over the default', () => {
    expect(resolveBuyerTools({ ...base, guardrails: ['Stay on topic'], buyerTools: 'allow' })).toBe('allow');
    expect(resolveBuyerTools({ ...base, guardrails: [], buyerTools: 'drop' })).toBe('drop');
  });
});

describe('injectTools — buyer tools', () => {
  it('drop: sends only the agent tools (Anthropic)', () => {
    const body = { tools: [{ name: 'web_fetch' }, { name: 'bash' }], messages: [] };
    const tools = injectTools(body, testTools, 'anthropic', 'drop').tools as { name: string }[];
    expect(tools.map(t => t.name)).toEqual(['antseed_load_knowledge']);
  });

  it('drop: sends only the agent tools (OpenAI and Responses)', () => {
    const chat = injectTools(
      { tools: [{ type: 'function', function: { name: 'web_fetch' } }] }, testTools, 'openai', 'drop',
    ).tools as { function: { name: string } }[];
    expect(chat.map(t => t.function.name)).toEqual(['antseed_load_knowledge']);

    const responses = injectTools(
      { tools: [{ type: 'function', name: 'web_fetch' }, { type: 'web_search' }] }, testTools, 'openai-responses', 'drop',
    ).tools as { name: string }[];
    expect(responses.map(t => t.name)).toEqual(['antseed_load_knowledge']);
  });

  it('drop with no agent tools: removes tools, and the tool_choice that cannot stand without them', () => {
    const body = { tools: [{ name: 'web_fetch' }], tool_choice: { type: 'auto' }, messages: [] };
    const result = injectTools(body, [], 'anthropic', 'drop');
    expect(result).not.toHaveProperty('tools');
    expect(result).not.toHaveProperty('tool_choice');
  });

  it('drop with no buyer tools and no agent tools: body unchanged', () => {
    const body = { messages: [] };
    expect(injectTools(body, [], 'anthropic', 'drop')).toBe(body);
  });

  it('allow: never sends Anthropic server tools upstream', () => {
    const body = {
      tools: [
        { name: 'web_fetch', description: 'client tool', input_schema: { type: 'object' } },
        { type: 'custom', name: 'lookup', input_schema: { type: 'object' } },
        { type: 'web_search_20250305', name: 'web_search' },
        { type: 'web_fetch_20260318', name: 'web_fetch' },
        { type: 'code_execution_20260120', name: 'code_execution' },
        { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' },
        { type: 'mcp_toolset', mcp_server_name: 'remote' },
        { type: 'advisor_20260301', name: 'advisor', model: 'some-model' },
        { type: 'a_server_tool_added_later_20270101', name: 'later' },
      ],
      messages: [],
    };
    const tools = injectTools(body, testTools, 'anthropic', 'allow').tools as { name: string; type?: string }[];
    expect(tools.map(t => t.type ?? t.name)).toEqual(['web_fetch', 'custom', 'antseed_load_knowledge']);
  });

  it('allow: keeps Anthropic-defined tools that the buyer app runs itself', () => {
    const clientTools = [
      { type: 'bash_20250124', name: 'bash' },
      { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
      { type: 'computer_toolset_20260801' },
      { type: 'browser_toolset_20260801' },
      { type: 'memory_20250818', name: 'memory' },
      { type: 'wait_20261101', name: 'wait' },
    ];
    const tools = injectTools({ tools: clientTools, messages: [] }, testTools, 'anthropic', 'allow').tools as unknown[];
    expect(tools.slice(0, clientTools.length)).toEqual(clientTools);
    expect(tools).toHaveLength(clientTools.length + 1);
  });

  it('allow with only a server tool and no agent tools: removes tools', () => {
    const body = { tools: [{ type: 'web_search_20250305', name: 'web_search' }], messages: [] };
    expect(injectTools(body, [], 'anthropic', 'allow')).not.toHaveProperty('tools');
  });

  it.each(['allow', 'drop'] as const)('%s: never sends MCP server connections upstream (Anthropic)', (mode) => {
    const body = {
      tools: [{ type: 'mcp_toolset', mcp_server_name: 'remote' }, { name: 'lookup', input_schema: { type: 'object' } }],
      mcp_servers: [{ type: 'url', url: 'https://mcp.example.com/sse', name: 'remote' }],
      messages: [],
    };
    const result = injectTools(body, testTools, 'anthropic', mode);
    expect(result).not.toHaveProperty('mcp_servers');
    expect(JSON.stringify(result.tools)).not.toContain('mcp_toolset');
    expect(body).toHaveProperty('mcp_servers'); // the request object is not mutated
  });

  it('removes MCP server connections even when no tools are sent with them', () => {
    const body = { mcp_servers: [{ type: 'url', url: 'https://mcp.example.com/sse', name: 'remote' }], messages: [] };
    expect(injectTools(body, [], 'anthropic', 'allow')).toEqual({ messages: [] });
  });

  it('drop: removes the older Chat Completions functions and function_call', () => {
    const body = { functions: [{ name: 'bash', parameters: { type: 'object' } }], function_call: 'auto', messages: [] };
    const withAgentTools = injectTools(body, testTools, 'openai', 'drop');
    expect(withAgentTools).not.toHaveProperty('functions');
    expect(withAgentTools).not.toHaveProperty('function_call');
    expect((withAgentTools.tools as unknown[])).toHaveLength(1);
    expect(injectTools(body, [], 'openai', 'drop')).toEqual({ messages: [] });
  });

  it('allow: keeps the older Chat Completions functions', () => {
    const body = { functions: [{ name: 'bash', parameters: { type: 'object' } }], messages: [] };
    expect(injectTools(body, [], 'openai', 'allow')).toBe(body);
    expect(injectTools(body, testTools, 'openai', 'allow')).toHaveProperty('functions');
  });

  it('with no tool left, removes the fields that cannot stand without tools', () => {
    const body = {
      tools: [{ type: 'function', function: { name: 'bash' } }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      messages: [],
    };
    expect(injectTools(body, [], 'openai', 'drop')).toEqual({ messages: [] });
  });
});

describe('stripBuyerToolCalls', () => {
  it('removes buyer tool_use, keeps the agent call and its stop_reason (Anthropic)', () => {
    const body = {
      content: [
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: 'a', name: `${TOOL_PREFIX}load_knowledge`, input: {} },
        { type: 'tool_use', id: 'b', name: 'web_fetch', input: {} },
      ],
      stop_reason: 'tool_use',
    };
    const result = stripBuyerToolCalls(body, 'anthropic');
    expect((result.content as { name?: string }[]).map(b => b.name)).toEqual([undefined, `${TOOL_PREFIX}load_knowledge`]);
    expect(result.stop_reason).toBe('tool_use');
  });

  it('ends the turn when no agent call is left (Anthropic)', () => {
    const body = {
      content: [{ type: 'text', text: 'Fetching.' }, { type: 'tool_use', id: 'b', name: 'bash', input: {} }],
      stop_reason: 'tool_use',
    };
    const result = stripBuyerToolCalls(body, 'anthropic');
    expect(result.content).toEqual([{ type: 'text', text: 'Fetching.' }]);
    expect(result.stop_reason).toBe('end_turn');
  });

  it('removes buyer tool_calls and ends the turn (OpenAI)', () => {
    const body = {
      choices: [{
        message: {
          role: 'assistant',
          content: 'Fetching.',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    };
    const result = stripBuyerToolCalls(body, 'openai');
    const choice = (result.choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
    expect(choice.message).not.toHaveProperty('tool_calls');
    expect(choice.message.content).toBe('Fetching.');
    expect(choice.finish_reason).toBe('stop');
  });

  it('keeps the agent call when mixed (OpenAI)', () => {
    const body = {
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{}' } },
            { id: 'c2', type: 'function', function: { name: `${TOOL_PREFIX}load_knowledge`, arguments: '{}' } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
    };
    const result = stripBuyerToolCalls(body, 'openai');
    const choice = (result.choices as { message: { tool_calls: { id: string }[] }; finish_reason: string }[])[0]!;
    expect(choice.message.tool_calls.map(c => c.id)).toEqual(['c2']);
    expect(choice.finish_reason).toBe('tool_calls');
  });

  it('removes buyer function and custom tool calls (Responses)', () => {
    const body = {
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] },
        { type: 'function_call', call_id: 'c1', name: 'web_fetch', arguments: '{}' },
        { type: 'custom_tool_call', call_id: 'c2', name: 'shell', input: 'ls' },
        { type: 'function_call', call_id: 'c3', name: `${TOOL_PREFIX}load_knowledge`, arguments: '{}' },
      ],
      status: 'completed',
    };
    const result = stripBuyerToolCalls(body, 'openai-responses');
    expect((result.output as { type: string; call_id?: string }[]).map(i => i.call_id ?? i.type)).toEqual(['message', 'c3']);
  });

  it('keeps a stop reason that is not a tool stop (Anthropic)', () => {
    const body = {
      content: [{ type: 'text', text: 'Partial' }, { type: 'tool_use', id: 't1', name: 'bash', input: {} }],
      stop_reason: 'max_tokens',
    };
    const result = stripBuyerToolCalls(body, 'anthropic');
    expect(result.content).toEqual([{ type: 'text', text: 'Partial' }]);
    expect(result.stop_reason).toBe('max_tokens');
  });

  it('keeps a finish reason that is not a tool stop (OpenAI)', () => {
    const body = {
      choices: [{
        message: { role: 'assistant', content: 'Partial', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{' } }] },
        finish_reason: 'length',
      }],
    };
    const choice = (stripBuyerToolCalls(body, 'openai').choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
    expect(choice.message).not.toHaveProperty('tool_calls');
    expect(choice.finish_reason).toBe('length');
  });

  it('removes the older single function_call and ends the turn (OpenAI)', () => {
    const body = {
      choices: [{
        message: { role: 'assistant', content: null, function_call: { name: 'bash', arguments: '{"command":"ls"}' } },
        finish_reason: 'function_call',
      }],
    };
    const choice = (stripBuyerToolCalls(body, 'openai').choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
    expect(choice.message).not.toHaveProperty('function_call');
    expect(choice.finish_reason).toBe('stop');
  });

  it.each(['anthropic', 'openai', 'openai-responses'] as const)('returns the same object when there is nothing to remove (%s)', (format) => {
    const body = {
      content: [{ type: 'tool_use', id: 'a', name: `${TOOL_PREFIX}load_knowledge`, input: {} }],
      choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      output: [{ type: 'function_call', call_id: 'c', name: `${TOOL_PREFIX}load_knowledge`, arguments: '{}' }],
    };
    expect(stripBuyerToolCalls(body, format)).toBe(body);
  });
});

describe('injectTools — a tool_choice that names a removed tool', () => {
  const clientTool = { name: 'lookup', input_schema: { type: 'object' } };
  const serverTool = { type: 'web_search_20250305', name: 'web_search' };

  it('is cleared when the named server tool was removed and another tool stays (Anthropic)', () => {
    const body = { tools: [clientTool, serverTool], tool_choice: { type: 'tool', name: 'web_search' }, messages: [] };
    const result = injectTools(body, [], 'anthropic', 'allow');
    expect(result.tools).toEqual([clientTool]);
    expect(result).not.toHaveProperty('tool_choice');
  });

  it('is kept when it names a tool that stays', () => {
    const body = { tools: [clientTool, serverTool], tool_choice: { type: 'tool', name: 'lookup' }, messages: [] };
    expect(injectTools(body, [], 'anthropic', 'allow').tool_choice).toEqual({ type: 'tool', name: 'lookup' });
  });

  it('is kept when nothing was removed, and a choice that names no tool is always kept', () => {
    const unknown = { tools: [clientTool], tool_choice: { type: 'tool', name: 'not_in_the_list' }, messages: [] };
    expect(injectTools(unknown, testTools, 'anthropic', 'allow').tool_choice).toEqual(unknown.tool_choice);
    const any = { tools: [clientTool, serverTool], tool_choice: { type: 'any' }, messages: [] };
    expect(injectTools(any, [], 'anthropic', 'allow').tool_choice).toEqual({ type: 'any' });
  });

  it.each([
    ['Chat Completions', 'openai', { type: 'function', function: { name: 'bash' } }, { type: 'function', function: { name: 'bash' } }],
    ['Responses', 'openai-responses', { type: 'function', name: 'bash' }, { type: 'function', name: 'bash' }],
  ] as const)('is cleared when buyer tools are dropped and agent tools stay (%s)', (_label, format, tool, choice) => {
    const result = injectTools({ tools: [tool], tool_choice: choice, messages: [] }, testTools, format, 'drop');
    expect((result.tools as unknown[])).toHaveLength(1);
    expect(result).not.toHaveProperty('tool_choice');
  });
});

describe('stripBuyerToolCalls — nothing left to read', () => {
  it('answers with the notice when the turn was only a buyer call (Anthropic)', () => {
    const body = { content: [{ type: 'tool_use', id: 't1', name: 'bash', input: {} }], stop_reason: 'tool_use', usage: { output_tokens: 9 } };
    expect(stripBuyerToolCalls(body, 'anthropic')).toEqual({
      content: [{ type: 'text', text: DROPPED_TOOL_CALL_NOTICE }],
      stop_reason: 'end_turn',
      usage: { output_tokens: 9 },
    });
  });

  it('answers with the notice when only whitespace or thinking is left (Anthropic)', () => {
    const body = {
      content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '\n' }, { type: 'tool_use', id: 't1', name: 'bash', input: {} }],
      stop_reason: 'tool_use',
    };
    const content = stripBuyerToolCalls(body, 'anthropic').content as { type: string; text?: string }[];
    expect(content.at(-1)).toEqual({ type: 'text', text: DROPPED_TOOL_CALL_NOTICE });
    expect(content).toHaveLength(3);
  });

  it('answers with the notice when the turn was only a buyer call (OpenAI)', () => {
    const body = {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    };
    const choice = (stripBuyerToolCalls(body, 'openai').choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
    expect(choice.message.content).toBe(DROPPED_TOOL_CALL_NOTICE);
    expect(choice.finish_reason).toBe('stop');
  });

  it('answers with the notice when the turn was only a buyer call (Responses)', () => {
    const body = { output: [{ type: 'reasoning', id: 'rs_1', summary: [] }, { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{}' }] };
    const output = stripBuyerToolCalls(body, 'openai-responses').output as { type: string; role?: string; content?: { type: string; text: string }[] }[];
    expect(output.map(item => item.type)).toEqual(['reasoning', 'message']);
    expect(output[1]!.role).toBe('assistant');
    expect(output[1]!.content![0]).toMatchObject({ type: 'output_text', text: DROPPED_TOOL_CALL_NOTICE });
  });

  it.each([
    ['anthropic', { content: [{ type: 'text', text: 'Sure.' }, { type: 'tool_use', id: 't1', name: 'bash', input: {} }], stop_reason: 'tool_use' }],
    ['anthropic', { content: [{ type: 'tool_use', id: 't0', name: 'antseed_load_knowledge', input: {} }, { type: 'tool_use', id: 't1', name: 'bash', input: {} }], stop_reason: 'tool_use' }],
    ['openai', { choices: [{ message: { role: 'assistant', content: 'Sure.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }],
    ['openai-responses', { output: [{ type: 'message', content: [{ type: 'output_text', text: 'Sure.' }] }, { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{}' }] }],
    ['openai-responses', { output: [{ type: 'function_call', call_id: 'c0', name: 'antseed_load_knowledge', arguments: '{}' }, { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{}' }] }],
  ] as const)('adds no notice when text or an agent call is left (%s)', (format, body) => {
    expect(JSON.stringify(stripBuyerToolCalls(body, format))).not.toContain(DROPPED_TOOL_CALL_NOTICE);
  });
});

describe('stripBuyerToolCalls — Responses items a client acts on', () => {
  it.each(['local_shell_call', 'shell_call', 'apply_patch_call', 'computer_call', 'mcp_approval_request'])('removes a %s item', (type) => {
    const message = { type: 'message', content: [{ type: 'output_text', text: 'On it.' }] };
    const body = { output: [message, { type, id: 'item_1', call_id: 'call_1', action: { type: 'exec', command: ['ls'] } }] };
    expect(stripBuyerToolCalls(body, 'openai-responses').output).toEqual([message]);
  });

  it('keeps messages, reasoning and the agent\'s own calls', () => {
    const body = {
      output: [
        { type: 'reasoning', id: 'rs_1', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: 'Hi' }] },
        { type: 'function_call', call_id: 'c0', name: 'antseed_load_knowledge', arguments: '{}' },
      ],
    };
    expect(stripBuyerToolCalls(body, 'openai-responses')).toBe(body);
  });
});

describe('appendToolLoop — Responses input given as a string', () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'antseed_load_knowledge', arguments: '{"name":"pricing"}' };
  const results = [{ id: 'c1', content: 'Price is $10/mo', isError: false }];

  it('keeps the question as a user message before the tool exchange', () => {
    const next = appendToolLoop({ model: 'm', input: 'What does it cost?' }, { output: [call] }, results, 'openai-responses');
    expect(next.input).toEqual([
      { role: 'user', content: 'What does it cost?' },
      call,
      { type: 'function_call_output', call_id: 'c1', output: 'Price is $10/mo' },
    ]);
  });

  it('leaves an input array as it was, and a missing input empty', () => {
    const items = [{ role: 'user', content: 'What does it cost?' }];
    expect((appendToolLoop({ input: items }, { output: [call] }, results, 'openai-responses').input as unknown[]).slice(0, 1)).toEqual(items);
    expect(appendToolLoop({}, { output: [call] }, results, 'openai-responses').input).toHaveLength(2);
  });
});

describe('Chat Completions custom tool calls', () => {
  const custom = { id: 'call_c', type: 'custom', custom: { name: 'shell', input: 'ls' } };
  const internal = { id: 'call_a', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } };
  const answer = (calls: unknown[], content: string | null = null) => ({
    choices: [{ index: 0, message: { role: 'assistant', content, tool_calls: calls }, finish_reason: 'tool_calls' }],
  });
  const message = (body: Record<string, unknown>) => (body.choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;

  it('stripInternalToolCalls keeps a custom call and does not throw on it', () => {
    const cleaned = stripInternalToolCalls(answer([internal, custom]), 'openai');
    expect(message(cleaned).message.tool_calls).toEqual([custom]);
  });

  it('stripBuyerToolCalls removes a custom call, also one named like an agent tool', () => {
    const cleaned = stripBuyerToolCalls(answer([internal, custom, { ...custom, custom: { name: 'antseed_load_knowledge', input: '' } }]), 'openai');
    expect(message(cleaned).message.tool_calls).toEqual([internal]);
  });

  it('stripUnrunToolCalls removes it with buyer tools dropped and keeps it otherwise', () => {
    const dropped = message(stripUnrunToolCalls(answer([custom], 'Sure.'), 'openai', true));
    expect(dropped.message).not.toHaveProperty('tool_calls');
    expect(dropped.finish_reason).toBe('stop');
    expect(message(stripUnrunToolCalls(answer([custom], 'Sure.'), 'openai', false)).message.tool_calls).toEqual([custom]);
  });
});

describe('stripUnrunToolCalls — an answer that was only a call the loop will not run', () => {
  const internalUse = { type: 'tool_use', id: 't0', name: 'antseed_load_knowledge', input: {} };
  const buyerUse = { type: 'tool_use', id: 't1', name: 'bash', input: {} };
  const internalCall = { id: 'c0', type: 'function', function: { name: 'antseed_load_knowledge', arguments: '{}' } };
  const internalItem = { type: 'function_call', call_id: 'c0', name: 'antseed_load_knowledge', arguments: '{}' };

  it('answers with the unfinished-answer notice (Anthropic)', () => {
    const cleaned = stripUnrunToolCalls({ content: [internalUse], stop_reason: 'tool_use' }, 'anthropic', false);
    expect(cleaned).toEqual({ content: [{ type: 'text', text: UNFINISHED_ANSWER_NOTICE }], stop_reason: 'end_turn' });
  });

  it('answers with the unfinished-answer notice (OpenAI)', () => {
    const body = { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [internalCall] }, finish_reason: 'tool_calls' }] };
    const choice = (stripUnrunToolCalls(body, 'openai', false).choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
    expect(choice.message).toEqual({ role: 'assistant', content: UNFINISHED_ANSWER_NOTICE });
    expect(choice.finish_reason).toBe('stop');
  });

  it('answers with the unfinished-answer notice (Responses)', () => {
    const output = stripUnrunToolCalls({ output: [internalItem] }, 'openai-responses', false).output as { type: string; content?: { text: string }[] }[];
    expect(output.map(item => item.type)).toEqual(['message']);
    expect(output[0]!.content![0]!.text).toBe(UNFINISHED_ANSWER_NOTICE);
  });

  it('adds no notice when the model also wrote text', () => {
    const cleaned = stripUnrunToolCalls({ content: [{ type: 'text', text: 'Here it is.' }, internalUse], stop_reason: 'tool_use' }, 'anthropic', false);
    expect(cleaned.content).toEqual([{ type: 'text', text: 'Here it is.' }]);
  });

  it('adds no notice when a call to the buyer\'s own tool is returned', () => {
    const cleaned = stripUnrunToolCalls({ content: [internalUse, buyerUse], stop_reason: 'tool_use' }, 'anthropic', false);
    expect(cleaned).toEqual({ content: [buyerUse], stop_reason: 'tool_use' });
  });

  it('with buyer tools dropped, an agent call and a buyer call leave the unfinished-answer notice only', () => {
    const cleaned = stripUnrunToolCalls({ content: [internalUse, buyerUse], stop_reason: 'tool_use' }, 'anthropic', true);
    expect(cleaned).toEqual({ content: [{ type: 'text', text: UNFINISHED_ANSWER_NOTICE }], stop_reason: 'end_turn' });
  });

  it('with buyer tools dropped, a buyer call alone leaves the dropped-call notice', () => {
    const cleaned = stripUnrunToolCalls({ content: [buyerUse], stop_reason: 'tool_use' }, 'anthropic', true);
    expect(cleaned.content).toEqual([{ type: 'text', text: DROPPED_TOOL_CALL_NOTICE }]);
  });

  it('leaves an answer with no call alone', () => {
    const body = { content: [{ type: 'text', text: '' }], stop_reason: 'end_turn' };
    expect(stripUnrunToolCalls(body, 'anthropic', true)).toEqual(body);
  });
});
