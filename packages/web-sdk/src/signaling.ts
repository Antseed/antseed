/**
 * Newline-delimited JSON signaling over a relay WebSocket. The relay pipes
 * bytes verbatim to the seller's TCP signaling port, so the messages here are
 * exactly what packages/node/src/p2p/connection-manager.ts expects.
 *
 * The hello line is sent as its own WebSocket frame: the seller caps all
 * bytes buffered before the first newline at 8 KiB, so the SDP offer must
 * never coalesce with the hello.
 */

import type { HelloMessage, RtcSignal } from '@antseed/protocol/connection-auth';

export type { HelloMessage };

export type SignalingMessage = RtcSignal;

export type WebSocketLike = {
  binaryType: string;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
  removeEventListener?(type: string, listener: (event: any) => void): void;
};

export type WebSocketCtor = new (url: string) => WebSocketLike;

const MAX_LINE_BUFFER = 64 * 1024;
const MAX_REFUSAL_REASON_LEN = 256;

export class SignalingSocket {
  private ws: WebSocketLike;
  private buffer = '';
  private decoder = new TextDecoder();
  private closeNotified = false;
  private closedReason: string | null = null;

  onMessage: (msg: SignalingMessage) => void = () => {};
  onRefused: (reason: string) => void = () => {};
  onClose: (reason: string) => void = () => {};

  private constructor(ws: WebSocketLike) {
    this.ws = ws;
  }

  get isClosed(): boolean {
    return this.closeNotified || this.ws.readyState >= 2;
  }

  get closeReason(): string | null {
    return this.closedReason;
  }

  static async connect(
    url: string,
    WebSocketImpl: WebSocketCtor,
    signal?: AbortSignal,
  ): Promise<SignalingSocket> {
    if (signal?.aborted) {
      throw abortSignalError(signal);
    }
    const ws = new WebSocketImpl(url);
    ws.binaryType = 'arraybuffer';
    const socket = new SignalingSocket(ws);
    let opened = false;
    let settled = false;
    let rejectConnect: ((err: Error) => void) | null = null;
    let cleanupConnectListeners = (): void => {};

    // Keep one error listener attached for the WebSocket lifetime so Node hosts
    // injecting `ws` never suffer an unhandled EventEmitter 'error' throw after open or abort.
    ws.addEventListener('error', (event: { message?: unknown; error?: { message?: unknown } }) => {
      if (!settled) {
        settled = true;
        cleanupConnectListeners();
        rejectConnect?.(new Error(`signaling connect failed: ${url}`));
        return;
      }
      if (!opened) return;
      const detail =
        typeof event?.message === 'string' && event.message.length > 0
          ? event.message
          : typeof event?.error?.message === 'string' && event.error.message.length > 0
            ? event.error.message
            : 'signaling socket error';
      socket.failAndClose(detail);
    });

    await new Promise<void>((resolve, reject) => {
      rejectConnect = reject;
      cleanupConnectListeners = (): void => {
        signal?.removeEventListener('abort', onAbort);
        ws.removeEventListener?.('open', onOpen);
        ws.removeEventListener?.('close', onConnectClose);
      };
      const onOpen = (): void => {
        if (signal?.aborted) {
          cleanupConnectListeners();
          socket.close();
          return;
        }
        if (settled) return;
        settled = true;
        opened = true;
        cleanupConnectListeners();
        // Attach post-open listeners synchronously before resolving so frames or close
        // events arriving in the same tick as `open` (common in Node `ws`) are never missed.
        ws.addEventListener('message', (event: { data: unknown }) => socket.handleData(event.data));
        ws.addEventListener('close', (event: { code?: number; reason?: string }) =>
          socket.notifyClose(`${event.code ?? ''} ${event.reason ?? ''}`.trim()),
        );
        resolve();
      };
      const onConnectClose = (event: { code?: number; reason?: string }): void => {
        if (settled) {
          cleanupConnectListeners();
          return;
        }
        settled = true;
        cleanupConnectListeners();
        reject(new Error(`signaling closed: ${event.code} ${event.reason ?? ''}`));
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        // Keep open/close listeners until the handshake settles so a late open still closes ws.
        socket.close();
        reject(abortSignalError(signal!));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      ws.addEventListener('open', onOpen);
      ws.addEventListener('close', onConnectClose);
    });

    if (signal?.aborted) {
      opened = false;
      socket.close();
      throw abortSignalError(signal);
    }
    if (socket.isClosed || ws.readyState !== 1) {
      opened = false;
      socket.close();
      throw new Error(`signaling closed: ${socket.closeReason ?? ''}`.trim());
    }
    return socket;
  }

  sendHello(hello: HelloMessage): void {
    if (this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(hello) + '\n');
  }

  sendSignal(msg: SignalingMessage): void {
    if (this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(msg) + '\n');
  }

  close(): void {
    try {
      this.ws.close(1000, 'done');
    } catch {
      // already closed
    }
  }

  private notifyClose(reason: string): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closedReason = reason;
    this.onClose(reason);
  }

  private failAndClose(reason: string): void {
    if (this.closeNotified) {
      this.close();
      return;
    }
    this.closeNotified = true;
    this.closedReason = reason;
    this.close();
    this.onClose(reason);
  }

  private handleData(data: unknown): void {
    if (this.closeNotified) return;
    if (typeof data === 'string') {
      this.buffer += data;
    } else if (data instanceof ArrayBuffer) {
      this.buffer += this.decoder.decode(new Uint8Array(data), { stream: true });
    } else if (ArrayBuffer.isView(data as ArrayBufferView)) {
      const view = data as ArrayBufferView;
      this.buffer += this.decoder.decode(
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength),
        { stream: true },
      );
    } else {
      return;
    }

    if (this.buffer.length > MAX_LINE_BUFFER) {
      this.failAndClose('signaling buffer overflow');
      return;
    }

    let newline: number;
    while (!this.closeNotified && (newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.failAndClose('malformed signaling line');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.failAndClose('malformed signaling line');
        return;
      }
      if ((parsed as { type?: unknown }).type === 'refused') {
        const rawReason = (parsed as { reason?: unknown }).reason;
        const reason = typeof rawReason === 'string' && rawReason.length > 0
          ? rawReason.slice(0, MAX_REFUSAL_REASON_LEN)
          : 'seller refused connection';
        this.onRefused(reason);
        this.failAndClose(reason);
        return;
      }
      this.onMessage(parsed as SignalingMessage);
    }
  }
}

export function abortSignalError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === 'string' && reason.length > 0) return new Error(reason);
  return new Error('connection aborted');
}
