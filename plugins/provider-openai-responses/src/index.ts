import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

import type {
  AntseedProviderPlugin,
  Provider,
  SerializedHttpRequest,
  SerializedHttpResponse,
  ServiceApiProtocol,
  TokenProvider,
  TokenProviderState,
} from '@antseed/node';
import { SseBlockScanner, isStreamErrorType, parseJsonObject, parseSseBlock } from '@antseed/api-adapter';
import {
  BaseProvider,
  DEFAULT_HTTP_TIMEOUT_MS,
  asJsonObject,
  buildServiceApiProtocols,
  getHeader,
  parseCsv,
  parseNonNegativeNumber,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
  servicesAwaitingReasoning,
  upstreamModelOf,
} from '@antseed/provider-core';
import { announceCodexReasoning, CODEX_LISTING_PROTOCOLS } from './reasoning.js';

const DEFAULT_AUTH_FILE = '~/.codex/auth.json';
const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const DEFAULT_INPUT_PRICE = 10;
const DEFAULT_OUTPUT_PRICE = 10;
const DEFAULT_MAX_CONCURRENCY = 50;
const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = DEFAULT_HTTP_TIMEOUT_MS;
const RESPONSE_PATH_PREFIX = '/v1/responses';
const RELAY_PATH = '/responses';
const AUTH_CLAIM_PATH = 'https://api.openai.com/auth';
const CLIENT_STREAM_REQUESTED_HEADER = 'x-antseed-client-stream-requested';
const SESSION_ID_HEADER = 'session_id';
// Codex itself now sends the hyphenated form.
const CLIENT_SESSION_ID_HEADER = 'session-id';

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return resolve(homedir(), path.slice(2));
  return resolve(path);
}

interface AuthFileShape {
  OPENAI_API_KEY?: unknown;
  tokens?: {
    access_token?: unknown;
    refresh_token?: unknown;
    id_token?: unknown;
    account_id?: unknown;
  };
  last_refresh?: unknown;
}

interface AuthContext {
  accessToken: string;
  refreshToken?: string;
  accountId: string;
  expiresAt?: number;
  idToken?: string;
}

interface LoadedAuthContext {
  auth: AuthContext;
  persisted: AuthFileShape;
}

interface CodexTokenProviderState extends TokenProviderState {
  accountId?: string;
  idToken?: string;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2) return null;
  const payload = parts[1];
  if (!payload) return null;

  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function parseAuthContext(parsed: AuthFileShape, authFilePath: string): AuthContext {
  const accessToken = typeof parsed.tokens?.access_token === 'string'
    ? parsed.tokens.access_token.trim()
    : '';

  if (!accessToken) {
    throw new Error(`Codex auth file at ${authFilePath} is missing tokens.access_token`);
  }

  const payload = decodeJwtPayload(accessToken);
  const jwtAccountId = payload
    && payload[AUTH_CLAIM_PATH]
    && typeof payload[AUTH_CLAIM_PATH] === 'object'
    && !Array.isArray(payload[AUTH_CLAIM_PATH])
    && typeof (payload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] === 'string'
    ? ((payload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] as string).trim()
    : '';
  const authFileAccountId = typeof parsed.tokens?.account_id === 'string'
    ? parsed.tokens.account_id.trim()
    : '';
  const accountId = jwtAccountId || authFileAccountId;

  if (!accountId) {
    throw new Error(
      `Codex auth file at ${authFilePath} is missing tokens.account_id and the JWT lacks ${AUTH_CLAIM_PATH}.chatgpt_account_id`,
    );
  }

  const refreshToken = typeof parsed.tokens?.refresh_token === 'string'
    ? parsed.tokens.refresh_token.trim()
    : undefined;
  const idToken = typeof parsed.tokens?.id_token === 'string'
    ? parsed.tokens.id_token.trim()
    : undefined;
  const expiresAt = getJwtExpiration(accessToken);

  return { accessToken, refreshToken, accountId, expiresAt, idToken };
}

function readAuthContext(authFilePath: string): AuthContext {
  return loadAuthContext(authFilePath).auth;
}

function loadAuthContext(authFilePath: string): LoadedAuthContext {
  const raw = readFileSync(authFilePath, 'utf8');
  const parsed = JSON.parse(raw) as AuthFileShape;
  return {
    auth: parseAuthContext(parsed, authFilePath),
    persisted: parsed,
  };
}

function getJwtExpiration(token: string): number | undefined {
  const payload = decodeJwtPayload(token);
  const exp = payload?.['exp'];
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) {
    return undefined;
  }
  return exp * 1000;
}

function isAuthExpiringSoon(auth: AuthContext): boolean {
  return auth.expiresAt !== undefined && Date.now() >= auth.expiresAt - REFRESH_BUFFER_MS;
}

function writeAuthContext(authFilePath: string, persisted: AuthFileShape, auth: AuthContext): void {
  const next: AuthFileShape = {
    ...persisted,
    tokens: {
      ...persisted.tokens,
      access_token: auth.accessToken,
      ...(auth.refreshToken ? { refresh_token: auth.refreshToken } : {}),
      ...(auth.idToken ? { id_token: auth.idToken } : {}),
      account_id: auth.accountId,
    },
    last_refresh: new Date().toISOString(),
  };

  const tempPath = `${authFilePath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(next, null, 2), 'utf8');
  renameSync(tempPath, authFilePath);
}

async function refreshAuthContext(authFilePath: string): Promise<AuthContext> {
  const { auth: current, persisted } = loadAuthContext(authFilePath);
  if (!current.refreshToken) {
    throw new Error(`Codex auth file at ${authFilePath} is missing tokens.refresh_token`);
  }

  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(OPENAI_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: OPENAI_CLIENT_ID,
      }),
      signal: timeoutSignal,
    });
  } catch (error) {
    if (timeoutSignal.aborted) {
      throw new Error(`OpenAI Codex token refresh timed out after ${FETCH_TIMEOUT_MS}ms`);
    }
    throw error;
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenAI Codex token refresh failed (${response.status}): ${text}`);
  }

  const json = (await response.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    id_token?: unknown;
  };

  const accessToken = typeof json.access_token === 'string' ? json.access_token.trim() : '';
  const refreshToken = typeof json.refresh_token === 'string'
    ? json.refresh_token.trim()
    : current.refreshToken;
  const idToken = typeof json.id_token === 'string' ? json.id_token.trim() : current.idToken;

  if (!accessToken) {
    throw new Error('OpenAI Codex token refresh response missing access_token');
  }

  const refreshed: AuthContext = {
    accessToken,
    refreshToken,
    accountId: extractAccountIdFromTokens(accessToken, idToken, current.accountId),
    expiresAt: getExpiresAtFromRefreshResponse(accessToken, json.expires_in),
    ...(idToken ? { idToken } : {}),
  };

  writeAuthContext(authFilePath, persisted, refreshed);
  return refreshed;
}

function getExpiresAtFromRefreshResponse(accessToken: string, expiresIn: unknown): number | undefined {
  if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Date.now() + expiresIn * 1000;
  }
  return getJwtExpiration(accessToken);
}

function extractAccountIdFromTokens(accessToken: string, idToken: string | undefined, fallbackAccountId: string): string {
  const accessPayload = decodeJwtPayload(accessToken);
  const accessAccountId = accessPayload
    && accessPayload[AUTH_CLAIM_PATH]
    && typeof accessPayload[AUTH_CLAIM_PATH] === 'object'
    && !Array.isArray(accessPayload[AUTH_CLAIM_PATH])
    && typeof (accessPayload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] === 'string'
    ? ((accessPayload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] as string).trim()
    : '';

  if (accessAccountId) return accessAccountId;

  if (idToken) {
    const idPayload = decodeJwtPayload(idToken);
    const idAccountId = idPayload
      && idPayload[AUTH_CLAIM_PATH]
      && typeof idPayload[AUTH_CLAIM_PATH] === 'object'
      && !Array.isArray(idPayload[AUTH_CLAIM_PATH])
      && typeof (idPayload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] === 'string'
      ? ((idPayload[AUTH_CLAIM_PATH] as Record<string, unknown>)['chatgpt_account_id'] as string).trim()
      : '';
    if (idAccountId) return idAccountId;
  }

  return fallbackAccountId;
}

// The request to relay, and what the answer needs to look like the one the
// client asked for: one JSON body if it did not stream, and the `instructions`
// moved into `input` given back.
type PreparedRequest = { request: SerializedHttpRequest; forcedStream: boolean; movedInstructions?: string };

// A complete upstream answer, shaped for the client.
function finishResponse(response: SerializedHttpResponse, prepared: PreparedRequest): SerializedHttpResponse {
  if (prepared.forcedStream) return collapseResponsesSseResponse(response, prepared.movedInstructions);
  if (prepared.movedInstructions === undefined) return response;
  return { ...response, body: sseInstructionsRestorer(prepared.movedInstructions)(response.body, true) };
}

function prepareRequestBody(
  request: SerializedHttpRequest,
  serviceRewriteMap: Record<string, string> | undefined,
): PreparedRequest {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return { request, forcedStream: false };
  }

  const normalizedPath = request.path.split('?')[0] ?? request.path;
  if (normalizedPath !== RESPONSE_PATH_PREFIX) {
    return { request, forcedStream: false };
  }

  try {
    const parsed = JSON.parse(new TextDecoder().decode(request.body)) as Record<string, unknown>;
    parsed.store ??= false;
    const clientStreamRequested = parseClientStreamRequestedHeader(request.headers);
    const forcedStream = clientStreamRequested === false || parsed.stream !== true;
    parsed.stream = true;

    const requestedService = (parsed.model ?? parsed.service) as string | undefined;
    if (serviceRewriteMap && typeof requestedService === 'string' && requestedService.trim().length > 0) {
      const rewritten = serviceRewriteMap[requestedService.trim().toLowerCase()];
      if (rewritten && rewritten.trim().length > 0) {
        parsed.model = rewritten.trim();
      }
    }

    if (parsed.service !== undefined && parsed.model === undefined) {
      parsed.model = parsed.service;
    }
    delete parsed.service;

    // Strip parameters the upstream backend doesn't support. `max_output_tokens`
    // is supported and must pass through: it is the caller's only bound on a
    // runaway answer.
    delete parsed.metadata;
    delete parsed.user;
    delete parsed.temperature;
    delete parsed.top_p;

    // The backend routes a conversation to its prompt cache by the `session_id`
    // header; `prompt_cache_key` in the body alone gets no cache hits. Codex sends
    // both with the same id, so a body key becomes the header when the client sent
    // no session header of its own. The session is the client's to name: without a
    // key or a header the request goes out with none, as it would to the backend
    // directly.
    const promptCacheKey = typeof parsed.prompt_cache_key === 'string' ? parsed.prompt_cache_key.trim() : '';
    const clientSessionId = getHeader(request.headers, SESSION_ID_HEADER).trim()
      || getHeader(request.headers, CLIENT_SESSION_ID_HEADER).trim();
    const sessionFromCacheKey = promptCacheKey.length > 0 && clientSessionId.length === 0;
    const movedInstructions = normalizeInput(parsed, clientSessionId.length > 0 || promptCacheKey.length > 0);
    // A blank session header the key replaces goes too.
    const headers = sessionFromCacheKey
      ? withoutHeaders(request.headers, CLIENT_STREAM_REQUESTED_HEADER, SESSION_ID_HEADER, CLIENT_SESSION_ID_HEADER)
      : withoutHeaders(request.headers, CLIENT_STREAM_REQUESTED_HEADER);
    if (sessionFromCacheKey) headers[SESSION_ID_HEADER] = promptCacheKey;

    return {
      request: {
        ...request,
        headers,
        body: new TextEncoder().encode(JSON.stringify(parsed)),
      },
      forcedStream,
      ...(movedInstructions !== undefined ? { movedInstructions } : {}),
    };
  } catch {
    return { request, forcedStream: false };
  }
}

// Shapes `input` the way this backend takes it, and returns the `instructions`
// it moved into `input`, so the response can echo them as the client sent them.
function normalizeInput(body: Record<string, unknown>, hasSession: boolean): string | undefined {
  // The backend refuses a string `input` ("Input must be a list").
  if (typeof body.input === 'string') {
    body.input = [{ role: 'user', content: body.input }];
  }
  const instructions = body.instructions;
  if (typeof instructions !== 'string' || instructions.length === 0) return undefined;
  // Without a session the backend caches nothing, so there is nothing to gain.
  if (!hasSession) return undefined;
  // A stored or chained response keeps its `instructions` to its own turn; as an
  // input message they would carry into every response that continues from it.
  // A null id chains nothing.
  if (body.store === true || body.previous_response_id != null || body.conversation != null) return undefined;
  // An `input` that is neither a string nor a list goes to the backend to refuse,
  // with its `instructions`, so nothing the client sent is lost.
  const input = body.input;
  if (input !== undefined && !Array.isArray(input)) return undefined;
  // On gpt-6.2 the backend leaves `instructions` out of the prompt it caches, so
  // no turn after the first reads them from the cache. A leading developer
  // message means the same, is cached, and is how Codex sends its system prompt.
  delete body.instructions;
  body.input = [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] }, ...(input ?? [])];
  return instructions;
}

// A Response object echoes the request's `instructions`; give back the ones the
// request sent before they were moved into `input`.
function withInstructions(body: Record<string, unknown>, instructions: string): Record<string, unknown> {
  return body.object === 'response' || 'instructions' in body ? { ...body, instructions } : body;
}

// One SSE event (its lines without the blank line that ends it). A Response
// object's JSON may span several `data:` lines; they join with newlines.
function restoreInstructionsInSseEvent(block: string, instructions: string): string {
  const eol = /\r\n|\r|\n/.exec(block)?.[0] ?? '\n';
  const lines = block.split(/\r\n|\r|\n/);
  const dataIndexes = lines.flatMap((line, index) => (line.startsWith('data:') ? [index] : []));
  if (dataIndexes.length === 0) return block;
  const data = dataIndexes.map((index) => lines[index]!.slice('data:'.length).replace(/^ /, '')).join('\n');
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    const nested = parsed.response;
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return block;
    const restored = withInstructions(nested as Record<string, unknown>, instructions);
    if (restored === nested) return block;
    // The rewritten JSON goes on the first data line; the event's other fields keep their place.
    const dataLines = new Set(dataIndexes);
    const first = dataIndexes[0]!;
    return lines
      .flatMap((line, index) => {
        if (index === first) return [`data: ${JSON.stringify({ ...parsed, response: restored })}`];
        return dataLines.has(index) ? [] : [line];
      })
      .join(eol);
  } catch {
    return block;
  }
}

// Restores moved `instructions` in the Response objects of an SSE stream, one
// whole event at a time, however the stream is cut into chunks. Lines end in
// LF, CRLF or CR, and a blank line ends an event. Scanning resumes where the
// previous chunk stopped.
function sseInstructionsRestorer(instructions: string): (data: Uint8Array, done: boolean) => Uint8Array {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const lineEnd = /\r\n|\r|\n/g;
  let pending = '';
  let cursor = 0; // where the next scan starts
  let lineStart = 0; // start of the current line
  let lastLineEnd = -1; // start of the line ending that closed the previous line, -1 at an event's start
  return (data, done) => {
    pending += decoder.decode(data, { stream: !done });
    let out = '';
    lineEnd.lastIndex = cursor;
    cursor = pending.length;
    for (let match = lineEnd.exec(pending); match; match = lineEnd.exec(pending)) {
      const end = match.index + match[0].length;
      // A CR at the end of what has arrived may be the first half of a CRLF.
      if (match[0] === '\r' && end === pending.length && !done) {
        cursor = match.index;
        break;
      }
      if (match.index !== lineStart) {
        lastLineEnd = match.index;
        lineStart = end;
        continue;
      }
      // A blank line ends the event: its lines run up to the previous line ending.
      const eventEnd = lastLineEnd === -1 ? 0 : lastLineEnd;
      out += restoreInstructionsInSseEvent(pending.slice(0, eventEnd), instructions) + pending.slice(eventEnd, end);
      pending = pending.slice(end);
      lineEnd.lastIndex = 0;
      cursor = pending.length;
      lineStart = 0;
      lastLineEnd = -1;
    }
    if (done && pending.length > 0) {
      out += restoreInstructionsInSseEvent(pending, instructions);
      pending = '';
      cursor = 0;
      lineStart = 0;
      lastLineEnd = -1;
    }
    return encoder.encode(out);
  };
}

function parseClientStreamRequestedHeader(headers: Record<string, string>): boolean | undefined {
  const value = getHeader(headers, CLIENT_STREAM_REQUESTED_HEADER);
  if (!value) return undefined;
  return value.toLowerCase() === 'true';
}

function withoutHeaders(headers: Record<string, string>, ...names: string[]): Record<string, string> {
  const dropped = new Set(names.map((name) => name.toLowerCase()));
  const next: Record<string, string> = {};
  for (const [headerName, value] of Object.entries(headers)) {
    if (!dropped.has(headerName.toLowerCase())) next[headerName] = value;
  }
  return next;
}

function collapseResponsesSseResponse(
  response: SerializedHttpResponse,
  movedInstructions?: string,
): SerializedHttpResponse {
  const { statusCode } = response;
  // A 204 or 205 carries no body.
  if (statusCode === 204 || statusCode === 205) {
    return response;
  }
  const isSuccess = statusCode >= 200 && statusCode < 300;
  const contentType = getHeader(response.headers, 'content-type').trim().toLowerCase();
  if (!isSuccess && contentType && !contentType.includes('text/event-stream')) {
    return response;
  }
  const text = new TextDecoder().decode(response.body);
  // A failed request's SSE error counts even without a closing blank line.
  let result = parseResponsesSse(isSuccess ? text : `${text}\n\n`);
  if (!isSuccess && result?.statusCode === undefined) {
    return response;
  }
  if (!result) {
    // The request asks for `text/event-stream`, so the relay and the seller
    // treat a 2xx answer without a content type as a stream too.
    const isSse = contentType ? contentType.includes('text/event-stream') : !parseJsonObject(text);
    if (!isSse) {
      return response;
    }
    // A 2xx stream that closed without a terminal event is a truncated answer.
    result = streamFailure({ message: 'Responses stream ended before completion' });
  }
  const body = movedInstructions !== undefined && result.statusCode === undefined
    ? withInstructions(result.body, movedInstructions)
    : result.body;

  return {
    ...response,
    statusCode: isSuccess ? (result.statusCode ?? statusCode) : statusCode,
    headers: {
      ...response.headers,
      'content-type': 'application/json',
    },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function isCollapsibleEvent(event: string): boolean {
  // `response.incomplete` ends a stream that hit `max_output_tokens`; it carries
  // the partial answer like `response.completed`.
  return event === 'response.completed'
    || event === 'response.incomplete'
    || event === 'response.output_item.done'
    || isStreamErrorType(event);
}

function streamFailure(payload: Record<string, unknown>): { body: Record<string, unknown>; statusCode: number } {
  const error = asJsonObject(payload.error) ?? {};
  const message = typeof error.message === 'string'
    ? error.message
    : (typeof payload.message === 'string' ? payload.message : 'Responses stream failed');
  const type = typeof error.type === 'string'
    ? error.type
    : (typeof payload.type === 'string' ? payload.type : 'api_error');
  // A standard Responses `error` event puts `code` and `param` at the top level.
  return {
    body: {
      error: {
        ...(payload.code !== undefined && { code: payload.code }),
        ...(payload.param !== undefined && { param: payload.param }),
        ...error,
        type,
        message,
      },
    },
    statusCode: 502,
  };
}

function parseResponsesSse(text: string): { body: Record<string, unknown>; statusCode?: number } | null {
  // Keyed by the upstream's `output_index`, so a large or sparse index allocates nothing.
  const outputItems = new Map<number, Record<string, unknown>>();

  // SSE lines end in LF, CRLF or a lone CR, and a blank line ends an event.
  const scanner = new SseBlockScanner();
  // Don't flush: an event without its terminating blank line is incomplete.
  for (const block of scanner.push(text.replace(/\r\n?/g, '\n'))) {
    const frame = parseSseBlock(block);
    if (!frame) continue;
    const wireEvent = frame.event?.trim() ?? '';
    if (wireEvent && !isCollapsibleEvent(wireEvent)) continue;

    const data = frame.data.trim();
    const parsed = parseJsonObject(data);
    if (!parsed) {
      // The relay reports a stream cut mid-body (a timeout, a reset) as an
      // `error` event whose data is plain text, and an empty failure still fails.
      if (isStreamErrorType(wireEvent)) {
        return streamFailure(data ? { message: data } : {});
      }
      continue;
    }

    // An event without an `event:` line is named by its payload's `type`.
    const event = wireEvent || (typeof parsed.type === 'string' ? parsed.type : '');
    if (!isCollapsibleEvent(event)) continue;

    if (event === 'response.output_item.done') {
      const item = asJsonObject(parsed.item);
      const outputIndex = parsed.output_index;
      if (typeof outputIndex === 'number' && Number.isInteger(outputIndex) && outputIndex >= 0 && item) {
        outputItems.set(outputIndex, item);
      }
      continue;
    }

    if (isStreamErrorType(event)) {
      const payload = event === 'response.failed'
        ? asJsonObject(parsed.response) ?? parsed
        : parsed;
      return streamFailure(payload);
    }

    const body = asJsonObject(parsed.response);
    if (body) {
      if (outputItems.size > 0 && (!Array.isArray(body.output) || body.output.length === 0)) {
        const output = [...outputItems]
          .sort(([a], [b]) => a - b)
          .map(([, item]) => item);
        return { body: { ...body, output } };
      }
      return { body };
    }

    if (Array.isArray(parsed.output) || typeof parsed.output_text === 'string') {
      return { body: parsed };
    }
  }

  return null;
}

function toRelayPath(path: string): string | null {
  if (!path.startsWith(RESPONSE_PATH_PREFIX)) return null;
  return `${RELAY_PATH}${path.slice(RESPONSE_PATH_PREFIX.length)}`;
}

function buildError(requestId: string, statusCode: number, error: string): SerializedHttpResponse {
  return {
    requestId,
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: new TextEncoder().encode(JSON.stringify({ error })),
  };
}

class CodexAuthTokenProvider implements TokenProvider {
  private authContext: AuthContext | null = null;
  private refreshPromise: Promise<AuthContext> | null = null;

  constructor(private readonly authFilePath: string) {}

  async getToken(): Promise<string> {
    if (!this.authContext) {
      this.authContext = readAuthContext(this.authFilePath);
    }
    if (isAuthExpiringSoon(this.authContext)) {
      this.authContext = await this.refresh();
    }
    return this.authContext.accessToken;
  }

  async forceRefresh(): Promise<string> {
    this.authContext = await this.refresh();
    return this.authContext.accessToken;
  }

  stop(): void {}

  getState(): CodexTokenProviderState {
    return {
      accessToken: this.authContext?.accessToken ?? '',
      ...(this.authContext?.refreshToken ? { refreshToken: this.authContext.refreshToken } : {}),
      ...(this.authContext?.expiresAt ? { expiresAt: this.authContext.expiresAt } : {}),
      ...(this.authContext?.accountId ? { accountId: this.authContext.accountId } : {}),
      ...(this.authContext?.idToken ? { idToken: this.authContext.idToken } : {}),
    };
  }

  private async refresh(): Promise<AuthContext> {
    if (!this.refreshPromise) {
      this.refreshPromise = refreshAuthContext(this.authFilePath).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }
}

class OpenAIResponsesProvider implements Provider {
  readonly name: string;
  readonly services: string[];
  readonly pricing: Provider['pricing'];
  readonly serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;
  readonly serviceCapabilities?: Provider['serviceCapabilities'];
  readonly maxConcurrency: number;

  /** Present when a service waits for its effort list; the host calls it after `init()` (`Provider.fillCapabilities`). */
  readonly fillCapabilities?: () => Promise<void>;

  private readonly inner: BaseProvider;
  private readonly serviceRewriteMap?: Record<string, string>;

  constructor(config: {
    name: string;
    services: string[];
    pricing: Provider['pricing'];
    serviceApiProtocols?: Record<string, ServiceApiProtocol[]>;
    serviceCapabilities?: Provider['serviceCapabilities'];
    maxConcurrency: number;
    baseUrl: string;
    authFilePath: string;
    serviceRewriteMap?: Record<string, string>;
  }) {
    this.name = config.name;
    this.services = config.services;
    this.pricing = config.pricing;
    this.serviceApiProtocols = config.serviceApiProtocols;
    this.serviceCapabilities = config.serviceCapabilities;
    this.maxConcurrency = config.maxConcurrency;
    this.serviceRewriteMap = config.serviceRewriteMap;

    const tokenProvider = new CodexAuthTokenProvider(config.authFilePath);
    const relayBaseUrl = `${config.baseUrl.replace(/\/+$/, '')}/codex`;
    const relayAllowedServices = [
      ...config.services,
      ...Object.values(config.serviceRewriteMap ?? {}),
    ];
    this.inner = new BaseProvider({
      name: config.name,
      services: relayAllowedServices,
      pricing: config.pricing,
      ...(config.serviceApiProtocols ? { serviceApiProtocols: config.serviceApiProtocols } : {}),
      ...(config.serviceCapabilities ? { serviceCapabilities: config.serviceCapabilities } : {}),
      relay: {
        baseUrl: relayBaseUrl,
        authHeaderName: 'authorization',
        authHeaderValue: 'Bearer ignored',
        tokenProvider,
        extraHeaders: {
          'accept': 'text/event-stream',
          'openai-beta': 'responses=experimental',
        },
        extraHeadersProvider: async () => {
          const state = tokenProvider.getState() as CodexTokenProviderState | null;
          if (!state?.accountId) {
            return undefined;
          }
          return {
            'chatgpt-account-id': state.accountId,
          };
        },
        maxConcurrency: config.maxConcurrency,
        allowedServices: relayAllowedServices,
        timeoutMs: FETCH_TIMEOUT_MS,
        retryOn401: true,
        retryOn5xx: 3,
        retryBaseDelayMs: 1000,
        retryStatusCodes: [429],
        // The login is the Codex CLI's: a Codex buyer's own agent (`codex_cli_rs/...`) goes on as before.
        forwardClientUserAgent: /^codex/i,
      },
    });

    const capabilities = config.serviceCapabilities;
    if (capabilities && servicesAwaitingReasoning(config.services, config.serviceApiProtocols, capabilities, CODEX_LISTING_PROTOCOLS).length > 0) {
      // The Codex model list names each model's effort levels; fill the lists the seller left unset, with the relay's token and account.
      this.fillCapabilities = async () => {
        const token = await tokenProvider.getToken();
        const accountId = (tokenProvider.getState() as CodexTokenProviderState | null)?.accountId;
        await announceCodexReasoning(
          relayBaseUrl,
          { authorization: `Bearer ${token}`, ...(accountId ? { 'chatgpt-account-id': accountId } : {}) },
          config.services,
          config.serviceApiProtocols,
          capabilities,
          upstreamModelOf(config.serviceRewriteMap),
        );
      };
    }
  }

  async init(): Promise<void> {
    await this.inner.init();
  }

  getCapacity(): { current: number; max: number } {
    return this.inner.getCapacity();
  }

  async handleRequest(req: SerializedHttpRequest): Promise<SerializedHttpResponse> {
    const prepared = this.prepareRequest(req);
    if ('response' in prepared) {
      return prepared.response;
    }
    return finishResponse(await this.inner.handleRequest(prepared.request), prepared);
  }

  async handleRequestStream(
    req: SerializedHttpRequest,
    callbacks: Parameters<NonNullable<Provider['handleRequestStream']>>[1],
  ): Promise<SerializedHttpResponse> {
    const prepared = this.prepareRequest(req);
    if ('response' in prepared) {
      callbacks.onResponseStart(prepared.response);
      callbacks.onResponseChunk({
        requestId: prepared.response.requestId,
        data: prepared.response.body,
        done: true,
      });
      return prepared.response;
    }
    if (prepared.forcedStream) {
      return finishResponse(await this.inner.handleRequest(prepared.request), prepared);
    }
    const { movedInstructions } = prepared;
    if (movedInstructions === undefined) {
      return this.inner.handleRequestStream!(prepared.request, callbacks);
    }
    const restore = sseInstructionsRestorer(movedInstructions);
    const response = await this.inner.handleRequestStream!(prepared.request, {
      ...callbacks,
      // The returned promise tells the relay to wait while the buyer's connection drains.
      onResponseChunk: (chunk) => {
        const data = restore(chunk.data, chunk.done);
        if (data.length === 0 && !chunk.done) return undefined;
        return callbacks.onResponseChunk({ ...chunk, data });
      },
    });
    return finishResponse(response, prepared);
  }

  private prepareRequest(req: SerializedHttpRequest): PreparedRequest | { response: SerializedHttpResponse } {
    const normalizedPath = req.path.split('?')[0] ?? req.path;
    const relayPath = toRelayPath(req.path);
    if (!relayPath) {
      return { response: buildError(req.requestId, 404, `Unsupported path: ${normalizedPath}`) };
    }

    const prepared = prepareRequestBody(req, this.serviceRewriteMap);
    return { ...prepared, request: { ...prepared.request, path: relayPath } };
  }
}

const plugin: AntseedProviderPlugin = {
  name: 'openai-responses',
  displayName: 'OpenAI Responses',
  version: '0.1.0',
  type: 'provider',
  description: 'OpenAI Responses provider using Codex backend auth (testing only)',
  configSchema: [
    { key: 'OPENAI_RESPONSES_AUTH_FILE', label: 'Auth File', type: 'string', required: false, default: DEFAULT_AUTH_FILE, description: 'Path to ~/.codex/auth.json' },
    { key: 'OPENAI_RESPONSES_BASE_URL', label: 'Base URL', type: 'string', required: false, default: DEFAULT_BASE_URL, description: 'Codex backend base URL' },
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: DEFAULT_INPUT_PRICE, description: 'Input price in USD per 1M tokens' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: DEFAULT_OUTPUT_PRICE, description: 'Output price in USD per 1M tokens' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Max Concurrency', type: 'number', required: false, default: DEFAULT_MAX_CONCURRENCY, description: 'Max concurrent requests' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Allowed Services', type: 'string[]', required: false, description: 'Service allow-list' },
    { key: 'ANTSEED_SERVICE_ALIAS_MAP_JSON', label: 'Service Alias Map', type: 'string', required: false, description: 'JSON map of announced service -> upstream model name' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON' },
  ],

  createProvider(config: Record<string, string>): Provider {
    const servicePricing = parseServicePricingJson(config['ANTSEED_SERVICE_PRICING_JSON']);
    const pricing: Provider['pricing'] = {
      defaults: {
        inputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_INPUT_USD_PER_MILLION'], 'ANTSEED_INPUT_USD_PER_MILLION', DEFAULT_INPUT_PRICE),
        outputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_OUTPUT_USD_PER_MILLION'], 'ANTSEED_OUTPUT_USD_PER_MILLION', DEFAULT_OUTPUT_PRICE),
        ...(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'] ? { cachedInputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'], 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', 0) } : {}),
      },
      ...(servicePricing ? { services: servicePricing } : {}),
    };

    const maxConcurrency = parseInt(config['ANTSEED_MAX_CONCURRENCY'] ?? String(DEFAULT_MAX_CONCURRENCY), 10);
    if (Number.isNaN(maxConcurrency) || maxConcurrency <= 0) {
      throw new Error('ANTSEED_MAX_CONCURRENCY must be a positive number');
    }

    const allowedServices = parseCsv(config['ANTSEED_ALLOWED_SERVICES']);
    const authFilePath = expandHome(config['OPENAI_RESPONSES_AUTH_FILE']?.trim() || DEFAULT_AUTH_FILE);
    const baseUrl = config['OPENAI_RESPONSES_BASE_URL']?.trim() || DEFAULT_BASE_URL;
    const serviceRewriteMap = parseServiceAliasMap(config['ANTSEED_SERVICE_ALIAS_MAP_JSON']);
    const configuredCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const serviceApiProtocols = buildServiceApiProtocols(allowedServices, 'openai-responses');
    const fillsReasoning = servicesAwaitingReasoning(allowedServices, serviceApiProtocols, configuredCapabilities, CODEX_LISTING_PROTOCOLS).length > 0;
    // Filled in place by `fillCapabilities`, so the provider holds the object even when the seller configured none.
    const serviceCapabilities = configuredCapabilities ?? (fillsReasoning ? {} : undefined);

    return new OpenAIResponsesProvider({
      name: 'openai-responses',
      services: allowedServices,
      pricing,
      ...(serviceApiProtocols ? { serviceApiProtocols } : {}),
      ...(serviceCapabilities ? { serviceCapabilities } : {}),
      maxConcurrency,
      baseUrl,
      authFilePath,
      ...(serviceRewriteMap ? { serviceRewriteMap } : {}),
    });
  },
};

export default plugin;

export type { AuthContext };
export {
  decodeJwtPayload,
  expandHome,
  getJwtExpiration,
  isAuthExpiringSoon,
  readAuthContext,
  refreshAuthContext,
  writeAuthContext,
};
