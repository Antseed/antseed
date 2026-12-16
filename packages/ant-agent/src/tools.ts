import type { AntAgentDefinition, BuyerToolsMode, KnowledgeModule } from './loader.js';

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

/**
 * Remove a buyer `tool_choice` other than `auto`.
 *
 * A forced choice (a named tool, `any`/`required`, or `none`) would decide for
 * the agent whether and which tool it calls. Buyers cannot name the agent's own
 * tools, which are hidden from them, so nothing a buyer can legitimately ask
 * for is lost. `auto` is kept as sent, including Anthropic's
 * `disable_parallel_tool_use`. Applied only for an agent that has tools: with
 * none to protect, the buyer's choice over its own tools is left alone.
 */
export function dropForcedToolChoice(
  body: Record<string, unknown>,
  format: RequestFormat,
): Record<string, unknown> {
  // Chat Completions has an older spelling of the same field.
  const fields = format === 'openai' ? ['tool_choice', 'function_call'] : ['tool_choice'];
  const forced = fields.filter(field => !isAutoToolChoice(body[field]));
  if (forced.length === 0) return body;
  const rest = { ...body };
  for (const field of forced) delete rest[field];
  return rest;
}

function isAutoToolChoice(choice: unknown): boolean {
  if (choice == null || choice === 'auto') return true;
  return typeof choice === 'object' && (choice as Record<string, unknown>).type === 'auto';
}

/**
 * Whether buyer tools are offered to the model for this agent. An agent that
 * declares guardrails has a scope to keep, so buyer tools are dropped unless
 * it says otherwise.
 */
export function resolveBuyerTools(agent: AntAgentDefinition): BuyerToolsMode {
  return agent.buyerTools ?? (agent.guardrails.length > 0 ? 'drop' : 'allow');
}

/**
 * Anthropic-defined tools that the buyer's own app runs or answers: bash, text
 * editor, computer, browser, memory and wait. Matched by type name without its
 * date, so a new version of one is covered.
 *
 * Every other tool with a `type` (web search, web fetch, code execution, tool
 * search, the advisor, MCP toolsets) runs on Anthropic's servers under the
 * seller's API key, with per-use fees that token metering does not see. A type
 * that is not listed here is treated as one of those, so a server tool added
 * later is not sent until it is classified; a new client tool needs an entry.
 */
const ANTHROPIC_CLIENT_TOOL_TYPE = /^(?:custom$|bash_|text_editor_|computer_|browser_|memory_|wait_)/;

function isAnthropicServerTool(tool: unknown): boolean {
  const type = (tool as { type?: unknown } | null)?.type;
  return typeof type === 'string' && !ANTHROPIC_CLIENT_TOOL_TYPE.test(type);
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
 * Build the request's tool list: the buyer's tools that may stay, then the
 * agent's antseed_* tools.
 *
 * With `buyerTools: 'drop'` no buyer tool is sent upstream. With `'allow'`
 * buyer tools stay, except Anthropic server tools, which are never sent.
 */
export function injectTools(
  body: Record<string, unknown>,
  tools: AntAgentTool[],
  format: RequestFormat,
  buyerTools: BuyerToolsMode = 'allow',
): Record<string, unknown> {
  const buyer = Array.isArray(body.tools) ? (body.tools as unknown[]) : [];
  const kept = buyerTools === 'drop'
    ? []
    : buyer.filter(tool => !(format === 'anthropic' && isAnthropicServerTool(tool)));

  // Request fields that carry or depend on tools outside the `tools` list.
  const alsoRemoved: string[] = [];
  // The servers an MCP toolset connects to: Anthropic rejects them without it.
  if (format === 'anthropic') alsoRemoved.push('mcp_servers');
  // The older Chat Completions spelling of tools and tool_choice.
  if (format === 'openai' && buyerTools === 'drop') alsoRemoved.push('functions', 'function_call');
  const present = alsoRemoved.filter(field => field in body);

  if (tools.length === 0 && kept.length === buyer.length && present.length === 0) return body;

  const next: Record<string, unknown> = { ...body };
  for (const field of present) delete next[field];
  const all = [...kept, ...tools.map(tool => toApiFormat(tool, format))];
  if (all.length > 0) {
    next.tools = all;
  } else {
    // No tool is left: upstream APIs reject these fields without `tools`.
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  }
  return next;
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
  const internalCalls = allCalls.filter(c => c.name.startsWith(TOOL_PREFIX));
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
        tc => !tc.function.name.startsWith(TOOL_PREFIX),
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
      item => !(item.type === 'function_call' && item.name?.startsWith(TOOL_PREFIX)),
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
    block => !(block.type === 'tool_use' && block.name?.startsWith(TOOL_PREFIX)),
  );
  const wasStripped = filtered.length < content.length;
  const hasRemainingToolUse = filtered.some(b => b.type === 'tool_use');
  return {
    ...responseBody,
    content: filtered,
    ...(wasStripped && !hasRemainingToolUse ? { stop_reason: 'end_turn' } : {}),
  };
}

/**
 * Strip every tool call that is not one of the agent's antseed_* tools.
 *
 * Used when buyer tools are dropped: the model can still call a tool that the
 * buyer's prompt names without any definition having been sent, and the
 * buyer's app would run it. When no tool call is left the turn ends.
 */
export function stripBuyerToolCalls(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
): Record<string, unknown> {
  if (format === 'openai') {
    const choices = responseBody.choices as { message: Record<string, unknown>; finish_reason?: unknown }[] | undefined;
    if (!choices?.length) return responseBody;
    let changed = false;
    const cleaned = choices.map(choice => {
      if (!choice.message) return choice;
      const calls = choice.message.tool_calls as { function?: { name?: string } }[] | undefined;
      const internal = Array.isArray(calls) ? calls.filter(tc => tc.function?.name?.startsWith(TOOL_PREFIX)) : [];
      const removedCalls = Array.isArray(calls) && internal.length < calls.length;
      // The older single-call field. The agent's tools are never sent that way.
      const removedLegacy = choice.message.function_call != null;
      if (!removedCalls && !removedLegacy) return choice;

      changed = true;
      const msg = { ...choice.message };
      if (removedLegacy) delete msg.function_call;
      if (removedCalls) {
        if (internal.length > 0) msg.tool_calls = internal;
        else delete msg.tool_calls;
      }
      const endsOnToolCall = choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call';
      return internal.length === 0 && endsOnToolCall
        ? { ...choice, message: msg, finish_reason: 'stop' }
        : { ...choice, message: msg };
    });
    return changed ? { ...responseBody, choices: cleaned } : responseBody;
  }

  if (format === 'openai-responses') {
    const output = responseBody.output as { type: string; name?: string }[] | undefined;
    if (!Array.isArray(output)) return responseBody;
    const filtered = output.filter(item => !isBuyerResponsesCall(item));
    return filtered.length === output.length ? responseBody : { ...responseBody, output: filtered };
  }

  const content = responseBody.content as { type: string; name?: string }[] | undefined;
  if (!Array.isArray(content)) return responseBody;
  const filtered = content.filter(
    block => !(block.type === 'tool_use' && !block.name?.startsWith(TOOL_PREFIX)),
  );
  if (filtered.length === content.length) return responseBody;
  // Only a turn that stopped to call a tool is ended; `max_tokens` and the like stay.
  const endsTurn = responseBody.stop_reason === 'tool_use' && !filtered.some(b => b.type === 'tool_use');
  return {
    ...responseBody,
    content: filtered,
    ...(endsTurn ? { stop_reason: 'end_turn' } : {}),
  };
}

/** A Responses API output item that asks the buyer's app to run a tool. */
export function isBuyerResponsesCall(item: { type?: unknown; name?: unknown }): boolean {
  if (item.type !== 'function_call' && item.type !== 'custom_tool_call') return false;
  return !(typeof item.name === 'string' && item.name.startsWith(TOOL_PREFIX));
}
