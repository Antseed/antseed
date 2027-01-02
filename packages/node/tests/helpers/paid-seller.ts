import { vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../../src/p2p/identity.js';
import { decodeFrame } from '../../src/p2p/message-protocol.js';
import { decodeHttpResponse, decodeHttpResponseChunk, encodeHttpRequest } from '../../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../../src/seller-request-handler.js';
import { MessageType } from '../../src/types/protocol.js';
import type { Provider } from '../../src/interfaces/seller-provider.js';
import { VerificationMux } from '../../src/verification/index.js';
import { sellerConnection } from './seller-connection.js';

const BUYER = '22'.repeat(20);
const CHANNEL = '0x' + 'ab'.repeat(32);

/** A buyer with an open channel, or none, and what the seller records and asks for on it. */
export function paymentManager(session: boolean) {
  let spent = 0n;
  const manager = {
    hasSession: () => session,
    hasClosingChannel: () => false,
    getChannelByPeer: () => ({ sessionId: CHANNEL, authMax: '0' }),
    waitForPendingAuths: async () => {},
    // The buyer signs every charge: a second request is not held for payment.
    getAcceptedCumulative: () => spent,
    getCumulativeSpend: () => spent,
    getEffectiveReserveMax: () => 1_000_000_000n,
    getReserveMax: () => 1_000_000_000n,
    isChannelBlocked: () => false,
    beginBillableRequest: () => {},
    endBillableRequest: () => {},
    recordSpend: (_channel: string, amount: bigint) => { spent += amount; },
  };
  return { manager, spent: () => spent };
}

function errorCode(body: Uint8Array): string | undefined {
  try {
    return (JSON.parse(new TextDecoder().decode(body)) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
}

export interface PaidRequest {
  body: Uint8Array;
  method?: string;
  path?: string;
  contentType?: string;
  session?: boolean;
  emit?: (event: string, ...args: unknown[]) => boolean;
  times?: number;
  /** The seller's upload cap, which also bounds a held answer. */
  maxUploadBodyBytes?: number;
  /** Further requests sent after it, on the same handler and channel. */
  then?: Array<Pick<PaidRequest, 'body' | 'method' | 'path'>>;
}

/** Serves one request (or `times` of it) on a paid channel and returns the answer, the spend recorded and the NeedAuth sent. */
export async function servePaid(provider: Provider, { body, method = 'POST', path = '/v1/chat/completions', contentType = 'application/json', session = true, emit = () => false, times = 1, then = [], maxUploadBodyBytes }: PaidRequest) {
  const { manager, spent } = paymentManager(session);
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider],
    sellerPaymentManager: manager as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit,
    ...(maxUploadBodyBytes !== undefined ? { maxUploadBodyBytes } : {}),
  });
  const conn = sellerConnection();
  const sendNeedAuth = vi.fn();
  const sendPaymentRequired = vi.fn();
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired } as any, new VerificationMux(conn as any));
  const requests = [...Array.from({ length: times }, () => ({ method, path, body })), ...then.map((next) => ({ method: next.method ?? 'POST', path: next.path ?? '/v1/chat/completions', body: next.body }))];
  for (const [index, next] of requests.entries()) {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: index + 1,
      payload: encodeHttpRequest({ requestId: `req-${index + 1}`, method: next.method, path: next.path, headers: { 'content-type': contentType }, body: next.body }),
    });
  }
  const messages = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message);
  const responses = messages.filter((message) => message.type === MessageType.HttpResponse).map((message) => decodeHttpResponse(message.payload));
  const chunks = messages.filter((message) => message.type === MessageType.HttpResponseChunk).map((message) => new TextDecoder().decode(decodeHttpResponseChunk(message.payload).data));
  const [response] = responses;
  if (!response) throw new Error('Expected a seller response');
  return {
    response,
    /** Every whole answer sent, in order. */
    responses,
    /** The error code of a refusal, if the answer is one. */
    code: response.statusCode >= 400 ? errorCode(response.body) : undefined,
    chunks,
    spent: spent(),
    needAuth: sendNeedAuth.mock.calls[0]?.[0] as Record<string, string> | undefined,
    paymentRequired: sendPaymentRequired.mock.calls.length,
  };
}
