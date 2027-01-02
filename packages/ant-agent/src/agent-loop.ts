import { headerValue, RESERVE_BUDGET_HEADER } from '@antseed/node';
import type {
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  SerializedHttpResponseChunk,
  ProviderStreamCallbacks,
} from '@antseed/node';
import type { AntAgentDefinition } from './loader.js';
import type { AntAgentTool, ChatOutputLimitField, InternalToolCall, RequestFormat } from './tools.js';
import {
  detectRequestFormat,
  isToolChoiceForced,
  injectTools,
  disableAgentTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { parseSSEResponse } from './sse-parser.js';
import { answerAsEvents } from './sse-writer.js';
import { AnswerStream, failureEvent, LoopUsage, type Reserve } from './usage.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const DEFAULT_MAX_ITERATIONS = 5;

export interface AgentLoopOptions {
  /** Maximum tool-call rounds before forcing a final request. Total LLM calls = maxIterations + 1. Default: 5. */
  maxIterations?: number;
  /** Additional tools available to the agent loop. Auto-prefixed with `antseed_`. */
  tools?: AntAgentTool[];
  /** Where a chat request without an output limit gets the one that the buyer's reserve pays for. Default: `max_completion_tokens`, or the other field for a model whose upstream refuses that. */
  chatOutputLimitField?: ChatOutputLimitField;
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

/** `req` without the seller's note of what the buyer still has locked, which is for the agent only, and that amount at the price of the service. */
function takeReserve(inner: Provider, req: SerializedHttpRequest): { req: SerializedHttpRequest; reserve?: Reserve } {
  const usdc = headerValue(req.headers, RESERVE_BUDGET_HEADER);
  if (!usdc) return { req };
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.toLowerCase() !== RESERVE_BUDGET_HEADER));
  const service = headerValue(req.headers, 'x-antseed-service');
  const pricing = (service && inner.pricing.services?.[service]) || inner.pricing.defaults;
  return { req: { ...req, headers }, reserve: { usdc: BigInt(usdc), pricing } };
}

/** Runs the agent's tools for a round and returns the request after it. Results that the buyer has not locked enough to read are left out. */
async function runTools(
  body: Record<string, unknown>,
  responseBody: Record<string, unknown>,
  calls: InternalToolCall[],
  { agent, usage, reqTag }: { agent: ResolvedAgent; usage: LoopUsage; reqTag: string },
): Promise<Record<string, unknown>> {
  debugLog(`${reqTag}: executing ${calls.length} tool(s): ${calls.map(c => c.name).join(', ')}`);
  const results = await executeTools(calls, agent.tools);
  debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
  const next = appendToolLoop(body, responseBody, results, usage.format);
  if (usage.isCovered(next, 1)) return next;
  debugLog(`${reqTag}: the buyer's reserve does not cover the tool results`);
  return appendToolLoop(body, responseBody, results.map(({ id }) => ({ id, content: 'The result is too large for the budget of this request. Answer without it.', isError: true })), usage.format);
}

/** `request` with the agent's prompt, and with its tools and what the prompt says about them if `hasTools`. */
function addAgent(request: Record<string, unknown>, { definition, tools }: ResolvedAgent, format: RequestFormat, hasTools: boolean): Record<string, unknown> {
  const body = injectSystemPrompt(request, buildSystemPrompt(definition, hasTools), format);
  return hasTools ? injectTools(body, tools, format) : body;
}

type ModelCalls = Pick<Provider, 'handleRequest' | 'handleRequestStream'>;

/** Per provider: the models whose upstream refused the default field for an output limit, and the one it takes. */
const acceptedLimitFields = new WeakMap<Provider, Map<string, ChatOutputLimitField>>();
const MAX_REMEMBERED_MODELS = 256;

/** Whether an upstream says that it does not take a request as it is. */
const isRefusal = (statusCode: number): boolean => statusCode === 400 || statusCode === 422;

/**
 * The model calls of a chat or a Responses request that the buyer set no output limit for. OpenAI's reasoning models
 * refuse `max_tokens`, some other upstreams `max_completion_tokens`, and some any limit above what the model can write.
 * A chat call that is refused with an error that names the field the agent added is made once more with the other one,
 * which is remembered for the model if that works, unless the seller `isFieldFixed`. Any call that is still refused is
 * made once without a limit, because not every error about the limit names the field: the buyer still pays no more than
 * it has locked. Nothing of a refused call is passed on, also in a later tool round, and a call the buyer has a part of is not repeated.
 */
function withLimitFallback(inner: Provider, model: string, usage: LoopUsage, isFieldFixed: boolean): ModelCalls {
  const canSwitch = usage.format === 'openai' && !isFieldFixed;
  const remembered = acceptedLimitFields.get(inner) ?? new Map<string, ChatOutputLimitField>();
  acceptedLimitFields.set(inner, remembered);
  if (canSwitch) usage.chatLimitField = remembered.get(model) ?? usage.chatLimitField;

  /** What one call gave, whether the buyer already has a part of it, and what passes on the rest. */
  type Attempt = { response: SerializedHttpResponse; isPassed: boolean; passOn: () => void };
  const callWithField = async (req: SerializedHttpRequest, attempt: (req: SerializedHttpRequest) => Promise<Attempt>): Promise<SerializedHttpResponse> => {
    const first = await attempt(req);
    const field = usage.format === 'openai' ? usage.chatLimitField : 'max_output_tokens';
    const { [field]: limit, ...rest } = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
    const mayRepeat = ({ response, isPassed }: Attempt): boolean => typeof limit === 'number' && isRefusal(response.statusCode) && !usage.isCancelled && !isPassed;
    const repeat = (body: Record<string, unknown>): Promise<Attempt> => attempt({ ...req, body: encoder.encode(JSON.stringify(body)) });
    let answer = first;
    if (canSwitch && mayRepeat(first) && decoder.decode(first.response.body).includes(field)) {
      const other = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
      debugLog(`[AntAgent] the upstream refused ${field} for ${model}, trying ${other}`);
      answer = await repeat({ ...rest, [other]: limit });
      if (answer.response.statusCode < 400) {
        if (remembered.size >= MAX_REMEMBERED_MODELS) remembered.delete(remembered.keys().next().value!);
        remembered.set(model, other);
        usage.chatLimitField = other;
      }
    }
    if (mayRepeat(answer)) {
      debugLog(`[AntAgent] the upstream refused a call with an output limit of ${limit} for ${model}, trying none`);
      answer = await repeat(rest);
      usage.isLimitRefused = answer.response.statusCode < 400;
    }
    // If nothing helps, the first answer is about the request as it was meant.
    if (isRefusal(answer.response.statusCode)) answer = first;
    if (!usage.isCancelled) answer.passOn();
    return answer.response;
  };

  return {
    handleRequest: (req) => callWithField(req, async (one) => ({ response: await inner.handleRequest(one), isPassed: false, passOn: () => {} })),
    handleRequestStream: (req, callbacks) => callWithField(req, async (one) => {
      let isHeld = false;
      let isPassed = false;
      const held: (() => void)[] = [];
      const pass = (send: () => void): void => {
        isPassed ||= !isHeld;
        if (isHeld) held.push(send);
        else send();
      };
      const response = await inner.handleRequestStream!(one, {
        ...callbacks,
        onResponseStart: (start) => {
          isHeld = isRefusal(start.statusCode);
          pass(() => { callbacks.onResponseStart(start); });
        },
        onResponseChunk: (chunk) => { pass(() => { void callbacks.onResponseChunk(chunk); }); },
      });
      return { response, isPassed, passOn: () => { for (const send of held) send(); } };
    }),
  };
}

/** A request that an agent answers: `body` is the first one to send with `upstream`, in at most `maxIterations` tool rounds and the answer. */
interface AgentRequest { upstream: ModelCalls; body: Record<string, unknown>; agent: ResolvedAgent; format: RequestFormat; usage: LoopUsage; maxIterations: number; reqTag: string }

/** Parses the request, finds its agent, adds the prompt and the tools, and sets how many tool rounds it may have. Without an agent only `req` is given, the request to pass on. */
function prepare(
  inner: Provider,
  request: SerializedHttpRequest,
  resolve: AgentResolver,
  options?: AgentLoopOptions,
  signal?: AbortSignal,
): { req: SerializedHttpRequest; loop?: AgentRequest } {
  const { req, reserve } = takeReserve(inner, request);
  let sent: Record<string, unknown>;
  try {
    sent = JSON.parse(decoder.decode(req.body)) as Record<string, unknown>;
  } catch {
    return { req };
  }

  const agent = resolve(sent);
  if (!agent) return { req };

  const { definition, tools } = agent;
  const hasTools = tools.length > 0 && !isToolChoiceForced(sent);
  const reqTag = `[AntAgent] ${req.method} ${req.path} (reqId=${req.requestId.slice(0, 8)})`;
  debugLog(`${reqTag}: resolved agent "${definition.name}" with ${tools.length} tool(s): ${tools.map(t => t.name).join(', ') || 'none'}${hasTools ? '' : ' (tools skipped)'}`);

  const format = detectRequestFormat(req.path);
  const usage = new LoopUsage(format, req.body, sent, hasTools ? reserve : undefined, signal, options?.chatOutputLimitField);
  const limitFields = { anthropic: [], openai: ['max_tokens', 'max_completion_tokens'], 'openai-responses': ['max_output_tokens'] }[format];
  const isLimitOurs = hasTools && reserve !== undefined && limitFields.length > 0 && limitFields.every((field) => typeof sent[field] !== 'number');
  const upstream = isLimitOurs ? withLimitFallback(inner, String(sent.model), usage, options?.chatOutputLimitField !== undefined) : inner;
  const body = addAgent(sent, agent, format, hasTools);
  // No tool round if the buyer has not locked enough for one and an answer.
  const maxIterations = hasTools && !usage.hasRoomForRound(body) ? 0 : options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  // The prompt must not tell the model to use tools that it is not offered.
  return { req, loop: { upstream, body: maxIterations === 0 ? addAgent(sent, agent, format, false) : body, agent, format, usage, maxIterations, reqTag } };
}

/**
 * Non-streaming agent loop. Runs tool iterations buffered, returns final response.
 */
export async function runAgentLoop(
  inner: Provider,
  request: SerializedHttpRequest,
  resolve: AgentResolver,
  options?: AgentLoopOptions,
): Promise<SerializedHttpResponse> {
  const { req, loop } = prepare(inner, request, resolve, options);
  if (!loop) return inner.handleRequest(req);

  const { upstream, agent, format, usage, maxIterations, reqTag } = loop;
  let { body } = loop;

  // Force non-streaming for the buffered loop
  delete body.stream;

  for (let i = 0; i < maxIterations; i++) {
    debugLog(`${reqTag}: loop iteration ${i + 1}/${maxIterations}`);

    const round = usage.limited(body, true);
    if (!round) break;
    const augReq: SerializedHttpRequest = {
      ...req,
      body: encoder.encode(JSON.stringify(round)),
    };

    const response = await upstream.handleRequest(augReq);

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

    usage.add(response, augReq.body);
    body = await runTools(body, responseBody, action.internalCalls, { agent, usage, reqTag });
    if (!usage.hasRoomForRound(body)) break;
  }

  // Max iterations, or the buyer pays for no more rounds — one final call
  debugLog(`${reqTag}: making the final call after ${usage.calls} tool round(s)`);
  const last = usage.limited(disableAgentTools(body, format), false);
  if (!last) return usage.failed(req.requestId);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(last)),
  };
  return usage.finish(await upstream.handleRequest(finalReq), finalReq.body);
}

/**
 * Streaming agent loop. Every LLM call streams to the buyer in real time.
 * Tool calls are intercepted at the end of each stream, executed, and the
 * next iteration streams again — so the buyer sees tokens arriving live
 * throughout the entire conversation.
 */
export async function runAgentLoopStream(
  inner: Provider,
  request: SerializedHttpRequest,
  resolve: AgentResolver,
  callbacks: ProviderStreamCallbacks,
  options?: AgentLoopOptions,
): Promise<SerializedHttpResponse> {
  const { req, loop } = prepare(inner, request, resolve, options, callbacks.signal);
  if (!loop) return inner.handleRequestStream!(req, callbacks);

  const { upstream, agent, format, usage, maxIterations, reqTag } = loop;
  let { body } = loop;
  let streamHeaders: SerializedHttpResponse['headers'] | undefined;
  let messageStartSent = false;
  let openedAsJson = false;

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
  /** Ends a request that the buyer cancelled before its answer ran. 499 costs nothing, whatever was sent of the tool rounds, and is no failure of the upstream. */
  const endCancelled = (): SerializedHttpResponse => {
    debugLog(`${reqTag}: cancelled by the buyer after ${usage.calls} tool round(s)`);
    const ended = { requestId: req.requestId, statusCode: 499 };
    if (!streamHeaders) return { ...ended, headers: { 'content-type': 'application/json' }, body: encoder.encode('{"error":"request cancelled"}') };
    sendChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    return { ...ended, headers: streamHeaders, body: Buffer.concat(usage.sent) };
  };
  /** The answer of one model call to the buyer, and what takes its chunks and puts them there as whole events. */
  const openAnswer = (): { answer: AnswerStream; take: (chunk: SerializedHttpResponseChunk) => void } => {
    const eventBuffer = createSseEventBuffer();
    const answer = new AnswerStream(usage, sendChunk, req.requestId);
    const take = (chunk: SerializedHttpResponseChunk): void => {
      forwardChunkAsEvents(chunk, eventBuffer, (event) => {
        if (!isRepeatedStart(event)) answer.event(event);
      }, (marker) => { answer.marker(marker); });
    };
    return { answer, take };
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
  /** Ends the request with an answer that the provider only returned. A stream that the buyer already has gets it as events. A buyer who cancelled got nothing of it and pays nothing. */
  const finishReturned = (response: SerializedHttpResponse, requestBody: Uint8Array): SerializedHttpResponse => {
    if (usage.isCancelled) return endCancelled();
    const isStarted = streamHeaders !== undefined || usage.sent.length > 0;
    if (isStarted && response.statusCode < 400 && /^[^\S\r\n]*data:[^\S\r\n]*\{/m.test(decoder.decode(response.body))) {
      const { answer, take } = openAnswer();
      take({ requestId: req.requestId, data: response.body, done: true });
      answer.finish(response, requestBody);
      return asSent(response);
    }
    const returned = usage.finish(response, requestBody);
    if (!isStarted) {
      if (!openedAsJson) return returned;
      sendStart(returned);
      sendChunk({ requestId: req.requestId, data: returned.body, done: true });
      return returned;
    }
    if (returned.statusCode >= 400) return finishWithError(returned);
    const data = asEvents(returned);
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
  /**
   * Streams one model call. Bytes that come with its start are its first chunk, also in the response if that lacks them.
   * A response that opens as JSON is held: the provider can pass the same body with the start, as a chunk and as the
   * returned response, and the returned one counts, as for the seller. `finishReturned` sends it, once.
   */
  const streamCall = async (callReq: SerializedHttpRequest, onChunk: (chunk: SerializedHttpResponseChunk) => void): Promise<SerializedHttpResponse> => {
    const read: Uint8Array[] = [];
    let startBody: Uint8Array = new Uint8Array(0);
    let isJson = false;
    const take = (chunk: SerializedHttpResponseChunk): void => {
      if (isJson) return;
      read.push(chunk.data);
      onChunk(chunk);
    };
    const response = await upstream.handleRequestStream!(callReq, {
      // Without a signal a video plugin refuses the download: this loop reads a stream as text and would damage the file.
      signal: req.path.includes('/video/') ? undefined : callbacks.signal,
      onResponseStart: (start) => {
        isJson = /json/i.test(headerValue(start.headers, 'content-type') ?? '');
        openedAsJson ||= isJson;
        if (isJson) return;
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
    const { answer, take } = openAnswer();
    return { response: await streamCall(callReq, take), answer };
  };

  for (let i = 0; i < maxIterations; i++) {
    if (usage.isCancelled) return endCancelled();
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    const isLastAllowedIteration = i === maxIterations - 1;
    const round = usage.limited(body, true);
    if (!round) break;
    const augReq: SerializedHttpRequest = {
      ...req,
      body: encoder.encode(JSON.stringify({ ...round, stream: true })),
    };

    let streamed: Awaited<ReturnType<typeof streamAnswer>>;
    try {
      streamed = await streamAnswer(augReq);
    } catch (err) {
      if (usage.isCancelled) return endCancelled();
      // If streaming fails, try non-streaming fallback with tool call stripping
      debugLog(`${reqTag}: stream failed, falling back to non-streaming`);
      const retry = usage.limited(disableAgentTools(body, format), false);
      if (!retry) return finishReturned(usage.failed(req.requestId), req.body);
      const augReqNonStream: SerializedHttpRequest = {
        ...req,
        body: encoder.encode(JSON.stringify({ ...retry, stream: false })),
      };
      const retried = await upstream.handleRequest(augReqNonStream);
      if (usage.isCancelled) return endCancelled();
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
    usage.add(streamResponse, augReq.body);
    body = await runTools(body, responseBody, action.internalCalls, { agent, usage, reqTag });

    // If this was the last allowed iteration, or the buyer pays for no more rounds, break to make a final streaming call
    if (isLastAllowedIteration || !usage.hasRoomForRound(body)) {
      debugLog(`${reqTag}: making final streaming call after ${usage.calls} tool round(s)`);
      break;
    }
  }

  // Final streaming call after max iterations (or maxIterations=0)
  if (usage.isCancelled) return endCancelled();
  const last = usage.limited(disableAgentTools(body, format), false);
  if (!last) return finishReturned(usage.failed(req.requestId), req.body);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify({ ...last, stream: true })),
  };
  try {
    const { response, answer } = await streamAnswer(finalReq);
    return finish(response, answer, finalReq.body);
  } catch (err) {
    if (usage.isCancelled) return endCancelled();
    throw err;
  }
}
