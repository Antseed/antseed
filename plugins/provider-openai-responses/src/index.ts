import { createHash } from 'node:crypto';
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
import {
  BaseProvider,
  DEFAULT_HTTP_TIMEOUT_MS,
  buildServiceApiProtocols,
  parseCsv,
  parseNonNegativeNumber,
  parseServiceAliasMap,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
} from '@antseed/provider-core';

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
// Set by the seller from the authenticated connection.
const BUYER_PEER_ID_HEADER = 'x-antseed-buyer-peer-id';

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

function prepareRequestBody(
  request: SerializedHttpRequest,
  serviceRewriteMap: Record<string, string> | undefined,
): { request: SerializedHttpRequest; forcedStream: boolean } {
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

    // The backend refuses a string `input` ("Input must be a list").
    if (typeof parsed.input === 'string') {
      parsed.input = [{ role: 'user', content: parsed.input }];
    }
    moveInstructionsIntoInput(parsed);

    // The backend routes a conversation to its prompt cache by the `session_id`
    // header; `prompt_cache_key` in the body alone rarely hits. Codex sends both
    // with the same id, so the header comes from the body key, or, without one,
    // from the conversation's opening.
    let headers = withoutHeader(request.headers, CLIENT_STREAM_REQUESTED_HEADER);
    if (!getHeader(headers, SESSION_ID_HEADER).trim() && !getHeader(headers, CLIENT_SESSION_ID_HEADER).trim()) {
      const promptCacheKey = typeof parsed.prompt_cache_key === 'string' ? parsed.prompt_cache_key.trim() : '';
      const sessionId = promptCacheKey || derivePromptSessionId(parsed, getHeader(headers, BUYER_PEER_ID_HEADER).trim());
      headers = withoutHeader(withoutHeader(headers, SESSION_ID_HEADER), CLIENT_SESSION_ID_HEADER);
      headers[SESSION_ID_HEADER] = sessionId;
    }

    return {
      request: {
        ...request,
        headers,
        body: new TextEncoder().encode(JSON.stringify(parsed)),
      },
      forcedStream,
    };
  } catch {
    return { request, forcedStream: false };
  }
}

// gpt-6.2 models never cache the `instructions` field on this backend, only
// `input`. Codex sends its system prompt as the first developer message of
// `input` and no `instructions`, so do the same.
function moveInstructionsIntoInput(body: Record<string, unknown>): void {
  if (typeof body.instructions !== 'string') return;
  const instructions = body.instructions;
  delete body.instructions;
  if (!instructions) return;

  const input = Array.isArray(body.input) ? body.input : [];
  body.input = [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] }, ...input];
}

// The backend finds a prompt's cache by the `session_id` header alone. Codex
// sends one id per session (a conversation and its sub-agents). Without a client
// id, the conversation's opening stands in for one: everything before the
// model's first reply (system, developer and user messages, and item
// references). It never changes as the conversation grows, and it holds the
// first user message, so conversations of one buyer (a gateway can carry many
// users) with the same tools and system prompt but different first messages get
// their own sessions. Two conversations with the same buyer, tools and opening
// share one. The model is left out: the backend keeps a cache per model within a
// session, so a conversation that switches model keeps its session. The buyer's
// peer id goes first, so buyers of one seller never share a session.
function derivePromptSessionId(body: Record<string, unknown>, buyerPeerId: string): string {
  const input = Array.isArray(body.input) ? body.input : [];
  const opening: string[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') break;
    const { role, type, id, content } = item as Record<string, unknown>;
    if (type === 'item_reference') {
      opening.push(`item_reference\n${String(id ?? '')}`);
      continue;
    }
    if (role !== 'system' && role !== 'developer' && role !== 'user') break;
    opening.push(`${role}\n${messageText(content)}`);
  }
  const hex = createHash('sha256')
    .update(JSON.stringify([buyerPeerId, body.tools ?? null, opening]))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// A message's text, the same whether a client sends it as a string or as text
// parts; other parts (images, files) count by their JSON.
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? null);
  return content
    .map((part) => {
      const record = part && typeof part === 'object' ? (part as Record<string, unknown>) : {};
      return typeof record.text === 'string' && /^(input_text|output_text|text)$/.test(String(record.type))
        ? record.text
        : JSON.stringify(part);
    })
    .join('');
}

function parseClientStreamRequestedHeader(headers: Record<string, string>): boolean | undefined {
  const value = getHeader(headers, CLIENT_STREAM_REQUESTED_HEADER);
  if (!value) return undefined;
  return value.toLowerCase() === 'true';
}

function getHeader(headers: Record<string, string>, name: string): string {
  const normalizedName = name.toLowerCase();
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() === normalizedName) return value;
  }
  return '';
}

function withoutHeader(headers: Record<string, string>, name: string): Record<string, string> {
  const normalizedName = name.toLowerCase();
  const next: Record<string, string> = {};
  for (const [headerName, value] of Object.entries(headers)) {
    if (headerName.toLowerCase() !== normalizedName) next[headerName] = value;
  }
  return next;
}

function collapseResponsesSseResponse(response: SerializedHttpResponse): SerializedHttpResponse {
  const text = new TextDecoder().decode(response.body);
  // An error status, or an answer the upstream sent as JSON after all, is passed on as it is.
  const eventStream = getHeader(response.headers, 'content-type').toLowerCase().includes('text/event-stream')
    || /^(?::|data:|event:|id:|retry:)/.test(text.replace(/^\uFEFF/, '').trimStart());
  if (response.statusCode >= 400 || !eventStream) return response;
  const result = parseResponsesSse(text);
  return {
    ...response,
    statusCode: result.statusCode ?? response.statusCode,
    headers: {
      ...withoutHeader(withoutHeader(response.headers, 'content-length'), 'content-type'),
      'content-type': 'application/json',
    },
    body: new TextEncoder().encode(JSON.stringify(result.body)),
  };
}

/**
 * One SSE line as its field name and value, or null for a comment or a blank line. The space after
 * the colon is optional: one leading space is dropped from the value (WHATWG HTML, server-sent events).
 */
function sseField(line: string): { name: string; value: string } | null {
  if (line === '' || line.startsWith(':')) return null;
  const colon = line.indexOf(':');
  if (colon === -1) return { name: line, value: '' };
  const value = line.slice(colon + 1);
  return { name: line.slice(0, colon), value: value.startsWith(' ') ? value.slice(1) : value };
}

/** What a caller is told when the upstream's stream stopped before its last event. */
const STREAM_CUT_OFF_MESSAGE = 'The upstream ended the stream before the response finished';

/**
 * The Responses error codes that blame the request, not the model: a caller that sends it again gets the same
 * failure, so it gets a 400 (the rules the API adapter uses for a failed answer).
 */
const REQUEST_FAILURE_CODES: ReadonlySet<string> = new Set([
  'invalid_prompt', 'context_length_exceeded', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation',
  'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large',
  'image_too_small', 'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode',
  'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file', 'failed_to_download_image',
  'image_file_not_found',
]);

/** The status a caller gets for a failed stream: a rate limit is a 429, a bad request a 400, any other failure a 502. */
function failedStreamStatus(code: unknown): number {
  if (code === 'rate_limit_exceeded') return 429;
  return typeof code === 'string' && REQUEST_FAILURE_CODES.has(code) ? 400 : 502;
}

/**
 * The upstream's whole stream as the JSON answer a non-stream caller gets, by the API adapter's rules: only events
 * the stream ended with a blank line count (WHATWG: an event pending at the end is discarded), an event's type is
 * its `event` field or else the `type` in its data, and a stream that never reached `response.completed` or
 * `response.incomplete` was cut. What streamed as items and deltas is kept when the last record lists no output.
 */
function parseResponsesSse(text: string): { body: Record<string, unknown>; statusCode?: number } {
  const items = new Map<number, Record<string, unknown>>();
  const asRecord = (value: unknown): Record<string, unknown> | null => (
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  );
  const part = (data: Record<string, unknown>): Record<string, unknown> | null => {
    const item = typeof data.output_index === 'number' ? items.get(data.output_index) : undefined;
    if (!item || typeof data.content_index !== 'number') return null;
    const content = (Array.isArray(item.content) ? item.content : (item.content = [])) as Record<string, unknown>[];
    return content[data.content_index] ?? (content[data.content_index] = {});
  };

  const blocks = text.replace(/\r\n?/g, '\n').split('\n\n');
  // The text after the last blank line never ended: it is not an event.
  blocks.pop();
  for (const block of blocks) {
    const fields = block.split('\n').map(sseField);
    const named = fields.filter((field) => field?.name === 'event').at(-1)?.value.trim();
    const data = fields.filter((field) => field?.name === 'data').map((field) => field!.value).join('\n').trim();
    if (!data || data === '[DONE]') continue;
    let parsed: Record<string, unknown> | null;
    try {
      parsed = asRecord(JSON.parse(data));
    } catch {
      // An `event: error` frame may carry plain text (a relay's message).
      if (named === 'error') return { body: { error: { type: 'server_error', code: null, param: null, message: data } }, statusCode: 502 };
      continue;
    }
    if (!parsed) continue;
    const event = named || (typeof parsed.type === 'string' ? parsed.type : '');

    if (event === 'error') return failedStreamResult(parsed);
    if (event === 'response.failed') return failedStreamResult(asRecord(parsed.response) ?? parsed);
    if (event === 'response.output_item.added' || event === 'response.output_item.done') {
      const item = asRecord(parsed.item);
      if (typeof parsed.output_index === 'number' && item && (event === 'response.output_item.done' || !items.has(parsed.output_index))) {
        items.set(parsed.output_index, { ...item });
      }
      continue;
    }
    if (event === 'response.content_part.added' || event === 'response.content_part.done') {
      const target = part(parsed);
      if (target) Object.assign(target, asRecord(parsed.part) ?? {});
      continue;
    }
    if (event === 'response.output_text.delta' && typeof parsed.delta === 'string') {
      const target = part(parsed);
      if (target) {
        target.type ??= 'output_text';
        target.text = `${typeof target.text === 'string' ? target.text : ''}${parsed.delta}`;
      }
      continue;
    }
    if (event === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string' && typeof parsed.output_index === 'number') {
      const item = items.get(parsed.output_index);
      if (item) item.arguments = `${typeof item.arguments === 'string' ? item.arguments : ''}${parsed.delta}`;
      continue;
    }
    if (event === 'response.completed' || event === 'response.incomplete') {
      const body = asRecord(parsed.response) ?? parsed;
      const listed = Array.isArray(body.output) && body.output.length > 0;
      const built = [...items.keys()].sort((x, y) => x - y).map((key) => items.get(key)!);
      return {
        body: {
          ...body,
          // The event says the answer is incomplete, whether its record repeats the status or not.
          ...(event === 'response.incomplete' ? { status: 'incomplete' } : {}),
          ...(listed ? {} : { output: built }),
        },
      };
    }
  }
  return { body: { error: { type: 'server_error', code: null, param: null, message: STREAM_CUT_OFF_MESSAGE } }, statusCode: 502 };
}

/** A failed stream as an OpenAI error object, with the status its code calls for; a flat `code` and `param` are kept. */
function failedStreamResult(payload: Record<string, unknown>): { body: Record<string, unknown>; statusCode: number } {
  const body = normalizeUpstreamStreamError(payload);
  const error = body.error as Record<string, unknown>;
  return { body, statusCode: failedStreamStatus(error.code ?? error.type) };
}

function normalizeUpstreamStreamError(payload: Record<string, unknown>): Record<string, unknown> {
  const error = payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
    ? payload.error as Record<string, unknown>
    : {};
  const message = typeof error.message === 'string'
    ? error.message
    : (typeof payload.message === 'string' ? payload.message : 'Responses stream failed');
  const code = typeof error.code === 'string' ? error.code : (typeof payload.code === 'string' ? payload.code : null);
  const type = typeof error.type === 'string'
    ? error.type
    : (code !== null && code !== 'rate_limit_exceeded' ? code : (typeof payload.type === 'string' && payload.type !== 'error' ? payload.type : 'api_error'));
  const param = typeof error.param === 'string' || error.param === null ? error.param : (typeof payload.param === 'string' || payload.param === null ? payload.param : null);
  return {
    error: {
      ...error,
      type,
      code,
      param,
      message,
    },
  };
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
      },
    });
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
    const response = await this.inner.handleRequest(prepared.request);
    return prepared.forcedStream ? collapseResponsesSseResponse(response) : response;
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
      return collapseResponsesSseResponse(await this.inner.handleRequest(prepared.request));
    }
    return this.inner.handleRequestStream!(prepared.request, callbacks);
  }

  private prepareRequest(
    req: SerializedHttpRequest,
  ): { request: SerializedHttpRequest; forcedStream: boolean } | { response: SerializedHttpResponse } {
    const normalizedPath = req.path.split('?')[0] ?? req.path;
    const relayPath = toRelayPath(req.path);
    if (!relayPath) {
      return { response: buildError(req.requestId, 404, `Unsupported path: ${normalizedPath}`) };
    }

    const preparedBody = prepareRequestBody(req, this.serviceRewriteMap);
    return {
      request: {
        ...preparedBody.request,
        path: relayPath,
      },
      forcedStream: preparedBody.forcedStream,
    };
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
    const serviceCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const serviceApiProtocols = buildServiceApiProtocols(allowedServices, 'openai-responses');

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
