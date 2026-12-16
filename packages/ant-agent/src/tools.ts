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
    // A choice that names a tool which was just removed would be rejected upstream.
    const chosen = kept.length < buyer.length ? namedToolChoice(next.tool_choice) : null;
    if (chosen !== null && !all.some(tool => toolName(tool) === chosen)) delete next.tool_choice;
  } else {
    // No tool is left: upstream APIs reject these fields without `tools`.
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  }
  return next;
}

/** The tool a `tool_choice` names, in any of the three formats; null for `auto`, `any`, `none` and the like. */
function namedToolChoice(choice: unknown): string | null {
  if (choice === null || typeof choice !== 'object') return null;
  const c = choice as { type?: unknown; name?: unknown; function?: { name?: unknown }; custom?: { name?: unknown } };
  if (c.type !== 'tool' && c.type !== 'function' && c.type !== 'custom') return null;
  for (const name of [c.name, c.function?.name, c.custom?.name]) {
    if (typeof name === 'string') return name;
  }
  return null;
}

function toolName(tool: unknown): string | null {
  const t = tool as { name?: unknown; function?: { name?: unknown } } | null;
  if (typeof t?.name === 'string') return t.name;
  return typeof t?.function?.name === 'string' ? t.function.name : null;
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
    // A string `input` is shorthand for one user message. Keep it: the next
    // call needs the question as well as the tool result.
    const input: unknown[] = Array.isArray(body.input)
      ? [...(body.input as unknown[])]
      : typeof body.input === 'string' && body.input.length > 0 ? [{ role: 'user', content: body.input }] : [];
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
      msg.tool_calls = (msg.tool_calls as unknown[]).filter(tc => !isInternalChatCall(tc));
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
 * What a buyer reads when a turn held nothing but a call to a tool that is
 * not the agent's. Without it the answer would be empty, which a buyer's
 * client cannot tell from a seller that failed to answer.
 */
export const DROPPED_TOOL_CALL_NOTICE = 'This agent does not use tools provided by the client, so no tool was called.';

/**
 * What a buyer reads when the loop's last call answered with nothing but a
 * call to an agent tool that will not run: the tool-round limit was reached,
 * or streaming failed and the answer came from the non-streaming fallback.
 */
export const UNFINISHED_ANSWER_NOTICE = 'This agent stopped before it could finish its answer.';

/** A notice as a Responses API output item. */
export type ResponsesNoticeItem = {
  type: 'message';
  id: string;
  role: 'assistant';
  status: 'completed';
  content: [{ type: 'output_text'; text: string; annotations: unknown[] }];
};

export function responsesNoticeItem(text: string): ResponsesNoticeItem {
  return {
    type: 'message',
    id: 'msg_antseed_notice',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

/**
 * Whether a Chat Completions tool call is a call to one of the agent's tools.
 * The agent's tools are function tools; a custom tool call (`type: 'custom'`,
 * named under `custom`) is never one of them.
 */
export function isInternalChatCall(call: unknown): boolean {
  const name = (call as { function?: { name?: unknown } } | null)?.function?.name;
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** Whether a message's content (a string, or an array of parts or blocks) holds any text. */
export function hasText(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  return Array.isArray(content)
    && (content as { text?: unknown }[]).some(part => typeof part?.text === 'string' && part.text.trim().length > 0);
}

/**
 * Remove every tool call that is not the agent's own (`buyerTools: 'drop'`).
 *
 * A model can call a tool that the buyer's prompt merely names, even though
 * its definition was not sent upstream, and the buyer's app would run it. A
 * turn that stopped only for such a call is ended. If nothing is left to read
 * (no text and no agent call), the answer becomes DROPPED_TOOL_CALL_NOTICE.
 * Returns the same object when there is nothing to remove.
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
      const calls = choice.message.tool_calls as unknown[] | undefined;
      const internal = Array.isArray(calls) ? calls.filter(isInternalChatCall) : [];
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
      if (internal.length === 0 && !hasText(msg.content)) msg.content = DROPPED_TOOL_CALL_NOTICE;
      const endsOnToolCall = choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call';
      return internal.length === 0 && endsOnToolCall
        ? { ...choice, message: msg, finish_reason: 'stop' }
        : { ...choice, message: msg };
    });
    return changed ? { ...responseBody, choices: cleaned } : responseBody;
  }

  if (format === 'openai-responses') return stripBuyerResponsesOutput(responseBody);

  const content = responseBody.content as { type: string; name?: string; text?: string }[] | undefined;
  if (!Array.isArray(content)) return responseBody;
  const filtered = content.filter(
    block => !(block.type === 'tool_use' && !block.name?.startsWith(TOOL_PREFIX)),
  );
  if (filtered.length === content.length) return responseBody;
  const callsLeft = filtered.some(b => b.type === 'tool_use');
  if (!callsLeft && !hasText(filtered.filter(b => b.type === 'text'))) {
    filtered.push({ type: 'text', text: DROPPED_TOOL_CALL_NOTICE });
  }
  // Only a turn that stopped to call a tool is ended; `max_tokens` and the like stay.
  const endsTurn = responseBody.stop_reason === 'tool_use' && !callsLeft;
  return {
    ...responseBody,
    content: filtered,
    ...(endsTurn ? { stop_reason: 'end_turn' } : {}),
  };
}

/** The Responses API form of stripBuyerToolCalls, for a non-streamed body. */
function stripBuyerResponsesOutput(response: Record<string, unknown>): Record<string, unknown> {
  const output = response.output as { type?: unknown; name?: unknown; content?: unknown }[] | undefined;
  if (!Array.isArray(output)) return response;
  const filtered: Record<string, unknown>[] = output.filter(item => !isBuyerResponsesCall(item));
  if (filtered.length === output.length) return response;
  const callsLeft = filtered.some(item => isResponsesCallItem(item));
  const textLeft = filtered.some(item => item.type === 'message' && hasText(item.content));
  if (!callsLeft && !textLeft) filtered.push(responsesNoticeItem(DROPPED_TOOL_CALL_NOTICE));
  return { ...response, output: filtered };
}

/**
 * Clean the answer to a call after which the loop runs no tool: the agent's
 * own calls are removed, and with `dropBuyerTools` every other call too. If
 * removing an agent call leaves the buyer nothing to read (no text, and no
 * call it will receive), the answer becomes UNFINISHED_ANSWER_NOTICE rather
 * than an empty one.
 */
export function stripUnrunToolCalls(
  responseBody: Record<string, unknown>,
  format: RequestFormat,
  dropBuyerTools: boolean,
): Record<string, unknown> {
  let cleaned = stripInternalToolCalls(responseBody, format);
  if (countAnswerCalls(cleaned, format) < countAnswerCalls(responseBody, format)
    && !answerHasText(cleaned, format)
    && (dropBuyerTools || countAnswerCalls(cleaned, format) === 0)) {
    cleaned = withAnswerText(cleaned, format, UNFINISHED_ANSWER_NOTICE);
  }
  return dropBuyerTools ? stripBuyerToolCalls(cleaned, format) : cleaned;
}

type ChatChoice = { message?: { content?: unknown; tool_calls?: unknown; function_call?: unknown } };

/** How many tool calls an answer holds, the agent's or not. */
function countAnswerCalls(body: Record<string, unknown>, format: RequestFormat): number {
  if (format === 'openai') {
    const choices = Array.isArray(body.choices) ? body.choices as ChatChoice[] : [];
    return choices.reduce((n, choice) => n
      + (Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls.length : 0)
      + (choice.message?.function_call != null ? 1 : 0), 0);
  }
  if (format === 'openai-responses') {
    return Array.isArray(body.output) ? (body.output as { type?: unknown }[]).filter(isResponsesCallItem).length : 0;
  }
  return Array.isArray(body.content) ? (body.content as { type?: unknown }[]).filter(b => b.type === 'tool_use').length : 0;
}

function answerHasText(body: Record<string, unknown>, format: RequestFormat): boolean {
  if (format === 'openai') {
    const choices = Array.isArray(body.choices) ? body.choices as ChatChoice[] : [];
    return choices.some(choice => hasText(choice.message?.content));
  }
  if (format === 'openai-responses') {
    const output = Array.isArray(body.output) ? body.output as { type?: unknown; content?: unknown }[] : [];
    return output.some(item => item.type === 'message' && hasText(item.content));
  }
  return Array.isArray(body.content) && hasText((body.content as { type?: unknown }[]).filter(b => b.type === 'text'));
}

/** Give an answer that has no text `text` as its text. */
function withAnswerText(body: Record<string, unknown>, format: RequestFormat, text: string): Record<string, unknown> {
  if (format === 'openai') {
    const choices = Array.isArray(body.choices) ? body.choices as ChatChoice[] : [];
    return { ...body, choices: choices.map(choice => (choice.message ? { ...choice, message: { ...choice.message, content: text } } : choice)) };
  }
  if (format === 'openai-responses') {
    return { ...body, output: [...(Array.isArray(body.output) ? body.output as unknown[] : []), responsesNoticeItem(text)] };
  }
  return { ...body, content: [...(Array.isArray(body.content) ? body.content as unknown[] : []), { type: 'text', text }] };
}

/** A Responses API output item that is a call to the agent's own tool. */
export function isInternalResponsesCall(item: { type?: unknown; name?: unknown }): boolean {
  return (item.type === 'function_call' || item.type === 'custom_tool_call')
    && typeof item.name === 'string' && item.name.startsWith(TOOL_PREFIX);
}

/** A Responses API output item that calls a tool, the agent's or not. */
export function isResponsesCallItem(item: { type?: unknown }): boolean {
  return typeof item.type === 'string' && (item.type.endsWith('_call') || item.type === 'mcp_approval_request');
}

/**
 * A Responses API output item that calls a tool other than the agent's. With
 * buyer tools dropped only the agent's tools were offered, so this is every
 * other call item: function and custom tool calls, and the native ones a
 * client acts on (`local_shell_call`, `shell_call`, `apply_patch_call`,
 * `computer_call`, `mcp_approval_request`).
 */
export function isBuyerResponsesCall(item: { type?: unknown; name?: unknown }): boolean {
  return isResponsesCallItem(item) && !isInternalResponsesCall(item);
}
