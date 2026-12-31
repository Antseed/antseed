/**
 * What the gateway's responses say about one chat run: which seller answered
 * (a response header), and whether its stream reached its end. The agent library
 * makes its own requests and exposes neither, and it reports a stream that simply
 * stopped as a normal finish, so fetch is observed for the calls made inside a run.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { DISCOVERY_IN_PROGRESS_CODE } from '@antseed/node/types';
import { teePolicyBlockFrom } from './stream-stop.js';
import type { TeePolicyBlock } from '../../shared/chat-gateway-types.js';

const SERVED_PEER_HEADER = 'x-antseed-peer-id';
/** The model the seller served: under a router, the one the router picked. */
const SERVED_MODEL_HEADER = 'x-antseed-service';
/** The event names that end a Responses or Anthropic Messages stream. */
const END_EVENTS: ReadonlySet<string> = new Set(['response.completed', 'message_stop']);

/**
 * Whether one SSE line is a stream's end record: `[DONE]`, a choice with a
 * finish reason, or an end event. Read from the record's own fields, never
 * from text: a reply can quote any of these words.
 */
export function isStreamEndLine(line: string): boolean {
  const event = /^event:\s*(.*)$/.exec(line);
  if (event) return END_EVENTS.has(event[1]!.trim());
  const data = /^data:\s*(.*)$/.exec(line);
  if (!data) return false;
  const payload = data[1]!.trim();
  if (payload === '[DONE]') return true;
  let record: unknown;
  try {
    record = JSON.parse(payload);
  } catch {
    return false;
  }
  if (!record || typeof record !== 'object') return false;
  const { type, choices } = record as { type?: unknown; choices?: unknown };
  if (typeof type === 'string' && END_EVENTS.has(type)) return true;
  return Array.isArray(choices) && choices.some((choice) => typeof (choice as { finish_reason?: unknown } | null)?.finish_reason === 'string');
}

type ChatRun = {
  /** Only responses from here count: a tool in the run can fetch any website, and that site picks its own headers and body. */
  gatewayOrigin: string;
  onPeer: (peerId: string, servedModel: string | null) => void;
  /** Reading of the latest stream response; true when it reached its end. */
  lastStream: Promise<boolean> | null;
  /** Set while the latest response is the buyer's refusal under a TEE level. */
  teeBlock: TeePolicyBlock | null;
  /** Whether a request since the prompt went out may have reached a seller: any that the buyer did not refuse. */
  promptSent: boolean;
};

const currentRun = new AsyncLocalStorage<ChatRun>();
let observing = false;

async function reachedStreamEnd(response: Response): Promise<boolean> {
  const reader = response.body?.getReader();
  if (!reader) return true;
  const decoder = new TextDecoder();
  // The line still being received: a record split across chunks is read whole.
  let partial = '';
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (partial + (done ? decoder.decode() : decoder.decode(value, { stream: true }))).split(/\r?\n/);
      partial = done ? '' : lines.pop()!;
      ended = ended || lines.some(isStreamEndLine);
      if (done) return ended;
    }
  } catch {
    return false;
  }
}

/** An error response's body, read before the agent library reduces it to its message. */
async function errorBodyOf(response: Response): Promise<unknown> {
  if (response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
  return response.clone().json().catch(() => null);
}

/**
 * Whether the buyer itself answered that it is still looking for sellers and passed the request to
 * nobody. One that names a seller came from that seller, who can write any body it likes.
 */
function refusedWhileDiscovering(response: Response, body: unknown): boolean {
  if (response.status !== 503 || response.headers.has(SERVED_PEER_HEADER)) return false;
  const error = (body as { error?: { code?: unknown; prompt_sent?: unknown } | null } | null)?.error;
  return error?.code === DISCOVERY_IN_PROGRESS_CODE && error.prompt_sent === false;
}

function originOf(input: Parameters<typeof fetch>[0] | string): string | null {
  try {
    return new URL(input instanceof Request ? input.url : String(input)).origin;
  } catch {
    return null;
  }
}

function observeFetch(): void {
  if (observing) return;
  observing = true;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    const run = currentRun.getStore();
    if (!run || originOf(args[0]) !== run.gatewayOrigin) return realFetch(...args);
    let response: Response;
    try {
      response = await realFetch(...args);
    } catch (error) {
      // It may have left before the connection failed.
      run.promptSent = true;
      throw error;
    }
    const peerId = servedPeerFromResponse(response);
    if (peerId) run.onPeer(peerId, servedModelFromResponse(response));
    const errorBody = await errorBodyOf(response);
    const teeBlock = teePolicyBlockFrom(errorBody);
    if (teeBlock ? teeBlock.promptSent : !refusedWhileDiscovering(response, errorBody)) run.promptSent = true;
    run.teeBlock = teeBlock && run.promptSent ? { ...teeBlock, promptSent: true } : teeBlock;
    if (response.ok && response.headers.get('content-type')?.includes('text/event-stream')) {
      run.lastStream = reachedStreamEnd(response.clone());
    }
    return response;
  };
}

/**
 * Runs `run`, calling `onPeer` with each seller that answers a request made
 * inside it to the gateway at `gatewayOrigin`. `lastStreamEnded` resolves once `run` is over: false when the
 * last stream it read stopped before its end. `run` gets a reader of the
 * refusal its latest request got under its TEE level (null when it got none),
 * for the failures it reports while it runs, and `startPrompt`, to call when the
 * prompt itself is about to go out: the requests before it (a compaction of the
 * earlier turns) say nothing about whether the prompt was sent.
 */
export function trackChatRun<T>(gatewayOrigin: string, onPeer: (peerId: string, servedModel: string | null) => void, run: (teeBlock: () => TeePolicyBlock | null, startPrompt: () => void) => Promise<T>): { result: Promise<T>; lastStreamEnded: () => Promise<boolean> } {
  observeFetch();
  const chatRun: ChatRun = { gatewayOrigin: originOf(gatewayOrigin) ?? gatewayOrigin, onPeer, lastStream: null, teeBlock: null, promptSent: false };
  const startPrompt = (): void => {
    chatRun.teeBlock = null;
    chatRun.promptSent = false;
  };
  return {
    result: currentRun.run(chatRun, () => run(() => chatRun.teeBlock, startPrompt)),
    lastStreamEnded: () => chatRun.lastStream ?? Promise.resolve(true),
  };
}

export function servedPeerFromResponse(response: Response): string | null {
  return response.headers.get(SERVED_PEER_HEADER)?.trim() || null;
}

export function servedModelFromResponse(response: Response): string | null {
  return response.headers.get(SERVED_MODEL_HEADER)?.trim() || null;
}
