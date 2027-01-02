import type { KnowledgeModule } from './loader.js';

export type RequestFormat = 'anthropic' | 'openai' | 'openai-responses';

export function detectRequestFormat(path?: string): RequestFormat {
  if (path?.includes('/chat/completions')) return 'openai';
  if (path?.includes('/responses')) return 'openai-responses';
  return 'anthropic';
}

export const TOOL_PREFIX = 'antseed_';

/** Whether a tool, a choice of one or a call of one is of the agent's own tools. */
export function isAgentTool(tool: unknown): boolean {
  const { name, function: fn } = (tool ?? {}) as { name?: unknown; function?: { name?: unknown } | null };
  return String(fn?.name ?? name).startsWith(TOOL_PREFIX);
}

/** Result of executing an internal tool call. */
export interface ToolResult {
  id: string;
  content: string;
  isError: boolean;
}

/** A parsed internal tool call extracted from an LLM response. */
export interface InternalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** What the agent loop should do after inspecting a response. */
export type LoopAction =
  | { type: 'continue'; internalCalls: InternalToolCall[] }
  | { type: 'done' };

/**
 * A tool that the ant agent can use during the agent loop.
 * The tool name is automatically prefixed with `antseed_` when injected.
 */
export interface AntAgentTool {
  /** Tool name (without the antseed_ prefix — it's added automatically). */
  name: string;
  /** Description shown to the LLM. */
  description: string;
  /** JSON Schema for the tool's parameters. */
  parameters: Record<string, unknown>;
  /** Execute the tool and return the result as a string. */
  execute: (args: Record<string, unknown>) => Promise<string> | string;
}

/**
 * Create a knowledge-loading tool from a set of knowledge modules.
 * The module catalog is embedded in the tool description.
 */
export function knowledgeTool(modules: KnowledgeModule[]): AntAgentTool {
  const catalog = modules.map(m => `- ${m.name}: ${m.description}`).join('\n');
  return {
    name: 'load_knowledge',
    description: `Load a knowledge module by name to get detailed information.\n\nAvailable modules:\n${catalog}`,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The name of the knowledge module to load.' },
      },
      required: ['name'],
    },
    execute: (args) => {
      const name = args.name as string | undefined;
      const mod = name ? modules.find(m => m.name === name) : undefined;
      if (!mod) throw new Error(`Knowledge module "${name ?? ''}" not found.`);
      return mod.content;
    },
  };
}

// ─── Tool injection ─────────────────────────────────────────────

export function isToolChoiceForced(body: Record<string, unknown>): boolean {
  const tc = body.tool_choice;
  if (tc == null) return false;
  if (tc === 'none') return true;
  if (typeof tc === 'string') return false;
  const obj = tc as Record<string, unknown>;
  if (obj.type === 'none') return true;
  if (obj.type === 'tool' && typeof obj.name === 'string') return true;
  if (obj.type === 'function') {
    const fn = obj.function as Record<string, unknown> | undefined;
    if (fn && typeof fn.name === 'string') return true;
  }
  return false;
}

function toApiFormat(tool: AntAgentTool, format: RequestFormat): Record<string, unknown> {
  const prefixedName = `${TOOL_PREFIX}${tool.name}`;
  if (format === 'openai') {
    return { type: 'function', function: { name: prefixedName, description: tool.description, parameters: tool.parameters } };
  }
  if (format === 'openai-responses') {
    return { type: 'function', name: prefixedName, description: tool.description, parameters: tool.parameters };
  }
  return { name: prefixedName, description: tool.description, input_schema: tool.parameters };
}

/**
 * Inject antseed_* tools into the request body alongside buyer tools.
 * Returns the body unchanged if no tools or tool_choice is forced.
 */
export function injectTools(
  body: Record<string, unknown>,
  tools: AntAgentTool[],
  format: RequestFormat,
): Record<string, unknown> {
  if (tools.length === 0) return body;
  if (isToolChoiceForced(body)) return body;

  const existing = Array.isArray(body.tools) ? [...(body.tools as unknown[])] : [];
  for (const tool of tools) {
    existing.push(toApiFormat(tool, format));
  }
  return { ...body, tools: existing };
}

/**
 * The body of the call that has to answer, because no tool of the agent runs after it: the reverse of `injectTools`,
 * or `body` itself if it has none of the agent's tools. A Messages request without any tool of the buyer's keeps the
 * definitions and forbids to call them instead: that API can refuse the tool calls of earlier rounds if the request
 * defines no tools.
 */
export function disableAgentTools(body: Record<string, unknown>, format: RequestFormat): Record<string, unknown> {
  const { tools, tool_choice: choice, parallel_tool_calls: parallel, ...rest } = body;
  const all = Array.isArray(tools) ? tools as unknown[] : [];
  const buyerTools = all.filter((tool) => !isAgentTool(tool));
  if (buyerTools.length === all.length && !isAgentTool(choice)) return body;
  if (buyerTools.length === 0) return format === 'anthropic' && all.length > 0 ? { ...body, tool_choice: { type: 'none' } } : rest;
  return {
    ...rest,
    tools: buyerTools,
    ...(choice !== undefined && !isAgentTool(choice) ? { tool_choice: choice } : {}),
    ...(parallel !== undefined ? { parallel_tool_calls: parallel } : {}),
  };
}

/** The fields a chat request can have its output limit in. Reasoning models of OpenAI refuse `max_tokens`, and some other upstreams know nothing else. */
export type ChatOutputLimitField = 'max_completion_tokens' | 'max_tokens';

/** `body` with room for no more than `tokens` of output in an answer. A limit it has stays if it is lower. A chat without one gets it in `chatField`. */
export function withOutputLimit(body: Record<string, unknown>, format: RequestFormat, tokens: number, chatField: ChatOutputLimitField = 'max_completion_tokens'): Record<string, unknown> {
  const added = format === 'openai-responses' ? 'max_output_tokens' : format === 'anthropic' ? 'max_tokens' : chatField;
  const given = (format === 'openai' ? ['max_tokens', 'max_completion_tokens'] : [added]).filter((field) => typeof body[field] === 'number');
  const limits = (given.length > 0 ? given : [added]).map((field) => [field, Math.min(tokens, (body[field] as number | undefined) ?? tokens)]);
  const limited: Record<string, unknown> = { ...body, ...Object.fromEntries(limits) as Record<string, number> };
  // An upstream that only takes the added field can refuse the other one even if it is null.
  const other = chatField === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
  if (format === 'openai' && given.length === 0 && body[other] == null) delete limited[other];
  const thinking = body.thinking as { budget_tokens?: unknown } | null | undefined;
  if (format !== 'anthropic' || typeof thinking?.budget_tokens !== 'number' || thinking.budget_tokens < tokens) return limited;
  // That API refuses a thinking budget that is not below the limit, and one under 1,024 tokens.
  return { ...limited, thinking: tokens > 2_048 ? { ...thinking, budget_tokens: Math.floor(tokens / 2) } : { type: 'disabled' } };
}

// ─── Response inspection ────────────────────────────────────────

/**
 * Inspect an LLM response body and determine what the agent loop should do.
 */
export function inspectResponse(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): LoopAction {
  const allCalls = extractToolCalls(responseBody, format);
  const internalCalls = allCalls.filter(isAgentTool);
  const hasBuyerCalls = allCalls.length > internalCalls.length;

  if (internalCalls.length === 0) return { type: 'done' };
  if (hasBuyerCalls) return { type: 'done' };
  return { type: 'continue', internalCalls };
}

function extractToolCalls(
  body: Record<string, unknown>,
  format: RequestFormat,
): InternalToolCall[] {
  const calls: InternalToolCall[] = [];

  if (format === 'openai') {
    const choices = body.choices as { message: { tool_calls?: unknown[] } }[] | undefined;
    const toolCalls = choices?.[0]?.message?.tool_calls as {
      id: string;
      function: { name: string; arguments: string };
    }[] | undefined;
    if (toolCalls) {
      for (const tc of toolCalls) {
        try {
          const args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
          calls.push({ id: tc.id, name: tc.function.name, arguments: args });
        } catch {
          // Invalid JSON — skip
        }
      }
    }
  } else if (format === 'openai-responses') {
    const output = body.output as {
      type: string;
      call_id?: string;
      name?: string;
      arguments?: string;
    }[] | undefined;
    if (output) {
      for (const item of output) {
        if (item.type === 'function_call' && item.call_id && item.name) {
          try {
            const args = JSON.parse(item.arguments ?? '{}') as Record<string, unknown>;
            calls.push({ id: item.call_id, name: item.name, arguments: args });
          } catch {
            calls.push({ id: item.call_id, name: item.name, arguments: {} });
          }
        }
      }
    }
  } else {
    const content = body.content as {
      type: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }[] | undefined;
    if (content) {
      for (const block of content) {
        if (block.type === 'tool_use' && block.id && block.name) {
          calls.push({ id: block.id, name: block.name, arguments: block.input ?? {} });
        }
      }
    }
  }

  return calls;
}

// ─── Tool execution ─────────────────────────────────────────────

/**
 * Execute internal tool calls using the registered tool definitions.
 */
export async function executeTools(
  calls: InternalToolCall[],
  tools: AntAgentTool[],
): Promise<ToolResult[]> {
  return Promise.all(calls.map(async (call) => {
    const unprefixed = isAgentTool(call)
      ? call.name.slice(TOOL_PREFIX.length)
      : call.name;
    const tool = tools.find(t => t.name === unprefixed);
    if (!tool) {
      return { id: call.id, content: `Unknown tool: ${call.name}`, isError: true };
    }
    try {
      const content = await tool.execute(call.arguments);
      return { id: call.id, content, isError: false };
    } catch (err) {
      return { id: call.id, content: (err as Error).message, isError: true };
    }
  }));
}

// ─── Message appending ──────────────────────────────────────────

/**
 * Append the assistant's response (with tool calls) and tool results
 * to the message history for the next agent loop iteration.
 */
export function appendToolLoop(
  body: Record<string, unknown>,
  assistantResponse: Record<string, unknown>,
  results: ToolResult[],
  format: RequestFormat,
): Record<string, unknown> {
  if (format === 'openai-responses') {
    const input = Array.isArray(body.input) ? [...(body.input as unknown[])] : [];
    // Append the function_call items from the response output
    const output = assistantResponse.output as { type: string }[] | undefined;
    if (output) {
      for (const item of output) {
        if (item.type === 'function_call') input.push(item);
      }
    }
    // Append function_call_output items for each result
    for (const result of results) {
      input.push({
        type: 'function_call_output',
        call_id: result.id,
        output: result.content,
      });
    }
    return { ...body, input };
  }

  const messages = Array.isArray(body.messages) ? [...(body.messages as unknown[])] : [];

  if (format === 'openai') {
    const choices = assistantResponse.choices as { message: Record<string, unknown> }[] | undefined;
    const assistantMsg = choices?.[0]?.message;
    if (assistantMsg) messages.push(assistantMsg);
    for (const result of results) {
      messages.push({
        role: 'tool',
        tool_call_id: result.id,
        content: result.content,
      });
    }
  } else {
    const content = assistantResponse.content as unknown[] | undefined;
    if (content) messages.push({ role: 'assistant', content });
    const toolResultBlocks = results.map(r => ({
      type: 'tool_result',
      tool_use_id: r.id,
      content: r.content,
      is_error: r.isError,
    }));
    messages.push({ role: 'user', content: toolResultBlocks });
  }

  return { ...body, messages };
}

// ─── Response stripping ─────────────────────────────────────────

/**
 * Strip antseed_* tool-call blocks from a response body.
 */
export function stripInternalToolCalls(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): Record<string, unknown> {
  if (format === 'openai') {
    const choices = responseBody.choices as { message: Record<string, unknown> }[] | undefined;
    if (!choices?.length) return responseBody;
    const cleaned = choices.map(choice => {
      if (!choice.message?.tool_calls) return choice;
      const msg = { ...choice.message };
      msg.tool_calls = (msg.tool_calls as { function: { name: string } }[]).filter(
        tc => !isAgentTool(tc),
      );
      if ((msg.tool_calls as unknown[]).length === 0) {
        delete msg.tool_calls;
        return { ...choice, message: msg, finish_reason: 'stop' };
      }
      return { ...choice, message: msg };
    });
    return { ...responseBody, choices: cleaned };
  }

  if (format === 'openai-responses') {
    const output = responseBody.output as { type: string; name?: string }[] | undefined;
    if (!output) return responseBody;
    const filtered = output.filter(
      item => !(item.type === 'function_call' && isAgentTool(item)),
    );
    const wasStripped = filtered.length < output.length;
    const hasRemainingFunctionCall = filtered.some(i => i.type === 'function_call');
    return {
      ...responseBody,
      output: filtered,
      ...(wasStripped && !hasRemainingFunctionCall ? { status: 'completed' } : {}),
    };
  }

  const content = responseBody.content as { type: string; name?: string }[] | undefined;
  if (!content) return responseBody;
  const filtered = content.filter(
    block => !(block.type === 'tool_use' && isAgentTool(block)),
  );
  const wasStripped = filtered.length < content.length;
  const hasRemainingToolUse = filtered.some(b => b.type === 'tool_use');
  return {
    ...responseBody,
    content: filtered,
    ...(wasStripped && !hasRemainingToolUse ? { stop_reason: 'end_turn' } : {}),
  };
}
