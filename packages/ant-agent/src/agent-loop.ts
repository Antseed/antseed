import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  SerializedHttpResponseChunk,
  ProviderStreamCallbacks,
} from '@antseed/node';
import { headerValue } from '@antseed/api-adapter';
import type { AntAgentDefinition } from './loader.js';
import {
  type AntAgentTool,
  type RequestFormat,
  detectRequestFormat,
  isToolChoiceForced,
  injectTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
  isInternal,
  TOOL_PREFIX,
  withoutToolCalls,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { isEventStream, parseSSEResponse, readEvent, separateEvents, SSE_EVENT_DELIMITER, unreadableIn, type Item } from './sse-parser.js';
import { AnswerEnd, hasInternalCall, isAnswer, isStart, LoopUsage, withoutAgentRequest } from './usage.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_MAX_ITERATIONS = 5;

export interface AgentLoopOptions {
  /** Maximum tool-call rounds before forcing a final request. Total LLM calls = maxIterations + 1, or fewer if they write more than the buyer pays for. Default: 5. */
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
  for (const event of events.flatMap(separateEvents)) forwardEvent(event);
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

/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer. It reads the payloads the loop
 * runs tools from. Data that can't be read is not taken apart: a tool's name in it hides it.
 */
function eventHasInternalToolCall(event: string, format: RequestFormat): boolean {
  const unreadable = unreadableIn(event);
  if (unreadable.includes(`"name":"${TOOL_PREFIX}`) || unreadable.includes(`"name": "${TOOL_PREFIX}`)) return true;
  return readEvent(event).payloads.some((payload: Item) => {
    if (format === 'openai-responses') return hasInternalCall(payload);
    if (format === 'anthropic') return isInternal(payload.content_block as { name?: unknown } | undefined);
    const choices = payload.choices as ({ delta?: { tool_calls?: ({ function?: { name?: unknown } } | null)[] } } | null)[] | undefined;
    const toolCalls = choices?.[0]?.delta?.tool_calls;
    return Array.isArray(toolCalls) && toolCalls.some(tc => isInternal(tc?.function));
  });
}

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; agent: ResolvedAgent; format: RequestFormat; reqTag: string; buyerInstructions: unknown } | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const agent = resolve(body);
  if (!agent) return null;

  const { definition, tools } = agent;
  const buyerInstructions = body.instructions;
  const willInjectTools = tools.length > 0 && !isToolChoiceForced(body);
  const reqTag = `[AntAgent] ${req.method} ${req.path} (reqId=${req.requestId.slice(0, 8)})`;
  debugLog(`${reqTag}: resolved agent "${definition.name}" with ${tools.length} tool(s): ${tools.map(t => t.name).join(', ') || 'none'}${willInjectTools ? '' : ' (tools skipped)'}`);

  const systemPrompt = buildSystemPrompt(definition, willInjectTools);
  const format = detectRequestFormat(req.path);
  body = injectSystemPrompt(body, systemPrompt, format);
  body = injectTools(body, tools, format);

  return { body, agent, format, reqTag, buyerInstructions };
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

  const { agent, format, reqTag } = prepared;
  let { body } = prepared;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const usage = new LoopUsage(format, req.body);

  // Force non-streaming for the buffered loop
  delete body.stream;

  for (let i = 0; i < maxIterations && usage.hasRoomForRound(); i++) {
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
      return usage.finish(response);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      return usage.finish(response);
    }
    usage.add(response, augReq.body);

    debugLog(`${reqTag}: executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
  }

  // Out of iterations or output budget — one final call
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final call`);
  if (!usage.hasRoomForRound()) body = withoutToolCalls(body, format);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(body)),
  };
  return usage.finish(await inner.handleRequest(finalReq));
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

  const { agent, format, reqTag, buyerInstructions } = prepared;
  let { body } = prepared;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const usage = new LoopUsage(format, req.body);
  const sent: Uint8Array[] = [];
  /** The headers of the event stream the buyer receives, once it started. */
  let streamHeaders: Record<string, string> | undefined;
  let messageStartSent = false;
  const onResponseStart = (res: SerializedHttpResponse, end: AnswerEnd): void => {
    if (headerValue(res.headers, 'content-type').toLowerCase().includes('json')) end.jsonStart = res;
    if (end.jsonStart || streamHeaders) return;
    streamHeaders = res.headers;
    const start = { ...res, body: new Uint8Array(0) };
    sent.push(start.body);
    callbacks.onResponseStart(start);
  };
  /** Stream the call that `send` makes, its whole SSE events through `forwardEvent` until `isSuppressing`. A start can carry the first of them, or all. */
  const streamCall = async (send: (callbacks: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>, end: AnswerEnd, forwardEvent: (event: string) => void, isSuppressing = (): boolean => false): Promise<SerializedHttpResponse> => {
    const eventBuffer = createSseEventBuffer();
    let isDone = false;
    const onResponseChunk = (chunk: SerializedHttpResponseChunk): void => {
      if (end.jsonStart) return;
      isDone ||= chunk.done;
      end.isUsed ||= chunk.done || chunk.data.length > 0;
      // Once suppression starts, drop everything of this call, including the provider's done chunk.
      if (isSuppressing()) return;
      forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (c) => {
        if (!isSuppressing()) end.marker(c);
      });
    };
    const response = await send({
      onResponseStart: (res) => {
        onResponseStart(res, end);
        if (res.body?.length > 0) onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
      },
      onResponseChunk,
    });
    // A buyer whose stream has begun also gets the events of a call that only returned them.
    if (streamHeaders && !end.isUsed && !end.jsonStart && response.statusCode < 400 && isEventStream(response.body)) onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
    // Without a done chunk, what follows the last blank line is still to be sent.
    if (!isDone) for (const event of eventBuffer.flush().flatMap(separateEvents)) forwardEvent(event);
    return response;
  };
  /** End the loop with a call's response. One without events, after the stream began, is delivered as events. One that `isHidden` in part still has to end its stream. */
  const finish = (response: SerializedHttpResponse, end: AnswerEnd, isHidden = false, isRetry = false): SerializedHttpResponse => {
    if (!streamHeaders || end.isUsed || (usage.calls === 0 && !isRetry)) {
      // The buyer checks the seller's signature against the headers its stream began with.
      const result = usage.finish(streamHeaders ? { ...response, headers: streamHeaders } : response, end, isHidden);
      if (end.jsonStart) {
        callbacks.onResponseStart({ ...end.jsonStart, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: result.body, done: true });
      }
      if (isHidden) callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return result;
    }
    return usage.finish({ ...end.deliver(response, !messageStartSent), headers: streamHeaders }, end, !isAnswer(response.body, format));
  };
  /** What of a call's event the buyer may see. */
  const visible = (event: string): string => (format === 'openai-responses' ? withoutAgentRequest(event, buyerInstructions) : event);

  for (let i = 0; i < maxIterations && usage.hasRoomForRound(); i++) {
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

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
    let end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
    const forwardEvent = (event: string): void => {
      if (suppressingChunks) return;
      if (eventHasInternalToolCall(event, format)) {
        suppressingChunks = true;
        return;
      }
      if (isStart(event)) {
        // Suppress message_start or response.created if we already sent one (one continuous envelope)
        if (messageStartSent) return;
        messageStartSent = true;
      }
      end.event(visible(event));
    };
    try {
      streamResponse = await streamCall((streaming) => inner.handleRequestStream!(augReq, streaming), end, forwardEvent, () => suppressingChunks);
    } catch (err) {
      // If streaming fails, retry without streaming. What the failed call still held back is dropped with it. A buyer
      // that already has a part of its answer gets a failure instead: a second answer can't follow the first.
      debugLog(`${reqTag}: stream failed, ${end.hasContent ? 'ending it' : 'falling back to non-streaming'}`);
      const augReqNonStream: SerializedHttpRequest = {
        ...req,
        body: encoder.encode(JSON.stringify({ ...body, stream: false })),
      };
      const failed = end.hasContent ? { requestId: req.requestId, statusCode: 502, headers: {}, body: new Uint8Array(0) } : undefined;
      end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
      suppressingChunks = false;
      const response = failed ?? await streamCall(() => inner.handleRequest(augReqNonStream), end, forwardEvent, () => suppressingChunks);
      if (!streamHeaders) end.jsonStart = response;
      return finish(response, end, suppressingChunks, true);
    }

    // Parse the buffered SSE response to check for tool calls
    let responseBody: Record<string, unknown>;
    try {
      responseBody = parseSSEResponse(streamResponse.body, format);
    } catch {
      // Can't parse — treat as done
      return finish(streamResponse, end);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      // Suppressed chunks and still done: an internal tool call next to one of the buyer's, for example.
      const response = finish(streamResponse, end, suppressingChunks);
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      return response;
    }
    end.goOn();
    usage.add(streamResponse, augReq.body);

    // Internal tool calls found — execute them
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
  }

  // Out of iterations (maxIterations can be 0) or output budget — one final streaming call
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final streaming call`);
  if (!usage.hasRoomForRound()) body = withoutToolCalls(body, format);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify({ ...body, stream: true })),
  };
  const end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
  const forwardFinalEvent = (event: string): void => {
    if (messageStartSent && isStart(event)) return;
    end.event(visible(event));
  };
  const response = await streamCall((streaming) => inner.handleRequestStream!(finalReq, streaming), end, forwardFinalEvent).catch((err: unknown) => {
    end.release();
    throw err;
  });
  return finish(response, end);
}
