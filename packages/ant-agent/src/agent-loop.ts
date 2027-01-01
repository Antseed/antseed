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
  isAgentTool,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { parseSSEResponse } from './sse-parser.js';
import { answerAsEvents } from './sse-writer.js';
import { AnswerStream, failureEvent, LoopUsage } from './usage.js';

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
 * The body of the call that has to answer, because no tool of the agent runs after it: without the agent's tools.
 * A Messages request without any tool of the buyer's keeps them and forbids to call them instead: that API can refuse
 * the tool calls of earlier rounds if the request defines no tools.
 */
function withoutAgentTools(body: Record<string, unknown>, format: RequestFormat): Record<string, unknown> {
  const { tools, tool_choice: choice, parallel_tool_calls: parallel, ...rest } = body;
  const all = Array.isArray(tools) ? tools as unknown[] : [];
  const buyerTools = all.filter((tool) => !isAgentTool(tool));
  if (buyerTools.length === all.length && !isAgentTool(choice)) return body;
  if (buyerTools.length === 0) return format === 'anthropic' && all.length > 0 ? { ...body, tool_choice: { type: 'none' } } : rest;
  return {
    ...rest,
    tools: buyerTools,
    ...(choice !== undefined && !isAgentTool(choice) ? { tool_choice: choice } : {}),
    ...(parallel !== undefined ? { parallel_tool_calls: parallel } : {}),
  };
}

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. `request` is what the buyer sent. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; request: Record<string, unknown>; agent: ResolvedAgent; reqTag: string } | null {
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
  const request = body;
  body = injectSystemPrompt(body, systemPrompt, detectRequestFormat(req.path));
  body = injectTools(body, tools, detectRequestFormat(req.path));

  return { body, request, agent, reqTag };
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
  const usage = new LoopUsage(format, req.body, prepared.request);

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
      return usage.finish(response, augReq.body);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      return usage.finish(response, augReq.body);
    }

    debugLog(`${reqTag}: executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
    usage.add(response, augReq.body);
    if (!usage.hasRoomForRound()) break;
  }

  // Max iterations, or no output left for another round — one final call
  debugLog(`${reqTag}: making the final call after ${usage.calls} tool round(s)`);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(withoutAgentTools(body, format))),
  };
  return usage.finish(await inner.handleRequest(finalReq), finalReq.body);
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
  const usage = new LoopUsage(format, req.body, prepared.request, callbacks.signal);
  let streamHeaders: SerializedHttpResponse['headers'] | undefined;
  let messageStartSent = false;

  /** Whether an event opens the answer although one before it did: the buyer gets one continuous envelope. */
  const isRepeatedStart = (event: string): boolean => {
    const isStart = format === 'anthropic' ? eventHasMessageStart(event) : format === 'openai-responses' && eventHasResponseCreated(event);
    const isRepeated = isStart && messageStartSent;
    messageStartSent ||= isStart;
    return isRepeated;
  };
  const sendStart = (response: SerializedHttpResponse): void => {
    if (streamHeaders) return;
    streamHeaders = response.headers;
    callbacks.onResponseStart({ ...response, body: new Uint8Array(0) });
  };
  const sendChunk = (chunk: SerializedHttpResponseChunk): void => {
    if (chunk.data.length > 0) usage.sent.push(chunk.data);
    callbacks.onResponseChunk(chunk);
  };
  /** The answer with the bytes the buyer got, so that buyer and seller price the same ones. */
  const asSent = (response: SerializedHttpResponse): SerializedHttpResponse => ({
    ...response,
    body: Buffer.concat(usage.sent),
    ...(response.statusCode < 400 && streamHeaders ? { headers: streamHeaders } : {}),
  });
  /** Ends a stream the buyer already has with an error, because the provider only returned one. */
  const finishWithError = (response: SerializedHttpResponse): SerializedHttpResponse => {
    sendChunk({ requestId: req.requestId, data: encoder.encode(failureEvent(format, response.statusCode)), done: false });
    sendChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return { ...asSent(response), headers: streamHeaders ?? response.headers };
  };
  /** Ends a request that the buyer cancelled, without a charge for the tool rounds so far. 499 is no failure of the upstream. */
  const endCancelled = (): SerializedHttpResponse => {
    debugLog(`${reqTag}: cancelled by the buyer after ${usage.calls} tool round(s)`);
    const ended = { requestId: req.requestId, statusCode: 499, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":"request cancelled"}') };
    if (!streamHeaders) return ended;
    sendChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return asSent({ ...ended, statusCode: 200 });
  };
  /** An answer in JSON as the next events of the buyer's stream. Undefined if it is none. */
  const asEvents = ({ body: json }: SerializedHttpResponse): Uint8Array | undefined => {
    try {
      const events = answerAsEvents(JSON.parse(decoder.decode(json)), format, decoder.decode(Buffer.concat(usage.sent)), messageStartSent);
      return events === undefined ? undefined : encoder.encode(events);
    } catch {
      return undefined;
    }
  };
  /** Ends the request with an answer that the provider only returned. A stream that the buyer already has gets it as events. */
  const finishReturned = (response: SerializedHttpResponse, requestBody: Uint8Array): SerializedHttpResponse => {
    const isStarted = streamHeaders !== undefined || usage.sent.length > 0;
    if (isStarted && response.statusCode < 400 && /^[^\S\r\n]*data:[^\S\r\n]*\{/m.test(decoder.decode(response.body))) {
      const answer = new AnswerStream(usage, sendChunk, req.requestId);
      forwardChunkAsEvents({ requestId: req.requestId, data: response.body, done: true }, createSseEventBuffer(), (event) => {
        if (!isRepeatedStart(event)) answer.event(event);
      }, (chunk) => { answer.marker(chunk); });
      answer.finish(response, requestBody);
      return asSent(response);
    }
    const returned = usage.finish(response, requestBody);
    if (usage.isCancelled && returned.statusCode >= 400) return endCancelled();
    if (!isStarted) return returned;
    if (returned.statusCode >= 400) return finishWithError(returned);
    // A response that opened as JSON and has nothing in it yet stays JSON.
    const isJson = usage.sent.length === 0 && /json/i.test(streamHeaders?.['content-type'] ?? '');
    const data = isJson ? returned.body : asEvents(returned);
    if (!data) return finishWithError({ ...returned, statusCode: 502 });
    sendChunk({ requestId: req.requestId, data, done: false });
    sendChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return asSent(returned);
  };
  const finish = (response: SerializedHttpResponse, answer: AnswerStream, requestBody: Uint8Array): SerializedHttpResponse => {
    if (answer.isUsed) {
      answer.finish(response, requestBody);
      return asSent(response);
    }
    return finishReturned(response, requestBody);
  };
  /** Streams one model call. Bytes that come with its start are its first chunk, also in the response if that lacks them. */
  const streamCall = async (callReq: SerializedHttpRequest, onChunk: (chunk: SerializedHttpResponseChunk) => void): Promise<SerializedHttpResponse> => {
    const read: Uint8Array[] = [];
    let startBody: Uint8Array = new Uint8Array(0);
    const take = (chunk: SerializedHttpResponseChunk): void => {
      read.push(chunk.data);
      onChunk(chunk);
    };
    const response = await inner.handleRequestStream!(callReq, {
      // Without a signal a video plugin refuses the download: this loop reads a stream as text and would damage the file.
      signal: req.path.includes('/video/') ? undefined : callbacks.signal,
      onResponseStart: (start) => {
        sendStart(start);
        if (!start.body?.length) return;
        startBody = start.body;
        take({ requestId: req.requestId, data: start.body, done: false });
      },
      onResponseChunk: take,
    });
    const hasStart = Buffer.from(response.body.subarray(0, startBody.length)).equals(startBody);
    return hasStart ? response : { ...response, body: Buffer.concat(read) };
  };
  /**
   * Streams one model call, forwarding whole SSE events to the buyer.
   * For Anthropic format: suppress message_start on non-first iterations and
   * message_stop on non-final iterations to maintain one continuous SSE envelope.
   * For all formats: suppress antseed_* tool call events, and everything after them (`AnswerStream`).
   */
  const streamAnswer = async (callReq: SerializedHttpRequest): Promise<{ response: SerializedHttpResponse; answer: AnswerStream }> => {
    const eventBuffer = createSseEventBuffer();
    const answer = new AnswerStream(usage, sendChunk, req.requestId);
    const forwardEvent = (event: string): void => {
      if (!isRepeatedStart(event)) answer.event(event);
    };
    const response = await streamCall(callReq, (chunk) => {
      forwardChunkAsEvents(chunk, eventBuffer, forwardEvent, (c) => { answer.marker(c); });
    });
    return { response, answer };
  };

  for (let i = 0; i < maxIterations; i++) {
    if (usage.isCancelled) return endCancelled();
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    const isLastAllowedIteration = i === maxIterations - 1;
    const augReq: SerializedHttpRequest = {
      ...req,
      body: encoder.encode(JSON.stringify({ ...body, stream: true })),
    };

    let streamed: Awaited<ReturnType<typeof streamAnswer>>;
    try {
      streamed = await streamAnswer(augReq);
    } catch (err) {
      if (usage.isCancelled) return endCancelled();
      // If streaming fails, try non-streaming fallback with tool call stripping
      debugLog(`${reqTag}: stream failed, falling back to non-streaming`);
      const augReqNonStream: SerializedHttpRequest = {
        ...req,
        body: encoder.encode(JSON.stringify({ ...withoutAgentTools(body, format), stream: false })),
      };
      const retried = await inner.handleRequest(augReqNonStream);
      if (streamHeaders) return finishReturned(retried, augReqNonStream.body);
      const cleanedResponse = usage.finish(retried, augReqNonStream.body);
      sendStart(cleanedResponse);
      sendChunk({ requestId: req.requestId, data: cleanedResponse.body, done: true });
      return asSent(cleanedResponse);
    }

    const { response: streamResponse, answer } = streamed;

    // Parse the buffered SSE response to check for tool calls
    let responseBody: Record<string, unknown>;
    try {
      responseBody = parseSSEResponse(streamResponse.body, format);
    } catch {
      // Can't parse — treat as done
      return finish(streamResponse, answer, augReq.body);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      // If we suppressed chunks (detected internal tool call) but inspectResponse
      // resolved as done (e.g. mixed buyer+internal calls), close the buyer's stream.
      return finish(streamResponse, answer, augReq.body);
    }

    // Internal tool calls found — execute them
    if (usage.isCancelled) return endCancelled();
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
    usage.add(streamResponse, augReq.body);

    // If this was the last allowed iteration, or the buyer pays for no more rounds, break to make a final streaming call
    if (isLastAllowedIteration || !usage.hasRoomForRound()) {
      debugLog(`${reqTag}: making final streaming call after ${usage.calls} tool round(s)`);
      break;
    }
  }

  // Final streaming call after max iterations (or maxIterations=0)
  if (usage.isCancelled) return endCancelled();
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify({ ...withoutAgentTools(body, format), stream: true })),
  };
  try {
    const { response, answer } = await streamAnswer(finalReq);
    return finish(response, answer, finalReq.body);
  } catch (err) {
    if (usage.isCancelled) return endCancelled();
    throw err;
  }
}
