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
  detectRequestFormat,
  isToolChoiceForced,
  injectTools,
  disableInternalTools,
  inspectResponse,
  executeTools,
  appendToolLoop,
  keepFinishedChoices,
} from './tools.js';
import { buildSystemPrompt, injectSystemPrompt } from './system-prompt.js';
import {
  createBuyerStreamForwarder, hideAgentData, toBuyerResponse, type BuyerRequest, type BuyerStreamRound,
} from './buyer-stream.js';
import { parseSSEResponse, type ParsedResponse } from './sse-parser.js';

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

/** Prepare the request body: parse, resolve agent, inject system prompt + tools. */
function prepareBody(
  req: SerializedHttpRequest,
  resolve: AgentResolver,
): { body: Record<string, unknown>; buyerRequest: BuyerRequest; agent: ResolvedAgent; reqTag: string } | null {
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

  const format = detectRequestFormat(req.path);
  const buyerRequest = { format, requestId: req.requestId, body };
  const systemPrompt = buildSystemPrompt(definition, willInjectTools);
  body = injectSystemPrompt(body, systemPrompt, format);
  body = injectTools(body, tools, format);

  return { body, buyerRequest, agent, reqTag };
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

  const { buyerRequest, agent, reqTag } = prepared;
  let { body } = prepared;
  const { format } = buyerRequest;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  /** The choices of a Chat Completions answer that needed no further round, by index. */
  let finishedChoices = new Map<number, unknown>();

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
      responseBody = keepFinishedChoices(JSON.parse(decoder.decode(response.body)) as Record<string, unknown>, finishedChoices);
    } catch {
      return response;
    }

    const action = inspectResponse(responseBody, format);
    if (action.type === 'done') {
      const cleaned = toBuyerResponse(responseBody, buyerRequest);
      return { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
    }

    debugLog(`${reqTag}: executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, responseBody, results, format, action.position);
    finishedChoices = action.finishedChoices ?? finishedChoices;
  }

  // Max iterations — one final call, which must answer without our tools
  debugLog(`${reqTag}: max iterations (${maxIterations}) reached`);
  const finalReq: SerializedHttpRequest = {
    ...req,
    body: encoder.encode(JSON.stringify(disableInternalTools(body, format))),
  };
  const response = await inner.handleRequest(finalReq);
  try {
    const responseBody = JSON.parse(decoder.decode(response.body)) as Record<string, unknown>;
    const cleaned = toBuyerResponse(responseBody, buyerRequest, finishedChoices);
    return { ...response, body: encoder.encode(JSON.stringify(cleaned)) };
  } catch {
    return response;
  }
}

/** Whether a response that a provider starts to stream is an SSE stream. Some leave out the content type. */
function isEventStream({ headers }: SerializedHttpResponse): boolean {
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  return !type || type.toLowerCase().includes('text/event-stream');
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

  const { buyerRequest, agent, reqTag } = prepared;
  let { body } = prepared;
  const { format } = buyerRequest;
  const maxIterations = options?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  /** The choices of a Chat Completions answer that needed no further round, by index. */
  let finishedChoices = new Map<number, unknown>();
  let isStreaming = false;
  /** Whether the provider announced a plain response, which goes to the buyer in one piece. */
  let answersWhole = false;
  /** What earlier rounds had for the buyer before a provider opened the stream. */
  const waitingChunks: SerializedHttpResponseChunk[] = [];
  const startRound = createBuyerStreamForwarder(buyerRequest, (chunk) => {
    if (isStreaming) callbacks.onResponseChunk(chunk);
    else waitingChunks.push(chunk);
  });

  /** Stream one LLM call, forwarding to the buyer what they may see of it. */
  const streamRound = async (round: BuyerStreamRound): Promise<SerializedHttpResponse> => {
    const response = await inner.handleRequestStream!(
      { ...req, body: encoder.encode(JSON.stringify({ ...body, stream: true })) },
      {
        onResponseStart: (res) => {
          if (!isEventStream(res)) {
            answersWhole = true;
            return;
          }
          if (!isStreaming) {
            isStreaming = true;
            callbacks.onResponseStart({ ...res, body: new Uint8Array(0) });
            for (const chunk of waitingChunks) callbacks.onResponseChunk(chunk);
            waitingChunks.length = 0;
          }
          // A provider may open its stream with events already, which need the same filter as the rest.
          round.pushData(res.body);
        },
        onResponseChunk: chunk => round.pushData(chunk.data),
      },
    );
    // A provider may resolve with a plain response and never call back.
    if (!round.hasData()) round.pushData(response.body);
    return response;
  };

  /**
   * End the buyer's answer with this round. The returned response is this round's alone: the
   * node sends it to a buyer who got no stream, so it must not hold the agent's data either.
   */
  const finish = (round: BuyerStreamRound, response: SerializedHttpResponse): SerializedHttpResponse => {
    round.finish();
    const visible = round.hidesData() || finishedChoices.size > 0
      ? { ...response, body: hideAgentData(response.body, buyerRequest, finishedChoices) } : response;
    if (!isStreaming && answersWhole) {
      // A buyer takes a start without the streaming marker for the whole response, so it holds the body.
      callbacks.onResponseStart(visible);
      callbacks.onResponseChunk({ requestId: req.requestId, data: new Uint8Array(0), done: true });
    }
    return visible;
  };

  for (let i = 0; i < maxIterations; i++) {
    debugLog(`${reqTag}: stream iteration ${i + 1}/${maxIterations}`);

    let streamResponse: SerializedHttpResponse;
    const round = startRound();
    try {
      streamResponse = await streamRound(round);
    } catch (err) {
      // The buyer may have part of this answer, so another one cannot follow. The node
      // ends the stream with an error.
      if (round.hasData()) throw err;
      // Otherwise try once without streaming. The tool calls of that answer are not run.
      debugLog(`${reqTag}: stream failed, falling back to non-streaming`);
      const response = await inner.handleRequest({
        ...req,
        body: encoder.encode(JSON.stringify({ ...body, stream: false })),
      });
      round.pushData(response.body);
      answersWhole = true;
      return finish(round, response);
    }

    // Parse the buffered SSE response to check for tool calls
    let parsed: ParsedResponse;
    try {
      parsed = parseSSEResponse(streamResponse.body, format, body.n);
    } catch {
      // Can't parse — treat as done
      return finish(round, streamResponse);
    }

    const answer = keepFinishedChoices(parsed.response, finishedChoices);
    const action = inspectResponse(answer, format, parsed.isComplete);
    if (action.type === 'done') {
      // A round that also calls the buyer's own tools ends here, without running ours.
      debugLog(`${reqTag}: stream iteration ${i + 1} done (no internal tool calls to run)`);
      return finish(round, streamResponse);
    }

    // Internal tool calls found — execute them
    debugLog(`${reqTag}: stream iteration ${i + 1} — executing ${action.internalCalls.length} tool(s): ${action.internalCalls.map(c => c.name).join(', ')}`);
    const results = await executeTools(action.internalCalls, agent.tools);
    debugLog(`${reqTag}: stream iteration ${i + 1} — tool results: ${results.map(r => `${r.id}:${r.isError ? 'error' : 'ok'}`).join(', ')}`);
    body = appendToolLoop(body, answer, results, format, action.position);
    finishedChoices = action.finishedChoices ?? finishedChoices;
    round.join(finishedChoices);
  }

  // Max iterations — one final call, which must answer without our tools
  debugLog(`${reqTag}: max iterations (${maxIterations}) reached, making final streaming call`);
  body = disableInternalTools(body, format);
  const finalRound = startRound();
  return finish(finalRound, await streamRound(finalRound));
}
