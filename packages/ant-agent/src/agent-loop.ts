import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  SerializedHttpResponseChunk,
  ProviderStreamCallbacks,
} from '@antseed/node';
import type { AntAgentDefinition } from './loader.js';
import type { AntAgentTool } from './tools.js';
import {
  type RequestFormat,
  detectRequestFormat,
  isToolChoiceForced,
  injectTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
  stripInternalToolCalls,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { parseSSEResponse } from './sse-parser.js';
import { TOOL_PREFIX } from './tools.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_MAX_ITERATIONS = 5;

export interface AgentLoopOptions {
  /** Maximum tool-call rounds before forcing a final request. Total LLM calls = maxIterations + 1. Default: 5. */
  maxIterations?: number;
  /** Additional tools available to the agent loop. Auto-prefixed with `antseed_`. */
  tools?: AntAgentTool[];
}

/** Agent definition paired with its pre-built tool list. Created once at construction. */
export interface ResolvedAgent {
  definition: AntAgentDefinition;
  tools: AntAgentTool[];
}

export type AgentResolver = (body: Record<string, unknown>) => ResolvedAgent | undefined;

function normalizeDebugValue(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function isDebugEnabled(): boolean {
  const fromAntseed = normalizeDebugValue(process.env['ANTSEED_DEBUG']);
  if (['1', 'true', 'yes', 'on'].includes(fromAntseed)) return true;

  return normalizeDebugValue(process.env['DEBUG'])
    .split(',')
    .some((ns) => {
      const trimmed = ns.trim();
      return trimmed === '*' || trimmed === 'antseed' || trimmed === 'antseed:*';
    });
}

const DEBUG_ENABLED = isDebugEnabled();

function debugLog(...args: unknown[]): void {
  if (DEBUG_ENABLED) console.log(...args);
}

/**
 * A blank line ends an SSE event. Lines end in CRLF, LF or CR (SSE spec), so
 * match two consecutive line endings in any mix. A CR followed by LF is one
 * CRLF ending, never two.
 */
const SSE_EVENT_DELIMITER = /(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r(?!\n))/;

/**
 * Re-frame raw network chunks into complete SSE events.
 *
 * Network chunk boundaries don't align with SSE event boundaries, so a chunk
 * can end in the middle of an event. Suppression and message-envelope checks
 * must only ever see (and forward) whole events: buffering partial events
 * across chunks prevents a truncated event from reaching the buyer and a
 * legitimate event tail from being glued to (or dropped with) the next chunk.
 */
function createSseEventBuffer(): { push: (data: Uint8Array) => string[]; flush: () => string[] } {
  const streamDecoder = new TextDecoder();
  let buffer = '';

  function drain(final: boolean): string[] {
    const events: string[] = [];
    for (;;) {
      const match = SSE_EVENT_DELIMITER.exec(buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      // A trailing CR may be the first half of a CRLF split across chunks;
      // wait for the next chunk so its LF stays with this event.
      if (!final && end === buffer.length && buffer.endsWith('\r')) break;
      events.push(buffer.slice(0, end));
      buffer = buffer.slice(end);
    }
    if (final && buffer.length > 0) {
      events.push(buffer);
      buffer = '';
    }
    return events;
  }

  return {
    push: (data: Uint8Array): string[] => {
      buffer += streamDecoder.decode(data, { stream: true });
      return drain(false);
    },
    flush: (): string[] => {
      buffer += streamDecoder.decode();
      return drain(true);
    },
  };
}

/**
 * Forward one raw network chunk as whole SSE events through an event-level
 * filter. Empty keep-alive chunks pass through untouched; nonempty fragments
 * stay buffered until an event completes so a partial event never reaches the
 * buyer. On the final chunk any buffered partial event is flushed through the
 * filter, then an empty terminal marker is forwarded instead of replaying the
 * payload that was already emitted as events.
 */
function forwardChunkAsEvents(
  chunk: SerializedHttpResponseChunk,
  eventBuffer: { push: (data: Uint8Array) => string[]; flush: () => string[] },
  forwardEvent: (event: string) => void,
  forwardRaw: (chunk: SerializedHttpResponseChunk) => void,
): void {
  const events = [
    ...(chunk.data.length > 0 ? eventBuffer.push(chunk.data) : []),
    ...(chunk.done ? eventBuffer.flush() : []),
  ];
  for (const event of events) forwardEvent(event);
  if (chunk.data.length === 0) {
    // Empty keep-alive or terminal marker — no new payload to frame, but a
    // terminal chunk may still flush a nonempty unterminated tail buffered
    // from an earlier chunk. Forward those events before the marker.
    forwardRaw(chunk);
    return;
  }
  if (chunk.done) {
    // Payload was drained through the event filter; forward only the
    // terminal marker so its bytes are not delivered a second time.
    forwardRaw({ ...chunk, data: new Uint8Array(0) });
  }
}

/** Check if an SSE event is an Anthropic message_start event. */
function eventHasMessageStart(event: string): boolean {
  return event.includes('event: message_start') || event.includes('"type":"message_start"') || event.includes('"type": "message_start"');
}

/** Check if an SSE event is a Responses API response.created event. */
function eventHasResponseCreated(event: string): boolean {
  return event.includes('event: response.created');
}


/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer.
 */
function eventHasInternalToolCall(event: string, format: RequestFormat): boolean {
  if (format === 'openai') {
    // OpenAI: look for "name":"antseed_" in tool_calls deltas
    for (const line of event.split(/\r\n|\r|\n/)) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      try {
        const chunk = JSON.parse(line.slice(6).trimEnd()) as Record<string, unknown>;
        const choices = chunk.choices as { delta?: { tool_calls?: { function?: { name?: string } }[] } }[] | undefined;
        const toolCalls = choices?.[0]?.delta?.tool_calls;
        if (toolCalls?.some(tc => tc.function?.name?.startsWith(TOOL_PREFIX))) return true;
      } catch { /* ignore */ }
    }
  } else {
    // Anthropic & Responses API: look for antseed_ name in content blocks or output items
    if (event.includes(`"name":"${TOOL_PREFIX}`) || event.includes(`"name": "${TOOL_PREFIX}`)) return true;
  }
  return false;
}

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInternalName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/**
 * Hides a round's internal (antseed_*) tool calls from the buyer, one SSE event
 * at a time.
 *
 * Only the events of an internal call are dropped: its Anthropic content block,
 * its OpenAI `tool_calls` entry, or its Responses output item. Every later
 * block, call or item moves down by the internal ones before it, so its index
 * still matches its position in the response the buyer sees, and a final
 * `response.output` lists no internal call. The buyer's own tool calls and the
 * closing events pass through. This is the stream `stripInternalToolCalls`
 * describes for the buffered loop.
 */
interface InternalToolCallFilter {
  /** The event to forward, rewritten if an index moved, or null to drop it. */
  filter(event: string): string | null;
  /** Marks a closing event as ending the turn, for a round that kept no tool call. */
  endTurn(event: string): string;
  /** An internal call started in this round. */
  readonly sawInternalCall: boolean;
  /** A buyer tool call started in this round. */
  readonly sawBuyerCall: boolean;
}

function createInternalToolCallFilter(format: RequestFormat): InternalToolCallFilter {
  // Index of each internal block, call or item seen this round.
  const internal = new Set<number>();
  let sawInternalCall = false;
  let sawBuyerCall = false;

  const markInternal = (index: unknown): void => {
    sawInternalCall = true;
    if (typeof index === 'number') internal.add(index);
  };
  const isInternalIndex = (index: unknown): boolean =>
    typeof index === 'number' && internal.has(index);
  const shift = (index: number): number => {
    let shifted = index;
    for (const hidden of internal) if (hidden < index) shifted--;
    return shifted;
  };

  /** Returns true if the payload must be dropped; edits it in place otherwise. */
  function applyAnthropic(data: JsonObject): boolean {
    if (data.type === 'content_block_start' && isJsonObject(data.content_block)
      && data.content_block.type === 'tool_use') {
      if (isInternalName(data.content_block.name)) {
        markInternal(data.index);
        return true;
      }
      sawBuyerCall = true;
    }
    if (typeof data.index !== 'number') return false;
    if (isInternalIndex(data.index)) return true;
    data.index = shift(data.index);
    return false;
  }

  function applyOpenAI(data: JsonObject): boolean {
    const choices = Array.isArray(data.choices) ? data.choices : [];
    let removedAll = false;
    for (const choice of choices) {
      if (!isJsonObject(choice) || !isJsonObject(choice.delta)) continue;
      const delta = choice.delta;
      if (!Array.isArray(delta.tool_calls)) continue;
      const kept: unknown[] = [];
      for (const call of delta.tool_calls) {
        if (!isJsonObject(call)) {
          kept.push(call);
          continue;
        }
        const name = isJsonObject(call.function) ? call.function.name : undefined;
        if (isInternalName(name)) {
          markInternal(call.index);
          continue;
        }
        if (isInternalIndex(call.index)) continue;
        if (typeof name === 'string') sawBuyerCall = true;
        kept.push(typeof call.index === 'number' ? { ...call, index: shift(call.index) } : call);
      }
      if (kept.length > 0) {
        delta.tool_calls = kept;
      } else {
        delete delta.tool_calls;
        removedAll = true;
      }
    }
    // A chunk that only carried internal call deltas has nothing left to send.
    return removedAll && data.usage == null && choices.every(choice =>
      isJsonObject(choice)
      && (!isJsonObject(choice.delta) || Object.keys(choice.delta).length === 0)
      && choice.finish_reason == null);
  }

  function applyResponses(data: JsonObject): boolean {
    if ((data.type === 'response.output_item.added' || data.type === 'response.output_item.done')
      && isJsonObject(data.item) && data.item.type === 'function_call') {
      if (isInternalName(data.item.name)) {
        markInternal(data.output_index);
        return true;
      }
      sawBuyerCall = true;
    }
    // response.completed (and its siblings) repeat the whole output.
    const withoutInternal = (output: unknown[]): unknown[] => output.filter(item =>
      !(isJsonObject(item) && item.type === 'function_call' && isInternalName(item.name)));
    if (isJsonObject(data.response) && Array.isArray(data.response.output)) {
      data.response.output = withoutInternal(data.response.output);
    }
    if (Array.isArray(data.output)) data.output = withoutInternal(data.output);
    if (typeof data.output_index !== 'number') return false;
    if (isInternalIndex(data.output_index)) return true;
    data.output_index = shift(data.output_index);
    return false;
  }

  /**
   * Find the event's one JSON `data:` line, let `edit` change it in place, and
   * return the event with that line rewritten if the payload changed.
   */
  function rewriteData(event: string, edit: (data: JsonObject) => boolean): string | null {
    const dataLines = event.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:'));
    const line = dataLines.length === 1 ? dataLines[0]! : undefined;
    let data: unknown;
    try {
      data = line ? JSON.parse(line.slice(5)) : undefined;
    } catch {
      data = undefined;
    }
    if (!line || !isJsonObject(data)) {
      // Not one JSON payload: hide it if it names an internal call, as before.
      if (eventHasInternalToolCall(event, format)) {
        sawInternalCall = true;
        return null;
      }
      return event;
    }
    const before = JSON.stringify(data);
    if (edit(data)) return null;
    const after = JSON.stringify(data);
    if (after === before) return event;
    const space = line.startsWith('data: ') ? ' ' : '';
    return event.replace(line, () => `data:${space}${after}`);
  }

  const apply = format === 'openai' ? applyOpenAI
    : format === 'openai-responses' ? applyResponses
    : applyAnthropic;

  return {
    filter: (event) => rewriteData(event, apply),
    endTurn: (event) => rewriteData(event, (data) => {
      if (format === 'anthropic' && data.type === 'message_delta' && isJsonObject(data.delta)
        && data.delta.stop_reason === 'tool_use') {
        data.delta.stop_reason = 'end_turn';
      }
      if (format === 'openai' && Array.isArray(data.choices)) {
        for (const choice of data.choices) {
          if (isJsonObject(choice) && choice.finish_reason === 'tool_calls') choice.finish_reason = 'stop';
        }
      }
      return false;
    }) ?? event,
    get sawInternalCall() { return sawInternalCall; },
    get sawBuyerCall() { return sawBuyerCall; },
  };
}

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; agent: ResolvedAgent; reqTag: string } | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const agent = resolve(body);
  if (!agent) return null;

  const { definition, tools } = agent;
  const willInjectTools = tools.length > 0 && !isToolChoiceForced(body);
  const reqTag = `[AntAgent] ${req.method} ${req.path} (reqId=${req.requestId.slice(0, 8)})`;
  debugLog(`${reqTag}: resolved agent "${definition.name}" with ${tools.length} tool(s): ${tools.map(t => t.name).join(', ') || 'none'}${willInjectTools ? '' : ' (tools skipped)'}`);

  const systemPrompt = buildSystemPrompt(definition, willInjectTools);
  body = injectSystemPrompt(body, systemPrompt, detectRequestFormat(req.path));
  body = injectTools(body, tools, detectRequestFormat(req.path));

  return { body, agent, reqTag };
}

/**
 * Non-streaming agent loop. Runs tool iterations buffered, returns final response.
 */
export async function runAgentLoop(
  inner: Provider,
  req: SerializedHttpRequest,
  resolve: AgentResolver,
  options?: AgentLoopOptions,
): Promise<SerializedHttpResponse> {
  const prepared = prepareBody(req, resolve);
  if (!prepared) return inner.handleRequest(req);

  const { agent, reqTag } = prepared;
  let { body } = prepared;
  const format = detectRequestFormat(req.path);
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;

  // Force non-streaming for the buffered loop
  delete body.stream;

  for (let i = 0; i < maxIterations; i++) {
    debugLog(`${reqTag}: loop iteration ${i + 1}/${maxIterations}`);

    const augReq: SerializedHttpRequest = {
      ...req,
      body: encoder.encode(JSON.stringify(body)),
    };

    const response = await inner.handleRequest(augReq);

    let responseBody: Record<string, unknown>;
    try {
      responseBody = JSON.parse(decoder.decode(response.body)) as Record<string, unknown>;
    } catch {
      return response;
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      const cleaned = stripInternalToolCalls(responseBody, format);
      return { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
    }

    debugLog(`${reqTag}: executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
  }

  // Max iterations — one final call
  debugLog(`${reqTag}: max iterations (${maxIterations}) reached`);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(body)),
  };
  const response = await inner.handleRequest(finalReq);
  try {
    const responseBody = JSON.parse(decoder.decode(response.body)) as Record<string, unknown>;
    const cleaned = stripInternalToolCalls(responseBody, format);
    return { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
  } catch {
    return response;
  }
}

/**
 * Streaming agent loop. Every LLM call streams to the buyer in real time.
 * Tool calls are intercepted at the end of each stream, executed, and the
 * next iteration streams again — so the buyer sees tokens arriving live
 * throughout the entire conversation.
 */
export async function runAgentLoopStream(
  inner: Provider,
  req: SerializedHttpRequest,
  resolve: AgentResolver,
  callbacks: ProviderStreamCallbacks,
  options?: AgentLoopOptions,
): Promise<SerializedHttpResponse> {
  const prepared = prepareBody(req, resolve);
  if (!prepared) return inner.handleRequestStream!(req, callbacks);

  const { agent, reqTag } = prepared;
  let { body } = prepared;
  const format = detectRequestFormat(req.path);
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  let headersSent = false;
  let messageStartSent = false;

  for (let i = 0; i < maxIterations; i++) {
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    const isLastAllowedIteration = i === maxIterations - 1;
    const augReq: SerializedHttpRequest = {
      ...req,
      body: encoder.encode(JSON.stringify({ ...body, stream: true })),
    };

    // Stream the call, forwarding whole SSE events to the buyer.
    // For Anthropic format: suppress message_start on non-first iterations and
    // message_stop on non-final iterations to maintain one continuous SSE envelope.
    // For all formats: hide antseed_* tool call events. Once one appears, the rest
    // of the round is held back: if the loop continues it is dropped, and if the
    // round is final (the buyer's own tool calls came with it) it is sent.
    let streamResponse: SerializedHttpResponse;
    const toolFilter = createInternalToolCallFilter(format);
    const heldEvents: string[] = [];
    const eventBuffer = createSseEventBuffer();
    const forwardEvent = (event: string): void => {
      const visible = toolFilter.filter(event);
      if (visible === null) return;
      if (format === 'anthropic' && eventHasMessageStart(visible)) {
        // Suppress message_start if we already sent one (one continuous envelope)
        if (messageStartSent) return;
        messageStartSent = true;
      }
      if (format === 'openai-responses' && eventHasResponseCreated(visible)) {
        if (messageStartSent) return;
        messageStartSent = true;
      }
      if (toolFilter.sawInternalCall) {
        heldEvents.push(visible);
        return;
      }
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(visible), done: false });
    };
    // Send the held rest of a final round, then end the buyer's stream (the
    // provider's own end marker was held back with it).
    const releaseHeldEvents = (): void => {
      if (!toolFilter.sawInternalCall) return;
      for (const event of heldEvents) {
        const data = toolFilter.sawBuyerCall ? event : toolFilter.endTurn(event);
        callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(data), done: false });
      }
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    };
    try {
      streamResponse = await inner.handleRequestStream!(augReq, {
        onResponseStart: (res) => {
          if (!headersSent) {
            callbacks.onResponseStart(res);
            headersSent = true;
          }
        },
        onResponseChunk: (chunk) => {
          // Once an internal call appears, raw chunks (keep-alives and the
          // provider's done marker) are held back with the round's events.
          forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (c) => {
            if (!toolFilter.sawInternalCall) callbacks.onResponseChunk(c);
          });
        },
      });
    } catch (err) {
      // If streaming fails, try non-streaming fallback with tool call stripping
      debugLog(`${reqTag}: stream failed, falling back to non-streaming`);
      const augReqNonStream: SerializedHttpRequest = {
        ...req,
        body: encoder.encode(JSON.stringify({ ...body, stream: false })),
      };
      const response = await inner.handleRequest(augReqNonStream);
      let responseBody: Uint8Array = response.body;
      try {
        const parsed = JSON.parse(decoder.decode(response.body)) as Record<string, unknown>;
        const cleaned = stripInternalToolCalls(parsed, format);
        responseBody = encoder.encode(JSON.stringify(cleaned));
      } catch { /* non-JSON — use as-is */ }
      const cleanedResponse = { ...response, body: responseBody };
      if (!headersSent) {
        callbacks.onResponseStart(cleanedResponse);
        headersSent = true;
      }
      callbacks.onResponseChunk({ requestId: req.requestId, data: responseBody, done: true });
      return cleanedResponse;
    }

    // Parse the buffered SSE response to check for tool calls
    let responseBody: Record<string, unknown>;
    try {
      responseBody = parseSSEResponse(streamResponse.body, format);
    } catch {
      // Can't parse — treat as done
      releaseHeldEvents();
      return streamResponse;
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      // An internal call was hidden but the loop ends here (e.g. mixed
      // buyer+internal calls): send the rest of the round and close the stream.
      releaseHeldEvents();
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      return streamResponse;
    }

    // Internal tool calls found — execute them
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);

    // If this was the last allowed iteration, break to make a final streaming call
    if (isLastAllowedIteration) {
      debugLog(`${reqTag}: max iterations (${maxIterations}) reached, making final streaming call`);
      break;
    }
  }

  // Final streaming call after max iterations (or maxIterations=0)
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify({ ...body, stream: true })),
  };
  const finalEventBuffer = createSseEventBuffer();
  const forwardFinalEvent = (event: string): void => {
    if (format === 'anthropic' && messageStartSent && eventHasMessageStart(event)) return;
    // Responses API: suppress response.created if we already sent one
    if (format === 'openai-responses' && messageStartSent && eventHasResponseCreated(event)) return;
    callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(event), done: false });
  };
  return inner.handleRequestStream!(finalReq, {
    onResponseStart: (res) => {
      if (!headersSent) {
        callbacks.onResponseStart(res);
      }
    },
    onResponseChunk: (chunk) => {
      forwardChunkAsEvents(chunk, finalEventBuffer, forwardFinalEvent, (c) => { callbacks.onResponseChunk(c); });
    },
  });
}
