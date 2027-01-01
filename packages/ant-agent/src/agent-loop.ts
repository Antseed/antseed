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
  isThinkingBlock,
  stripThinkingBlocks,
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

/** Parse the JSON payload of an SSE event. Returns null if it has none. */
function parseEventData(event: string): Record<string, unknown> | null {
  const data = event.split(/\r\n|\r|\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5))
    .join('\n');
  try {
    return JSON.parse(data) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

/**
 * Fit the Anthropic content blocks of every round into the one message the
 * buyer reads. Thinking produced after a hidden tool round is dropped (see
 * `stripThinkingBlocks`), and the other blocks are numbered by their position
 * in that message: a client reads a delta by its block's index, so a gap or a
 * repeated index would put the text in the wrong block or lose it.
 *
 * The returned filter gives the event to forward, or null to drop it.
 */
function createContentBlockFilter(): (event: string, afterHiddenTools: boolean) => string | null {
  let forwardedBlocks = 0;
  /** Upstream index of a block to its index for the buyer, or null if dropped. */
  const buyerIndexes = new Map<number, number | null>();

  return (event, afterHiddenTools) => {
    const data = parseEventData(event);
    if (typeof data?.type !== 'string' || !data.type.startsWith('content_block_') || typeof data.index !== 'number') {
      return event;
    }
    if (data.type === 'content_block_start') {
      const dropped = afterHiddenTools && isThinkingBlock(data.content_block as { type?: unknown } | undefined);
      buyerIndexes.set(data.index, dropped ? null : forwardedBlocks++);
    }
    const index = buyerIndexes.get(data.index);
    if (index === null) return null;
    if (index === undefined || index === data.index) return event;
    const lineEnding = /\r\n|\r|\n/.exec(event)?.[0] ?? '\n';
    return [`event: ${data.type}`, `data: ${JSON.stringify({ ...data, index })}`, '', ''].join(lineEnding);
  };
}

/** Apply `stripThinkingBlocks` to a plain JSON response. Any other body stays as it is. */
function withoutThinkingBlocks(response: SerializedHttpResponse, format: RequestFormat): SerializedHttpResponse {
  try {
    const body = JSON.parse(decoder.decode(response.body)) as Record<string, unknown>;
    const cleaned = stripThinkingBlocks(body, format);
    return cleaned === body ? response : { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
  } catch {
    return response;
  }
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
      const cleanedResponse = { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
      return i > 0 ? withoutThinkingBlocks(cleanedResponse, format) : cleanedResponse;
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
    const cleanedResponse = { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
    return maxIterations > 0 ? withoutThinkingBlocks(cleanedResponse, format) : cleanedResponse;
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
  const filterContentBlock = createContentBlockFilter();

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
    // For all formats: suppress antseed_* tool call events.
    let streamResponse: SerializedHttpResponse;
    let suppressingChunks = false;
    const eventBuffer = createSseEventBuffer();
    const forwardEvent = (event: string): void => {
      if (suppressingChunks) return;
      if (eventHasInternalToolCall(event, format)) {
        suppressingChunks = true;
        return;
      }
      if (format === 'anthropic' && eventHasMessageStart(event)) {
        // Suppress message_start if we already sent one (one continuous envelope)
        if (messageStartSent) return;
        messageStartSent = true;
      }
      if (format === 'openai-responses' && eventHasResponseCreated(event)) {
        if (messageStartSent) return;
        messageStartSent = true;
      }
      const buyerEvent = format === 'anthropic' ? filterContentBlock(event, i > 0) : event;
      if (buyerEvent === null) return;
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(buyerEvent), done: false });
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
          // Once suppression starts, drop everything of this iteration, including the provider's done chunk.
          if (suppressingChunks) return;
          forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (c) => {
            if (!suppressingChunks) callbacks.onResponseChunk(c);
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
        responseBody = encoder.encode(JSON.stringify(i > 0 ? stripThinkingBlocks(cleaned, format) : cleaned));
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
      return streamResponse;
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      if (suppressingChunks) {
        // We suppressed chunks (detected internal tool call) but inspectResponse
        // resolved as done (e.g. mixed buyer+internal calls). Close the buyer's stream.
        callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      }
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      return i > 0 ? withoutThinkingBlocks(streamResponse, format) : streamResponse;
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
    const buyerEvent = format === 'anthropic' ? filterContentBlock(event, maxIterations > 0) : event;
    if (buyerEvent === null) return;
    callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(buyerEvent), done: false });
  };
  const response = await inner.handleRequestStream!(finalReq, {
    onResponseStart: (res) => {
      if (!headersSent) {
        callbacks.onResponseStart(res);
      }
    },
    onResponseChunk: (chunk) => {
      forwardChunkAsEvents(chunk, finalEventBuffer, forwardFinalEvent, (c) => { callbacks.onResponseChunk(c); });
    },
  });
  return maxIterations > 0 ? withoutThinkingBlocks(response, format) : response;
}
