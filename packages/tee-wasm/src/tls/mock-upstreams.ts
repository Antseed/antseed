/**
 * Local `node:https` TLS 1.3 upstreams with real certificate chains, SCTs inside
 * the leaf certificates, and injectable faults (SPEC section 4.3).
 */
import { randomBytes } from 'node:crypto';
import * as https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import type { UpstreamTlsTrustBundle } from '../types.js';
import {
  ANTHROPIC_UPSTREAM_ID,
  CLOUD_IAM_TOKEN_PATH,
  CLOUD_IAM_UPSTREAM_ID,
  CONSUMER_OAUTH_TOKEN_PATH,
  CONSUMER_OAUTH_UPSTREAM_ID,
  OPENAI_UPSTREAM_ID,
  buildTlsTrustBundle,
  createCaFixtures,
  type BadSctIdentityName,
  type CaFixtures,
  type ServerIdentity,
} from './ca-fixtures.js';

// ---------------------------------------------------------------------------
// Behaviour & capture
// ---------------------------------------------------------------------------

export interface MockUsage {
  /** Fresh (uncached) input tokens. */
  freshInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** One response. Omitted fields give a normal, successful response. */
export interface MockBehavior {
  /** Defaults to the requested model; set it to simulate a silent downgrade (RT-03). */
  model?: string;
  /** Response text pieces; SSE sends one delta event per piece. */
  textChunks?: string[];
  usage?: Partial<MockUsage>;
  /** Replaces every `usage` object on the wire, e.g. with `{}`. */
  rawUsage?: Record<string, unknown>;
  /** Non-200 status with a JSON error body. */
  errorStatus?: number;
  /** Put the incoming credential into the error body and a header (RT-14). */
  echoCredential?: boolean;
  /** SSE only: after N text deltas, reset the TCP connection (RT-18). */
  resetAfterDeltas?: number;
  /** SSE only: after N text deltas, send an in-stream error event echoing the credential. */
  errorEventAfterDeltas?: number;
  /** SSE only: bytes of `: keepalive\n\n` comments to interleave (RT-11). */
  keepaliveBytes?: number;
  /** SSE only: end the HTTP response cleanly but without the terminal event. */
  omitTerminalEvent?: boolean;
  /** SSE only: write in pieces of N bytes, splitting events and UTF-8 sequences. */
  splitWriteBytes?: number;
  /** Pause between SSE events, to make streaming observable. */
  chunkDelayMs?: number;
  /** Really gzip the body and declare `Content-Encoding: gzip`. */
  gzip?: boolean;
}

export interface CapturedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  bodyText: string;
  json: Record<string, unknown>;
}

/** Works on the wire text: every mock writes `usage` as `null` or as an object that nests at most one level. */
const USAGE_RE = /"usage":\{(?:[^{}]|\{[^{}]*\})*\}/g;
const replaceUsage = (wire: string, rawUsage: Record<string, unknown> | undefined): string =>
  rawUsage === undefined ? wire : wire.replace(USAGE_RE, () => `"usage":${JSON.stringify(rawUsage)}`);

const DEFAULT_TEXT_CHUNKS = ['Hello', ' from', ' the real', ' upstream.'];
const DEFAULT_USAGE: MockUsage = { freshInputTokens: 25, cachedInputTokens: 0, outputTokens: 12 };
const KEEPALIVE_COMMENT = ': keepalive\n\n';
/** Lets already written bytes reach the client before a reset discards the send buffer. */
const FLUSH_BEFORE_RESET_MS = 25;

// ---------------------------------------------------------------------------
// Base server
// ---------------------------------------------------------------------------

export abstract class MockTlsServer {
  /** Every HTTP request that reached the application layer. */
  readonly requests: CapturedRequest[] = [];
  /**
   * Decrypted bytes received on all connections, whether or not they form an HTTP
   * request. Zero proves more than empty `requests`: a request that was cut off
   * before its end is not captured there.
   */
  receivedBytes = 0;
  private readonly server: https.Server;
  private readonly tcpSockets = new Map<number, Socket>();
  private boundPort: number | undefined;

  constructor(identity: ServerIdentity) {
    this.server = https.createServer(
      {
        cert: identity.chainPem,
        key: identity.leaf.privateKeyPem,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
      },
      (req, res) => {
        this.handle(req, res).catch(() => res.destroy());
      },
    );
    this.server.on('connection', (tcp: Socket) => {
      const port = tcp.remotePort;
      if (port === undefined) return;
      this.tcpSockets.set(port, tcp);
      tcp.once('close', () => this.tcpSockets.delete(port));
    });
    this.server.on('secureConnection', (tlsSocket) => {
      tlsSocket.on('data', (chunk: Buffer) => { this.receivedBytes += chunk.length; });
    });
    // Clients are expected to abort handshakes and connections in fault tests.
    this.server.on('tlsClientError', () => {});
  }

  get port(): number {
    if (this.boundPort === undefined) throw new Error('mock server is not running');
    return this.boundPort;
  }

  get connectTarget(): { address: string; port: number } {
    return { address: '127.0.0.1', port: this.port };
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.boundPort = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    if (this.boundPort === undefined) return;
    this.boundPort = undefined;
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections();
    for (const tcp of this.tcpSockets.values()) tcp.destroy();
    await closed;
  }

  /** Clears captured requests and the byte count. */
  reset(): void {
    this.requests.length = 0;
    this.receivedBytes = 0;
  }

  /** Resolves once every client has disconnected, so that nothing can still arrive when a test counts bytes. */
  async allClientsGone(): Promise<void> {
    while (this.tcpSockets.size > 0) await sleep(5);
  }

  protected abstract respond(captured: CapturedRequest, res: ServerResponse): Promise<void>;

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(bodyText) as Record<string, unknown>;
    } catch {
      // Left empty; tests that care assert on bodyText.
    }
    const captured: CapturedRequest = {
      method: req.method ?? '', path: req.url ?? '', headers: req.headers, bodyText, json,
    };
    this.requests.push(captured);
    await this.respond(captured, res);
  }

  /** Sends a real TCP RST where the platform allows it, else drops without TLS close_notify. */
  protected resetConnection(res: ServerResponse): void {
    const tls = res.socket;
    const tcp = tls?.remotePort === undefined ? undefined : this.tcpSockets.get(tls.remotePort);
    try {
      tcp?.resetAndDestroy();
    } catch {
      // The TCP handle may be owned by the TLS layer; the destroy below still cuts the stream.
    }
    tls?.destroy();
  }
}

// ---------------------------------------------------------------------------
// LLM API servers
// ---------------------------------------------------------------------------

interface ResolvedResponse {
  model: string;
  textChunks: string[];
  usage: MockUsage;
  requestSeq: number;
}

interface UnauthorizedBarrier {
  count: number;
  /** 401 answers that are still to come before `open` resolves. */
  due: number;
  sent: number;
  open: Promise<void>;
  release: () => void;
  /** All `count` answers have been sent. */
  finish: () => void;
}

/** Shared behaviour queue, faults and SSE pump; subclasses supply the wire format. */
abstract class LlmMockServer extends MockTlsServer {
  /** Used when the queue is empty. */
  defaultBehavior: MockBehavior = {};
  /** Status and credential of every answer, in the order they were sent. */
  readonly responses: Array<{ status: number; credential: string | undefined }> = [];
  private readonly queue: MockBehavior[] = [];
  private unauthorizedBarrier: UnauthorizedBarrier | undefined;

  /**
   * Holds the next `count` 401 answers until all of them are due. Resolves when
   * the last one has been sent, so a test can rely on every client having been
   * refused before anything else happens.
   */
  holdUnauthorized(count: number): Promise<void> {
    const barrier = { due: count, sent: 0, count } as UnauthorizedBarrier;
    barrier.open = new Promise((resolve) => { barrier.release = resolve; });
    this.unauthorizedBarrier = barrier;
    return new Promise((resolve) => { barrier.finish = resolve; });
  }

  /** Each queued behaviour applies to exactly one request, in order. */
  enqueue(...behaviors: MockBehavior[]): void {
    this.queue.push(...behaviors);
  }

  /** Clears captures, behaviours and a pending barrier. */
  override reset(): void {
    super.reset();
    this.responses.length = 0;
    this.queue.length = 0;
    this.defaultBehavior = {};
    this.unauthorizedBarrier?.release();
    this.unauthorizedBarrier?.finish();
    this.unauthorizedBarrier = undefined;
  }

  protected abstract readonly paths: readonly string[];
  protected abstract credentialOf(req: CapturedRequest): string | undefined;
  protected isAccepted(credential: string | undefined): boolean {
    return credential !== undefined;
  }
  protected abstract errorBody(message: string): unknown;
  protected abstract jsonBody(path: string, r: ResolvedResponse): unknown;
  /** Complete SSE events before, for and after the text deltas; `terminal` ends the stream. */
  protected abstract sseEvents(path: string, r: ResolvedResponse): {
    head: string[];
    deltas: string[];
    tail: string[];
    terminal: string;
  };

  protected async respond(req: CapturedRequest, res: ServerResponse): Promise<void> {
    const b = this.queue.shift() ?? this.defaultBehavior;
    const credential = this.credentialOf(req);
    const known = req.method === 'POST' && this.paths.includes(req.path);
    const errorStatus = b.errorStatus ?? (!known ? 404 : this.isAccepted(credential) ? undefined : 401);
    res.once('finish', () => { this.responses.push({ status: errorStatus ?? 200, credential }); });
    if (errorStatus === 401 && this.unauthorizedBarrier) {
      const barrier = this.unauthorizedBarrier;
      res.once('finish', () => { if (++barrier.sent === barrier.count) barrier.finish(); });
      if (--barrier.due === 0) {
        this.unauthorizedBarrier = undefined;
        barrier.release();
      }
      await barrier.open;
    }
    if (errorStatus !== undefined) {
      const echoed = b.echoCredential ? ` credential was: ${credential ?? ''}` : '';
      if (b.echoCredential) res.setHeader('x-debug-credential', credential ?? '');
      return this.sendJson(res, errorStatus, this.errorBody(`upstream error ${errorStatus}.${echoed}`), b);
    }

    const resolved: ResolvedResponse = {
      model: b.model ?? String(req.json.model ?? ''),
      textChunks: b.textChunks ?? DEFAULT_TEXT_CHUNKS,
      usage: { ...DEFAULT_USAGE, ...b.usage },
      requestSeq: this.requests.length,
    };
    if (req.json.stream === true) {
      return this.sendSse(res, req.path, resolved, b, credential ?? '');
    }
    this.sendJson(res, 200, JSON.parse(replaceUsage(JSON.stringify(this.jsonBody(req.path, resolved)), b.rawUsage)), b);
  }

  private sendJson(res: ServerResponse, status: number, body: unknown, b: MockBehavior): void {
    const raw = Buffer.from(JSON.stringify(body));
    const payload = b.gzip ? gzipSync(raw) : raw;
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': payload.length,
      ...(b.gzip ? { 'content-encoding': 'gzip' } : {}),
    });
    res.end(payload);
  }

  private async sendSse(
    res: ServerResponse,
    path: string,
    resolved: ResolvedResponse,
    b: MockBehavior,
    credential: string,
  ): Promise<void> {
    // No content-length: Node uses chunked transfer encoding, one HTTP chunk per write.
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      ...(b.gzip ? { 'content-encoding': 'gzip' } : {}),
    });
    if (b.gzip) {
      res.end(gzipSync(this.sseTranscript(path, resolved)));
      return;
    }
    const write = async (event: string): Promise<void> => {
      const bytes = Buffer.from(replaceUsage(event, b.rawUsage));
      const step = b.splitWriteBytes ?? bytes.length;
      for (let at = 0; at < bytes.length; at += step) {
        await new Promise<void>((resolve) => res.write(bytes.subarray(at, at + step), () => resolve()));
      }
      if (b.chunkDelayMs) await sleep(b.chunkDelayMs);
    };

    const { head, deltas, tail, terminal } = this.sseEvents(path, resolved);
    for (const event of head) await write(event);
    if (b.keepaliveBytes) {
      await write(KEEPALIVE_COMMENT.repeat(Math.ceil(b.keepaliveBytes / KEEPALIVE_COMMENT.length)));
    }
    for (let sent = 0; sent <= deltas.length; sent++) {
      if (sent === b.resetAfterDeltas) {
        await sleep(FLUSH_BEFORE_RESET_MS);
        return this.resetConnection(res);
      }
      if (sent === b.errorEventAfterDeltas) {
        const body = this.errorBody(`overloaded; credential was: ${credential}`);
        await write(`event: error\ndata: ${JSON.stringify(body)}\n\n`);
        res.end();
        return;
      }
      if (sent < deltas.length) await write(deltas[sent]!);
    }
    for (const event of tail) await write(event);
    if (!b.omitTerminalEvent) await write(terminal);
    res.end();
  }

  private sseTranscript(path: string, resolved: ResolvedResponse): string {
    const { head, deltas, tail, terminal } = this.sseEvents(path, resolved);
    return [...head, ...deltas, ...tail, terminal].join('');
  }
}

export class AnthropicMockServer extends LlmMockServer {
  protected readonly paths = ['/v1/messages'];

  protected credentialOf(req: CapturedRequest): string | undefined {
    const key = req.headers['x-api-key'];
    return typeof key === 'string' ? key : undefined;
  }

  protected errorBody(message: string): unknown {
    return { type: 'error', error: { type: 'api_error', message } };
  }

  private inputUsage(usage: MockUsage) {
    return {
      input_tokens: usage.freshInputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: usage.cachedInputTokens,
    };
  }

  protected jsonBody(_path: string, r: ResolvedResponse): unknown {
    return {
      id: `msg_mock_${r.requestSeq}`,
      type: 'message',
      role: 'assistant',
      model: r.model,
      content: [{ type: 'text', text: r.textChunks.join('') }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { ...this.inputUsage(r.usage), output_tokens: r.usage.outputTokens },
    };
  }

  protected sseEvents(_path: string, r: ResolvedResponse) {
    const event = (type: string, fields: object): string =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
    return {
      head: [
        event('message_start', {
          message: {
            id: `msg_mock_${r.requestSeq}`,
            type: 'message',
            role: 'assistant',
            model: r.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { ...this.inputUsage(r.usage), output_tokens: 1 },
          },
        }),
        event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      ],
      deltas: r.textChunks.map((text) =>
        event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })),
      tail: [
        event('content_block_stop', { index: 0 }),
        event('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: r.usage.outputTokens },
        }),
      ],
      terminal: event('message_stop', {}),
    };
  }
}

/** The same API behind OAuth2: accepts only bearer tokens that `tokens` issued and still honours. */
export class OAuthAnthropicMockServer extends AnthropicMockServer {
  constructor(identity: ServerIdentity, private readonly tokens: MockOAuthTokenServer) {
    super(identity);
  }

  protected override credentialOf(req: CapturedRequest): string | undefined {
    return /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  }

  protected override isAccepted(credential: string | undefined): boolean {
    return credential !== undefined && this.tokens.isAccessTokenValid(credential);
  }
}

export class OpenAiMockServer extends LlmMockServer {
  protected readonly paths = ['/v1/chat/completions', '/v1/responses'];

  /** The `store` field of every captured request, in order (`undefined` if absent). */
  get receivedStoreFields(): unknown[] {
    return this.requests.map((req) => req.json.store);
  }

  protected credentialOf(req: CapturedRequest): string | undefined {
    return /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  }

  protected errorBody(message: string): unknown {
    return { error: { message, type: 'server_error', param: null, code: null } };
  }

  private chatUsage(usage: MockUsage) {
    const promptTokens = usage.freshInputTokens + usage.cachedInputTokens;
    return {
      prompt_tokens: promptTokens,
      completion_tokens: usage.outputTokens,
      total_tokens: promptTokens + usage.outputTokens,
      prompt_tokens_details: { cached_tokens: usage.cachedInputTokens },
    };
  }

  private responseObject(r: ResolvedResponse, status: 'in_progress' | 'completed') {
    const inputTokens = r.usage.freshInputTokens + r.usage.cachedInputTokens;
    const done = status === 'completed';
    return {
      id: `resp_mock_${r.requestSeq}`,
      object: 'response',
      status,
      model: r.model,
      output: done
        ? [{
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: r.textChunks.join(''), annotations: [] }],
          }]
        : [],
      usage: done
        ? {
            input_tokens: inputTokens,
            input_tokens_details: { cached_tokens: r.usage.cachedInputTokens },
            output_tokens: r.usage.outputTokens,
            total_tokens: inputTokens + r.usage.outputTokens,
          }
        : null,
    };
  }

  protected jsonBody(path: string, r: ResolvedResponse): unknown {
    if (path === '/v1/responses') return this.responseObject(r, 'completed');
    return {
      id: `chatcmpl_mock_${r.requestSeq}`,
      object: 'chat.completion',
      model: r.model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: r.textChunks.join('') },
        finish_reason: 'stop',
      }],
      usage: this.chatUsage(r.usage),
    };
  }

  protected sseEvents(path: string, r: ResolvedResponse) {
    if (path === '/v1/responses') {
      const event = (type: string, fields: object): string =>
        `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
      return {
        head: [event('response.created', { response: this.responseObject(r, 'in_progress') })],
        deltas: r.textChunks.map((delta) =>
          event('response.output_text.delta', { output_index: 0, content_index: 0, delta })),
        tail: [],
        // As the real API does: no `[DONE]` after it.
        terminal: event('response.completed', { response: this.responseObject(r, 'completed') }),
      };
    }
    const chunk = (choices: unknown[], usage: unknown = null): string => `data: ${JSON.stringify({
      id: `chatcmpl_mock_${r.requestSeq}`,
      object: 'chat.completion.chunk',
      model: r.model,
      choices,
      usage,
    })}\n\n`;
    return {
      head: [chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])],
      deltas: r.textChunks.map((content) => chunk([{ index: 0, delta: { content }, finish_reason: null }])),
      tail: [
        chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
        chunk([], this.chatUsage(r.usage)),
      ],
      terminal: 'data: [DONE]\n\n',
    };
  }
}

// ---------------------------------------------------------------------------
// OAuth2 token server
// ---------------------------------------------------------------------------

/** One token response. Omitted fields give a normal, successful response. */
export interface MockOAuthBehavior {
  /** Lifetime of the new access token. Default one hour. */
  expiresInSeconds?: number;
  /** Pause after the old refresh token was spent and before the answer. */
  delayMs?: number;
  /** Refuse with this status, without spending the refresh token. */
  errorStatus?: number;
  /** Put the refresh token and client secret into the error body and a header. */
  echoSecret?: boolean;
  /** After the refresh token was spent, reset the TCP connection instead of answering. */
  resetConnection?: boolean;
  /** Awaited before the answer, after the old refresh token was spent. */
  hold?: Promise<void>;
  gzip?: boolean;
  /** Answer 302 to this location, without spending the refresh token. */
  redirectLocation?: string;
  /** Replaces the JSON body of a successful answer. */
  rawBody?: string;
}

export interface MockOAuthClient {
  clientId?: string;
  clientSecret?: string;
}

export interface IssuedTokens extends MockOAuthClient {
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
}

const TOKEN_PATH_CONTENT_TYPES: Readonly<Record<string, string | undefined>> = {
  [CLOUD_IAM_TOKEN_PATH]: 'application/x-www-form-urlencoded',
  [CONSUMER_OAUTH_TOKEN_PATH]: 'application/json',
};

/** Every refresh token works once: redeeming `R_n` ends it and issues `A_{n+1}`, `R_{n+1}`. */
export class MockOAuthTokenServer extends MockTlsServer {
  defaultBehavior: MockOAuthBehavior = {};
  /** Refresh tokens presented a second time. Empty as long as nobody double-spends. */
  readonly replayedRefreshTokens: string[] = [];
  private readonly queue: MockOAuthBehavior[] = [];
  private readonly accessTokens = new Map<string, number>();
  private readonly refreshTokens = new Map<string, MockOAuthClient>();
  private readonly spent = new Set<string>();
  private issued = 0;

  enqueue(...behaviors: MockOAuthBehavior[]): void {
    this.queue.push(...behaviors);
  }

  /** Clears captures and behaviours. Issued tokens stay valid. */
  override reset(): void {
    super.reset();
    this.queue.length = 0;
    this.replayedRefreshTokens.length = 0;
    this.defaultBehavior = {};
  }

  /** The first token pair, as a login or an IAM console would hand it out. */
  issue(client: MockOAuthClient = {}, expiresInSeconds = 3600): IssuedTokens {
    const suffix = `${++this.issued}-${randomBytes(8).toString('hex')}`;
    const tokens = {
      accessToken: `at-SUPERSECRET-${suffix}`,
      refreshToken: `rt-SUPERSECRET-${suffix}`,
      expiresAtMs: Date.now() + expiresInSeconds * 1000,
    };
    this.accessTokens.set(tokens.accessToken, tokens.expiresAtMs);
    this.refreshTokens.set(tokens.refreshToken, client);
    return { ...client, ...tokens };
  }

  isAccessTokenValid(token: string): boolean {
    return (this.accessTokens.get(token) ?? 0) > Date.now();
  }
  revokeAccessToken(token: string): void {
    this.accessTokens.delete(token);
  }
  expireAccessToken(token: string): void {
    if (this.accessTokens.has(token)) this.accessTokens.set(token, Date.now() - 1);
  }

  /** The parameters of a captured request, whichever encoding it used. */
  static params(req: CapturedRequest): Record<string, unknown> {
    return req.headers['content-type'] === 'application/x-www-form-urlencoded'
      ? Object.fromEntries(new URLSearchParams(req.bodyText))
      : req.json;
  }

  protected async respond(req: CapturedRequest, res: ServerResponse): Promise<void> {
    const b = this.queue.shift() ?? this.defaultBehavior;
    const { grant_type: grantType, refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret } =
      MockOAuthTokenServer.params(req);
    const refuse = (status: number, error: string): void => {
      const echoed = b.echoSecret ? { refresh_token: refreshToken, client_secret: clientSecret } : {};
      if (b.echoSecret) res.setHeader('x-debug-credential', `${String(refreshToken)} ${String(clientSecret)}`);
      this.answer(res, status, JSON.stringify({ error, ...echoed }), b);
    };

    if (b.redirectLocation !== undefined) {
      res.writeHead(302, { location: b.redirectLocation });
      res.end();
      return;
    }
    if (b.errorStatus !== undefined) return refuse(b.errorStatus, 'server_error');
    const contentType = TOKEN_PATH_CONTENT_TYPES[req.path];
    if (req.method !== 'POST' || contentType === undefined) return refuse(404, 'not_found');
    if (req.headers['content-type'] !== contentType) return refuse(415, 'unsupported_media_type');
    if (grantType !== 'refresh_token' || typeof refreshToken !== 'string') return refuse(400, 'invalid_request');
    const client = this.refreshTokens.get(refreshToken);
    if (!client) {
      if (this.spent.has(refreshToken)) this.replayedRefreshTokens.push(refreshToken);
      return refuse(400, 'invalid_grant');
    }
    if (client.clientId !== clientId || client.clientSecret !== clientSecret) return refuse(401, 'invalid_client');

    this.refreshTokens.delete(refreshToken);
    this.spent.add(refreshToken);
    const expiresIn = b.expiresInSeconds ?? 3600;
    const next = this.issue(client, expiresIn);
    if (b.delayMs) await sleep(b.delayMs);
    if (b.resetConnection) return this.resetConnection(res);
    await b.hold;
    this.answer(res, 200, b.rawBody ?? JSON.stringify({
      token_type: 'Bearer', access_token: next.accessToken, refresh_token: next.refreshToken, expires_in: expiresIn,
    }), b);
  }

  private answer(res: ServerResponse, status: number, body: string, b: MockOAuthBehavior): void {
    const payload = b.gzip ? gzipSync(body) : Buffer.from(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': payload.length,
      ...(b.gzip ? { 'content-encoding': 'gzip' } : {}),
    });
    res.end(payload);
  }
}

// ---------------------------------------------------------------------------
// Attack servers
// ---------------------------------------------------------------------------

/**
 * Anthropic look-alike behind the rogue CA (RT-01). `requests` staying empty
 * proves that no HTTP byte, and so no API key, reached the attacker.
 */
export class RogueMitmServer extends AnthropicMockServer {}

/** Valid trusted certificate, but every response is a cross-origin redirect (RT-02). */
export class RedirectTrapServer extends MockTlsServer {
  static readonly LOCATION = 'https://evil.local/steal';

  protected async respond(_req: CapturedRequest, res: ServerResponse): Promise<void> {
    res.writeHead(302, { location: RedirectTrapServer.LOCATION });
    res.end();
  }
}

// ---------------------------------------------------------------------------
// Cluster
// ---------------------------------------------------------------------------

export class MockUpstreamCluster {
  readonly trustBundle: UpstreamTlsTrustBundle;
  readonly anthropic: AnthropicMockServer;
  readonly openai: OpenAiMockServer;
  /** Serves the expired leaf from the trusted intermediate (RT-20b). */
  readonly expiredAnthropic: AnthropicMockServer;
  readonly rogue: RogueMitmServer;
  readonly redirectTrap: RedirectTrapServer;
  readonly oauthTokenServer: MockOAuthTokenServer;
  /** Token server look-alike behind the rogue CA. */
  readonly rogueOAuth: MockOAuthTokenServer;
  readonly cloudIam: OAuthAnthropicMockServer;
  readonly consumerOAuth: OAuthAnthropicMockServer;
  /** Genuine in everything but the SCTs in their certificates. */
  readonly badSct: Readonly<Record<BadSctIdentityName, MockTlsServer>>;

  private constructor(readonly fixtures: CaFixtures) {
    this.trustBundle = buildTlsTrustBundle(fixtures);
    this.anthropic = new AnthropicMockServer(fixtures.trusted.anthropic);
    this.openai = new OpenAiMockServer(fixtures.trusted.openai);
    this.expiredAnthropic = new AnthropicMockServer(fixtures.trusted.expiredAnthropic);
    this.rogue = new RogueMitmServer(fixtures.rogue.anthropic);
    this.redirectTrap = new RedirectTrapServer(fixtures.trusted.anthropic);
    this.oauthTokenServer = new MockOAuthTokenServer(fixtures.trusted.oauthToken);
    this.rogueOAuth = new MockOAuthTokenServer(fixtures.rogue.oauthToken);
    this.cloudIam = new OAuthAnthropicMockServer(fixtures.trusted.cloudIam, this.oauthTokenServer);
    this.consumerOAuth = new OAuthAnthropicMockServer(fixtures.trusted.anthropic, this.oauthTokenServer);
    const { badSct } = fixtures;
    this.badSct = {
      noSctAnthropic: new AnthropicMockServer(badSct.noSctAnthropic),
      singleSctAnthropic: new AnthropicMockServer(badSct.singleSctAnthropic),
      forgedSctAnthropic: new AnthropicMockServer(badSct.forgedSctAnthropic),
      noSctOAuth: new MockOAuthTokenServer(badSct.noSctOAuth),
      forgedSctOAuth: new MockOAuthTokenServer(badSct.forgedSctOAuth),
      wrongCertSctOAuth: new MockOAuthTokenServer(badSct.wrongCertSctOAuth),
    };
  }

  static async start(fixtures: CaFixtures = createCaFixtures()): Promise<MockUpstreamCluster> {
    const cluster = new MockUpstreamCluster(fixtures);
    try {
      await Promise.all(cluster.servers.map((server) => server.start()));
    } catch (error) {
      await cluster.stop();
      throw error;
    }
    return cluster;
  }

  async stop(): Promise<void> {
    await Promise.all(this.servers.map((server) => server.stop()));
  }

  /** Routes each upstream id to its mock; pass `anthropic` to swap in an attack server. */
  connectTargets(
    anthropic: MockTlsServer = this.anthropic,
  ): Record<string, { address: string; port: number }> {
    return {
      [ANTHROPIC_UPSTREAM_ID]: anthropic.connectTarget,
      [OPENAI_UPSTREAM_ID]: this.openai.connectTarget,
      [CLOUD_IAM_UPSTREAM_ID]: this.cloudIam.connectTarget,
      [CONSUMER_OAUTH_UPSTREAM_ID]: this.consumerOAuth.connectTarget,
    };
  }

  /** Routes every token endpoint to the token server; pass another one to swap in an attack. */
  oauthConnectTargets(
    tokenServer: MockTlsServer = this.oauthTokenServer,
  ): Record<string, { address: string; port: number }> {
    return {
      [CLOUD_IAM_UPSTREAM_ID]: tokenServer.connectTarget,
      [CONSUMER_OAUTH_UPSTREAM_ID]: tokenServer.connectTarget,
    };
  }

  private get servers(): MockTlsServer[] {
    return [
      this.anthropic, this.openai, this.expiredAnthropic, this.rogue, this.redirectTrap,
      this.oauthTokenServer, this.rogueOAuth, this.cloudIam, this.consumerOAuth, ...Object.values(this.badSct),
    ];
  }
}
