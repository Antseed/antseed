// Every client API against a seller that speaks only Chat Completions, through the real SDKs: what each one reads
// for each upstream behaviour the mock can script (`MOCK_SCRIPTS` in lib/mock.mjs), streamed and not. Messages and
// Responses clients are translated by the buyer proxy; a Chat Completions client passes through untouched, so its
// row shows what the upstream said.
//
// The contract each client is held to comes from its API reference and SDK types:
// - Anthropic Messages: `stop_reason` is one of end_turn, max_tokens, stop_sequence, tool_use, pause_turn, refusal
//   (`StopReason` in @anthropic-ai/sdk); a stream reports a failure as an `event: error` frame, which the SDK throws
//   (platform.claude.com/docs/en/build-with-claude/streaming, "Error events"); `input_tokens` excludes
//   `cache_read_input_tokens` (the SDK's `Usage` docs: total input is their sum).
// - OpenAI Chat Completions: `finish_reason` stop, length, tool_calls or content_filter; cached tokens in
//   `usage.prompt_tokens_details.cached_tokens`. The SDK's stream helper throws on a stream that ends with no
//   finish_reason or carries an `error`.
// - OpenAI Responses: a reply cut at a limit ends `incomplete` with `incomplete_details.reason` max_output_tokens or
//   content_filter, an item is in_progress, completed or incomplete
//   (developers.openai.com/api/reference/resources/responses); a stream that fails ends with `response.failed`.
//   Cached tokens in `usage.input_tokens_details.cached_tokens`.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { MOCK_USAGE, SCRIPTED, scriptMarker } from '../../lib/mock.mjs';
import { runAll } from '../../lib/stress.mjs';

export const meta = {
  description: 'Translation matrix: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses clients (the real SDKs) against a Chat Completions seller, streamed and not, for a text reply, one and two tool calls, a reply cut at its limit (also mid tool call, and a cut call its seller called finished), a filtered reply, an unknown finish reason, a stream that fails or stops without finishing, compact SSE, leaked think tags and cached usage. Each client reads what its API reference promises, and settlement equals what was signed.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

export const topology = {
  mode: 'cli',
  sellers: [{ id: 'seller' }],
};

/**
 * Cases whose expectation depends on a fix that is not on this branch yet. They still run and their outcome is
 * recorded as a `matrix-pending` event, but they are not checks. Remove a case from here once its fix has merged.
 * Each entry: case id (`<client>-<stream|json>-<script>`) -> what it waits for.
 */
export const PENDING = {
  // A finish_reason outside the Chat Completions set reaches a Messages client unchanged, as a stop_reason
  // its API does not define.
  'messages-stream-odd-finish': 'a Messages stop_reason for every finish_reason a seller sends',
  'messages-json-odd-finish': 'a Messages stop_reason for every finish_reason a seller sends',
};

const CLIENTS = ['messages', 'chat', 'responses'];
const SCRIPTS = ['text', 'tool', 'parallel', 'length', 'length-tool', 'capped-tool', 'filter', 'odd-finish', 'fail', 'no-finish', 'compact', 'think', 'cached'];
// Upstream behaviours that only a stream has.
const STREAM_ONLY = new Set(['no-finish', 'compact']);
const TOOL_SCRIPTS = new Set(['tool', 'parallel', 'length-tool', 'capped-tool']);
const MAX_TOKENS = 64;
// Every stop_reason the Messages API defines (`StopReason` in @anthropic-ai/sdk).
const MESSAGES_STOP_REASONS = ['end_turn', 'max_tokens', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal'];
// Every `incomplete_details.reason` the Responses API defines (`Response.IncompleteDetails` in openai).
const RESPONSES_INCOMPLETE_REASONS = ['max_output_tokens', 'max_messages', 'content_filter', 'steered'];
const WEATHER = { name: SCRIPTED.toolName, description: 'The weather in a city', schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } };

const parseArgs = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const failure = (error) => ({ error: { name: error?.constructor?.name ?? 'Error', status: error?.status ?? null, message: String(error?.message ?? error).slice(0, 300) } });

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
 * threw (`seen.error`).
 */
function expectations(client, script, stream, seen) {
  const threw = Boolean(seen.error);
  const read = !threw;
  const checks = [];
  const expect = (label, ok) => checks.push([label, Boolean(ok)]);
  const calls = seen.calls ?? [];
  const wholeCalls = (inputs) => calls.length === inputs.length
    && new Set(calls.map((call) => call.id)).size === inputs.length
    && calls.every((call, index) => call.name === SCRIPTED.toolName && JSON.stringify(call.input) === JSON.stringify(inputs[index]));
  const paris = parseArgs(SCRIPTED.toolArguments[0]);
  const rome = parseArgs(SCRIPTED.toolArguments[1]);

  if (script === 'fail' || script === 'no-finish') {
    // An answer that never finished never reads as one.
    if (client === 'responses' && stream) {
      expect('ends as response.failed, never completed', read && seen.status === 'failed' && Boolean(seen.responseError?.code));
    } else if (client === 'messages' && stream) {
      // The SDK raises an `event: error` frame as an APIError.
      expect('the SDK throws the stream\'s error event', threw && seen.error.name === 'APIError');
    } else if (!stream) {
      expect('the SDK throws a server error', threw && seen.error.status >= 500);
    } else {
      expect('the SDK throws', threw);
    }
    return checks;
  }
  expect('the SDK reads the answer without an error', read);
  if (threw) return checks;

  if (client === 'messages') {
    const stop = { text: 'end_turn', compact: 'end_turn', cached: 'end_turn', think: 'end_turn', tool: 'tool_use', parallel: 'tool_use', length: 'max_tokens', 'length-tool': 'max_tokens', 'capped-tool': 'max_tokens', filter: 'refusal' }[script];
    if (stop) expect(`stop_reason ${stop}`, seen.stopReason === stop);
    // Whatever the seller called it, a client gets a stop_reason its API defines.
    if (script === 'odd-finish') expect('a stop_reason the Messages API defines', MESSAGES_STOP_REASONS.includes(seen.stopReason));
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) expect('the whole text', seen.text === SCRIPTED.text);
    if (script === 'think') expect('the text without the leaked think block, and no thinking block unasked', seen.text === SCRIPTED.text && !seen.blockTypes.includes('thinking'));
    if (script === 'length' || script === 'filter') expect('the text that came before the cut', seen.text === SCRIPTED.partialText);
    if (script === 'tool') expect('one tool_use block with its input', wholeCalls([paris]));
    if (script === 'parallel') expect('two tool_use blocks, each with its own id and input', wholeCalls([paris, rome]));
    if (script === 'cached') expect('input_tokens without the cached ones, cache_read_input_tokens with them', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens - SCRIPTED.cachedTokens && seen.usage?.cache_read_input_tokens === SCRIPTED.cachedTokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
    if (script === 'text') expect('the usage', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
  }

  if (client === 'chat') {
    // Passed through untouched, so a finish_reason is the seller's own, even one a translated client gets corrected.
    const finish = { text: 'stop', compact: 'stop', cached: 'stop', think: 'stop', tool: 'tool_calls', parallel: 'tool_calls', length: 'length', 'length-tool': 'length', 'capped-tool': 'tool_calls', filter: 'content_filter', 'odd-finish': SCRIPTED.oddFinishReason }[script];
    expect(`finish_reason ${finish}`, seen.finishReason === finish);
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) expect('the whole text', seen.text === SCRIPTED.text);
    // Passed through untouched: the think markup is the seller's own text.
    if (script === 'think') expect('the text exactly as the seller wrote it', seen.text === SCRIPTED.thinkText);
    if (script === 'length' || script === 'filter') expect('the text that came before the cut', seen.text === SCRIPTED.partialText);
    if (script === 'tool') expect('one tool call with its arguments', wholeCalls([paris]));
    if (script === 'parallel') expect('two tool calls, each with its own id and arguments', wholeCalls([paris, rome]));
    if (script === 'length-tool' || script === 'capped-tool') expect('the cut arguments as sent', calls.length === 1 && calls[0].arguments === SCRIPTED.cutToolArguments.join(''));
    if (script === 'cached') expect('prompt_tokens with cached_tokens inside them', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.prompt_tokens_details?.cached_tokens === SCRIPTED.cachedTokens);
    if (script === 'text') expect('the usage', seen.usage?.prompt_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.completion_tokens === MOCK_USAGE.completion_tokens);
  }

  if (client === 'responses') {
    const reason = { length: 'max_output_tokens', 'length-tool': 'max_output_tokens', 'capped-tool': 'max_output_tokens', filter: 'content_filter' }[script] ?? null;
    if (reason) expect(`incomplete, incomplete_details.reason ${reason}`, seen.status === 'incomplete' && seen.incompleteReason === reason);
    else if (script === 'odd-finish') expect('a status and reason the Responses API defines', seen.status === 'completed' ? seen.incompleteReason === null : seen.status === 'incomplete' && RESPONSES_INCOMPLETE_REASONS.includes(seen.incompleteReason));
    else expect('completed', seen.status === 'completed' && seen.incompleteReason === null);
    if (['text', 'compact', 'cached', 'odd-finish'].includes(script)) expect('the whole text', seen.text === SCRIPTED.text);
    if (script === 'think') expect('the text without the leaked think block, and no reasoning item unasked', seen.text === SCRIPTED.text && !seen.itemTypes.includes('reasoning'));
    if (script === 'length' || script === 'filter') expect('the text that came before the cut, in an incomplete message', seen.text === SCRIPTED.partialText && seen.messages.length === 1 && seen.messages[0].status === 'incomplete');
    if (script === 'tool') expect('one completed function_call with its arguments', wholeCalls([paris]) && calls.every((call) => call.status === 'completed'));
    if (script === 'parallel') expect('two completed function_calls, each with its own id and arguments', wholeCalls([paris, rome]) && calls.every((call) => call.status === 'completed'));
    if (script === 'length-tool' || script === 'capped-tool') expect('the cut call is an incomplete function_call, never a completed one', calls.length === 1 && calls[0].status === 'incomplete');
    if (script === 'cached') expect('input_tokens with cached_tokens inside them', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.input_tokens_details?.cached_tokens === SCRIPTED.cachedTokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
    if (script === 'text') expect('the usage', seen.usage?.input_tokens === MOCK_USAGE.prompt_tokens && seen.usage?.output_tokens === MOCK_USAGE.completion_tokens);
  }
  return checks;
}

export async function run(tb) {
  const [seller] = tb.sellers;
  const model = seller.models[0];
  // No retries: a failed answer must reach the test as the SDK first saw it.
  const anthropic = new Anthropic({ apiKey: 'testbench', baseURL: tb.proxyUrl, maxRetries: 0 });
  const openai = new OpenAI({ apiKey: 'testbench', baseURL: `${tb.proxyUrl}/v1`, maxRetries: 0 });

  const before = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
  tb.check('scenario starts on a fresh testbench (no upstream requests)', before.length === 0, before);

  const ask = {
    async messages(prompt, stream, tools) {
      const params = { model, max_tokens: MAX_TOKENS, messages: [{ role: 'user', content: prompt }], ...(tools ? { tools: [{ name: WEATHER.name, description: WEATHER.description, input_schema: WEATHER.schema }] } : {}) };
      const message = stream ? await anthropic.messages.stream(params).finalMessage() : await anthropic.messages.create(params);
      return seenByMessages(message);
    },
    async chat(prompt, stream, tools) {
      const params = { model, max_completion_tokens: MAX_TOKENS, messages: [{ role: 'user', content: prompt }], ...(tools ? { tools: [{ type: 'function', function: { name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema } }] } : {}) };
      const completion = stream
        ? await openai.chat.completions.stream({ ...params, stream_options: { include_usage: true } }).finalChatCompletion()
        : await openai.chat.completions.create(params);
      return seenByChat(completion);
    },
    async responses(prompt, stream, tools) {
      const params = { model, max_output_tokens: MAX_TOKENS, input: prompt, ...(tools ? { tools: [{ type: 'function', name: WEATHER.name, description: WEATHER.description, parameters: WEATHER.schema, strict: false }] } : {}) };
      const response = stream ? await openai.responses.stream(params).finalResponse() : await openai.responses.create(params);
      return seenByResponses(response);
    },
  };

  // Every request runs before any check: a failed check stops the scenario, and a failing run should record them all.
  const cases = [];
  for (const client of CLIENTS) {
    for (const stream of [true, false]) {
      for (const script of SCRIPTS) {
        if (!stream && STREAM_ONLY.has(script)) continue;
        const id = `${client}-${stream ? 'stream' : 'json'}-${script}`;
        const prompt = `${scriptMarker(script)} [req:${id}] What is the weather in Paris?`;
        const seen = await ask[client](prompt, stream, TOOL_SCRIPTS.has(script)).catch(failure);
        await tb.event('matrix-case', { id, seen });
        cases.push({ id, client, stream, script, seen });
      }
    }
  }
  tb.metric('matrixCases', cases.length);

  const served = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
  const { byTag } = await tb.deliveries(seller.id);
  const missing = cases.filter((entry) => !byTag[entry.id]).map((entry) => entry.id);
  tb.check('every case reached the upstream as Chat Completions', missing.length === 0 && served.every((entry) => entry.path === '/v1/chat/completions'), { missing, paths: [...new Set(served.map((entry) => entry.path))] });
  const streamMismatch = cases.filter((entry) => byTag[entry.id] && byTag[entry.id].stream !== entry.stream).map((entry) => entry.id);
  tb.check('the upstream was asked to stream exactly when the client was', streamMismatch.length === 0, streamMismatch);

  const pending = [];
  await runAll([
    ...cases.map((entry) => () => {
      const results = expectations(entry.client, entry.script, entry.stream, entry.seen);
      const failed = results.filter(([, ok]) => !ok).map(([label]) => label);
      if (PENDING[entry.id]) {
        pending.push({ id: entry.id, waitsFor: PENDING[entry.id], passes: failed.length === 0, failed });
        return;
      }
      return runAll(results.map(([label, ok]) => () => tb.check(`${entry.id}: ${label}`, ok, entry.seen)));
    }),
    async () => {
      await tb.event('matrix-pending', { cases: pending });
      tb.metric('matrixPending', pending.length);
      // A pending case that passes is ready to become a check: remove it from PENDING.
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
