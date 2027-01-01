import type { KnowledgeModule } from './loader.js';
import { isItem, isWrittenOut, parseObject } from './sse-parser.js';

export type RequestFormat = 'anthropic' | 'openai' | 'openai-responses';

export function detectRequestFormat(path?: string): RequestFormat {
  if (path?.includes('/chat/completions')) return 'openai';
  if (path?.includes('/responses')) return 'openai-responses';
  return 'anthropic';
}

export const TOOL_PREFIX = 'antseed_';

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

/** A call that can run, with the object of the response that asks for it. */
export type RunnableCall = InternalToolCall & { source: unknown };

/** What the agent loop should do after inspecting a response. */
export type LoopAction =
  | { type: 'continue'; internalCalls: InternalToolCall[]; runnable: RunnableCall[] }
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
 * The body of a call that has to answer, because no tool of the agent runs after it: it offers only the buyer's tools.
 * Without any it keeps the agent's, and forbids to call them: an upstream can refuse earlier tool calls in a request without tools.
 */
export function withoutAgentTools(body: Record<string, unknown>, format: RequestFormat): Record<string, unknown> {
  const tools = Array.isArray(body.tools) ? (body.tools as ({ name?: unknown; function?: { name?: unknown } } | null)[]) : [];
  const buyerTools = tools.filter((tool) => !isInternal(tool?.function ?? tool));
  if (buyerTools.length === tools.length) return body;
  if (buyerTools.length > 0) return { ...body, tools: buyerTools };
  return { ...body, tool_choice: format === 'anthropic' ? { type: 'none' } : 'none' };
}

// ─── Response inspection ────────────────────────────────────────

/**
 * Inspect an LLM response body and determine what the agent loop should do.
 */
export function inspectResponse(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): LoopAction {
  // Also a call of the buyer's that is cut off, or in another choice of chat: the buyer has to see it.
  const answers = format === 'openai' && Array.isArray(responseBody.choices) ? responseBody.choices.map((choice) => ({ choices: [choice] })) : [responseBody];
  const hasBuyerCalls = answers.some((answer) => listToolCalls(answer, format).some((call) => !isInternal(call)));
  const runnable = hasBuyerCalls ? [] : runnableCalls(responseBody, format);
  return runnable.length > 0 ? { type: 'continue', internalCalls: runnable.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })), runnable } : { type: 'done' };
}

/** The name in a tool call of chat, which is a function's or that of a custom tool. */
export function chatCallName(call: unknown): unknown {
  if (!isItem(call)) return undefined;
  const { name } = isItem(call.function) ? call.function : isItem(call.custom) ? call.custom : {};
  return name;
}

/** Whether a call can be called by its `name`: a blank one names no tool, neither the buyer's nor the agent's. */
export const hasCallName = (name: unknown): name is string => typeof name === 'string' && name.trim() !== '';

/** Whether a call with this `name` is for the buyer. */
export const isBuyerCallName = (name: unknown): boolean => hasCallName(name) && !isInternal({ name });

/** The tool calls of a response that can run, each with the object that asks for it. One that is cut off, or whose arguments are no JSON object, is left out: the tool would run without what the model asked for. */
function runnableCalls(body: Record<string, unknown>, format: RequestFormat): RunnableCall[] {
  return listToolCalls(body, format).flatMap(({ id, name, input, isCut, source }) => {
    const args = format === 'anthropic' ? input : typeof input === 'string' ? parseObject(input) : undefined;
    return !isCut && isItem(args) ? [{ id, name, arguments: args, source }] : [];
  });
}

/** The tool calls of a response, with their arguments as the format sends them. `isCut` if a Responses or Messages call is unfinished. */
function listToolCalls(body: Record<string, unknown>, format: RequestFormat): { id: string; name: string; input: unknown; isCut?: boolean; source: unknown }[] {
  if (format === 'openai') {
    const choices = body.choices as { message: { tool_calls?: unknown[] } }[] | undefined;
    const toolCalls = choices?.[0]?.message?.tool_calls as ({ id: string; function?: { arguments: string } } | null)[] | undefined;
    return (toolCalls ?? []).flatMap((tc) => {
      const name = chatCallName(tc);
      return tc && hasCallName(name) ? [{ id: tc.id, name, input: tc.function?.arguments, source: tc }] : [];
    });
  }
  if (format === 'openai-responses') {
    const output = body.output as { type: string; call_id?: string; name?: string; arguments?: string; status?: string }[] | undefined;
    // A call can also stay in progress in a completed answer, if the upstream leaves out the event that completes the call.
    const isCut = (status?: string): boolean => status === 'incomplete' || (status === 'in_progress' && body.status !== 'completed');
    return (output ?? []).flatMap((item) => (item.type === 'function_call' && item.call_id && hasCallName(item.name) ? [{ id: item.call_id, name: item.name, input: item.arguments ?? '{}', isCut: isCut(item.status), source: item }] : []));
  }
  const content = (Array.isArray(body.content) ? body.content : []) as { type: string; id?: string; name?: string; input?: unknown }[];
  // At the token limit, the last call can be cut off before its arguments: it looks like one without any, unless a stream wrote them out.
  const isAtLimit = body.stop_reason === 'max_tokens' || body.stop_reason === 'model_context_window_exceeded';
  return content.flatMap((block, index) => {
    const { type, id, name } = block;
    if (type !== 'tool_use' || !id || !hasCallName(name)) return [];
    const input = block.input ?? {};
    const isCut = !isItem(input) || (isAtLimit && index === content.length - 1 && Object.keys(input).length === 0 && !isWrittenOut(block));
    return [{ id, name, input, isCut, source: block }];
  });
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
    const unprefixed = call.name.startsWith(TOOL_PREFIX)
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
 * to the message history for the next agent loop iteration. `runnable` is what `inspectResponse` found in the response.
 */
export function appendToolLoop(
  body: Record<string, unknown>,
  assistantResponse: Record<string, unknown>,
  results: ToolResult[],
  format: RequestFormat,
  runnable = runnableCalls(assistantResponse, format),
): Record<string, unknown> {
  // Of the model's tool calls only those that ran: an upstream refuses one without a result.
  const answered = new Set(results.map(({ id }) => id));
  const ran = new Set(runnable.filter(({ id }) => answered.has(id)).map(({ source }) => source));

  if (format === 'openai-responses') {
    // A text as the input is short for one message of the user.
    const input: unknown[] = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : Array.isArray(body.input) ? [...body.input] : [];
    input.push(...((assistantResponse.output ?? []) as unknown[]).filter((item) => ran.has(item)));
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
    const calls = assistantMsg?.tool_calls as unknown[] | undefined;
    if (assistantMsg) messages.push({ ...assistantMsg, ...(calls ? { tool_calls: calls.filter((call) => ran.has(call)) } : {}) });
    for (const result of results) {
      messages.push({
        role: 'tool',
        tool_call_id: result.id,
        content: result.content,
      });
    }
  } else {
    const content = assistantResponse.content as { type: string }[] | undefined;
    if (content) messages.push({ role: 'assistant', content: content.filter((block) => block.type !== 'tool_use' || ran.has(block)) });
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

/** Whether an entry of an upstream's list, which can hold anything, names one of the agent's tools. */
export const isInternal = (entry: { name?: unknown } | null | undefined): boolean => typeof entry?.name === 'string' && entry.name.startsWith(TOOL_PREFIX);

/**
 * Strip antseed_* tool-call blocks from a response body. One without any, or of another shape, is returned as it is.
 * If no tool call is left, an answer that ended to call one has just ended. One that was cut off, cancelled or failed still says so.
 */
export function stripInternalToolCalls(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): Record<string, unknown> {
  if (format === 'openai') {
    const choices = responseBody.choices as ({ message?: Record<string, unknown>; finish_reason?: unknown } | null)[] | undefined;
    if (!Array.isArray(choices)) return responseBody;
    const cleaned = choices.map(choice => {
      const { tool_calls: calls, function_call: older, ...rest } = choice?.message ?? {};
      const buyerCalls = Array.isArray(calls) ? (calls as unknown[]).filter(tc => !isInternal({ name: chatCallName(tc) })) : [];
      // The older field for a call holds one.
      const hidesOlder = isItem(older) && isInternal(older);
      if (!hidesOlder && (!Array.isArray(calls) || buyerCalls.length === calls.length)) return choice;
      const message = { ...rest, ...(older !== undefined && !hidesOlder ? { function_call: older } : {}), ...(buyerCalls.length > 0 ? { tool_calls: buyerCalls } : {}) };
      const callsBuyerTool = buyerCalls.some((call) => isBuyerCallName(chatCallName(call))) || (isItem(older) && isBuyerCallName(older.name));
      const endedForTool = !callsBuyerTool && (choice?.finish_reason === 'tool_calls' || choice?.finish_reason === 'function_call');
      return { ...choice, message, ...(endedForTool ? { finish_reason: 'stop' } : {}) };
    });
    return cleaned.some((choice, index) => choice !== choices[index]) ? { ...responseBody, choices: cleaned } : responseBody;
  }

  if (format === 'openai-responses') {
    const output = responseBody.output as ({ type?: unknown; name?: unknown } | null)[] | undefined;
    if (!Array.isArray(output)) return responseBody;
    const filtered = output.filter(item => !(item?.type === 'function_call' && isInternal(item)));
    if (filtered.length === output.length) return responseBody;
    const hasRemainingFunctionCall = filtered.some(i => i?.type === 'function_call' && isBuyerCallName(i.name));
    return {
      ...responseBody,
      output: filtered,
      ...(!hasRemainingFunctionCall && responseBody.status === 'requires_action' ? { status: 'completed' } : {}),
    };
  }

  const content = responseBody.content as ({ type?: unknown; name?: unknown } | null)[] | undefined;
  if (!Array.isArray(content)) return responseBody;
  const filtered = content.filter(block => !(block?.type === 'tool_use' && isInternal(block)));
  if (filtered.length === content.length) return responseBody;
  const hasRemainingToolUse = filtered.some(b => b?.type === 'tool_use' && isBuyerCallName(b.name));
  return {
    ...responseBody,
    content: filtered,
    ...(!hasRemainingToolUse && responseBody.stop_reason === 'tool_use' ? { stop_reason: 'end_turn' } : {}),
  };
}
