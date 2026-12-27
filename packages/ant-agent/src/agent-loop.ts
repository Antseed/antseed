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
import { parseSSEResponse, SSE_LINE_END } from './sse-parser.js';
import { answerEvents, isEventText, opensEventStream } from './responses-events.js';
import { answeredRequest, createEventRestorer, restoreJson, startsWholeBody, type AnsweredRequest } from './buyer-request.js';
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

/** A blank line ends an SSE event: two consecutive line endings in any mix. */
const SSE_EVENT_DELIMITER = new RegExp(`(?:${SSE_LINE_END.source})(?:${SSE_LINE_END.source})`, 'g');

/**
 * Re-frame raw network chunks into complete SSE events.
 *
 * Network chunk boundaries don't align with SSE event boundaries, so a chunk
 * can end in the middle of an event. Suppression and message-envelope checks
 * must only ever see (and forward) whole events: buffering partial events
 * across chunks prevents a truncated event from reaching the buyer and a
 * legitimate event tail from being glued to (or dropped with) the next chunk.
 *
 * With `wholeBody`, a body that starts as JSON or a page of markup is one event:
 * a blank line inside it ends nothing.
 */
function createSseEventBuffer(wholeBody = false): { push: (data: Uint8Array) => string[]; flush: () => string[] } {
  const streamDecoder = new TextDecoder();
  let buffer = '';
  let endsInCr = false;
  let scanned = 0; // where the next search for a delimiter starts
  let isWhole = wholeBody ? undefined : false; // undefined until the body's start tells

  function drain(final: boolean): string[] {
    isWhole ??= startsWholeBody(buffer);
    if (isWhole !== false && !final) return [];

    const events: string[] = [];
    while (!isWhole) {
      SSE_EVENT_DELIMITER.lastIndex = scanned;
      const match = SSE_EVENT_DELIMITER.exec(buffer);
      if (!match) break;
      const end = match.index + match[0].length;
      // A trailing CR may be the first half of a CRLF split across chunks;
      // wait for the next chunk so its LF stays with this event.
      if (!final && end === buffer.length && buffer.endsWith('\r')) break;
      events.push(buffer.slice(0, end));
      buffer = buffer.slice(end);
      scanned = 0;
    }
    // A delimiter is at most four characters, so three of them may have arrived.
    scanned = Math.max(0, buffer.length - 3);
    if (final && buffer.length > 0) {
      events.push(buffer);
      buffer = '';
    }
    return events;
  }

  return {
    push: (data: Uint8Array): string[] => {
      const text = streamDecoder.decode(data, { stream: true });
      buffer += text;
      // Text without a line end completes no event, unless it follows a CR that waited for its LF.
      const canEnd = endsInCr || /[\r\n]/.test(text);
      if (text !== '') endsInCr = text.endsWith('\r');
      return canEnd || isWhole === undefined ? drain(false) : [];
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

/** Check if an SSE event is a Responses API response.created event, by its name or by the type of its one payload. */
function eventHasResponseCreated(event: string): boolean {
  if (!event.includes('response.created')) return false;
  const lines = event.split(SSE_LINE_END);
  if (lines.some(line => /^event:\s*response\.created\s*$/.test(line))) return true;
  const data = lines.filter(line => line.startsWith('data:'));
  if (data.length !== 1) return false;
  try {
    return (JSON.parse(data[0]!.slice('data:'.length)) as { type?: unknown } | null)?.type === 'response.created';
  } catch {
    return false;
  }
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

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; buyerInstructions: unknown; agent: ResolvedAgent; reqTag: string } | null {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
  } catch {
    return null;
  }

  const agent = resolve(body);
  if (!agent) return null;

  const buyerInstructions = body.instructions;
  const { definition, tools } = agent;
  const willInjectTools = tools.length > 0 && !isToolChoiceForced(body);
  const reqTag = `[AntAgent] ${req.method} ${req.path} (reqId=${req.requestId.slice(0, 8)})`;
  debugLog(`${reqTag}: resolved agent "${definition.name}" with ${tools.length} tool(s): ${tools.map(t => t.name).join(', ') || 'none'}${willInjectTools ? '' : ' (tools skipped)'}`);

  const systemPrompt = buildSystemPrompt(definition, willInjectTools);
  body = injectSystemPrompt(body, systemPrompt, detectRequestFormat(req.path));
  body = injectTools(body, tools, detectRequestFormat(req.path));

  return { body, buyerInstructions, agent, reqTag };
}

type RequestHandlers = Pick<Provider, 'handleRequest' | 'handleRequestStream'>;

/**
 * Wrap the inner provider so every Responses answer it gives, whole or
 * streamed, echoes the buyer's own request fields. The loop only ever sees the
 * restored answer, so no way out of it needs its own handling. Other formats
 * echo no request fields and use the provider as it is.
 */
function withBuyerFields(inner: RequestHandlers, format: RequestFormat, buyerInstructions: unknown): RequestHandlers {
  if (format !== 'openai-responses') return inner;

  /** Restore a body that is one JSON object or list; null for any other body. */
  const restoreJsonBody = (response: SerializedHttpResponse, request: AnsweredRequest): SerializedHttpResponse | null => {
    const restored = restoreJson(decoder.decode(response.body), request);
    return restored === null ? null : { ...response, body: encoder.encode(restored) };
  };

  const restoreBody = (response: SerializedHttpResponse, request: AnsweredRequest): SerializedHttpResponse => {
    if (!response.body?.length) return response;
    const whole = restoreJsonBody(response, request);
    if (whole) return whole;
    const eventBuffer = createSseEventBuffer(true);
    const events = [...eventBuffer.push(response.body), ...eventBuffer.flush()];
    const restored = events.map(createEventRestorer(request)).filter(event => event !== null);
    return { ...response, body: encoder.encode(restored.join('')) };
  };

  const answered = (req: SerializedHttpRequest): AnsweredRequest => answeredRequest(buyerInstructions, () => decoder.decode(req.body));

  /** What the first round's start opened to the buyer. The loop passes on no later start. */
  let opened: 'events' | 'json' | undefined;

  return {
    handleRequest: async (req) => restoreBody(await inner.handleRequest(req), answered(req)),
    handleRequestStream: async (req, callbacks) => {
      const eventBuffer = createSseEventBuffer(true);
      const request = answered(req);
      const restoreEvent = createEventRestorer(request);
      const isFirst = opened === undefined;
      const joinsEvents = opened === 'events';
      let statusCode = 200;
      let isStreamed = false;
      let isDone = false;
      let hasAnswer = false; // An event of the answer went out, not only comments.
      /** A later round's answer that is not events. It joins the open stream when it is whole. */
      let whole = '';
      /** A later round's whole JSON body that came with its start, unless the chunks repeat it. */
      let startBody = '';

      const forward = (text: string, done = false): void => {
        callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(text), done });
      };
      const forwardEvent = (event: string): void => {
        const restored = restoreEvent(event);
        if (restored === null) return;
        if (joinsEvents && !hasAnswer && !isEventText(restored)) {
          whole += restored;
          return;
        }
        hasAnswer ||= /^(?:data|event):/m.test(restored);
        forward(restored);
      };
      const forwardWhole = (text: string): void => {
        if (joinsEvents) forward(isEventText(text) ? text : answerEvents(text, statusCode, req.requestId).join(''));
        else if (text !== '') forward(text);
      };
      const finish = (): void => {
        for (const event of eventBuffer.flush()) forwardEvent(event);
        if (!hasAnswer) forwardWhole(whole.trim() === '' ? startBody : whole);
      };

      const response = restoreBody(await inner.handleRequestStream!(req, {
        ...callbacks,
        onResponseStart: (res) => {
          isStreamed = true;
          statusCode = res.statusCode;
          if (isFirst) opened = opensEventStream(res.headers) ? 'events' : 'json';
          const restored = res.body?.length ? restoreJsonBody(res, request) : res;
          if (restored && isFirst) return callbacks.onResponseStart(restored);
          // The stream's first bytes go out as chunks, which the loop passes on in every round.
          callbacks.onResponseStart({ ...res, body: new Uint8Array(0) });
          if (restored) startBody = decoder.decode(restored.body);
          else for (const event of eventBuffer.push(res.body)) forwardEvent(event);
        },
        onResponseChunk: (chunk) => {
          isStreamed = true;
          isDone ||= chunk.done;
          if (startBody && decoder.decode(chunk.data).trim() !== '') startBody = '';
          for (const event of eventBuffer.push(chunk.data)) forwardEvent(event);
          if (chunk.done) finish();
          // An empty chunk keeps the stream alive or ends it.
          if (chunk.done || chunk.data.length === 0) callbacks.onResponseChunk({ ...chunk, data: new Uint8Array(0) });
        },
      }), request);
      if (isStreamed && !isDone) {
        // The provider ended its stream without a last chunk.
        finish();
        forward('', true);
      } else if (!isStreamed && !isFirst) {
        // The buyer already gets a stream, so an answer that did not come as one has to join it.
        statusCode = response.statusCode;
        forwardWhole(decoder.decode(response.body));
        forward('', true);
      }
      return response;
    },
  };
}

/**
 * Non-streaming agent loop. Runs tool iterations buffered, returns final response.
 */
export async function runAgentLoop(
  inner: RequestHandlers,
  req: SerializedHttpRequest,
  resolve: AgentResolver,
  options?: AgentLoopOptions,
): Promise<SerializedHttpResponse> {
  const prepared = prepareBody(req, resolve);
  if (!prepared) return inner.handleRequest(req);

  const { agent, reqTag } = prepared;
  let { body } = prepared;
  const format = detectRequestFormat(req.path);
  inner = withBuyerFields(inner, format, prepared.buyerInstructions);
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
  inner: RequestHandlers,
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
  inner = withBuyerFields(inner, format, prepared.buyerInstructions);
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  let headersSent = false;
  let messageStartSent = false;
  let joinsEvents = false; // The buyer reads a Responses event stream, which a whole answer has to join.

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
      callbacks.onResponseChunk({ requestId: req.requestId, data: encoder.encode(event), done: false });
    };
    try {
      streamResponse = await inner.handleRequestStream!(augReq, {
        onResponseStart: (res) => {
          if (!headersSent) {
            callbacks.onResponseStart(res);
            headersSent = true;
            joinsEvents = format === 'openai-responses' && opensEventStream(res.headers);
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
        responseBody = encoder.encode(JSON.stringify(cleaned));
      } catch { /* non-JSON — use as-is */ }
      const cleanedResponse = { ...response, body: responseBody };
      if (!headersSent) {
        callbacks.onResponseStart(cleanedResponse);
        headersSent = true;
      }
      const answer = decoder.decode(responseBody);
      const data = joinsEvents && !isEventText(answer)
        ? encoder.encode(answerEvents(answer, response.statusCode, req.requestId)
          .filter(event => !(messageStartSent && eventHasResponseCreated(event))).join(''))
        : responseBody;
      callbacks.onResponseChunk({ requestId: req.requestId, data, done: true });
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
