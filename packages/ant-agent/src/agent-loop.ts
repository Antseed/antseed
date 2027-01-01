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
  type InternalToolCall,
  type RequestFormat,
  type RunnableCall,
  detectRequestFormat,
  isToolChoiceForced,
  injectTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
  withoutAgentTools,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { beforeReadFailure, createSseEventBuffer, failureEvent, isEventStream, isReadFailure, parseSSEResponse, readEvent, type ReadText, type SseEventBuffer } from './sse-parser.js';
import { AgentCallFilter, filterStream } from './agent-calls.js';
import { AnswerEnd, answerWithoutAgentRequest, isFailedEvent, isStart, LoopUsage, reportsTokens, withoutAgentRequest } from './usage.js';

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

/** One model call of the loop. */
interface ModelCall {
  response: SerializedHttpResponse;
  requestBody: Uint8Array;
  end: AnswerEnd;
  /** Takes the calls of the agent's tools out of its stream. */
  calls: AgentCallFilter;
  /** What the buyer may see of its stream from the first of those calls on, not sent yet. The last call has none: it sends all as it comes. */
  rest?: ReadText[];
  isRetry: boolean;
}

/** Where the events of a call go. */
interface EventSink {
  event: (event: string) => void;
  /** The stream has ended. */
  flush: () => void;
  /** Whether the end of the stream is not for the buyer yet. */
  isHidden: () => boolean;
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
  eventBuffer: SseEventBuffer,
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

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; agent: ResolvedAgent; format: RequestFormat; reqTag: string; buyerInstructions: unknown; choices: number } | null {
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

  return { body, agent, format, reqTag, buyerInstructions, choices: format === 'openai' && Number(body.n) > 1 ? Number(body.n) : 1 };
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

  const { agent, format, reqTag, buyerInstructions, choices } = prepared;
  let { body } = prepared;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const usage = new LoopUsage(format, req.body, choices);
  const finish = (response: SerializedHttpResponse): SerializedHttpResponse => usage.finish(answerWithoutAgentRequest(response, format, buyerInstructions));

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
      return finish(response);
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      return finish(response);
    }
    usage.add(response, augReq.body);

    debugLog(`${reqTag}: executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format, action.runnable);
  }

  // Out of iterations (maxIterations can be 0) or output budget — one final call, which no tool round follows
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final call`);
  body = withoutAgentTools(body, format);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(body)),
  };
  return finish(await inner.handleRequest(finalReq));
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

  const { agent, format, reqTag, buyerInstructions, choices } = prepared;
  let { body } = prepared;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const usage = new LoopUsage(format, req.body, choices);
  const sent: Uint8Array[] = [];
  /** The headers of the event stream the buyer receives, once it started. */
  let streamHeaders: Record<string, string> | undefined;
  /** The status that stream began with. */
  let streamStatus = 200;
  let messageStartSent = false;
  const startResponse = (res: SerializedHttpResponse, end: AnswerEnd, isJson: boolean): void => {
    if (isJson) end.jsonStart = res;
    if (isJson || streamHeaders) return;
    streamHeaders = res.headers;
    streamStatus = res.statusCode;
    const start = { ...res, body: new Uint8Array(0) };
    sent.push(start.body);
    callbacks.onResponseStart(start);
  };
  /** Stream the call that `send` makes, its whole SSE events into `sink`. A start can carry the first of them, or all. */
  const streamCall = async (send: (callbacks: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>, end: AnswerEnd, sink: EventSink): Promise<SerializedHttpResponse> => {
    const eventBuffer = createSseEventBuffer();
    let isDone = false;
    /** The start of a call that names no content type, and its chunks until their text tells JSON from events. */
    let unlabeled: { start: SerializedHttpResponse; chunks: SerializedHttpResponseChunk[]; decoder: typeof decoder } | undefined;
    const label = (text: string): void => {
      const { start, chunks } = unlabeled!;
      unlabeled = undefined;
      startResponse(start, end, text.trimStart().startsWith('{'));
      chunks.forEach(onResponseChunk);
    };
    const onResponseChunk = (chunk: SerializedHttpResponseChunk): void => {
      if (unlabeled) {
        unlabeled.chunks.push(chunk);
        const text = unlabeled.decoder.decode(chunk.data, { stream: true });
        if (text.trim() !== '') label(text);
        return;
      }
      if (end.jsonStart) return;
      isDone ||= chunk.done;
      end.isUsed ||= chunk.done || chunk.data.length > 0;
      forwardChunkAsEvents(chunk, eventBuffer, sink.event, (c) => {
        if (c.done) sink.flush();
        if (!sink.isHidden()) end.marker(c);
      });
    };
    const response = await send({
      onResponseStart: (res) => {
        const contentType = headerValue(res.headers, 'content-type').toLowerCase();
        if (contentType) startResponse(res, end, contentType.includes('json'));
        else unlabeled = { start: res, chunks: [], decoder: new TextDecoder() };
        if (res.body?.length > 0) onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
      },
      onResponseChunk,
    });
    // Nothing was sent that tells what the call answers in: what it returned does.
    if (unlabeled) label(decoder.decode(response.body));
    // A buyer whose stream has begun also gets the events of a call that only returned them.
    if (streamHeaders && !end.isUsed && !end.jsonStart && response.statusCode < 400 && isEventStream(response.body)) onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
    // Without a done chunk, what follows the last blank line is still to be sent.
    if (!isDone) {
      eventBuffer.flush().forEach(sink.event);
      sink.flush();
    }
    return response;
  };
  /** What of a call's event the buyer may see. */
  const visible = (event: string): string => (format === 'openai-responses' ? withoutAgentRequest(event, buyerInstructions) : event);
  /** Send an event to the buyer, without a second message_start or response.created: the calls are one continuous envelope. */
  const send = ({ text, read }: ReadText, end: AnswerEnd): void => {
    if (isStart(read)) {
      if (messageStartSent) {
        end.keep(visible(text));
        return;
      }
      messageStartSent = true;
    }
    end.event(visible(text));
  };
  /** A stream that a provider only returned, as the buyer gets one that is sent. */
  const filtered = (response: SerializedHttpResponse): SerializedHttpResponse => {
    const { events, calls } = filterStream(response.body, format, choices);
    return calls.changesChat ? { ...response, body: encoder.encode(events.map(({ text }) => text).join('')) } : response;
  };
  /** End the loop with a call's response. One without events, after the stream began, is delivered as events. The buyer gets what its stream still hides, without the calls of the agent's tools. */
  const finish = ({ response: answered, end, calls, rest, isRetry }: ModelCall): SerializedHttpResponse => {
    const response = end.isUsed ? answered : answerWithoutAgentRequest(answered, format, buyerInstructions);
    if (rest && calls.hasAgentCall) {
      for (const event of rest) send(event, end);
      end.marker({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    }
    if (!streamHeaders || end.isUsed || (usage.calls === 0 && !isRetry)) {
      const shown = !end.isUsed && isEventStream(response.body) ? filtered(response) : response;
      end.hidesCalls = calls.hasAgentCall;
      // The buyer checks the seller's signature against the headers its stream began with.
      const result = usage.finish(streamHeaders ? { ...shown, headers: streamHeaders } : shown, end, response);
      if (end.jsonStart) {
        callbacks.onResponseStart({ ...end.jsonStart, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: result.body, done: true });
      }
      return result;
    }
    return usage.finish({ ...end.deliver(response, !messageStartSent), headers: streamHeaders }, end, response);
  };

  /** What a call answered, and the agent's tools it asks for. Undefined if the loop ends with it. A failure of the relay after a call that completed is no part of the `response`. */
  const readRound = ({ response: answered, end, calls }: Pick<ModelCall, 'response' | 'end' | 'calls'>): { response: SerializedHttpResponse; answer: Record<string, unknown>; internalCalls: InternalToolCall[]; runnable: RunnableCall[] } | undefined => {
    const before = beforeReadFailure(answered.body);
    const whole = before && { ...answered, body: before };
    const response = whole && usage.isComplete(whole) ? whole : answered;
    let answer: Record<string, unknown>;
    try {
      answer = parseSSEResponse(response.body, format, choices);
    } catch {
      // Can't parse — treat as done
      return undefined;
    }
    const action = inspectResponse(answer, format);
    // What the loop parsed is the first choice of chat, with one call for each index. The filter sees every call.
    if (action.type === 'done' || (end.isUsed ? calls : filterStream(response.body, format, choices).calls).callsBuyerTool) return undefined;
    return { response, answer, internalCalls: action.internalCalls, runnable: action.runnable };
  };

  /**
   * Make one model call and forward its whole SSE events to the buyer. Unless it `isLast`, what follows the first call
   * of the agent's tools waits for the outcome: the loop may go on.
   */
  const callModel = async (isLast: boolean): Promise<ModelCall> => {
    const requestOf = (stream: boolean): SerializedHttpRequest => ({ ...req, body: encoder.encode(JSON.stringify({ ...body, stream, ...(stream ? {} : { stream_options: undefined }) })) });
    /** The event of a stream that could not be read to its end, which the buyer gets only if the call is not made again. */
    let readFailure: string | undefined;
    const begin = (): Pick<ModelCall, 'end' | 'calls' | 'rest'> & { sink: EventSink } => {
      const end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
      const calls = new AgentCallFilter(format, choices);
      const rest: ReadText[] | undefined = isLast ? undefined : [];
      const forward = (event: ReadText): void => {
        if (rest && calls.hasAgentCall) rest.push(event);
        else send(event, end);
      };
      return { end, calls, rest, sink: { event: (text) => calls.push(text).forEach(forward), flush: () => calls.flush().forEach(forward), isHidden: () => rest !== undefined && calls.hasAgentCall } };
    };
    const streamed = requestOf(true);
    const { sink, ...call } = begin();
    let callStatus = 200;
    /** Whether the upstream itself reported a failure, which the buyer may not have yet. The call is not made again then. */
    let hasFailed = false;
    /** The events as the upstream sent them, and whether their end came. */
    const received: string[] = [];
    let hasEnded = false;
    const holding: EventSink = {
      event: (text) => {
        received.push(text);
        const held = readFailure;
        readFailure = undefined;
        if (held !== undefined) sink.event(held);
        const read = readEvent(text);
        const isLost = isReadFailure(read);
        // The upstream's own failure says why: a relay's error after it adds nothing.
        if (isLost && hasFailed) return;
        if (isLost && callStatus < 400 && !call.end.hasContent) readFailure = text;
        else {
          hasFailed ||= !isLost && isFailedEvent(read);
          sink.event(text);
        }
      },
      flush: () => {
        hasEnded = true;
        if (readFailure === undefined) sink.flush();
      },
      isHidden: () => readFailure !== undefined || sink.isHidden(),
    };
    try {
      const response = await streamCall((streaming) => inner.handleRequestStream!(streamed, {
        ...streaming,
        onResponseStart: (res) => {
          callStatus = res.statusCode;
          streaming.onResponseStart(res);
        },
      }), call.end, holding);
      // A relay reports that it could not read the stream, and does not throw. A tool round that completed goes on all the same.
      if (readFailure !== undefined) {
        const round = isLast ? undefined : readRound({ ...call, response });
        if (!round || !usage.isComplete(round.response)) throw new Error('The stream could not be read to its end');
      }
      return { ...call, response, requestBody: streamed.body, isRetry: false };
    } catch (err) {
      // A buyer that has a part of the answer pays what the upstream reported for it, like after an error of its relay.
      if (call.end.hasContent && !hasEnded && callStatus < 400 && received.some((text) => readEvent(text).payloads.some(reportsTokens))) {
        debugLog(`${reqTag}: stream failed after a part of its answer and its usage, ending it`);
        if (!hasFailed) holding.event(failureEvent(format));
        sink.flush();
        if (!sink.isHidden()) call.end.marker({ requestId: req.requestId, data: new Uint8Array(0), done: true });
        return { ...call, response: { requestId: req.requestId, statusCode: streamStatus, headers: {}, body: encoder.encode(received.join('')) }, requestBody: streamed.body, isRetry: true };
      }
      // If streaming fails, retry without streaming. What the failed call still held back is dropped with it. A buyer
      // that already has a part of its answer gets a failure instead: a second answer can't follow the first. So does one
      // whose upstream refused the call or reported a failure, or whose stream began as a refusal: an answer under that
      // status is not paid.
      const hasContent = call.end.hasContent || hasFailed;
      const refusal = [callStatus, streamStatus].find((status) => status >= 400);
      debugLog(`${reqTag}: stream failed, ${hasContent || refusal ? 'ending it' : 'falling back to non-streaming'}`);
      if (hasContent && isLast) {
        call.end.release();
        throw err;
      }
      const request = requestOf(false);
      const { sink: retrySink, ...retry } = begin();
      const response = hasContent || refusal
        ? { requestId: req.requestId, statusCode: refusal ?? 502, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":{"message":"The model call failed"}}') }
        : await streamCall(() => inner.handleRequest(request), retry.end, retrySink);
      // The node holds the start of an answer that says it is JSON. Another start that is not marked as a stream, as here,
      // is all that a buyer gets, so such an answer is only returned.
      if (!streamHeaders && headerValue(response.headers, 'content-type').toLowerCase().includes('json')) retry.end.jsonStart = response;
      return { ...retry, response, requestBody: request.body, isRetry: true };
    }
  };

  for (let i = 0; i < maxIterations && usage.hasRoomForRound(); i++) {
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    const call = await callModel(false);
    if (call.isRetry) return finish(call);

    const round = readRound(call);
    if (!round) {
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls to run)`);
      return finish(call);
    }
    call.end.goOn();
    usage.add(round.response, call.requestBody);

    // Internal tool calls found — execute them
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${round.internalCalls.length} tool(s): ${round.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(round.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, round.answer, results, format, round.runnable);
  }

  // Out of iterations (maxIterations can be 0) or output budget — one final streaming call, which no tool round follows
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final streaming call`);
  body = withoutAgentTools(body, format);
  return finish(await callModel(true));
}
