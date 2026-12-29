import { vi } from 'vitest';
import { identityFromPrivateKeyHex } from '../../src/p2p/identity.js';
import { decodeFrame } from '../../src/p2p/message-protocol.js';
import { decodeHttpResponse, decodeHttpResponseChunk, encodeHttpRequest } from '../../src/proxy/request-codec.js';
import { SellerRequestHandler } from '../../src/seller-request-handler.js';
import { MessageType } from '../../src/types/protocol.js';
import type { Provider } from '../../src/interfaces/seller-provider.js';
import { VerificationMux } from '../../src/verification/index.js';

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
}

/** Serves one request (or `times` of it) on a paid channel and returns the answer, the spend recorded and the NeedAuth sent. */
export async function servePaid(provider: Provider, { body, method = 'POST', path = '/v1/chat/completions', contentType = 'application/json', session = true, emit = () => false, times = 1 }: PaidRequest) {
  const { manager, spent } = paymentManager(session);
  const handler = new SellerRequestHandler({
    identity: identityFromPrivateKeyHex('11'.repeat(32)),
    providers: [provider],
    sellerPaymentManager: manager as any,
    sessionTracker: null,
    channelsClient: {} as any,
    announcer: null,
    emit,
  });
  const conn = { send: vi.fn(), hasRemoteCapability: vi.fn(() => false) };
  const sendNeedAuth = vi.fn();
  const sendPaymentRequired = vi.fn();
  const { mux } = handler.handleConnection(conn as any, BUYER, { sendNeedAuth, sendPaymentRequired } as any, new VerificationMux(conn as any));
  for (let n = 1; n <= times; n++) {
    await mux.handleFrame({
      type: MessageType.HttpRequest,
      messageId: n,
      payload: encodeHttpRequest({ requestId: `req-${n}`, method, path, headers: { 'content-type': contentType }, body }),
    });
  }
  const frame = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).find((message) => message.type === MessageType.HttpResponse)!;
  const chunks = conn.send.mock.calls.map(([raw]) => decodeFrame(raw)!.message).filter((message) => message.type === MessageType.HttpResponseChunk).map((message) => new TextDecoder().decode(decodeHttpResponseChunk(message.payload).data));
  const response = decodeHttpResponse(frame.payload);
  return {
    response,
    /** The error code of a refusal, if the answer is one. */
    code: response.statusCode >= 400 ? errorCode(response.body) : undefined,
    chunks,
    spent: spent(),
    needAuth: sendNeedAuth.mock.calls[0]?.[0] as Record<string, string> | undefined,
    paymentRequired: sendPaymentRequired.mock.calls.length,
  };
}
