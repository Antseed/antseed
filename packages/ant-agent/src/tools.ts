import type { KnowledgeModule } from './loader.js';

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

/** What the agent loop should do after inspecting a response. */
export type LoopAction =
  | {
    type: 'continue';
    internalCalls: InternalToolCall[];
    /** The place of the Chat Completions choice that made the calls, if it is not the first. */
    position?: number;
    /** The Chat Completions choices that need no further round, by index. */
    finishedChoices?: Map<number, unknown>;
  }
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
 * The request of the last round, which must not lead to a call of an internal tool, as nobody
 * would run it. If the buyer has tools too, the internal ones are taken out. Otherwise the list
 * stays and `tool_choice` rules out calls: Anthropic refuses tool results without a tool list.
 */
export function disableInternalTools(body: Record<string, unknown>, format: RequestFormat): Record<string, unknown> {
  if (!Array.isArray(body.tools)) return body;
  const tools = body.tools as ({ name?: unknown; function?: { name?: unknown } } | null)[];
  const buyerTools = tools.filter(tool => !isInternalToolName(tool?.name ?? tool?.function?.name));
  if (buyerTools.length === tools.length) return body;
  if (buyerTools.length > 0) return { ...body, tools: buyerTools };
  return { ...body, tool_choice: format === 'anthropic' ? { type: 'none' } : 'none' };
}

// ─── Response inspection ────────────────────────────────────────

/** Upstream sends the name, so it may be missing or not a string. */
export function isInternalToolName(name: unknown): name is string {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** The Responses output items that wait for a result from whoever sent the request. */
const RESPONSES_CALL_TYPES = new Set<unknown>([
  'function_call', 'custom_tool_call', 'computer_call', 'local_shell_call', 'shell_call', 'apply_patch_call',
]);

export function isResponsesCall(item: { type?: unknown } | null | undefined): boolean {
  return RESPONSES_CALL_TYPES.has(item?.type);
}

/** A tool call as upstream sent it, whichever tool it is for. */
interface ToolCall {
  id?: string;
  name?: unknown;
  arguments?: unknown;
}

/** The tool calls of each Chat Completions choice. The other formats have one answer, so one list. */
function listToolCalls(body: Record<string, unknown>, format: RequestFormat): ToolCall[][] {
  if (format === 'openai') {
    if (!Array.isArray(body.choices)) return [];
    return (body.choices as ({ message?: { tool_calls?: unknown } } | null)[]).map((choice) => {
      const calls = choice?.message?.tool_calls;
      return (Array.isArray(calls) ? calls as ({ id?: string; function?: { name?: unknown; arguments?: unknown } } | null)[] : [])
        .map(call => ({ id: call?.id, name: call?.function?.name, arguments: call?.function?.arguments }));
    });
  }
  if (format === 'openai-responses') {
    if (!Array.isArray(body.output)) return [];
    return [(body.output as { type: string; call_id?: string; name?: unknown; arguments?: unknown }[])
      .filter(isResponsesCall)
      // The agent's tools are all functions, so a call of another type is the buyer's whatever its name.
      .map(item => ({ id: item.call_id, name: item.type === 'function_call' ? item.name : undefined, arguments: item.arguments }))];
  }
  if (!Array.isArray(body.content)) return [];
  return [(body.content as { type: string; id?: string; name?: unknown; input?: unknown }[])
    .filter(block => block?.type === 'tool_use')
    .map(block => ({ id: block.id, name: block.name, arguments: block.input }))];
}

/** Why a response, or one of its Chat Completions choices, stopped, in the words of its format. */
function stopReason(body: Record<string, unknown>, format: RequestFormat, position: number): unknown {
  if (format === 'anthropic') return body.stop_reason;
  if (format === 'openai-responses') return body.status;
  return (body.choices as ({ finish_reason?: unknown } | null)[])[position]?.finish_reason;
}

/** The stop reasons, of all formats, that say a response is not whole. */
const UNFINISHED_REASONS = new Set<unknown>([
  'length', 'content_filter', 'error',
  'max_tokens', 'model_context_window_exceeded', 'refusal',
  'incomplete', 'failed', 'cancelled', 'in_progress', 'queued',
]);

/**
 * Read a tool call's arguments, sent as JSON text or as an object. Models send an empty text
 * for a tool without parameters. Returns undefined when the arguments are malformed.
 */
export function parseToolArguments(args: unknown): Record<string, unknown> | undefined {
  let value: unknown = args ?? '';
  if (typeof value === 'string') {
    if (value.trim() === '') return {};
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Inspect an LLM response body and determine what the agent loop should do. `isComplete` is
 * false for a stream that broke off or left a call open, whose calls may look whole but are not.
 *
 * The loop goes on only if it can answer every call of the round: a call for the buyer,
 * or one whose arguments are malformed, would be sent back without a result. Of several Chat
 * Completions choices, those with an answer or a call for the buyer are finished. The next round
 * goes on from the first of the others and answers for all of them.
 */
export function inspectResponse(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
  isComplete = true,
): LoopAction {
  if (!isComplete) return { type: 'done' };
  const runnable = listToolCalls(responseBody, format).map((calls, position) =>
    (UNFINISHED_REASONS.has(stopReason(responseBody, format, position)) ? undefined : readInternalCalls(calls)));
  const position = runnable.findIndex(Boolean);
  if (position < 0) return { type: 'done' };
  const action: LoopAction = { type: 'continue', internalCalls: runnable[position]! };
  if (runnable.length === 1) return action;

  const finishedChoices = new Map<number, unknown>();
  for (const [place, choice] of (responseBody.choices as ({ index?: number } | null)[]).entries()) {
    if (!runnable[place]) finishedChoices.set(choice?.index ?? place, choice);
  }
  return { ...action, position, finishedChoices };
}

/** The calls of one answer, if there are any and the loop can answer them all. */
function readInternalCalls(calls: ToolCall[]): InternalToolCall[] | undefined {
  const internalCalls: InternalToolCall[] = [];
  for (const { id, name, arguments: rawArguments } of calls) {
    const args = parseToolArguments(rawArguments);
    if (!id || !isInternalToolName(name) || !args) return undefined;
    internalCalls.push({ id, name, arguments: args });
  }
  return internalCalls.length > 0 ? internalCalls : undefined;
}

/**
 * Put the Chat Completions choices that earlier rounds finished in place of what this round
 * answered for them, as the buyer gets each choice once.
 */
export function keepFinishedChoices(
  body: Record<string, unknown>,
  finishedChoices: ReadonlyMap<number, unknown>,
): Record<string, unknown> {
  if (finishedChoices.size === 0 || !Array.isArray(body.choices)) return body;
  const choices = new Map<number, unknown>();
  for (const [place, choice] of (body.choices as ({ index?: number } | null)[]).entries()) choices.set(choice?.index ?? place, choice);
  for (const [index, choice] of finishedChoices) choices.set(index, choice);
  return { ...body, choices: [...choices].sort(([a], [b]) => a - b).map(([, choice]) => choice) };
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
 * to the message history for the next agent loop iteration. `position` is the place of
 * the Chat Completions choice that made the calls.
 */
export function appendToolLoop(
  body: Record<string, unknown>,
  assistantResponse: Record<string, unknown>,
  results: ToolResult[],
  format: RequestFormat,
  position = 0,
): Record<string, unknown> {
  if (format === 'openai-responses') {
    // A string input stands for one user message.
    const input: unknown[] = typeof body.input === 'string'
      ? [{ role: 'user', content: body.input }]
      : Array.isArray(body.input) ? [...body.input] : [];
    // Append the whole turn, so the model still knows what it told the buyer
    if (Array.isArray(assistantResponse.output)) {
      input.push(...replayableOutputItems(assistantResponse.output, readStoreSetting(assistantResponse, body) === true));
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
    const assistantMsg = choices?.[position]?.message;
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
    if (content) messages.push({ role: 'assistant', content: dropUnsignedThinkingBlocks(content) });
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

/**
 * Whether upstream keeps a Responses API response. Its own report wins over the request. When
 * neither says so it is undefined, as upstreams have different defaults.
 */
export function readStoreSetting(response: Record<string, unknown>, request: Record<string, unknown>): boolean | undefined {
  return [response.store, request.store].find(store => typeof store === 'boolean');
}

/**
 * The output items a follow-up request can send back. Upstream finds a reasoning item by
 * its ID, so one that was not stored must carry its encrypted content. Without that the
 * item is left out, and so are the IDs of the others, which would still refer to it.
 */
function replayableOutputItems(output: unknown[], isStored: boolean): unknown[] {
  const items = output as Record<string, unknown>[];
  const replayable = items.filter(item => item.type !== 'reasoning' || isStored || !!item.encrypted_content);
  if (replayable.length === items.length) return items;
  return replayable.map(({ id: _id, ...item }) => item);
}

// Anthropic requires a signature even for thinking blocks with visible text.
function dropUnsignedThinkingBlocks(content: unknown[]): unknown[] {
  return content.filter(block => {
    const b = block as { type?: unknown; signature?: unknown } | null;
    return b?.type !== 'thinking' || (typeof b.signature === 'string' && b.signature.length > 0);
  });
}

// ─── Response stripping ─────────────────────────────────────────

const REASON_WITHOUT_CALLS = new Map<unknown, string>([
  ['tool_calls', 'stop'],
  ['tool_use', 'end_turn'],
  ['requires_action', 'completed'],
]);

/** The stop reason of a response that lost all its tool calls. One that never spoke of calls stays. */
export function reasonWithoutCalls<T>(reason: T): T | string {
  return REASON_WITHOUT_CALLS.get(reason) ?? reason;
}

/**
 * Strip antseed_* tool-call blocks from a response body.
 */
export function stripInternalToolCalls(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): Record<string, unknown> {
  if (format === 'openai') {
    if (!Array.isArray(responseBody.choices)) return responseBody;
    const choices = responseBody.choices as { message?: Record<string, unknown>; finish_reason?: unknown }[];
    const cleaned = choices.map(choice => {
      const calls = choice.message?.tool_calls;
      if (!Array.isArray(calls)) return choice;
      const remaining = (calls as ({ function?: { name?: unknown } } | null)[])
        .filter(call => !isInternalToolName(call?.function?.name));
      if (remaining.length > 0) return { ...choice, message: { ...choice.message, tool_calls: remaining } };
      const { tool_calls: _toolCalls, ...message } = choice.message!;
      return { ...choice, message, finish_reason: reasonWithoutCalls(choice.finish_reason) };
    });
    return { ...responseBody, choices: cleaned };
  }

  const [listField, reasonField] = format === 'anthropic' ? ['content', 'stop_reason'] : ['output', 'status'];
  const blocks = responseBody[listField];
  if (!Array.isArray(blocks)) return responseBody;
  const callType = format === 'anthropic' ? 'tool_use' : 'function_call';
  const remaining = (blocks as ({ type?: unknown; name?: unknown } | null)[])
    .filter(block => !(block?.type === callType && isInternalToolName(block.name)));
  const stripped = { ...responseBody, [listField]: remaining };
  if (remaining.some(block => block?.type === callType || isResponsesCall(block))) return stripped;
  return { ...stripped, [reasonField]: reasonWithoutCalls(responseBody[reasonField]) };
}

/**
 * Give a Responses API response the buyer's own `instructions`, tools and `tool_choice`. Upstream
 * echoes those of the request it got, which hold the agent's prompt, its tools and what
 * `disableInternalTools` set. Returns the same object when it echoes nothing of the agent's.
 */
export function restoreBuyerRequest(
  response: Record<string, unknown>,
  buyerBody: Record<string, unknown>,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const instructions = buyerBody.instructions ?? null;
  if (response.instructions != null && response.instructions !== instructions) changes.instructions = instructions;
  if (Array.isArray(response.tools)) {
    const tools = (response.tools as ({ name?: unknown } | null)[]).filter(tool => !isInternalToolName(tool?.name));
    if (tools.length < response.tools.length) changes.tools = tools;
  }
  if (response.tool_choice === 'none' && buyerBody.tool_choice !== 'none') {
    changes.tool_choice = buyerBody.tool_choice ?? 'auto';
  }
  return Object.keys(changes).length > 0 ? { ...response, ...changes } : response;
}
