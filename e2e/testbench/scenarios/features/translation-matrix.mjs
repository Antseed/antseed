// Every client API against a seller that speaks only Chat Completions, through the real SDKs: what each one reads
// for each upstream behaviour the mock can script (`MOCK_SCRIPTS` in lib/mock.mjs), streamed and not. Messages and
// Responses clients are translated by the buyer proxy; a Chat Completions client passes through untouched, so its
// row shows what the upstream said.
//
// The contract each client is held to comes from its API reference and SDK types:
// - Anthropic Messages: `stop_reason` is one of end_turn, max_tokens, stop_sequence, tool_use, pause_turn, refusal
//   (`StopReason` in @anthropic-ai/sdk); a stream reports a failure as an `event: error` frame, which the SDK throws
//   (platform.claude.com/docs/en/build-with-claude/streaming, "Error events"); `input_tokens` excludes
//   `cache_read_input_tokens` (the SDK's `Usage` docs: total input is their sum). Structured output is asked for
//   with `output_config.format` (`{ type: 'json_schema', schema }`) and comes back as JSON in a text block
//   (platform.claude.com/docs/en/build-with-claude/structured-outputs).
// - OpenAI Chat Completions: `finish_reason` stop, length, tool_calls or content_filter; cached tokens in
//   `usage.prompt_tokens_details.cached_tokens`; structured output in `response_format`
//   (`{ type: 'json_schema', json_schema: { name, schema, strict } }`, `ResponseFormatJSONSchema` in openai). The
//   SDK's stream helper throws on a stream that ends with no finish_reason. An OpenAI stream carries a failure as
//   JSON with an `error`, which the SDK throws as an APIError (`core/streaming` in openai); a passed-through stream
//   that fails mid-way ends with the seller relay's own `event: error` frame, whose JSON error the SDK throws the
//   same way.
// - OpenAI Responses: a reply cut at a limit ends `incomplete` with `incomplete_details.reason` max_output_tokens or
//   content_filter, an item is in_progress, completed or incomplete
//   (developers.openai.com/api/reference/resources/responses); a stream that fails ends with `response.failed`,
//   whose `error.code` is one of `ResponseError.code` in openai.
//   Cached tokens in `usage.input_tokens_details.cached_tokens`; structured output in `text.format`
//   (`{ type: 'json_schema', name, schema, strict }`, developers.openai.com/api/docs/guides/structured-outputs).
//
// - Errors: a 429 is a rate limit and a 5xx a server error in both vendors' references; an Anthropic error body is
//   `{ type: 'error', error: { type, message } }` (`ErrorResponse` in @anthropic-ai/sdk), an OpenAI one
//   `{ error: { message, type, param, code } }`, whose `error` the openai SDK keeps as `APIError.error`.
//
// Sellers: `run` drives a Chat Completions seller. scenarios/features/translation-matrix-sellers.mjs drives the same
// cases (`runMatrix`) against a Messages seller and a Responses seller, whose ids start `messages-seller-` and
// `responses-seller-`. A client of its seller's own API passes through untouched, so its row shows what that seller
// said; every other client is translated and held to its own API.
//
// Money: every case is charged by its seller's own `Cost recorded` line, judged against the mock's ledger by the
// seller's billing rules (`chargeChecks`): a whole answer costs what the mock reported at the seller's price, an error
// answer nothing, and a stream that never finished what its seller's API lets the seller bill for it.
//
// Live: the cases in `LIVE_SCRIPTS` are behaviours a real model produces too. Each has a prompt a model can act on
// and checks that hold for any model; the mock adds exact checks (its scripted text, ids and usage, and what the
// upstream was sent). On a testbench started with `--live`, only those cases run, without the `[script:...]` marker.
//
// Selecting cases: `ANTSEED_TESTBENCH_MATRIX` takes a comma-separated list of client names (messages, chat,
// responses), seller names (`chat-seller`, `messages-seller`, `responses-seller`), script names, `stream` or `json`,
// and whole case ids (`[<api>-seller-]<client>-<stream|json>-<script>`). A case runs when its id is listed, or when
// it matches one listed value of each kind given: `messages,tool,parallel` runs the Messages tool cases, streamed and
// not. Unset, every case runs.
import { isDeepStrictEqual } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { ERROR_SCRIPTS, MOCK_USAGE, SCRIPTED, SCRIPTS_BY_API, scriptMarker } from '../../lib/mock.mjs';
import { runAll } from '../../lib/stress.mjs';

export const meta = {
  description: 'Translation matrix: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses clients (the real SDKs) against a Chat Completions seller, streamed and not, for a text reply, one and two tool calls, a reply cut at its limit (also mid tool call, and a cut call its seller called finished), a filtered reply, an unknown finish reason, a stream that fails or stops without finishing, compact SSE, leaked think tags, cached usage, structured output, and an upstream rate limit or server error. Each client reads what its API reference promises; each case is charged by its seller as the mock\'s ledger says, the buyer signs exactly those charges and settlement equals what was signed. With --live, the cases a real model can produce run against the real upstream.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

export const topology = {
  mode: 'cli',
  sellers: [{ id: 'seller' }],
};

export const CLIENTS = ['messages', 'chat', 'responses'];
/** The APIs a seller can speak; each case's seller is one of them. */
export const SELLERS = ['chat', 'messages', 'responses'];
export const SCRIPTS = ['text', 'tool', 'parallel', 'length', 'length-tool', 'capped-tool', 'filter', 'odd-finish', 'fail', 'no-finish', 'compact', 'think', 'cached', 'structured', 'rate-limited', 'server-error', 'history'];
/** A case's id: `<client>-<stream|json>-<script>`, after `<api>-seller-` unless its seller speaks Chat Completions. */
export const caseId = ({ seller = 'chat', client, mode, script }) => `${seller === 'chat' ? '' : `${seller}-seller-`}${client}-${mode}-${script}`;
/** Behaviours a real model produces too: the cases that run with `--live` (see the header). */
export const LIVE_SCRIPTS = ['text', 'tool', 'parallel', 'length', 'structured'];

/**
 * Checks whose expectation depends on a fix that is not on this branch yet. They still run and their outcome is
 * recorded in a `matrix-pending` event, but they are not checks; every other check of the same case is. Remove an
 * entry once its fix has merged: on the mock, a case whose held checks all pass fails until its entry is removed
 * (`holdPending`), and the `matrixPendingPassing` metric names those cases, live too.
 * Each entry: case id (`<client>-<stream|json>-<script>`) -> { checks: [check labels], waitsFor }.
 */
export const PENDING = {};

/**
 * Splits one case's checks by `PENDING`: `checks` are the ones that count, and `pending` records the held ones
 * (null when the case holds none). On the mock, an entry whose held checks all pass has had its fix merged and now
 * hides the next regression, so `checks` gains a failing one that says to remove it.
 */
export function holdPending(id, results, { live = false, pending = PENDING } = {}) {
  const waiting = pending[id];
  const held = waiting ? results.filter(([label]) => waiting.checks.includes(label)) : [];
  const checks = results.filter((result) => !held.includes(result));
  if (held.length === 0) return { checks, pending: null };
  const passes = held.every(([, ok]) => ok);
  if (passes && !live) checks.push(['held checks pass, remove it from PENDING', false]);
  return { checks, pending: { id, waitsFor: waiting.waitsFor, passes, checks: held.map(([label, ok]) => ({ label, ok })) } };
}

function bothModes(client, script, entry) {
  return { [`${client}-stream-${script}`]: entry, [`${client}-json-${script}`]: entry };
}

// Upstream behaviours that only a stream has.
const STREAM_ONLY = new Set(['no-finish', 'compact']);
const TOOL_SCRIPTS = new Set(['tool', 'parallel', 'length-tool', 'capped-tool', 'history']);
// Room for a reasoning model to finish the cases that must not be cut.
export const MAX_TOKENS = 256;
// The smallest `max_output_tokens` the Responses API accepts, small enough that a real model is cut too.
const CUT_MAX_TOKENS = 16;
const QUESTION = 'What is the weather in Paris?';
/** Per script, where it differs from the default: the prompt a real model can act on, tools, structured output, the output limit. */
const CASE_SHAPE = {
  text: { prompt: 'In one short sentence: what is the capital of France?' },
  tool: { prompt: `${QUESTION} Use the get_weather tool.` },
  parallel: { prompt: 'What is the weather in Paris and in Rome? Call get_weather once for each city, both calls in this one turn.' },
  length: { prompt: 'Write a long essay on the history of Paris.', maxTokens: CUT_MAX_TOKENS },
  structured: { prompt: `${QUESTION} Answer with the city and a temperature in degrees Celsius.`, structured: true },
  // A second turn: the model called the tool for the question, and its result follows.
  history: { prompt: `${QUESTION} Use the get_weather tool.`, history: true },
};
const shapeOf = (script) => ({ prompt: QUESTION, tools: TOOL_SCRIPTS.has(script), structured: false, history: false, maxTokens: MAX_TOKENS, ...CASE_SHAPE[script] });
/** The earlier turn a `history` case sends: one call to the offered tool, with its client API's own id, and its result. */
const HISTORY_CALL = { messages: 'toolu_history_1', chat: 'call_history_1', responses: 'call_history_1' };

// Every stop_reason the Messages API defines (`StopReason` in @anthropic-ai/sdk).
// Every `incomplete_details.reason` the Responses API defines (`Response.IncompleteDetails` in openai).
// Every `error.code` a Responses answer can carry (`ResponseError.code` in openai).
const RESPONSES_ERROR_CODES = ['server_error', 'rate_limit_exceeded', 'invalid_prompt', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation', 'vector_store_timeout', 'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large', 'image_too_small', 'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode', 'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file', 'failed_to_download_image', 'image_file_not_found'];
const WEATHER = { name: SCRIPTED.toolName, description: 'The weather in a city', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
// The structured answer's schema. Strict mode needs every property required and no others allowed.
const FORECAST = { name: 'forecast', schema: { type: 'object', properties: { city: { type: 'string' }, temperature_c: { type: 'number' } }, required: ['city', 'temperature_c'], additionalProperties: false } };

// What a Chat Completions client sends (see `run`), which the seller must get unchanged.
const CHAT_TOOLS = [{ type: 'function', function: { name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema } }];
const CHAT_FORMAT = { type: 'json_schema', json_schema: { name: FORECAST.name, schema: FORECAST.schema, strict: true } };
// What a Messages and a Responses client send (see `run`), which a seller of their own API must get unchanged.
const NATIVE_TOOLS = {
  messages: [{ name: WEATHER.name, description: WEATHER.description, input_schema: WEATHER.schema }],
  responses: [{ type: 'function', name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema, strict: false }],
};
/** The field each seller API carries the output limit in. */
const LIMIT_FIELD = { messages: 'max_tokens', responses: 'max_output_tokens' };

const parseArgs = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
/** The text of a Chat Completions message's content: a string, or its text parts joined. */
const textOf = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : undefined;
const isId = (value) => typeof value === 'string' && value.length > 0;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/**
 * What a client's SDK threw: its class, HTTP status (null mid-stream), message, the error body it parsed (`APIError.error`:
 * the whole body in @anthropic-ai/sdk, its `error` object in openai) and, for a stream, the text that had arrived.
 */
const failure = (error) => ({ error: {
  name: error?.constructor?.name ?? 'Error', status: error?.status ?? null, message: String(error?.message ?? error).slice(0, 300),
  body: error?.error ?? null, ...(typeof error?.streamedText === 'string' ? { streamedText: error.streamedText } : {}),
} });
/** The Messages error types (`ErrorObject` in @anthropic-ai/sdk). */
const ANTHROPIC_ERROR_TYPES = ['invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error'];
/** Whether an SDK's parsed error body is the client's API error shape (see the header). */
export function clientErrorShape(client, body) {
  if (client === 'messages') return isObject(body) && body.type === 'error' && isObject(body.error) && ANTHROPIC_ERROR_TYPES.includes(body.error.type) && typeof body.error.message === 'string' && body.error.message.length > 0;
  return isObject(body) && typeof body.message === 'string' && body.message.length > 0 && (body.type === null || typeof body.type === 'string');
}
/**
 * Streams a request through `consume` (an SDK stream helper's final value), keeping the text deltas the client read;
 * a throw carries them as `streamedText`.
 */
async function streamed(stream, onText, finish) {
  let text = '';
  onText(stream, (delta) => { text += delta; });
  try {
    const result = await finish(stream);
    return { result, text };
  } catch (error) {
    if (error && typeof error === 'object') error.streamedText = text;
    throw error;
  }
}

/** The request the mock served for a case: the one whose messages carry the case's delivery tag. */
const upstreamFor = (served, id) => served.find((request) => JSON.stringify(request.messages ?? '').includes(`[req:${id}]`)) ?? null;

/**
 * Asks every planned case in turn, through `ask[client](prompt, stream, shape, entry)`, and records what the client read
 * (`seen`) and, on the mock, what the upstream was sent (`upstream`, from `served(entry)`, the POST requests of the
 * case's seller's mock). `beforeCase` and `onCase` run around each request. The
 * upstream is read right after its case: the mock keeps the messages of only its latest requests (MOCK_MESSAGES_KEPT),
 * fewer than a full matrix sends.
 */
export async function askCases(planned, { live, ask, served, beforeCase = async () => {}, onCase = async () => {} }) {
  const cases = [];
  for (const entry of planned) {
    const shape = shapeOf(entry.script);
    // A real model gets the question alone; the mock reads the script and the delivery tag from the prompt.
    const prompt = live ? shape.prompt : `${scriptMarker(entry.script)} [req:${entry.id}] ${shape.prompt}`;
    await beforeCase(entry);
    const seen = await ask[entry.client](prompt, entry.stream, shape, entry).catch(failure);
    await onCase(entry, seen);
    const upstream = live ? null : upstreamFor(await served(entry), entry.id);
    cases.push({ ...entry, prompt, seen, upstream });
  }
  return cases;
}

/**
 * Which cases `ANTSEED_TESTBENCH_MATRIX` selects (see the header): a predicate over `{ id, client, script, mode }`.
 * Throws on a value that names nothing, so a typo never runs an empty matrix.
 */
export function caseFilter(spec = '') {
  const tokens = spec.split(',').map((token) => token.trim()).filter(Boolean);
  if (tokens.length === 0) return () => true;
  const isCaseId = (token) => {
    const [, seller = 'chat', client, mode, script] = token.match(/^(?:([a-z]+)-seller-)?([a-z]+)-(stream|json)-([a-z-]+)$/) ?? [];
    // A stream-only script has no unstreamed case, and a seller has only the scripts its API has.
    return SELLERS.includes(seller) && CLIENTS.includes(client) && SCRIPTS_BY_API[seller].includes(script) && !(mode === 'json' && STREAM_ONLY.has(script));
  };
  const ids = tokens.filter(isCaseId);
  const clients = tokens.filter((token) => CLIENTS.includes(token));
  const sellerTokens = tokens.filter((token) => SELLERS.some((seller) => token === `${seller}-seller`));
  const sellers = sellerTokens.map((token) => token.replace(/-seller$/, ''));
  const scripts = tokens.filter((token) => SCRIPTS.includes(token));
  const modes = tokens.filter((token) => token === 'stream' || token === 'json');
  const unknown = tokens.filter((token) => ![ids, clients, sellerTokens, scripts, modes].some((kind) => kind.includes(token)));
  if (unknown.length) throw new Error(`ANTSEED_TESTBENCH_MATRIX names no client, seller, script, mode or case: ${unknown.join(', ')}`);
  const byKind = clients.length + sellers.length + scripts.length + modes.length > 0;
  return (entry) => ids.includes(entry.id) || (byKind
    && (clients.length === 0 || clients.includes(entry.client))
    && (sellers.length === 0 || sellers.includes(entry.seller ?? 'chat'))
    && (scripts.length === 0 || scripts.includes(entry.script))
    && (modes.length === 0 || modes.includes(entry.mode)));
}

/**
 * Every case of a run against `sellers` (APIs): all of each seller's scripts on the mock, only `LIVE_SCRIPTS` on a real
 * upstream, then `select` (see the header).
 */
export function matrixCases({ live = false, select = '', sellers = ['chat'] } = {}) {
  const keep = caseFilter(select);
  const cases = [];
  for (const seller of sellers) {
    for (const client of CLIENTS) {
      for (const stream of [true, false]) {
        for (const script of live ? LIVE_SCRIPTS : SCRIPTS_BY_API[seller]) {
          if (!stream && STREAM_ONLY.has(script)) continue;
          const mode = stream ? 'stream' : 'json';
          const entry = { id: caseId({ seller, client, mode, script }), seller, client, stream, mode, script };
          if (keep(entry)) cases.push(entry);
        }
      }
    }
  }
  return cases;
}

/** What an Anthropic SDK client read, in a shape every expectation below reads. */
function seenByMessages(message) {
  const blocks = message.content ?? [];
  return {
    id: message.id,
    model: message.model,
    stopReason: message.stop_reason,
    text: blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''),
    blockTypes: blocks.map((block) => block.type),
    calls: blocks.filter((block) => block.type === 'tool_use').map((block) => ({ id: block.id, name: block.name, input: block.input })),
    usage: message.usage,
  };
}

function seenByChat(completion) {
  const choice = completion.choices?.[0] ?? {};
  return {
    id: completion.id,
    model: completion.model,
    finishReason: choice.finish_reason,
    text: choice.message?.content ?? '',
    calls: (choice.message?.tool_calls ?? []).map((call) => ({ id: call.id, name: call.function?.name, arguments: call.function?.arguments, input: parseArgs(call.function?.arguments) })),
    usage: completion.usage,
  };
}

function seenByResponses(response) {
  const output = response.output ?? [];
  return {
    id: response.id,
    model: response.model,
    status: response.status,
    incompleteReason: response.incomplete_details?.reason ?? null,
    responseError: response.error ?? null,
    text: response.output_text ?? '',
    itemTypes: output.map((item) => item.type),
    messages: output.filter((item) => item.type === 'message').map((item) => ({ status: item.status })),
    calls: output.filter((item) => item.type === 'function_call').map((item) => ({ id: item.call_id, name: item.name, status: item.status, arguments: item.arguments, input: parseArgs(item.arguments) })),
    usage: response.usage,
  };
}

/**
 * The checks one case is held to: [label, ok] pairs over what the client read (`seen`), or over the error its SDK
 * threw (`seen.error`). With `live`, only the checks that hold for any model; otherwise also the mock's exact ones,
 * including what the upstream was sent (`upstream`: the mock's record of the request). `seller` is the API the seller
 * speaks, `id` the case id, `model` the model the client asked for and `prompt` the text it sent.
 */
export function expectations({ seller = 'chat', client, script, stream, seen, live = false, upstream = null, id = null, model = null, prompt = null }) {
  const threw = Boolean(seen.error);
  const read = !threw;
  const checks = [];
  const expect = (label, ok) => checks.push([label, Boolean(ok)]);
  const exact = (label, ok) => { if (!live) expect(label, ok); };
  const calls = seen.calls ?? [];
  // The client speaks its seller's API: nothing is translated, and it reads what the seller said.
  const native = client === seller;
  // Every call needs an id of its own (a string, `id` or `call_id` in each API), which its result names.
  const ownIds = () => calls.every((call) => isId(call.id)) && new Set(calls.map((call) => call.id)).size === calls.length;
  const wholeCalls = (inputs) => calls.length === inputs.length && ownIds()
    && calls.every((call, index) => call.name === SCRIPTED.toolName && JSON.stringify(call.input) === JSON.stringify(inputs[index]));
  // Calls any model could make: each to the offered tool with a city, each under its own id.
  const weatherCalls = (atLeast) => calls.length >= atLeast && ownIds()
    && calls.every((call) => call.name === SCRIPTED.toolName && isObject(call.input) && typeof call.input.city === 'string');
  // A whole Messages answer cannot hold a cut call's partial JSON: the mock's Messages seller sends its input as `{}`.
  const cutArguments = seller === 'messages' && !stream ? '{}' : SCRIPTED.cutToolArguments.join('');
  // A Messages refusal's partial output is to be discarded ("treat any partial output as incomplete and discard it",
  // platform.claude.com/docs/en/build-with-claude/refusals-and-fallback): a translated whole answer drops it, and
  // only a stream, which sent it already, has it.
  const filteredText = seller === 'messages' && !native && !stream ? '' : SCRIPTED.partialText;
  // A call its seller called finished is known to be cut only by arguments that stop mid-value (at the whole cap):
  // a whole Messages answer's `{}` is whole JSON, so the call reads as finished, as its seller said.
  const cutProvable = cutArguments !== '{}';
  const paris = parseArgs(SCRIPTED.toolArguments[0]);
  const rome = parseArgs(SCRIPTED.toolArguments[1]);
  const shape = shapeOf(script);

  if (upstream && !live && seller === 'chat') {
    expect('the upstream got the client\'s output limit', upstream.maxTokens === shape.maxTokens);
    const lastUser = (upstream.messages ?? []).findLast((message) => message?.role === 'user');
    expect('the upstream got the prompt as its last user message', typeof prompt === 'string' && textOf(lastUser?.content) === prompt);
    if (shape.tools) {
      const [tool, ...others] = Array.isArray(upstream.tools) ? upstream.tools : [];
      expect('the upstream was offered the one tool as sent', others.length === 0 && tool?.type === 'function' && tool.function?.name === WEATHER.name && isDeepStrictEqual(tool.function.parameters, WEATHER.schema));
    }
    // Passed through: the limit in the field the client used, and the tools exactly as sent (none when none were).
    if (client === 'chat') expect('the upstream got max_completion_tokens and the tools as sent', upstream.limitField === 'max_completion_tokens' && isDeepStrictEqual(upstream.tools, shape.tools ? CHAT_TOOLS : null));
    if (shape.structured) {
      const format = upstream.responseFormat;
      // Messages names no schema; Chat Completions and Responses name it and ask for strict mode.
      const named = client === 'messages'
        ? typeof format?.json_schema?.name === 'string' && format.json_schema.name.length > 0
        : format?.json_schema?.name === FORECAST.name && format.json_schema.strict === true;
      expect('the upstream was asked for the same JSON schema', format?.type === 'json_schema' && named && isDeepStrictEqual(format.json_schema.schema, FORECAST.schema)
        && (client !== 'chat' || isDeepStrictEqual(format, CHAT_FORMAT)));
    }
  } else if (upstream && !live) {
    // A Messages or Responses seller: the same facts, read from the request in the seller's own API (lib/mock-apis.mjs).
    expect('the upstream got the client\'s output limit', upstream.maxTokens === shape.maxTokens && upstream.limitField === LIMIT_FIELD[seller]);
    expect('the upstream got the prompt as its last user message', typeof prompt === 'string' && upstream.prompt === prompt);
    if (shape.tools) {
      const [tool, ...others] = Array.isArray(upstream.toolsOffered) ? upstream.toolsOffered : [];
      expect('the upstream was offered the one tool as sent', others.length === 0 && tool?.name === WEATHER.name && isDeepStrictEqual(tool.schema, WEATHER.schema));
    }
    // Passed through: the tools exactly as the client sent them (none when none were).
    if (native) expect('the upstream got the tools as sent', isDeepStrictEqual(upstream.tools, shape.tools ? NATIVE_TOOLS[client] : null));
    if (shape.structured) {
      const format = upstream.format;
      // A Messages request names no schema. A Responses one does: the client's name, or any for a Messages client.
      const named = seller === 'messages' ? true
        : client === 'messages' ? typeof format?.name === 'string' && format.name.length > 0
          : format?.name === FORECAST.name && format.strict === true;
      expect('the upstream was asked for the same JSON schema', isObject(format) && named && isDeepStrictEqual(format.schema, FORECAST.schema));
    }
  }

  if (upstream && !live && shape.history) {
    // The earlier turn reached the seller whole: the call and its result, paired by one id, in the seller's API.
    const [call, result, ...rest] = Array.isArray(upstream.toolHistory) ? upstream.toolHistory : [];
    expect('the upstream got the earlier tool call and its result, paired by one id', rest.length === 0 && call?.kind === 'call' && result?.kind === 'result'
      && isId(call.id) && call.id === result.id && call.name === WEATHER.name && isDeepStrictEqual(parseArgs(call.arguments), paris) && result.text === SCRIPTED.toolResult);
    if (native) exact('the upstream got the call\'s own id', call?.id === HISTORY_CALL[client]);
  }

  if (ERROR_SCRIPTS.has(script)) {
    // The upstream's error reaches the client with its status class, as the error its own API writes.
    const rateLimited = script === 'rate-limited';
    expect(rateLimited ? 'the SDK throws a rate limit (429)' : 'the SDK throws a server error (5xx)', threw && (rateLimited ? seen.error.status === 429 : seen.error.status >= 500));
    expect('the error body in the client\'s API shape', threw && clientErrorShape(client, seen.error.body));
    return checks;
  }

  if (script === 'fail' || script === 'no-finish') {
    // An answer that never finished never reads as one.
    // Mid-stream there is no HTTP status left to fail with: a status means the request failed before its stream.
    // What arrived before the cut reached the client, as it streamed.
    const streamedText = threw ? seen.error.streamedText : seen.streamedText;
    if (stream) exact('the text before the cut reached the client', streamedText === SCRIPTED.partialText);
    if (native && stream && script === 'no-finish') {
      // Passed through: the seller's stream just stops. The Chat and Messages SDKs refuse a stream with no end of
      // its own; the Responses SDK keeps the response as the stream left it, in progress, never completed.
      if (client === 'responses') expect('the response stays in progress, never completed', read && seen.status === 'in_progress' && seen.messages.every((message) => message.status === 'in_progress'));
      else if (client === 'messages') expect('the SDK refuses a stream with no message_stop', threw && seen.error.status === null && seen.error.name === 'AnthropicError');
      else expect('the SDK refuses a stream with no finish_reason', threw && seen.error.status === null && seen.error.name === 'OpenAIError' && /finish_reason/.test(seen.error.message));
      return checks;
    }
    if (native && stream && client === 'responses') {
      // Passed through: the seller relay's `event: error`, which the SDK throws as an APIError, as it throws the
      // Responses API's own `error` event.
      expect('the SDK throws the stream\'s error event', threw && seen.error.name === 'APIError' && seen.error.status === null);
      expect('the error event in the OpenAI error shape', threw && clientErrorShape(client, seen.error.body));
      return checks;
    }
    if (client === 'responses' && stream) {
      expect('ends as response.failed with an error the Responses API defines, never completed', read && seen.status === 'failed'
        && RESPONSES_ERROR_CODES.includes(seen.responseError?.code) && typeof seen.responseError?.message === 'string' && seen.responseError.message.length > 0);
    } else if (client === 'messages' && stream) {
      // The SDK raises an `event: error` frame as an APIError, with the Messages error it carries.
      expect('the SDK throws the stream\'s error event', threw && seen.error.name === 'APIError' && seen.error.status === null);
      expect('the error event in the Messages error shape', threw && clientErrorShape(client, seen.error.body));
    } else if (!stream) {
      expect('the SDK throws a server error', threw && seen.error.status >= 500);
      exact('a 502, in the client\'s API error shape', threw && seen.error.status === 502 && clientErrorShape(client, seen.error.body));
    } else {
      // An `event: error` frame (the seller relay's, or the translation's for a stream that stopped short): its
      // JSON error is what the SDK throws.
      expect('the SDK throws the stream\'s error event', threw && seen.error.name === 'APIError' && seen.error.status === null);
      expect('the error event in the OpenAI error shape', threw && clientErrorShape(client, seen.error.body));
    }
    return checks;
  }
  expect('the SDK reads the answer without an error', read);
  if (threw) return checks;
  // A streamed answer's text deltas add up to its text: no delta lost or repeated on the way.
  if (stream) expect('the streamed text deltas add up to the text', seen.streamedText === seen.text);

  // The mock reports `MOCK_USAGE` for every script, except the request's whole cap as output for `capped-tool`.
  const outputTokens = script === 'capped-tool' ? shape.maxTokens : MOCK_USAGE.completion_tokens;
  const structured = script === 'structured' ? parseArgs(seen.text) : undefined;
  // Exactly the schema's keys (it sets `additionalProperties: false`), and a temperature that is a real number.
  const structuredOk = isObject(structured)
    && JSON.stringify(Object.keys(structured).sort()) === JSON.stringify(Object.keys(FORECAST.schema.properties).sort())
    && typeof structured.city === 'string' && Number.isFinite(structured.temperature_c);

  if (client === 'messages') {
    // A finish reason outside the Chat Completions set on a whole answer with no call is a finished answer. Passed
    // through, a Messages seller's own stop reason reaches the client as it wrote it.
    const stop = { text: 'end_turn', history: 'end_turn', compact: 'end_turn', cached: 'end_turn', think: 'end_turn', structured: 'end_turn', 'odd-finish': 'end_turn', tool: 'tool_use', parallel: 'tool_use', length: 'max_tokens', 'length-tool': 'max_tokens', 'capped-tool': 'max_tokens', filter: 'refusal',
      ...(native ? { 'capped-tool': 'tool_use', 'odd-finish': SCRIPTED.oddFinishReason } : {}) }[script];
    if (stop) expect(`stop_reason ${stop}`, seen.stopReason === stop);
    if (native) exact('the seller\'s id and model', seen.id === `msg_${id}` && seen.model === model);
    expect('usage with input and output tokens', seen.usage?.input_tokens > 0 && seen.usage?.output_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish', 'history'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
    if (script === 'think') expect('the text without the leaked think block, and no thinking block unasked', seen.text === SCRIPTED.text && !seen.blockTypes.includes('thinking'));
    if (script === 'length' || script === 'filter') exact('the text that came before the cut', seen.text === SCRIPTED.partialText);
    if (script === 'tool') { expect('a tool_use block for the offered tool, with a city', weatherCalls(1)); exact('one tool_use block with its input', wholeCalls([paris])); }
    if (script === 'parallel') { expect('two or more tool_use blocks, each with its own id and a city', weatherCalls(2)); exact('two tool_use blocks, each with its own id and input', wholeCalls([paris, rome])); }
    if (script === 'length-tool' || script === 'capped-tool') {
      // A reply cut inside a tool call keeps its incomplete tool_use block
      // (platform.claude.com/docs/en/build-with-claude/handling-stop-reasons, "Incomplete tool use blocks"). Its
      // input may be partial, but never holds a key the seller did not send.
      expect('one tool_use block for the offered tool, under an id', calls.length === 1 && calls[0].name === SCRIPTED.toolName && isId(calls[0].id));
      exact('an input with only keys its seller sent', calls.length === 1 && isObject(calls[0].input) && Object.keys(calls[0].input).every((key) => Object.hasOwn(WEATHER.schema.properties, key)));
    }
    if (script === 'structured') { expect('the text is a JSON object of the schema', structuredOk); exact('the seller\'s JSON', seen.text === SCRIPTED.structured); }
    if (script === 'cached') expect('input_tokens without the cached ones, cache_read_input_tokens with them', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens - SCRIPTED.cachedTokens && seen.usage?.cache_read_input_tokens === SCRIPTED.cachedTokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
    exact('the usage', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens - (script === 'cached' ? SCRIPTED.cachedTokens : 0) && seen.usage?.output_tokens === outputTokens);
  }

  if (client === 'chat') {
    // Passed through untouched, a finish_reason is the seller's own, even one a translated client gets corrected.
    // The mock names each answer `chatcmpl-<tag>`, and the case id is its tag. Translated from another seller's API,
    // it is one the Chat Completions API defines: a reply cut at its limit is `length`, whatever its seller said.
    if (native) exact('the seller\'s id and model', seen.id === `chatcmpl-${id}` && seen.model === model);
    else expect('an id and the model asked for', isId(seen.id) && (live || seen.model === model));
    const finish = native
      ? { text: 'stop', history: 'stop', compact: 'stop', cached: 'stop', think: 'stop', structured: 'stop', tool: 'tool_calls', parallel: 'tool_calls', length: 'length', 'length-tool': 'length', 'capped-tool': 'tool_calls', filter: 'content_filter', 'odd-finish': SCRIPTED.oddFinishReason }[script]
      : { text: 'stop', history: 'stop', compact: 'stop', cached: 'stop', structured: 'stop', 'odd-finish': 'stop', tool: 'tool_calls', parallel: 'tool_calls', length: 'length', 'length-tool': 'length', 'capped-tool': cutProvable ? 'length' : 'tool_calls', filter: 'content_filter' }[script];
    expect(`finish_reason ${finish}`, seen.finishReason === finish);
    expect('usage with prompt and completion tokens', seen.usage?.prompt_tokens > 0 && seen.usage?.completion_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish', 'history'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
    // Passed through untouched: the think markup is the seller's own text.
    if (script === 'think') exact('the text exactly as the seller wrote it', seen.text === SCRIPTED.thinkText);
    if (script === 'length') exact('the text that came before the cut', seen.text === SCRIPTED.partialText);
    if (script === 'filter') exact('the text that came before the filter, unless its seller\'s API discards it', seen.text === filteredText);
    if (script === 'tool') { expect('a tool call to the offered tool, with a city', weatherCalls(1)); exact('one tool call with its arguments', wholeCalls([paris])); }
    if (script === 'parallel') { expect('two or more tool calls, each with its own id and a city', weatherCalls(2)); exact('two tool calls, each with its own id and arguments', wholeCalls([paris, rome])); }
    if (script === 'length-tool' || script === 'capped-tool') exact('the cut arguments as sent', calls.length === 1 && calls[0].arguments === cutArguments);
    if (script === 'structured') { expect('the content is a JSON object of the schema', structuredOk); exact('the seller\'s JSON', seen.text === SCRIPTED.structured); }
    if (script === 'cached') exact('prompt_tokens with cached_tokens inside them', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.prompt_tokens_details?.cached_tokens === SCRIPTED.cachedTokens);
    exact('the usage', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.completion_tokens === outputTokens);
  }

  if (client === 'responses') {
    // Passed through, a Responses seller's cut call it called finished stays completed, as that seller wrote it.
    const cappedAsWritten = (native || !cutProvable) && script === 'capped-tool';
    const reason = cappedAsWritten ? null : { length: 'max_output_tokens', 'length-tool': 'max_output_tokens', 'capped-tool': 'max_output_tokens', filter: 'content_filter' }[script] ?? null;
    if (reason) expect(`incomplete, incomplete_details.reason ${reason}`, seen.status === 'incomplete' && seen.incompleteReason === reason);
    else expect('completed', seen.status === 'completed' && seen.incompleteReason === null);
    if (native) exact('the seller\'s id and model', seen.id === `resp_${id}` && seen.model === model);
    expect('usage with input and output tokens', seen.usage?.input_tokens > 0 && seen.usage?.output_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish', 'history'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
    if (script === 'think') expect('the text without the leaked think block, and no reasoning item unasked', seen.text === SCRIPTED.text && !seen.itemTypes.includes('reasoning'));
    // A reasoning model can spend its whole limit before it writes a message; one it wrote ends the output, cut.
    if (script === 'length') expect('the last item, if a message, is incomplete', seen.messages.length === 0 || (seen.itemTypes.at(-1) === 'message' && seen.messages.at(-1).status === 'incomplete'));
    if (script === 'length') exact('the text that came before the cut, in an incomplete message', seen.text === SCRIPTED.partialText && seen.messages.length === 1 && seen.messages[0].status === 'incomplete');
    if (script === 'filter') exact('the text that came before the filter in an incomplete message, unless its seller\'s API discards it', filteredText === '' ? seen.text === '' && seen.messages.length === 0 : seen.text === filteredText && seen.messages.length === 1 && seen.messages[0].status === 'incomplete');
    if (script === 'tool') { expect('a completed function_call to the offered tool, with a city', weatherCalls(1) && calls.every((call) => call.status === 'completed')); exact('one completed function_call with its arguments', wholeCalls([paris])); }
    if (script === 'parallel') { expect('two or more completed function_calls, each with its own id and a city', weatherCalls(2) && calls.every((call) => call.status === 'completed')); exact('two function_calls, each with its own id and arguments', wholeCalls([paris, rome])); }
    if (script === 'length-tool' || script === 'capped-tool') {
      if (cappedAsWritten) expect('the cut call is a completed function_call, as its seller wrote it', calls.length === 1 && calls[0].status === 'completed');
      else expect('the cut call is an incomplete function_call, never a completed one', calls.length === 1 && calls[0].status === 'incomplete');
      expect('the cut call names the offered tool, under a call_id', calls.length === 1 && calls[0].name === SCRIPTED.toolName && isId(calls[0].id));
      exact('the cut arguments as sent', calls.length === 1 && calls[0].arguments === cutArguments);
    }
    // A finished answer with text: its message items are finished too.
    if (['text', 'compact', 'cached', 'think', 'structured', 'odd-finish', 'history'].includes(script)) expect('every message is completed', seen.messages.length >= 1 && seen.messages.every((message) => message.status === 'completed'));
    if (script === 'structured') { expect('output_text is a JSON object of the schema', structuredOk); exact('the seller\'s JSON', seen.text === SCRIPTED.structured); }
    if (script === 'cached') expect('input_tokens with cached_tokens inside them', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.input_tokens_details?.cached_tokens === SCRIPTED.cachedTokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
    exact('the usage', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.output_tokens === outputTokens);
  }
  return checks;
}

/**
 * What a case should cost, from the mock's ledger entry for it (`delivery`) and the seller's own charge lines
 * (`charged`, with the usage each billed), for a seller of `api`. The seller bills an answer by the usage its
 * upstream reported in it, and a Chat Completions answer that reported none by an estimate of its prompt and text
 * (packages/node/tests/seller-answer-billing.test.ts; `usageForBilling` in packages/buyer-core):
 * - a whole answer (`ok`): exactly the mock's cost for it;
 * - an error answer: nothing;
 * - a dropped connection (`disconnect`): nothing, except what a Messages stream reported before it dropped
 *   (`message_start` carries the input and 1 output token);
 * - a stream that ended cleanly with no finish signal (`no-finish`): its prompt and the text that arrived, estimated
 *   for a Chat Completions seller and as reported so far for a Messages one; nothing for a Responses one, whose
 *   usage comes only with its last event.
 * Returns [label, ok] pairs.
 */
export function chargeChecks({ api = 'chat', delivery, charged, price = { inputUsdPerMillion: 1, outputUsdPerMillion: 1 } }) {
  const total = charged.reduce((sum, line) => sum + line.cost, 0n);
  const priced = (line) => BigInt(Math.round(line.input * price.inputUsdPerMillion + line.output * price.outputUsdPerMillion));
  if (!delivery) return [['the mock has a ledger entry for it', false]];
  const once = charged.length === 1;
  if (delivery.status === 'ok') {
    return [['charged once, exactly the mock\'s cost for the whole answer', once && total === BigInt(delivery.cost)
      && charged[0].input === delivery.prompt && charged[0].output === delivery.completion]];
  }
  const reportedSoFar = api === 'messages' && delivery.stream && (delivery.status === 'disconnect' || delivery.status === 'no-finish');
  if (reportedSoFar) {
    return [['charged once for the usage its stream reported before it ended: the prompt and 1 output token', once
      && charged[0].input === delivery.prompt && charged[0].output === 1 && total === priced(charged[0])]];
  }
  if (delivery.status === 'no-finish' && api === 'chat') {
    // Its prompt and some of its answer, at the seller's price, and never the whole answer's output.
    return [['charged once for its prompt and the text that arrived, at the seller\'s price', once && charged[0].input > 0
      && charged[0].output > 0 && charged[0].output < delivery.completion && total === priced(charged[0])]];
  }
  return [['charged nothing', total === 0n]];
}

/** The mock seller of each API: `{ api, seller }` pairs, `seller` a testbench seller (tb.sellers entries). */
export async function runMatrix(tb, { sellers }) {
  const live = tb.manifest.upstream === 'live';
  // No retries: a failed answer must reach the test as the SDK first saw it.
  const anthropic = new Anthropic({ apiKey: 'testbench', baseURL: tb.proxyUrl, maxRetries: 0 });
  const openai = new OpenAI({ apiKey: 'testbench', baseURL: `${tb.proxyUrl}/v1`, maxRetries: 0 });

  const select = process.env.ANTSEED_TESTBENCH_MATRIX ?? '';
  const sellerOf = Object.fromEntries(sellers.map(({ api, seller }) => [api, seller]));
  const planned = matrixCases({ live, select, sellers: sellers.map(({ api }) => api) });
  await tb.event('matrix-plan', { live, select, sellers: sellers.map(({ api, seller }) => ({ api, id: seller.id, model: seller.models[0] })), cases: planned.map((entry) => entry.id) });
  tb.check('the matrix selects at least one case', planned.length > 0, { live, select });
  if (!live) {
    for (const { api, seller } of sellers) {
      const before = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
      tb.check(`scenario starts on a fresh testbench (no upstream requests to the ${api} seller)`, before.length === 0, before);
    }
  }

  const ask = {
    async messages(prompt, stream, shape, model) {
      const messages = shape.history ? [
        { role: 'user', content: prompt },
        { role: 'assistant', content: [{ type: 'tool_use', id: HISTORY_CALL.messages, name: WEATHER.name, input: parseArgs(SCRIPTED.toolArguments[0]) }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: HISTORY_CALL.messages, content: SCRIPTED.toolResult }] },
      ] : [{ role: 'user', content: prompt }];
      const params = {
        model, max_tokens: shape.maxTokens, messages,
        ...(shape.tools ? { tools: NATIVE_TOOLS.messages } : {}),
        ...(shape.structured ? { output_config: { format: { type: 'json_schema', schema: FORECAST.schema } } } : {}),
      };
      if (!stream) return seenByMessages(await anthropic.messages.create(params));
      const { result, text } = await streamed(anthropic.messages.stream(params), (s, add) => s.on('text', add), (s) => s.finalMessage());
      return { ...seenByMessages(result), streamedText: text };
    },
    async chat(prompt, stream, shape, model) {
      const messages = shape.history ? [
        { role: 'user', content: prompt },
        { role: 'assistant', content: null, tool_calls: [{ id: HISTORY_CALL.chat, type: 'function', function: { name: WEATHER.name, arguments: SCRIPTED.toolArguments[0] } }] },
        { role: 'tool', tool_call_id: HISTORY_CALL.chat, content: SCRIPTED.toolResult },
      ] : [{ role: 'user', content: prompt }];
      const params = {
        model, max_completion_tokens: shape.maxTokens, messages,
        ...(shape.tools ? { tools: CHAT_TOOLS } : {}),
        ...(shape.structured ? { response_format: CHAT_FORMAT } : {}),
      };
      if (!stream) return seenByChat(await openai.chat.completions.create(params));
      const { result, text } = await streamed(openai.chat.completions.stream({ ...params, stream_options: { include_usage: true } }), (s, add) => s.on('content', add), (s) => s.finalChatCompletion());
      return { ...seenByChat(result), streamedText: text };
    },
    async responses(prompt, stream, shape, model) {
      const input = shape.history ? [
        { role: 'user', content: prompt },
        { type: 'function_call', call_id: HISTORY_CALL.responses, name: WEATHER.name, arguments: SCRIPTED.toolArguments[0] },
        { type: 'function_call_output', call_id: HISTORY_CALL.responses, output: SCRIPTED.toolResult },
      ] : prompt;
      const params = {
        model, max_output_tokens: shape.maxTokens, input,
        ...(shape.tools ? { tools: NATIVE_TOOLS.responses } : {}),
        ...(shape.structured ? { text: { format: { type: 'json_schema', name: FORECAST.name, schema: FORECAST.schema, strict: true } } } : {}),
      };
      if (!stream) return seenByResponses(await openai.responses.create(params));
      const { result, text } = await streamed(openai.responses.stream(params), (s, add) => s.on('response.output_text.delta', (event) => add(event.delta)), (s) => s.finalResponse());
      return { ...seenByResponses(result), streamedText: text };
    },
  };

  // Every request runs before any check: a failed check stops the scenario, and a failing run should record them all.
  // Each case is judged by its own seller's charge: its new `Cost recorded` line, read before the next case starts.
  const served = async (entry) => (await tb.mockRequests(sellerOf[entry.seller].id)).filter((request) => request.method === 'POST');
  const charges = new Map();
  let costsBefore = 0;
  const cases = await askCases(planned, {
    live,
    ask: Object.fromEntries(CLIENTS.map((client) => [client, (prompt, stream, shape, entry) => ask[client](prompt, stream, shape, sellerOf[entry.seller].models[0])])),
    served,
    beforeCase: async (entry) => { costsBefore = (await tb.sellerCosts(sellerOf[entry.seller].id)).length; },
    onCase: async (entry, seen) => {
      await tb.event('matrix-case', { id: entry.id, seen });
      const sellerId = sellerOf[entry.seller].id;
      let costs = await tb.sellerCosts(sellerId);
      for (const deadline = Date.now() + 5000; costs.length <= costsBefore && Date.now() < deadline;) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        costs = await tb.sellerCosts(sellerId);
      }
      charges.set(entry.id, costs.slice(costsBefore));
    },
  });
  tb.metric('matrixCases', cases.length);

  const ledgers = {};
  if (!live) {
    for (const { api, seller } of sellers) {
      const mine = cases.filter((entry) => entry.seller === api);
      const all = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
      ledgers[api] = (await tb.deliveries(seller.id)).byTag;
      const byTag = ledgers[api];
      const path = { chat: '/v1/chat/completions', messages: '/v1/messages', responses: '/codex/responses' }[api];
      const missing = mine.filter((entry) => !byTag[entry.id] || !entry.upstream).map((entry) => entry.id);
      tb.check(`every case reached the ${api} seller's upstream in its API`, missing.length === 0 && all.every((entry) => entry.path === path), { missing, paths: [...new Set(all.map((entry) => entry.path))] });
      // The `openai-responses` plugin asks its Codex backend for a stream every time, and gathers it for a client that asked for one answer.
      const streamMismatch = mine.filter((entry) => byTag[entry.id] && byTag[entry.id].stream !== (api === 'responses' || entry.stream)).map((entry) => entry.id);
      tb.check(`the ${api} seller's upstream was asked to stream exactly when it should be`, streamMismatch.length === 0, streamMismatch);
    }
  }

  const pending = [];
  await runAll([
    ...cases.map((entry) => () => {
      const { upstream } = entry;
      const model = sellerOf[entry.seller].models[0];
      const { checks, pending: held } = holdPending(entry.id, expectations({ ...entry, live, upstream, model }), { live });
      if (held) pending.push(held);
      // The money: the case's own charge against the mock's ledger, whatever the client read.
      if (!live) checks.push(...chargeChecks({ api: entry.seller, delivery: ledgers[entry.seller][entry.id], charged: charges.get(entry.id) ?? [] }));
      const charged = (charges.get(entry.id) ?? []).map((line) => ({ ...line, cost: String(line.cost) }));
      const delivery = live ? null : ledgers[entry.seller][entry.id] ?? null;
      const detail = { seen: entry.seen, charged, ...(delivery ? { delivery: { status: delivery.status, cost: delivery.cost, prompt: delivery.prompt, completion: delivery.completion } } : {}), ...(upstream ? { upstream: { maxTokens: upstream.maxTokens, limitField: upstream.limitField, tools: upstream.tools, toolsOffered: upstream.toolsOffered, responseFormat: upstream.responseFormat, format: upstream.format, prompt: upstream.prompt, lastMessage: Array.isArray(upstream.messages) ? upstream.messages.at(-1) ?? null : upstream.messages ?? null } } : {}) };
      return runAll(checks.map(([label, ok]) => () => tb.check(`${entry.id}: ${label}`, ok, detail)));
    }),
    async () => {
      await tb.event('matrix-pending', { cases: pending });
      tb.metric('matrixPending', pending.length);
      // A pending case whose held checks pass is ready to become a check: remove it from PENDING (on the mock, its
      // case fails until then).
      tb.metric('matrixPendingPassing', pending.filter((entry) => entry.passes).map((entry) => entry.id));
    },
    // The money is judged whatever the clients read: settlement equals what the buyer signed, which equals what the
    // sellers charged, case by case above.
    async () => {
      await tb.closeAll();
      const signed = await tb.signedBySeller();
      const settlement = await tb.assertSettlementMatchesSigned(signed);
      tb.metric('settledMicroUsdc', settlement.totalPaidMicroUsdc);
      const chargedTotal = [...charges.values()].flat().reduce((sum, line) => sum + line.cost, 0n);
      const signedTotal = Object.values(signed).reduce((sum, amount) => sum + amount, 0n);
      tb.metric('chargedMicroUsdc', String(chargedTotal));
      tb.check('the buyer signed exactly what the sellers charged, case by case', signedTotal === chargedTotal, { signed: String(signedTotal), charged: String(chargedTotal) });
    },
  ]);
}

export async function run(tb) {
  const [seller] = tb.sellers;
  await runMatrix(tb, { sellers: [{ api: 'chat', seller }] });
}
