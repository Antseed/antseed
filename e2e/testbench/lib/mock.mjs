import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrng, derive } from './prng.mjs';
import { apiOfPath, errorReply, offeredToolNames, readUpstreamRequest, writeScripted } from './mock-apis.mjs';

const FIXTURE_PNG = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'pixel.png');
export const MOCK_USAGE = { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 };
export const NO_USAGE_MARKER = '[no-usage]';
/**
 * `[parallel-tools]` in a streamed prompt that offers tools: the user turn is answered with two parallel tool calls
 * that share `index: 0` and differ only by `id`, as some OpenAI-compatible upstreams stream them. The turn after the
 * tool results gets the usual text reply.
 */
export const PARALLEL_TOOLS_MARKER = '[parallel-tools]';
/**
 * `[shell-write]` in a streamed prompt that offers `bash`: the user turn is answered with one file-changing shell
 * call (`touch testbench-shell-write.txt`), which a desktop chat in Ask first stops to approve. The turn after the
 * tool result gets the usual text reply.
 */
export const SHELL_WRITE_MARKER = '[shell-write]';
/**
 * `[script:<name>]` in a chat prompt (`scriptMarker(name)`) answers that request with one scripted reply, streamed or
 * not; `SCRIPTED` holds what the replies say. The translation matrix (`scenarios/features/translation-matrix.mjs`)
 * drives every client API through each one. A tool call names the first tool the request offers, else
 * `get_weather`. Of the mock's other settings, `fault500Rate` still applies first (a tagged request can get a 500
 * instead of its script) and `disconnectRate` does not. Usage is the fixed `MOCK_USAGE`, or under `usage: 'load'`
 * the request's drawn usage instead, sent on a stream only when the request asks for it, as elsewhere.
 *
 * - `text`: a whole text answer (`SCRIPTED.text`).
 * - `tool`: one tool call, `finish_reason: "tool_calls"`. `parallel`: two calls, at indexes 0 and 1.
 * - `length`: text cut at the output limit (`finish_reason: "length"`). `length-tool`: a tool call whose arguments
 *   stop mid-value, `finish_reason: "length"`. `capped-tool`: the same cut call, but called finished
 *   (`finish_reason: "tool_calls"`), as some sellers do when the output cap cuts a call. Its usage reports the
 *   request's whole cap (`max_completion_tokens` or `max_tokens`) as completion tokens.
 * - `filter`: text a content filter stopped (`finish_reason: "content_filter"`). `odd-finish`: a whole text answer
 *   whose `finish_reason` is `SCRIPTED.oddFinishReason`, a value outside the standard's set.
 * - `fail`: the connection drops mid-answer, after some text (streamed) or part of the JSON body (not streamed).
 * - `no-finish` (streamed): some text, then the response ends cleanly with no finish chunk and no `[DONE]`.
 * - `compact` (streamed): a whole text answer written with no space after `data:`.
 * - `think`: think markup leaked at the start of the text (`SCRIPTED.thinkText`), then the answer.
 * - `cached`: a whole text answer whose usage reports `SCRIPTED.cachedTokens` of the prompt as cached.
 * - `structured`: a whole answer that is the JSON object `SCRIPTED.structured`, as a model asked for structured
 *   output writes it.
 * - `rate-limited`: a 429 with `retry-after: 1` and the API's rate limit error. `server-error`: a 500 with the API's
 *   server error (`errorReply` in lib/mock-apis.mjs).
 * - `history`: the text answer, to a request whose history holds a tool call and its result; each request records
 *   them as `toolHistory` (`readToolHistory` in lib/mock-apis.mjs).
 *
 * A seller of another API gets the same replies in its own shapes (lib/mock-apis.mjs): `/v1/messages` answers as
 * Anthropic Messages and `/v1/responses` (or `/codex/responses`, the Codex backend path of the `openai-responses`
 * plugin) as OpenAI Responses. `SCRIPTS_BY_API` lists the scripts each API has: leaked think markup is an
 * OpenAI-compatible server's habit, and a Responses answer has no open finish reason for `odd-finish`.
 * `[pause:<ms>]` in a prompt waits that long after the first piece of a streamed answer's text.
 *
 * Each recorded request keeps its API (`api`), the `response_format` (`responseFormat`, Chat Completions) and `tools`
 * it was sent with, which field carried its output limit (`limitField`: `max_completion_tokens`, `max_tokens`,
 * `max_output_tokens` or null), and the same facts in every API's terms: the last user turn's text (`prompt`), the
 * tools offered as `{ name, schema }` (`toolsOffered`) and the structured output asked for (`format`).
 */
export const MOCK_SCRIPTS = ['text', 'tool', 'parallel', 'length', 'length-tool', 'capped-tool', 'filter', 'odd-finish', 'fail', 'no-finish', 'compact', 'think', 'cached', 'structured', 'rate-limited', 'server-error', 'history'];
export const SCRIPTS_BY_API = {
  chat: MOCK_SCRIPTS,
  messages: MOCK_SCRIPTS.filter((script) => script !== 'think'),
  responses: MOCK_SCRIPTS.filter((script) => script !== 'think' && script !== 'odd-finish'),
};
/** Scripts that answer with an upstream error status before any of an answer. */
export const ERROR_SCRIPTS = new Set(['rate-limited', 'server-error']);
export const scriptMarker = (name) => `[script:${name}]`;
export const pauseMarker = (ms) => `[pause:${ms}]`;
const SCRIPT = /\[script:([a-z-]+)\]/;
const PAUSE = /\[pause:(\d{1,6})\]/;
export const SCRIPTED = {
  text: 'Scripted answer.',
  partialText: 'Scripted answer cut',
  toolName: 'get_weather',
  // The result a `history` request's earlier tool call returned.
  toolResult: 'Sunny, 21 degrees Celsius.',
  toolArguments: ['{"city":"Paris"}', '{"city":"Rome"}'],
  // Streamed in two pieces; joined they stop mid-value.
  cutToolArguments: ['{"city":', '"Par'],
  thinkText: '<think>Weighing the question.</think>Scripted answer.',
  oddFinishReason: 'vendor_specific_reason',
  cachedTokens: 4,
  structured: '{"city":"Paris","temperature_c":21}',
};

/** What a scripted request (see `MOCK_SCRIPTS`) answers: its text, its tool calls as `[index, argument pieces]`, its finish reason and usage. */
function scriptedReply(script, toolName, usageBody, cap) {
  const call = (index, args) => ({ index, id: `call_scripted_${index}`, type: 'function', function: { name: toolName, arguments: args } });
  let usage = usageBody;
  if (script === 'cached') usage = { ...usageBody, prompt_tokens_details: { cached_tokens: SCRIPTED.cachedTokens } };
  if (script === 'capped-tool' && cap > 0) usage = { ...usageBody, completion_tokens: cap, total_tokens: usageBody.prompt_tokens + cap };
  switch (script) {
    case 'tool':
      return { usage, finish: 'tool_calls', content: null, calls: [[0, [SCRIPTED.toolArguments[0]]]], call };
    case 'parallel':
      return { usage, finish: 'tool_calls', content: null, calls: [[0, [SCRIPTED.toolArguments[0]]], [1, [SCRIPTED.toolArguments[1]]]], call };
    case 'length':
      return { usage, finish: 'length', content: SCRIPTED.partialText, calls: [], call };
    case 'length-tool':
      return { usage, finish: 'length', content: null, calls: [[0, SCRIPTED.cutToolArguments]], call };
    case 'capped-tool':
      return { usage, finish: 'tool_calls', content: null, calls: [[0, SCRIPTED.cutToolArguments]], call };
    case 'odd-finish':
      return { usage, finish: SCRIPTED.oddFinishReason, content: SCRIPTED.text, calls: [], call };
    case 'filter':
      return { usage, finish: 'content_filter', content: SCRIPTED.partialText, calls: [], call };
    case 'fail':
    case 'no-finish':
      return { usage, finish: null, content: SCRIPTED.partialText, calls: [], call };
    case 'think':
      return { usage, finish: 'stop', content: SCRIPTED.thinkText, calls: [], call };
    case 'structured':
      return { usage, finish: 'stop', content: SCRIPTED.structured, calls: [], call };
    default:
      return { usage, finish: 'stop', content: SCRIPTED.text, calls: [], call };
  }
}
/** The field a Chat Completions request put its output limit in; the newer one wins when both are sent. */
function limitField(body) {
  if (body.max_completion_tokens !== undefined) return 'max_completion_tokens';
  if (body.max_tokens !== undefined) return 'max_tokens';
  return null;
}
/**
 * `[long-write:N]` in the last user message of a streamed prompt that offers `write`: the turn is answered with one
 * `write` call to `testbench-long-write-N.txt` whose content is N output tokens (4 characters each), like an agent
 * writing a big file. As an upstream does, the call
 * stops at the request's `max_tokens` (or `max_completion_tokens`): a cut call ends with `finish_reason: "length"`,
 * its arguments unfinished, and reports `max_tokens` output tokens. The turn after the tool result gets the usual
 * text reply. N is at most `MAX_LONG_WRITE_TOKENS`; a larger N is not a marker.
 */
export const LONG_WRITE_MARKER = /\[long-write:(\d+)\]/;
export const MAX_LONG_WRITE_TOKENS = 200_000;
/** The file a `[long-write:N]` answer writes. */
export const longWriteFile = (tokens) => `testbench-long-write-${tokens}.txt`;
const FIXED_IMAGE_INPUT_TOKENS = 10;
const WORDS = 'the quick brown fox jumps over lazy dogs while seven agents argue about payment channels'.split(' ');
const TAG = /\[req:([a-z0-9-]+)\]/i;

function makeText(tokens) {
  const parts = [];
  let length = 0;
  const target = tokens * 4;
  while (length < target) {
    const word = WORDS[(length * 7 + parts.length) % WORDS.length];
    parts.push(word);
    length += word.length + 1;
  }
  return parts.join(' ').slice(0, target);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The output limit a Chat Completions request asks for, or null when it sets none; the newer field wins when both are sent, as in `limitField`. */
function requestedMaxTokens(body) {
  const value = body.max_completion_tokens ?? body.max_tokens;
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Micro-USDC for `usage` at a model's price: USD per million tokens is micro-USDC per token, rounded once
 * over the total like the seller's metering. Images add their unit price per image.
 */
export function usageCost(price = {}, { prompt = 0, completion = 0, images = 0 } = {}) {
  const tokens = prompt * (price.inputUsdPerMillion ?? 0) + completion * (price.outputUsdPerMillion ?? 0);
  return BigInt(Math.max(0, Math.round(tokens))) + BigInt(Math.round((price.imageUsd ?? 0) * 1_000_000)) * BigInt(images);
}

/**
 * OpenAI-compatible upstream for testbench sellers.
 *
 * `usage: 'fixed'` (default) answers 10 in + 8 out tokens after `latencyMs`, so receipts and settlement are exact.
 * `usage: 'load'` behaves like real traffic (the e2e/stress mock): prompt tokens from the request size, a random
 * completion within `outTokens`, latency within `latencyRangeMs`, streams chunked over that time.
 *
 * Both modes keep a delivery ledger keyed by the `[req:TAG]` marker in the prompt (or `untagged-N`): whether any
 * byte of the response reached the wire, how it ended (ok, 500, disconnect, client-gone) and what it cost at the
 * seller's price. That ledger is the independent judge of what the buyer owes. `fault500Rate` and
 * `disconnectRate` inject upstream errors and mid-response disconnects on tagged requests; change them with setFaults.
 *
 * `random` only seeds the mock: each request draws from its own stream keyed by tag and attempt, so what a request
 * gets does not depend on the order concurrent requests arrive in. The ledger records the drawn `latencyMs`.
 *
 * `compactSse` writes SSE lines with no space after the colon (`data:{...}`), which the standard allows. `emptyAnswers`
 * answers every unscripted request with no text (with its usage), as an upstream that answers empty does.
 */
/**
 * How many of the latest requests keep their `messages` in the request log: enough for a scenario to read what the
 * seller was sent, without holding every prompt of a long or stress run.
 */
export const MOCK_MESSAGES_KEPT = 32;

export async function startMock({ models, label = 'mock', latencyMs = 0, usage = 'fixed', latencyRangeMs = [50, 3000], outTokens = [100, 4000], fault500Rate = 0, disconnectRate = 0, compactSse = false, emptyAnswers = false, pricing = {}, random = Math.random }) {
  const png = await readFile(FIXTURE_PNG);
  const state = { latencyMs, faults: { fault500Rate, disconnectRate }, requests: [], deliveries: new Map(), active: 0, maxActive: 0 };
  const known = new Set(models);
  const streamSeed = Math.floor(random() * 2 ** 32);
  const between = (draw, [min, max]) => min + draw() * (max - min);
  const betweenInt = (draw, [min, max]) => Math.floor(min + draw() * (max - min + 1));
  const attemptOf = (tag) => { const previous = state.deliveries.get(tag); return previous ? (previous.attempts ?? 1) + 1 : 1; };
  const requestRandom = (tag) => createPrng(derive(streamSeed, `${tag}#${attemptOf(tag)}`));
  // A tag seen again (an upstream retry) is judged by its latest attempt, as in e2e/stress/mock-upstream.mjs.
  const record = (tag, entry) => {
    const previous = state.deliveries.get(tag);
    if (previous) entry.attempts = (previous.attempts ?? 1) + 1;
    state.deliveries.set(tag, entry);
    return entry;
  };

  async function answer(api, response, body, gone, requestRecord) {
    const read = readUpstreamRequest(api, body);
    const { content } = read;
    const tagged = content.match(TAG);
    const tag = tagged ? tagged[1] : `untagged-${state.requests.length}`;
    const draw = requestRandom(tag);
    const load = usage === 'load';
    const prompt = load ? Math.max(1, Math.ceil(content.length / 4)) : MOCK_USAGE.prompt_tokens;
    const completion = load ? betweenInt(draw, outTokens) : MOCK_USAGE.completion_tokens;
    const totalMs = load ? between(draw, latencyRangeMs) : state.latencyMs;
    const stream = body.stream === true;
    const entry = record(tag, { status: 'pending', started: false, stream, model: body.model, prompt, completion, latencyMs: totalMs, cost: String(usageCost(pricing[body.model], { prompt, completion })) });
    const usageBody = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
    // `[no-usage]` in the prompt stands for an upstream that never reports usage, even when asked.
    const reportsUsage = !content.includes(NO_USAGE_MARKER);
    // `emptyAnswers`: every unscripted answer holds no text, as an upstream that answers empty does.
    const text = emptyAnswers ? '' : load ? makeText(completion) : `Hello from ${label} (${body.model}).`;
    const id = { chat: `chatcmpl-${tag}`, messages: `msg_${tag}`, responses: `resp_${tag}` }[api];
    const created = Math.floor(Date.now() / 1000);
    // One Chat Completions stream chunk, for every streamed answer below.
    const dataField = compactSse ? 'data:' : 'data: ';
    const chunk = (choices, usageChunk = null) => `${dataField}${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices, usage: usageChunk })}\n\n`;
    // Ends every streamed answer below: its finish frame, usage only when the request asks for it (as the OpenAI spec
    // says), and the end marker.
    const finishStream = (finishReason, usage = usageBody) => {
      response.write(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
      if (reportsUsage && body.stream_options?.include_usage === true) response.write(chunk([], usage));
      response.end(`${dataField}[DONE]\n\n`);
      entry.status = 'ok';
    };
    // Opens every streamed answer below once `waitMs` has passed, with its tool calls counted in the ledger: false
    // when the client left meanwhile.
    const startStream = async (waitMs, toolCalls = 0) => {
      await sleep(waitMs);
      if (gone()) { entry.status = 'client-gone'; return false; }
      entry.started = true;
      if (toolCalls > 0) entry.toolCalls = toolCalls;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      return true;
    };

    if (tagged && draw() < state.faults.fault500Rate) {
      await sleep(totalMs / 3);
      entry.status = '500';
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify(api === 'messages' ? { type: 'error', error: { type: 'api_error', message: 'mock upstream internal error' } } : { error: { message: 'mock upstream internal error', type: 'server_error' } }));
      return;
    }
    const toolNames = offeredToolNames(read);
    const scripted = content.match(SCRIPT)?.[1];
    // A request to another API than Chat Completions is always scripted: plain text unless it names a script.
    const script = scripted && MOCK_SCRIPTS.includes(scripted) ? scripted : api !== 'chat' ? 'text' : null;
    if (script) {
      await sleep(totalMs);
      if (gone()) { entry.status = 'client-gone'; return; }
      entry.script = script;
      if (ERROR_SCRIPTS.has(script)) {
        const { status, headers, body: errorBody } = errorReply(api, script);
        entry.status = String(status);
        response.writeHead(status, headers);
        response.end(JSON.stringify(errorBody));
        return;
      }
      entry.started = true;
      const cap = Number(read.maxTokens ?? 0);
      const reply = scriptedReply(script, toolNames[0] ?? SCRIPTED.toolName, usageBody, cap);
      if (!scripted) reply.content = text;
      if (reply.usage.completion_tokens !== completion) {
        entry.completion = reply.usage.completion_tokens;
        entry.cost = String(usageCost(pricing[body.model], { prompt, completion: entry.completion }));
      }
      const pauseMs = Number(content.match(PAUSE)?.[1] ?? 0);
      entry.status = await writeScripted(api, {
        response, reply, script, id, model: body.model, stream, sleep, pauseMs, reportsUsage,
        compact: script === 'compact' || compactSse, includeUsage: body.stream_options?.include_usage === true,
      });
      return;
    }
    if (stream && content.includes(PARALLEL_TOOLS_MARKER) && toolNames.length > 0 && body.messages?.at(-1)?.role === 'user') {
      // A read-only tool when one is offered, so a desktop chat runs both calls without an approval prompt.
      const name = toolNames.includes('read') ? 'read' : toolNames[0];
      if (!await startStream(totalMs, 2)) return;
      const call = (callId, path) => ({ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify({ path }) } });
      response.write(chunk([{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [call(`call_${tag}_a`, 'testbench-missing-a.txt')] }, finish_reason: null }]));
      response.write(chunk([{ index: 0, delta: { tool_calls: [call(`call_${tag}_b`, 'testbench-missing-b.txt')] }, finish_reason: null }]));
      finishStream('tool_calls');
      return;
    }
    if (stream && content.includes(SHELL_WRITE_MARKER) && toolNames.includes('bash') && body.messages?.at(-1)?.role === 'user') {
      if (!await startStream(totalMs, 1)) return;
      const call = { index: 0, id: `call_${tag}_shell`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'touch testbench-shell-write.txt' }) } };
      response.write(chunk([{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: null }]));
      finishStream('tool_calls');
      return;
    }
    const lastMessage = body.messages?.at(-1);
    const longWrite = lastMessage?.role === 'user' ? JSON.stringify(lastMessage.content ?? '').match(LONG_WRITE_MARKER) : null;
    const wanted = longWrite ? Number(longWrite[1]) : 0;
    if (stream && longWrite && wanted <= MAX_LONG_WRITE_TOKENS && toolNames.includes('write')) {
      const maxTokens = requestedMaxTokens(body);
      const cut = maxTokens !== null && maxTokens < wanted;
      const outTokens = cut ? maxTokens : wanted;
      // A cut call sends only its first outTokens × 4 characters, so only that much content is made.
      const args = JSON.stringify({ path: longWriteFile(wanted), content: makeText(outTokens) });
      const sent = cut ? args.slice(0, outTokens * 4) : args;
      const finishReason = cut ? 'length' : 'tool_calls';
      Object.assign(entry, { completion: outTokens, cost: String(usageCost(pricing[body.model], { prompt, completion: outTokens })), toolCalls: 1 });
      // On the request, not only the ledger: the next turn resends the conversation, so it carries the same tag.
      requestRecord.longWrite = { tokens: wanted, maxTokens, finishReason, outTokens };
      if (!await startStream(totalMs)) return;
      const callId = `call_${tag}_write`;
      response.write(chunk([{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: 'write', arguments: '' } }] }, finish_reason: null }]));
      const step = 4096;
      for (let offset = 0; offset < sent.length; offset += step) {
        if (gone()) { entry.status = 'client-gone'; return; }
        response.write(chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: sent.slice(offset, offset + step) } }] }, finish_reason: null }]));
      }
      finishStream(finishReason, { prompt_tokens: prompt, completion_tokens: outTokens, total_tokens: prompt + outTokens });
      return;
    }
    const disconnect = tagged && draw() < state.faults.disconnectRate;
    if (!stream) {
      await sleep(totalMs);
      if (gone()) { entry.status = 'client-gone'; return; }
      if (disconnect) { entry.status = 'disconnect'; response.socket?.destroy(); return; }
      entry.started = true;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id, object: 'chat.completion', created, model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }], ...(reportsUsage ? { usage: usageBody } : {}) }));
      entry.status = 'ok';
      return;
    }
    // Streaming: under load the first byte comes after ~20% of the latency and the rest in chunks over the
    // remaining time; fixed usage waits the whole latency, then sends one chunk.
    if (!await startStream(load ? totalMs * 0.2 : totalMs)) return;
    const pieces = load ? Math.max(2, Math.min(40, Math.ceil(text.length / 400))) : 1;
    const step = Math.ceil(text.length / pieces);
    const cutAt = disconnect ? Math.max(1, betweenInt(draw, [1, Math.max(1, pieces - 1)])) : -1;
    response.write(chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]));
    for (let index = 0; index < pieces; index += 1) {
      if (gone()) { entry.status = 'client-gone'; return; }
      if (index === cutAt || (disconnect && pieces === 1)) { entry.status = 'disconnect'; response.socket?.destroy(); return; }
      response.write(chunk([{ index: 0, delta: { content: text.slice(index * step, (index + 1) * step) }, finish_reason: null }]));
      if (load) await sleep((totalMs * 0.8) / pieces);
    }
    if (gone()) { entry.status = 'client-gone'; return; }
    finishStream('stop');
  }

  // Speech as OpenAI answers `/v1/audio/speech`: MP3 audio (silent 417-byte MPEG-1 layer III frames, 128 kbps,
  // 44.1 kHz), or with `stream_format: "sse"` the same bytes in base64 `speech.audio.delta` events, cut mid-frame,
  // then `speech.audio.done` with the usage (the `CreateSpeechResponseStreamEvent` schema of OpenAI's API reference).
  function speech(response, body) {
    const audio = Buffer.alloc(417 * 8);
    for (let frame = 0; frame < 8; frame += 1) audio.set([0xff, 0xfb, 0x90, 0x00], frame * 417);
    if (body.stream_format !== 'sse') {
      response.writeHead(200, { 'content-type': 'audio/mpeg' });
      return response.end(audio);
    }
    const event = (type, data) => `data: ${JSON.stringify({ type, ...data })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    for (let offset = 0; offset < audio.length; offset += 1000) response.write(event('speech.audio.delta', { audio: audio.subarray(offset, offset + 1000).toString('base64') }));
    const inputTokens = Math.max(1, Math.ceil(String(body.input ?? '').length / 4));
    response.end(event('speech.audio.done', { usage: { input_tokens: inputTokens, output_tokens: 100, total_tokens: inputTokens + 100 } }));
  }

  async function image(response, body) {
    const prompt = String(body.prompt ?? '');
    const tagged = prompt.match(TAG);
    const tag = tagged ? tagged[1] : `untagged-${state.requests.length}`;
    const load = usage === 'load';
    const n = load ? Math.max(1, Number(body.n ?? 1)) : 1;
    const inputTokens = load ? Math.max(1, Math.ceil(prompt.length / 4)) : FIXED_IMAGE_INPUT_TOKENS;
    const latency = load ? between(requestRandom(tag), latencyRangeMs) : 0;
    if (load) await sleep(latency);
    const stream = body.stream === true;
    const entry = record(tag, { status: 'ok', started: true, image: true, stream, n, model: body.model, prompt: inputTokens, latencyMs: latency, cost: String(usageCost(pricing[body.model], { prompt: inputTokens, images: n })) });
    if (stream) {
      // OpenAI's stream for its GPT image models (`stream: true`, API reference and SDK event types):
      // `partial_images` (0-3) partial events, then one completed event with the final image and the usage.
      const created_at = Math.floor(Date.now() / 1000);
      const image = { b64_json: png.toString('base64'), background: body.background ?? 'auto', created_at, output_format: body.output_format ?? 'png', quality: body.quality ?? 'auto', size: body.size ?? 'auto' };
      const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
      const partials = Math.max(0, Math.min(3, Number(body.partial_images ?? 0)));
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      for (let index = 0; index < n; index += 1) {
        for (let partial = 0; partial < partials; partial += 1) response.write(event('image_generation.partial_image', { ...image, partial_image_index: partial }));
        response.write(event('image_generation.completed', { ...image, usage: { input_tokens: inputTokens, output_tokens: 0, total_tokens: inputTokens, input_tokens_details: { text_tokens: inputTokens, image_tokens: 0 } } }));
      }
      response.end();
      return entry;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      created: Math.floor(Date.now() / 1000),
      data: Array.from({ length: n }, () => ({ b64_json: png.toString('base64') })),
      usage: { input_tokens: inputTokens, output_tokens: 0, total_tokens: inputTokens, ...(load ? { input_tokens_details: { text_tokens: inputTokens, image_tokens: 0 } } : {}) },
    }));
    return entry;
  }

  const server = createServer(async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    let gone = false;
    response.on('close', () => { if (!response.writableEnded) gone = true; });
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : {};
      const path = (request.url ?? '/').split('?')[0];
      const api = request.method === 'POST' ? apiOfPath(path) : null;
      const read = api ? readUpstreamRequest(api, body) : null;
      const last = Array.isArray(body.messages) ? body.messages.at(-1) : null;
      const requestRecord = {
        method: request.method, path, api, model: body.model ?? null, stream: Boolean(body.stream), includeUsage: body.stream_options?.include_usage ?? null,
        maxTokens: read ? read.maxTokens : body.max_completion_tokens ?? body.max_tokens ?? null, limitField: read ? read.limitField : limitField(body),
        responseFormat: body.response_format ?? null, tools: body.tools ?? null,
        ...(read ? { prompt: read.prompt ?? null, toolsOffered: read.toolsOffered, format: read.format, system: read.system, toolHistory: read.toolHistory } : {}),
        messages: read ? read.messages : body.messages, at: Date.now(),
        // What a client's tool reported back (the start of the last tool message), e.g. how much a write wrote.
        ...(last?.role === 'tool' ? { toolResult: (typeof last.content === 'string' ? last.content : JSON.stringify(last.content)).slice(0, 200) } : {}),
      };
      state.requests.push(requestRecord);
      // Only the latest requests keep what the seller was sent (see MOCK_MESSAGES_KEPT).
      delete state.requests[state.requests.length - 1 - MOCK_MESSAGES_KEPT]?.messages;
      if (request.method === 'GET' && path === '/v1/models') {
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        return json(200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'antseed-testbench' })) });
      }
      if (request.method !== 'POST') return json(404, { error: { message: `No mock route for ${request.method} ${path}`, type: 'invalid_request_error' } });
      if (body.model !== undefined && !known.has(body.model)) {
        return json(404, { error: { message: `The model ${body.model} does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
      }
      if (api) return await answer(api, response, body, () => gone, requestRecord);
      if (path === '/v1/images/generations') {
        if (usage !== 'load' && state.latencyMs > 0) await sleep(state.latencyMs);
        return await image(response, body);
      }
      if (path === '/v1/audio/speech') return speech(response, body);
      return json(404, { error: { message: `No mock route for ${path}`, type: 'invalid_request_error' } });
    } catch (error) {
      if (!response.headersSent) json(500, { error: { message: error.message, type: 'server_error' } });
      else response.destroy(error);
    } finally {
      state.active -= 1;
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    state,
    setLatency(ms) { state.latencyMs = ms; },
    /** Prices the ledger's later responses at `next` (per model, as `pricing`), after the seller's price changed. */
    setPricing(next) { pricing = next; },
    /** Changes the fault rates for requests that arrive from now on. */
    setFaults({ fault500Rate: nextFault500 = state.faults.fault500Rate, disconnectRate: nextDisconnect = state.faults.disconnectRate } = {}) {
      state.faults = { fault500Rate: nextFault500, disconnectRate: nextDisconnect };
      return state.faults;
    },
    chatCount() { return state.requests.filter((entry) => entry.path === '/v1/chat/completions').length; },
    /** The delivery ledger as plain data: { tag: { status, started, cost, ... } } plus totals. */
    deliveries() { return summarizeDeliveries(state.deliveries, state); },
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Totals over a delivery ledger. `deliveredCost` sums responses delivered in full (what a fault-free run must
 * settle exactly); `startedCost` sums every response that put any byte on the wire (the most the buyer can owe).
 */
export function summarizeDeliveries(deliveries, { active = 0, maxActive = 0 } = {}) {
  const byTag = Object.fromEntries(deliveries);
  const counts = {};
  let deliveredCost = 0n;
  let startedCost = 0n;
  for (const entry of deliveries.values()) {
    counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    if (entry.status === 'ok') deliveredCost += BigInt(entry.cost);
    if (entry.started) startedCost += BigInt(entry.cost);
  }
  return { byTag, counts, deliveredCost: String(deliveredCost), startedCost: String(startedCost), active, maxActive };
}
