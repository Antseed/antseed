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
//   that fails mid-way instead ends with the seller relay's own frame, `event: error` and a plain-text `data` line,
//   which the SDK cannot parse and throws as a SyntaxError. That frame is a relay defect, so this client is held
//   only to a throw with no HTTP status.
// - OpenAI Responses: a reply cut at a limit ends `incomplete` with `incomplete_details.reason` max_output_tokens or
//   content_filter, an item is in_progress, completed or incomplete
//   (developers.openai.com/api/reference/resources/responses); a stream that fails ends with `response.failed`,
//   whose `error.code` is one of `ResponseError.code` in openai.
//   Cached tokens in `usage.input_tokens_details.cached_tokens`; structured output in `text.format`
//   (`{ type: 'json_schema', name, schema, strict }`, developers.openai.com/api/docs/guides/structured-outputs).
//
// Live: the cases in `LIVE_SCRIPTS` are behaviours a real model produces too. Each has a prompt a model can act on
// and checks that hold for any model; the mock adds exact checks (its scripted text, ids and usage, and what the
// upstream was sent). On a testbench started with `--live`, only those cases run, without the `[script:...]` marker.
//
// Selecting cases: `ANTSEED_TESTBENCH_MATRIX` takes a comma-separated list of client names (messages, chat,
// responses), script names, `stream` or `json`, and whole case ids (`<client>-<stream|json>-<script>`). A case runs
// when its id is listed, or when it matches one listed value of each kind given: `messages,tool,parallel` runs the
// Messages tool cases, streamed and not. Unset, every case runs.
import { isDeepStrictEqual } from 'node:util';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { MOCK_USAGE, SCRIPTED, scriptMarker } from '../../lib/mock.mjs';
import { runAll } from '../../lib/stress.mjs';

export const meta = {
  description: 'Translation matrix: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses clients (the real SDKs) against a Chat Completions seller, streamed and not, for a text reply, one and two tool calls, a reply cut at its limit (also mid tool call, and a cut call its seller called finished), a filtered reply, an unknown finish reason, a stream that fails or stops without finishing, compact SSE, leaked think tags, cached usage and structured output. Each client reads what its API reference promises, and settlement equals what was signed. With --live, the cases a real model can produce run against the real upstream.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

export const topology = {
  mode: 'cli',
  sellers: [{ id: 'seller' }],
};

export const CLIENTS = ['messages', 'chat', 'responses'];
export const SCRIPTS = ['text', 'tool', 'parallel', 'length', 'length-tool', 'capped-tool', 'filter', 'odd-finish', 'fail', 'no-finish', 'compact', 'think', 'cached', 'structured'];
/** Behaviours a real model produces too: the cases that run with `--live` (see the header). */
export const LIVE_SCRIPTS = ['text', 'tool', 'parallel', 'length', 'structured'];

/**
 * Checks whose expectation depends on a fix that is not on this branch yet. They still run and their outcome is
 * recorded in a `matrix-pending` event, but they are not checks; every other check of the same case is. Remove an
 * entry once its fix has merged: on the mock, a case whose held checks all pass fails until its entry is removed
 * (`holdPending`), and the `matrixPendingPassing` metric names those cases, live too.
 * Each entry: case id (`<client>-<stream|json>-<script>`) -> { checks: [check labels], waitsFor }.
 */
export const PENDING = {
  ...bothModes('messages', 'odd-finish', {
    // A finish_reason outside the Chat Completions set reaches a Messages client unchanged.
    checks: ['a stop_reason the Messages API defines'],
    waitsFor: 'a Messages stop_reason for every finish_reason a seller sends',
  }),
  ...bothModes('messages', 'structured', {
    // `output_config.format` is dropped on the way to a Chat Completions seller, so the model is never asked for it:
    // on the mock the upstream check fails, and live a real model answers in free text.
    checks: ['the upstream was asked for the same JSON schema', 'the text is a JSON object of the schema'],
    waitsFor: 'structured output translated: Messages output_config.format to Chat Completions response_format',
  }),
  ...bothModes('responses', 'structured', {
    // `text.format` is dropped on the way to a Chat Completions seller (see Messages above).
    checks: ['the upstream was asked for the same JSON schema', 'output_text is a JSON object of the schema'],
    waitsFor: 'structured output translated: Responses text.format to Chat Completions response_format',
  }),
  // An unstreamed tool call cut at its limit reaches a Messages client with its partial arguments under a `raw` key.
  'messages-json-length-tool': { checks: ['an input with only keys its seller sent'], waitsFor: 'a cut tool call\'s input is never given a key its seller did not send' },
  'messages-json-capped-tool': { checks: ['an input with only keys its seller sent'], waitsFor: 'a cut tool call\'s input is never given a key its seller did not send' },
};

/**
 * Splits one case's checks by `PENDING`: `checks` are the ones that count, and `pending` records the held ones
 * (null when the case holds none). On the mock, an entry whose held checks all pass has had its fix merged and now
 * hides the next regression, so `checks` gains a failing one that says to remove it.
 */
export function holdPending(id, results, { live = false } = {}) {
  const waiting = PENDING[id];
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
const TOOL_SCRIPTS = new Set(['tool', 'parallel', 'length-tool', 'capped-tool']);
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
};
const shapeOf = (script) => ({ prompt: QUESTION, tools: TOOL_SCRIPTS.has(script), structured: false, maxTokens: MAX_TOKENS, ...CASE_SHAPE[script] });

// Every stop_reason the Messages API defines (`StopReason` in @anthropic-ai/sdk).
const MESSAGES_STOP_REASONS = ['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal'];
// Every `incomplete_details.reason` the Responses API defines (`Response.IncompleteDetails` in openai).
const RESPONSES_INCOMPLETE_REASONS = ['max_output_tokens', 'max_messages', 'content_filter', 'steered'];
// Every `error.code` a Responses answer can carry (`ResponseError.code` in openai).
const RESPONSES_ERROR_CODES = ['server_error', 'rate_limit_exceeded', 'invalid_prompt', 'data_residency_mismatch', 'bio_policy', 'misalignment_policy_violation', 'vector_store_timeout', 'invalid_image', 'invalid_image_format', 'invalid_base64_image', 'invalid_image_url', 'image_too_large', 'image_too_small', 'image_parse_error', 'image_content_policy_violation', 'invalid_image_mode', 'image_file_too_large', 'unsupported_image_media_type', 'empty_image_file', 'failed_to_download_image', 'image_file_not_found'];
const WEATHER = { name: SCRIPTED.toolName, description: 'The weather in a city', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };
// The structured answer's schema. Strict mode needs every property required and no others allowed.
const FORECAST = { name: 'forecast', schema: { type: 'object', properties: { city: { type: 'string' }, temperature_c: { type: 'number' } }, required: ['city', 'temperature_c'], additionalProperties: false } };

// What a Chat Completions client sends (see `run`), which the seller must get unchanged.
const CHAT_TOOLS = [{ type: 'function', function: { name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema } }];
const CHAT_FORMAT = { type: 'json_schema', json_schema: { name: FORECAST.name, schema: FORECAST.schema, strict: true } };

const parseArgs = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
/** The text of a Chat Completions message's content: a string, or its text parts joined. */
const textOf = (content) => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('') : undefined;
const isId = (value) => typeof value === 'string' && value.length > 0;
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const failure = (error) => ({ error: { name: error?.constructor?.name ?? 'Error', status: error?.status ?? null, message: String(error?.message ?? error).slice(0, 300) } });

/** The request the mock served for a case: the one whose messages carry the case's delivery tag. */
const upstreamFor = (served, id) => served.find((request) => JSON.stringify(request.messages ?? '').includes(`[req:${id}]`)) ?? null;

/**
 * Asks every planned case in turn, through `ask[client](prompt, stream, shape)`, and records what the client read
 * (`seen`) and, on the mock, what the upstream was sent (`upstream`, from `served()`, the mock's POST requests). The
 * upstream is read right after its case: the mock keeps the messages of only its latest requests (MOCK_MESSAGES_KEPT),
 * fewer than a full matrix sends.
 */
export async function askCases(planned, { live, ask, served, onCase = async () => {} }) {
  const cases = [];
  for (const entry of planned) {
    const shape = shapeOf(entry.script);
    // A real model gets the question alone; the mock reads the script and the delivery tag from the prompt.
    const prompt = live ? shape.prompt : `${scriptMarker(entry.script)} [req:${entry.id}] ${shape.prompt}`;
    const seen = await ask[entry.client](prompt, entry.stream, shape).catch(failure);
    await onCase(entry, seen);
    const upstream = live ? null : upstreamFor(await served(), entry.id);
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
    const [, client, mode, script] = token.match(/^([a-z]+)-(stream|json)-([a-z-]+)$/) ?? [];
    // A stream-only script has no unstreamed case.
    return CLIENTS.includes(client) && SCRIPTS.includes(script) && !(mode === 'json' && STREAM_ONLY.has(script));
  };
  const ids = tokens.filter(isCaseId);
  const clients = tokens.filter((token) => CLIENTS.includes(token));
  const scripts = tokens.filter((token) => SCRIPTS.includes(token));
  const modes = tokens.filter((token) => token === 'stream' || token === 'json');
  const unknown = tokens.filter((token) => ![ids, clients, scripts, modes].some((kind) => kind.includes(token)));
  if (unknown.length) throw new Error(`ANTSEED_TESTBENCH_MATRIX names no client, script, mode or case: ${unknown.join(', ')}`);
  const byKind = clients.length + scripts.length + modes.length > 0;
  return (entry) => ids.includes(entry.id) || (byKind
    && (clients.length === 0 || clients.includes(entry.client))
    && (scripts.length === 0 || scripts.includes(entry.script))
    && (modes.length === 0 || modes.includes(entry.mode)));
}

/** Every case of a run: all scripts on the mock, only `LIVE_SCRIPTS` on a real upstream, then `select` (see the header). */
export function matrixCases({ live = false, select = '' } = {}) {
  const keep = caseFilter(select);
  const cases = [];
  for (const client of CLIENTS) {
    for (const stream of [true, false]) {
      for (const script of live ? LIVE_SCRIPTS : SCRIPTS) {
        if (!stream && STREAM_ONLY.has(script)) continue;
        const mode = stream ? 'stream' : 'json';
        const entry = { id: `${client}-${mode}-${script}`, client, stream, mode, script };
        if (keep(entry)) cases.push(entry);
      }
    }
  }
  return cases;
}

/** What an Anthropic SDK client read, in a shape every expectation below reads. */
function seenByMessages(message) {
  const blocks = message.content ?? [];
  return {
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
 * including what the upstream was sent (`upstream`: the mock's record of the request). `id` is the case id, `model`
 * the model the client asked for and `prompt` the text it sent.
 */
export function expectations({ client, script, stream, seen, live = false, upstream = null, id = null, model = null, prompt = null }) {
  const threw = Boolean(seen.error);
  const read = !threw;
  const checks = [];
  const expect = (label, ok) => checks.push([label, Boolean(ok)]);
  const exact = (label, ok) => { if (!live) expect(label, ok); };
  const calls = seen.calls ?? [];
  // Every call needs an id of its own (a string, `id` or `call_id` in each API), which its result names.
  const ownIds = () => calls.every((call) => isId(call.id)) && new Set(calls.map((call) => call.id)).size === calls.length;
  const wholeCalls = (inputs) => calls.length === inputs.length && ownIds()
    && calls.every((call, index) => call.name === SCRIPTED.toolName && JSON.stringify(call.input) === JSON.stringify(inputs[index]));
  // Calls any model could make: each to the offered tool with a city, each under its own id.
  const weatherCalls = (atLeast) => calls.length >= atLeast && ownIds()
    && calls.every((call) => call.name === SCRIPTED.toolName && isObject(call.input) && typeof call.input.city === 'string');
  const paris = parseArgs(SCRIPTED.toolArguments[0]);
  const rome = parseArgs(SCRIPTED.toolArguments[1]);
  const shape = shapeOf(script);

  if (upstream && !live) {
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
  }

  if (script === 'fail' || script === 'no-finish') {
    // An answer that never finished never reads as one.
    // Mid-stream there is no HTTP status left to fail with: a status means the request failed before its stream.
    if (client === 'responses' && stream) {
      expect('ends as response.failed with an error the Responses API defines, never completed', read && seen.status === 'failed'
        && RESPONSES_ERROR_CODES.includes(seen.responseError?.code) && typeof seen.responseError?.message === 'string' && seen.responseError.message.length > 0);
    } else if (client === 'messages' && stream) {
      // The SDK raises an `event: error` frame as an APIError.
      expect('the SDK throws the stream\'s error event', threw && seen.error.name === 'APIError' && seen.error.status === null);
    } else if (!stream) {
      expect('the SDK throws a server error', threw && seen.error.status >= 500);
    } else {
      // The relay's plain-text error frame, or a stream with no finish_reason (see the header).
      expect('the SDK throws mid-stream', threw && seen.error.status === null);
    }
    return checks;
  }
  expect('the SDK reads the answer without an error', read);
  if (threw) return checks;

  // The mock reports `MOCK_USAGE` for every script, except the request's whole cap as output for `capped-tool`.
  const outputTokens = script === 'capped-tool' ? shape.maxTokens : MOCK_USAGE.completion_tokens;
  const structured = script === 'structured' ? parseArgs(seen.text) : undefined;
  // Exactly the schema's keys (it sets `additionalProperties: false`), and a temperature that is a real number.
  const structuredOk = isObject(structured)
    && JSON.stringify(Object.keys(structured).sort()) === JSON.stringify(Object.keys(FORECAST.schema.properties).sort())
    && typeof structured.city === 'string' && Number.isFinite(structured.temperature_c);

  if (client === 'messages') {
    const stop = { text: 'end_turn', compact: 'end_turn', cached: 'end_turn', think: 'end_turn', structured: 'end_turn', tool: 'tool_use', parallel: 'tool_use', length: 'max_tokens', 'length-tool': 'max_tokens', 'capped-tool': 'max_tokens', filter: 'refusal' }[script];
    if (stop) expect(`stop_reason ${stop}`, seen.stopReason === stop);
    // Whatever the seller called it, a client gets a stop_reason its API defines.
    if (script === 'odd-finish') expect('a stop_reason the Messages API defines', MESSAGES_STOP_REASONS.includes(seen.stopReason));
    expect('usage with input and output tokens', seen.usage?.input_tokens > 0 && seen.usage?.output_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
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
    // Passed through untouched, so a finish_reason is the seller's own, even one a translated client gets corrected.
    // The mock names each answer `chatcmpl-<tag>`, and the case id is its tag.
    exact('the seller\'s id and model', seen.id === `chatcmpl-${id}` && seen.model === model);
    const finish = { text: 'stop', compact: 'stop', cached: 'stop', think: 'stop', structured: 'stop', tool: 'tool_calls', parallel: 'tool_calls', length: 'length', 'length-tool': 'length', 'capped-tool': 'tool_calls', filter: 'content_filter', 'odd-finish': SCRIPTED.oddFinishReason }[script];
    expect(`finish_reason ${finish}`, seen.finishReason === finish);
    expect('usage with prompt and completion tokens', seen.usage?.prompt_tokens > 0 && seen.usage?.completion_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
    // Passed through untouched: the think markup is the seller's own text.
    if (script === 'think') exact('the text exactly as the seller wrote it', seen.text === SCRIPTED.thinkText);
    if (script === 'length' || script === 'filter') exact('the text that came before the cut', seen.text === SCRIPTED.partialText);
    if (script === 'tool') { expect('a tool call to the offered tool, with a city', weatherCalls(1)); exact('one tool call with its arguments', wholeCalls([paris])); }
    if (script === 'parallel') { expect('two or more tool calls, each with its own id and a city', weatherCalls(2)); exact('two tool calls, each with its own id and arguments', wholeCalls([paris, rome])); }
    if (script === 'length-tool' || script === 'capped-tool') exact('the cut arguments as sent', calls.length === 1 && calls[0].arguments === SCRIPTED.cutToolArguments.join(''));
    if (script === 'structured') { expect('the content is a JSON object of the schema', structuredOk); exact('the seller\'s JSON', seen.text === SCRIPTED.structured); }
    if (script === 'cached') exact('prompt_tokens with cached_tokens inside them', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.prompt_tokens_details?.cached_tokens === SCRIPTED.cachedTokens);
    exact('the usage', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.completion_tokens === outputTokens);
  }

  if (client === 'responses') {
    const reason = { length: 'max_output_tokens', 'length-tool': 'max_output_tokens', 'capped-tool': 'max_output_tokens', filter: 'content_filter' }[script] ?? null;
    if (reason) expect(`incomplete, incomplete_details.reason ${reason}`, seen.status === 'incomplete' && seen.incompleteReason === reason);
    else if (script === 'odd-finish') expect('a status and reason the Responses API defines', seen.status === 'completed' ? seen.incompleteReason === null : seen.status === 'incomplete' && RESPONSES_INCOMPLETE_REASONS.includes(seen.incompleteReason));
    else expect('completed', seen.status === 'completed' && seen.incompleteReason === null);
    expect('usage with input and output tokens', seen.usage?.input_tokens > 0 && seen.usage?.output_tokens > 0);
    if (script === 'text') expect('some text', seen.text.length > 0);
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) exact('the whole text', seen.text === SCRIPTED.text);
    if (script === 'think') expect('the text without the leaked think block, and no reasoning item unasked', seen.text === SCRIPTED.text && !seen.itemTypes.includes('reasoning'));
    // A reasoning model can spend its whole limit before it writes a message; one it wrote ends the output, cut.
    if (script === 'length') expect('the last item, if a message, is incomplete', seen.messages.length === 0 || (seen.itemTypes.at(-1) === 'message' && seen.messages.at(-1).status === 'incomplete'));
    if (script === 'length' || script === 'filter') exact('the text that came before the cut, in an incomplete message', seen.text === SCRIPTED.partialText && seen.messages.length === 1 && seen.messages[0].status === 'incomplete');
    if (script === 'tool') { expect('a completed function_call to the offered tool, with a city', weatherCalls(1) && calls.every((call) => call.status === 'completed')); exact('one completed function_call with its arguments', wholeCalls([paris])); }
    if (script === 'parallel') { expect('two or more completed function_calls, each with its own id and a city', weatherCalls(2) && calls.every((call) => call.status === 'completed')); exact('two function_calls, each with its own id and arguments', wholeCalls([paris, rome])); }
    if (script === 'length-tool' || script === 'capped-tool') {
      expect('the cut call is an incomplete function_call, never a completed one', calls.length === 1 && calls[0].status === 'incomplete');
      expect('the cut call names the offered tool, under a call_id', calls.length === 1 && calls[0].name === SCRIPTED.toolName && isId(calls[0].id));
      exact('the cut arguments as sent', calls.length === 1 && calls[0].arguments === SCRIPTED.cutToolArguments.join(''));
    }
    // A finished answer with text: its message items are finished too.
    if (['text', 'compact', 'cached', 'think', 'structured'].includes(script)) expect('every message is completed', seen.messages.length >= 1 && seen.messages.every((message) => message.status === 'completed'));
    if (script === 'structured') { expect('output_text is a JSON object of the schema', structuredOk); exact('the seller\'s JSON', seen.text === SCRIPTED.structured); }
    if (script === 'cached') expect('input_tokens with cached_tokens inside them', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.input_tokens_details?.cached_tokens === SCRIPTED.cachedTokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
    exact('the usage', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.output_tokens === outputTokens);
  }
  return checks;
}

export async function run(tb) {
  const [seller] = tb.sellers;
  const model = seller.models[0];
  const live = tb.manifest.upstream === 'live';
  // No retries: a failed answer must reach the test as the SDK first saw it.
  const anthropic = new Anthropic({ apiKey: 'testbench', baseURL: tb.proxyUrl, maxRetries: 0 });
  const openai = new OpenAI({ apiKey: 'testbench', baseURL: `${tb.proxyUrl}/v1`, maxRetries: 0 });

  const select = process.env.ANTSEED_TESTBENCH_MATRIX ?? '';
  const planned = matrixCases({ live, select });
  await tb.event('matrix-plan', { live, select, cases: planned.map((entry) => entry.id) });
  tb.check('the matrix selects at least one case', planned.length > 0, { live, select });
  if (!live) {
    const before = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
    tb.check('scenario starts on a fresh testbench (no upstream requests)', before.length === 0, before);
  }

  const ask = {
    async messages(prompt, stream, shape) {
      const params = {
        model, max_tokens: shape.maxTokens, messages: [{ role: 'user', content: prompt }],
        ...(shape.tools ? { tools: [{ name: WEATHER.name, description: WEATHER.description, input_schema: WEATHER.schema }] } : {}),
        ...(shape.structured ? { output_config: { format: { type: 'json_schema', schema: FORECAST.schema } } } : {}),
      };
      const message = stream ? await anthropic.messages.stream(params).finalMessage() : await anthropic.messages.create(params);
      return seenByMessages(message);
    },
    async chat(prompt, stream, shape) {
      const params = {
        model, max_completion_tokens: shape.maxTokens, messages: [{ role: 'user', content: prompt }],
        ...(shape.tools ? { tools: CHAT_TOOLS } : {}),
        ...(shape.structured ? { response_format: CHAT_FORMAT } : {}),
      };
      const completion = stream
        ? await openai.chat.completions.stream({ ...params, stream_options: { include_usage: true } }).finalChatCompletion()
        : await openai.chat.completions.create(params);
      return seenByChat(completion);
    },
    async responses(prompt, stream, shape) {
      const params = {
        model, max_output_tokens: shape.maxTokens, input: prompt,
        ...(shape.tools ? { tools: [{ type: 'function', name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema, strict: false }] } : {}),
        ...(shape.structured ? { text: { format: { type: 'json_schema', name: FORECAST.name, schema: FORECAST.schema, strict: true } } } : {}),
      };
      const response = stream ? await openai.responses.stream(params).finalResponse() : await openai.responses.create(params);
      return seenByResponses(response);
    },
  };

  // Every request runs before any check: a failed check stops the scenario, and a failing run should record them all.
  const served = async () => (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
  const cases = await askCases(planned, { live, ask, served, onCase: (entry, seen) => tb.event('matrix-case', { id: entry.id, seen }) });
  tb.metric('matrixCases', cases.length);

  if (!live) {
    const all = await served();
    const { byTag } = await tb.deliveries(seller.id);
    const missing = cases.filter((entry) => !byTag[entry.id] || !entry.upstream).map((entry) => entry.id);
    tb.check('every case reached the upstream as Chat Completions', missing.length === 0 && all.every((entry) => entry.path === '/v1/chat/completions'), { missing, paths: [...new Set(all.map((entry) => entry.path))] });
    const streamMismatch = cases.filter((entry) => byTag[entry.id] && byTag[entry.id].stream !== entry.stream).map((entry) => entry.id);
    tb.check('the upstream was asked to stream exactly when the client was', streamMismatch.length === 0, streamMismatch);
  }

  const pending = [];
  await runAll([
    ...cases.map((entry) => () => {
      const { upstream } = entry;
      const { checks, pending: held } = holdPending(entry.id, expectations({ ...entry, live, upstream, model }), { live });
      if (held) pending.push(held);
      const detail = { seen: entry.seen, ...(upstream ? { upstream: { maxTokens: upstream.maxTokens, limitField: upstream.limitField, tools: upstream.tools, responseFormat: upstream.responseFormat, lastMessage: upstream.messages?.at(-1) ?? null } } : {}) };
      return runAll(checks.map(([label, ok]) => () => tb.check(`${entry.id}: ${label}`, ok, detail)));
    }),
    async () => {
      await tb.event('matrix-pending', { cases: pending });
      tb.metric('matrixPending', pending.length);
      // A pending case whose held checks pass is ready to become a check: remove it from PENDING (on the mock, its
      // case fails until then).
      tb.metric('matrixPendingPassing', pending.filter((entry) => entry.passes).map((entry) => entry.id));
    },
    // The money is judged whatever the clients read: settlement equals what the buyer signed.
    async () => {
      await tb.closeAll();
      const settlement = await tb.assertSettlementMatchesSigned(await tb.signedBySeller());
      tb.metric('settledMicroUsdc', settlement.totalPaidMicroUsdc);
    },
  ]);
}
