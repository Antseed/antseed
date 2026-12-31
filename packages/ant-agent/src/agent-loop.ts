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
  withoutAgentTools,
  stripInternalToolCalls,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import { createSseEventBuffer, eventText, isEventStream, isItem, parseSSEResponse, readEvent, resultOf, type Item, type SseEvent, type SseEventBuffer } from './sse-parser.js';
import { AnswerEnd, hasInternalCall, isStart, LoopUsage, withoutAgentRequest } from './usage.js';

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

/**
 * Check if an SSE event contains an internal (antseed_*) tool call.
 * Used during streaming to decide whether to forward events to the buyer. It reads the payloads the loop
 * runs tools from. Data that can't be read is not taken apart: a tool's name in it hides it.
 */
function eventHasInternalToolCall({ payloads, unreadable }: SseEvent, format: RequestFormat): boolean {
  if (unreadable.includes(`"name":"${TOOL_PREFIX}`) || unreadable.includes(`"name": "${TOOL_PREFIX}`)) return true;
  return payloads.some((payload: Item) => {
    if (format === 'openai-responses') return hasInternalCall(payload);
    if (format === 'anthropic') return isInternal(payload.content_block as { name?: unknown } | undefined);
    return chatCallsIn(payload).some((call) => isItem(call.function) && isInternal(call.function));
  });
}

/** The parts of tool calls in a chat chunk. Like the loop, it reads the first choice only. */
function chatCallsIn({ choices }: Item): Item[] {
  const delta = Array.isArray(choices) && isItem(choices[0]) ? choices[0].delta : undefined;
  return isItem(delta) && Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isItem) : [];
}

/**
 * A stream without its calls of the agent's tools, for an answer that ends the loop: `before` is what precedes the
 * first of them, `after` the events from there on. What comes after a call that is taken out moves up in the answer.
 * Undefined for a stream without such a call.
 */
function withoutAgentCalls(body: Uint8Array, format: RequestFormat): { before: string; after: string[] } | undefined {
  if (!isEventStream(body)) return undefined;
  const buffer = createSseEventBuffer();
  const events = [...buffer.push(body), ...buffer.flush()];
  const reads = events.map(readEvent);
  const first = reads.findIndex((read) => eventHasInternalToolCall(read, format));
  if (first < 0) return undefined;

  const position = format === 'anthropic' ? 'index' : 'output_index';
  const removed = new Set<unknown>();
  /** The place of a part of the answer without the agent's calls before it, or false if it belongs to one of them. */
  const placeOf = (at: unknown, isAgents: boolean): unknown => {
    if (isAgents && at !== undefined) removed.add(at);
    if (isAgents || removed.has(at)) return false;
    const shift = [...removed].filter((each) => Number(each) < Number(at)).length;
    return shift > 0 ? Number(at) - shift : at;
  };
  const payloadsOfAll = reads.flatMap(({ payloads }) => payloads);
  const opening = payloadsOfAll.find(({ type }) => type === 'message_start')?.message;
  const callsBuyerTool = payloadsOfAll.some((payload) => {
    const { content_block: block } = payload;
    if (isItem(block) && block.type === 'tool_use' && !isInternal(block)) return true;
    return chatCallsIn(payload).some((call) => isItem(call.function) && Boolean(call.function.name) && !isInternal(call.function));
  });
  /** A chat chunk without the parts of the agent's calls. Undefined if it had nothing else. */
  const keptChunk = (payload: Item): Item | undefined => {
    const [choice, ...others] = Array.isArray(payload.choices) ? payload.choices as unknown[] : [];
    if (!isItem(choice)) return payload;
    const calls = chatCallsIn(payload);
    const left = calls.flatMap((call) => {
      const index = placeOf(call.index, isItem(call.function) && isInternal(call.function));
      return index === false ? [] : [index === call.index ? call : { ...call, index }];
    });
    const endsForAgent = !callsBuyerTool && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call');
    if (!endsForAgent && left.length === calls.length && left.every((call, index) => call === calls[index])) return payload;
    const { tool_calls: _calls, ...delta } = isItem(choice.delta) ? choice.delta : {};
    const finish_reason = endsForAgent ? 'stop' : choice.finish_reason;
    const isEmpty = left.length === 0 && !finish_reason && others.length === 0 && !isItem(payload.usage) && Object.values(delta).every((value) => value === null || value === '');
    return isEmpty ? undefined : { ...payload, choices: [{ ...choice, delta: { ...delta, ...(left.length > 0 ? { tool_calls: left } : {}) }, finish_reason }, ...others] };
  };
  const kept = (payload: Item): Item | undefined => {
    if (format === 'openai') return keptChunk(payload);
    const at = payload[position];
    const place = placeOf(at, isInternal(payload) || [payload.item, payload.content_block].some((part) => isItem(part) && isInternal(part)));
    if (place === false) return undefined;
    if (at !== undefined) return place === at ? payload : { ...payload, [position]: place };
    if (format === 'openai-responses') {
      const result = resultOf(payload);
      const stripped = stripInternalToolCalls(result, format);
      if (stripped === result) return payload;
      return result === payload ? stripped : { ...payload, response: stripped };
    }
    if (payload.type !== 'message_delta' || !isItem(payload.delta)) return payload;
    const { delta, usage } = payload;
    return {
      ...payload,
      delta: delta.stop_reason === 'tool_use' && !callsBuyerTool ? { ...delta, stop_reason: 'end_turn' } : delta,
      // The buyer does not get the call's own opening after a tool round, so its input is told here.
      ...(isItem(usage) && isItem(opening) && isItem(opening.usage) ? { usage: { ...opening.usage, ...usage } } : {}),
    };
  };
  const after = events.slice(first).flatMap((event, index) => {
    const read = reads[first + index]!;
    const hasAgentCall = eventHasInternalToolCall(read, format);
    const results = read.payloads.map(kept);
    // A call that can't be read is dropped with its data line.
    if (results.every((result, each) => result === read.payloads[each]) && !hasAgentCall) return [event];
    const texts = results.filter(isItem).map((result) => eventText(typeof result.type === 'string' ? result.type : null, result));
    return read.data.includes('[DONE]') ? [...texts, 'data: [DONE]\n\n'] : texts;
  });
  return { before: events.slice(0, first).join(''), after };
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

  // Out of iterations (maxIterations can be 0) or output budget — one final call, which no tool round follows
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final call`);
  body = withoutAgentTools(body, format);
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
  const startResponse = (res: SerializedHttpResponse, end: AnswerEnd, isJson: boolean): void => {
    if (isJson) end.jsonStart = res;
    if (isJson || streamHeaders) return;
    streamHeaders = res.headers;
    const start = { ...res, body: new Uint8Array(0) };
    sent.push(start.body);
    callbacks.onResponseStart(start);
  };
  /** Stream the call that `send` makes, its whole SSE events through `forwardEvent` until `isSuppressing`. A start can carry the first of them, or all. */
  const streamCall = async (send: (callbacks: ProviderStreamCallbacks) => Promise<SerializedHttpResponse>, end: AnswerEnd, forwardEvent: (event: string) => void, isSuppressing = (): boolean => false): Promise<SerializedHttpResponse> => {
    const eventBuffer = createSseEventBuffer();
    let isDone = false;
    /** The start of a call that names no content type, and its chunks until their text tells JSON from events. */
    let unlabeled: { start: SerializedHttpResponse; chunks: SerializedHttpResponseChunk[] } | undefined;
    const label = (body: Uint8Array): void => {
      const { start, chunks } = unlabeled!;
      unlabeled = undefined;
      startResponse(start, end, decoder.decode(body).trimStart().startsWith('{'));
      chunks.forEach(onResponseChunk);
    };
    const onResponseChunk = (chunk: SerializedHttpResponseChunk): void => {
      if (unlabeled) {
        unlabeled.chunks.push(chunk);
        const received = Buffer.concat(unlabeled.chunks.map(({ data }) => data));
        if (decoder.decode(received).trim() !== '') label(received);
        return;
      }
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
        const contentType = headerValue(res.headers, 'content-type').toLowerCase();
        if (contentType) startResponse(res, end, contentType.includes('json'));
        else unlabeled = { start: res, chunks: [] };
        if (res.body?.length > 0) onResponseChunk({ requestId: req.requestId, data: res.body, done: false });
      },
      onResponseChunk,
    });
    // Nothing was sent that tells what the call answers in: what it returned does.
    if (unlabeled) label(response.body);
    // A buyer whose stream has begun also gets the events of a call that only returned them.
    if (streamHeaders && !end.isUsed && !end.jsonStart && response.statusCode < 400 && isEventStream(response.body)) onResponseChunk({ requestId: req.requestId, data: response.body, done: true });
    // Without a done chunk, what follows the last blank line is still to be sent.
    if (!isDone) for (const event of eventBuffer.flush()) forwardEvent(event);
    return response;
  };
  /** End the loop with a call's response. One without events, after the stream began, is delivered as events. One that `isHidden` in part still has to end its stream. `original` is what the upstream answered, if `response` is only a part of it. */
  const finish = (response: SerializedHttpResponse, end: AnswerEnd, isHidden = false, isRetry = false, original = response): SerializedHttpResponse => {
    if (!streamHeaders || end.isUsed || (usage.calls === 0 && !isRetry)) {
      // The buyer checks the seller's signature against the headers its stream began with.
      const result = usage.finish(streamHeaders ? { ...response, headers: streamHeaders } : response, end, isHidden, original);
      if (end.jsonStart) {
        callbacks.onResponseStart({ ...end.jsonStart, body: new Uint8Array(0) });
        callbacks.onResponseChunk({ requestId: req.requestId, data: result.body, done: true });
      }
      if (isHidden) callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      return result;
    }
    return usage.finish({ ...end.deliver(response, !messageStartSent), headers: streamHeaders }, end, false, response);
  };
  /** What of a call's event the buyer may see. */
  const visible = (event: string): string => (format === 'openai-responses' ? withoutAgentRequest(event, buyerInstructions) : event);

  /**
   * Make one model call and forward its whole SSE events to the buyer, without a second message_start or
   * response.created: the calls are one continuous envelope. Unless it `isLast`, the events of a call of the agent's
   * tools and all after them are hidden.
   */
  const callModel = async (isLast: boolean): Promise<{ response: SerializedHttpResponse; requestBody: Uint8Array; end: AnswerEnd; isHidden: boolean; isRetry: boolean }> => {
    const requestOf = (stream: boolean): SerializedHttpRequest => ({ ...req, body: encoder.encode(JSON.stringify({ ...body, stream })) });
    let end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
    let isHidden = false;
    const forwardEvent = (event: string): void => {
      if (isHidden) return;
      const read = readEvent(event);
      isHidden = !isLast && eventHasInternalToolCall(read, format);
      if (isHidden) return;
      if (isStart(read)) {
        if (messageStartSent) return;
        messageStartSent = true;
      }
      end.event(visible(event));
    };
    const streamed = requestOf(true);
    try {
      const response = await streamCall((streaming) => inner.handleRequestStream!(streamed, streaming), end, forwardEvent, () => isHidden);
      return { response, requestBody: streamed.body, end, isHidden, isRetry: false };
    } catch (err) {
      // If streaming fails, retry without streaming. What the failed call still held back is dropped with it. A buyer
      // that already has a part of its answer gets a failure instead: a second answer can't follow the first.
      const { hasContent } = end;
      debugLog(`${reqTag}: stream failed, ${hasContent ? 'ending it' : 'falling back to non-streaming'}`);
      if (hasContent && isLast) {
        end.release();
        throw err;
      }
      const retry = requestOf(false);
      end = new AnswerEnd(req.requestId, callbacks, format, usage, sent);
      isHidden = false;
      const response = hasContent
        ? { requestId: req.requestId, statusCode: 502, headers: {}, body: new Uint8Array(0) }
        : await streamCall(() => inner.handleRequest(retry), end, forwardEvent, () => isHidden);
      if (!streamHeaders) end.jsonStart = response;
      return { response, requestBody: retry.body, end, isHidden, isRetry: true };
    }
  };

  for (let i = 0; i < maxIterations && usage.hasRoomForRound(); i++) {
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    const { response: streamResponse, requestBody, end, isHidden, isRetry } = await callModel(false);
    if (isRetry) return finish(streamResponse, end, isHidden, true);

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
      // Suppressed chunks and still done: an internal tool call that is cut off or next to one of the buyer's. The buyer gets the rest.
      const rest = withoutAgentCalls(streamResponse.body, format);
      if (rest && isHidden) {
        for (const event of rest.after) end.event(visible(event));
        end.marker({ requestId: req.requestId, data: new Uint8Array(0), done: true });
      }
      const shown = rest && !isHidden ? { ...streamResponse, body: encoder.encode(rest.before + rest.after.map(visible).join('')) } : streamResponse;
      const response = finish(shown, end, isHidden && !rest, false, streamResponse);
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls)`);
      return response;
    }
    end.goOn();
    usage.add(streamResponse, requestBody);

    // Internal tool calls found — execute them
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format);
  }

  // Out of iterations (maxIterations can be 0) or output budget — one final streaming call, which no tool round follows
  debugLog(`${reqTag}: tool rounds ended after ${usage.calls} of ${maxIterations}, making final streaming call`);
  body = withoutAgentTools(body, format);
  const { response, end, isHidden, isRetry } = await callModel(true);
  return finish(response, end, isHidden, isRetry);
}
