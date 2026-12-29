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
import { parseSSEResponse, SSE_EVENT_DELIMITER } from './sse-parser.js';
import { TOOL_PREFIX } from './tools.js';
import { AnswerEnd, hasInternalCall, isAnswer, isStart, LoopUsage, separateEvents, withoutAgentRequest } from './usage.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A buyer pays for the output of this many rounds and the answer: `AGENT_OUTPUT_MULTIPLIER` in `packages/buyer-core/src/estimated-usage.ts`. */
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
 * Used during streaming to decide whether to forward events to the buyer.
 */
function eventHasInternalToolCall(event: string, format: RequestFormat): boolean {
  if (format === 'openai-responses') return hasInternalCall(event);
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
    // Anthropic: look for antseed_ name in content blocks
    if (event.includes(`"name":"${TOOL_PREFIX}`) || event.includes(`"name": "${TOOL_PREFIX}`)) return true;
  }
  return false;
}

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; agent: ResolvedAgent; reqTag: string; buyerInstructions: unknown } | null {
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
  body = injectSystemPrompt(body, systemPrompt, detectRequestFormat(req.path));
  body = injectTools(body, tools, detectRequestFormat(req.path));

  return { body, agent, reqTag, buyerInstructions };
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
  const usage = new LoopUsage(format);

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
      return usage.finish(augReq.body, response, undefined, stripInternalToolCalls(responseBody, format));
    }
    usage.add(augReq.body, response);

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
    return usage.finish(finalReq.body, response, undefined, stripInternalToolCalls(responseBody, format));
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

  const { agent, reqTag, buyerInstructions } = prepared;
  let { body } = prepared;
  const format = detectRequestFormat(req.path);
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const usage = new LoopUsage(format);
  const sent: Uint8Array[] = [];
  /** The headers of the event stream the buyer receives, once it started. */
  let streamHeaders: Record<string, string> | undefined;
  let messageStartSent = false;
  const onResponseStart = (res: SerializedHttpResponse, end: AnswerEnd): void => {
    if (Object.entries(res.headers).some(([name, value]) => name.toLowerCase() === 'content-type' && value.toLowerCase().includes('json'))) end.jsonStart = res;
    if (end.jsonStart || streamHeaders) return;
    streamHeaders = res.headers;
    sent.push(res.body);
    callbacks.onResponseStart(res);
  };
  /** End the loop with a call's response. One without events, after a round that was streamed, is delivered as events. */
  const finish = (requestBody: Uint8Array, response: SerializedHttpResponse, end: AnswerEnd, isHidden = false): SerializedHttpResponse => {
    if (!streamHeaders || end.isUsed || usage.calls === 0) {
      const result = usage.finish(requestBody, response, end, undefined, isHidden);
      if (end.jsonStart) {
        callbacks.onResponseStart({ ...end.jsonStart, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: result.body, done: true });
      }
      return result;
    }
    return usage.finish(requestBody, { ...response, headers: streamHeaders, body: end.deliver(response) }, end, undefined, !isAnswer(response.body, format));
  };
  /** What of a call's event the buyer may see. */
  const visible = (event: string): string => (format === 'openai-responses' ? withoutAgentRequest(event, buyerInstructions) : event);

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
    const end = new AnswerEnd(req.requestId, callbacks, format, usage.calls > 0, sent);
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
      streamResponse = await inner.handleRequestStream!(augReq, {
        onResponseStart: (res) => onResponseStart(res, end),
        onResponseChunk: (chunk) => {
          if (end.jsonStart) return;
          end.isUsed ||= chunk.done || chunk.data.length > 0;
          // Once suppression starts, drop everything of this iteration, including the provider's done chunk.
          if (suppressingChunks) return;
          forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (c) => {
            if (!suppressingChunks) end.marker(c);
          });
        },
      });
    } catch (err) {
      // If streaming fails, try non-streaming fallback with tool call stripping
      debugLog(`${reqTag}: stream failed, falling back to non-streaming`);
      end.release();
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
      if (!streamHeaders) callbacks.onResponseStart(cleanedResponse);
      callbacks.onResponseChunk({ requestId: req.requestId, data: responseBody, done: true });
      return cleanedResponse;
    }

    // Parse the buffered SSE response to check for tool calls
    let responseBody: Record<string, unknown>;
    try {
      responseBody = parseSSEResponse(streamResponse.body, format);
    } catch {
      // Can't parse — treat as done
      return finish(augReq.body, streamResponse, end);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      const response = finish(augReq.body, streamResponse, end, suppressingChunks);
      if (suppressingChunks) {
        // We suppressed chunks (detected internal tool call) but inspectResponse
        // resolved as done (e.g. mixed buyer+internal calls). Close the buyer's stream.
        callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      }
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      return response;
    }
    end.release();
    usage.add(augReq.body, streamResponse);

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
  const end = new AnswerEnd(req.requestId, callbacks, format, usage.calls > 0, sent);
  const forwardFinalEvent = (event: string): void => {
    if (messageStartSent && isStart(event)) return;
    end.event(visible(event));
  };
  const response = await inner.handleRequestStream!(finalReq, {
    onResponseStart: (res) => onResponseStart(res, end),
    onResponseChunk: (chunk) => {
      if (end.jsonStart) return;
      end.isUsed ||= chunk.done || chunk.data.length > 0;
      forwardChunkAsEvents(chunk, finalEventBuffer, forwardFinalEvent, (c) => { end.marker(c); });
    },
  }).catch((err: unknown) => {
    end.release();
    throw err;
  });
  return finish(finalReq.body, response, end);
}
