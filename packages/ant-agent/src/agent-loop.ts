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
import {
  decodeSseEvent,
  parseSSEResponse,
  rewriteSseData,
  unwrapResponsesEnvelope,
  type DecodedSseEvent,
} from './sse-parser.js';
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

/** Rewrite a content block event's upstream index to its buyer-facing index. */
function remapAnthropicBlockIndex(
  event: DecodedSseEvent,
  indexes: Map<number, number>,
  allocateIndex: () => number,
): string {
  const { raw, type, payload } = event;
  if (type !== 'content_block_start' && type !== 'content_block_delta' && type !== 'content_block_stop') {
    return raw;
  }
  const index = payload?.index;
  if (typeof index !== 'number') return raw;

  let mapped = indexes.get(index);
  if (mapped === undefined && type === 'content_block_start') {
    mapped = allocateIndex();
    indexes.set(index, mapped);
  }
  if (mapped === undefined || mapped === index) return raw;

  return rewriteSseData(event, { ...payload, index: mapped });
}

/**
 * Join the Responses streams of all rounds into one. Each upstream response has its own
 * ID and counts its events and output items from zero, but the buyer reads one response:
 * it keeps the first ID, the numbers go on, and the final output lists every item sent.
 *
 * A stored response is the exception: it ends with its own ID. A follow-up continues from
 * that ID, and upstream keeps the answer only under the ID of the last round.
 */
function createResponsesJoiner(storeRequested: boolean) {
  let responseId: unknown;
  let lastSequence = -1;
  /** One more than the highest output index the buyer has seen. */
  let itemCount = 0;
  /** The items sent, each at its buyer-facing index. */
  const sentItems: unknown[] = [];

  /** Start a round. The returned function rewrites one of its events for the buyer. */
  return () => {
    const roundStart = itemCount;

    return (event: DecodedSseEvent): string => {
      const { raw, type, payload } = event;
      if (!payload) return raw;
      const changes: Record<string, unknown> = {};

      const { sequence_number: sequence, output_index: index } = payload;
      if (typeof sequence === 'number') {
        lastSequence = Math.max(sequence, lastSequence + 1);
        if (lastSequence !== sequence) changes.sequence_number = lastSequence;
      }
      if (typeof index === 'number') {
        const mapped = roundStart + index;
        itemCount = Math.max(itemCount, mapped + 1);
        if (mapped !== index) changes.output_index = mapped;
        // Also keep an item that has only started: the buyer already knows its index.
        if (payload.item) sentItems[mapped] = payload.item;
      }

      const isEnd = RESPONSES_END_TYPES.has(type);
      const response = unwrapResponsesEnvelope(payload);
      const responseChanges: Record<string, unknown> = {};
      if (typeof response.id === 'string') {
        responseId ??= response.id;
        const isStored = typeof response.store === 'boolean' ? response.store : storeRequested;
        if (response.id !== responseId && !(isEnd && isStored)) responseChanges.id = responseId;
      }
      if (isEnd && roundStart > 0 && Array.isArray(response.output)) {
        // Some providers leave the final output empty after sending the items one by one.
        const output = response.output.length > 0
          ? [...sentItems.slice(0, roundStart), ...response.output]
          : sentItems;
        // An index whose item never came leaves a hole.
        responseChanges.output = output.filter(item => item !== undefined);
      }
      if (Object.keys(responseChanges).length > 0) {
        if (response === payload) Object.assign(changes, responseChanges);
        else changes.response = { ...response, ...responseChanges };
      }

      return Object.keys(changes).length > 0 ? rewriteSseData(event, { ...payload, ...changes }) : raw;
    };
  };
}

/** The events that end a Responses stream with the whole response. */
const RESPONSES_END_TYPES = new Set(['response.completed', 'response.incomplete', 'response.failed']);

/** Upstream sends the name, so it may be missing or not a string. */
function isInternalToolName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX);
}

/** Whether a Responses output item calls an internal tool. */
function isInternalFunctionCall(value: unknown): boolean {
  const item = value as { type?: string; name?: unknown } | null | undefined;
  return item?.type === 'function_call' && isInternalToolName(item.name);
}

/** The events that open a response, each sent to the buyer once however many rounds run. */
const ENVELOPE_START_TYPES: Record<RequestFormat, string[]> = {
  anthropic: ['message_start'],
  'openai-responses': ['response.created', 'response.queued', 'response.in_progress'],
  openai: [],
};

type StreamToolCall = { function?: { name?: unknown } } | null | undefined;

/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer.
 */
function eventHasInternalToolCall({ type, payload }: DecodedSseEvent, format: RequestFormat): boolean {
  if (!payload) return false;
  if (format === 'openai') {
    const choices = payload.choices as { delta?: { tool_calls?: unknown } }[] | undefined;
    const toolCalls = choices?.[0]?.delta?.tool_calls;
    if (!Array.isArray(toolCalls)) return false;
    return toolCalls.some((call: StreamToolCall) => isInternalToolName(call?.function?.name));
  }
  if (format === 'anthropic') {
    const block = payload.content_block as { type?: string; name?: unknown } | undefined;
    return type === 'content_block_start' && block?.type === 'tool_use' && isInternalToolName(block.name);
  }
  // Responses API: a call is an output item, sent alone or in a whole response.
  // Tool definitions carry the same names, and a response may echo those too.
  const { output } = unwrapResponsesEnvelope(payload);
  return isInternalFunctionCall(payload.item) || (Array.isArray(output) && output.some(isInternalFunctionCall));
}

/**
 * Forward the streams of all rounds to the buyer as one response. The returned function
 * starts a round: a tool round stops at its first internal tool call and drops everything
 * after it, including the provider's done chunk.
 */
function createBuyerStreamForwarder(
  format: RequestFormat,
  requestId: string,
  storeRequested: boolean,
  onResponseChunk: ProviderStreamCallbacks['onResponseChunk'],
) {
  /** The opening events of earlier rounds. */
  const envelopeStartsSent = new Set<string>();

  // Upstream starts each round at zero. The buyer sees one message, so
  // reserve indexes only for blocks we actually forward.
  let nextBuyerBlockIndex = 0;
  const allocateIndex = () => nextBuyerBlockIndex++;
  const joinResponsesRound = createResponsesJoiner(storeRequested);

  /** Rewrites the events of one round so that all rounds read as one response. */
  const createRoundRewriter = (): ((event: DecodedSseEvent) => string) => {
    if (format === 'openai-responses') return joinResponsesRound();
    if (format === 'openai') return event => event.raw;
    const indexes = new Map<number, number>();
    return event => remapAnthropicBlockIndex(event, indexes, allocateIndex);
  };

  const emit = (event: string): void => {
    onResponseChunk({ requestId, data: encoder.encode(event), done: false });
  };

  return (mode: 'tool-round' | 'final') => {
    const eventBuffer = createSseEventBuffer();
    const rewriteEvent = createRoundRewriter();
    let suppressing = false;

    const forwardEvent = (event: string): void => {
      if (suppressing) return;
      // Nothing is hidden or rewritten in the final Chat Completions round.
      if (mode === 'final' && format === 'openai') {
        emit(event);
        return;
      }
      const decoded = decodeSseEvent(event);
      if (mode === 'tool-round' && eventHasInternalToolCall(decoded, format)) {
        suppressing = true;
        return;
      }
      // Clients ignore an event without data, so only a start with a payload counts.
      if (decoded.payload && ENVELOPE_START_TYPES[format].includes(decoded.type)) {
        if (envelopeStartsSent.has(decoded.type)) return;
        if (mode === 'tool-round') envelopeStartsSent.add(decoded.type);
      }
      emit(rewriteEvent(decoded));
    };

    return {
      isSuppressing: () => suppressing,
      onResponseChunk: (chunk: SerializedHttpResponseChunk): void => {
        if (suppressing) return;
        forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (raw) => {
          if (!suppressing) onResponseChunk(raw);
        });
      },
    };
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
  const startRound = createBuyerStreamForwarder(
    format, req.requestId, body.store === true, callbacks.onResponseChunk,
  );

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
    const { onResponseChunk, isSuppressing } = startRound('tool-round');
    try {
      streamResponse = await inner.handleRequestStream!(augReq, {
        onResponseStart: (res) => {
          if (!headersSent) {
            callbacks.onResponseStart(res);
            headersSent = true;
          }
        },
        onResponseChunk,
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
      return streamResponse;
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      if (isSuppressing()) {
        // We suppressed chunks (detected internal tool call) but inspectResponse
        // resolved as done (e.g. mixed buyer+internal calls). Close the buyer's stream.
        callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      }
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
  return inner.handleRequestStream!(finalReq, {
    onResponseStart: (res) => {
      if (!headersSent) {
        callbacks.onResponseStart(res);
      }
    },
    onResponseChunk: startRound('final').onResponseChunk,
  });
}
