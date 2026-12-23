import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrng, derive } from './prng.mjs';
import { normalizeMockVideo, VIDEO_DOWNLOAD_HARD_MAX_BYTES, VIDEO_MOCK_MAX_DURATION_MS } from './topology.mjs';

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
const MP4_HEADER_BYTES = 64;
const MP4_FILL_CHUNK = Buffer.alloc(64 * 1024, 0x07);
const DEFAULT_VIDEO_MOCK = {
  bytes: 128 * 1024,
  durationMs: null,
  pollsBeforeComplete: 0,
  status: 'COMPLETED',
  deliveryMode: 'direct',
  omitContentLength: false,
  cutAfterBytes: null,
};
const WORDS = 'the quick brown fox jumps over lazy dogs while seven agents argue about payment channels'.split(' ');
const TAG = /\[req:([a-z0-9-]+)\]/i;

/**
 * Builds a valid 64-byte MP4 prefix (`ftyp` 20 B + `moov`/`mvhd` 36 B + `mdat` header 8 B)
 * whose `mdat` box covers the remaining `totalBytes - 64` payload bytes and whose `mvhd`
 * records `durationMs` at timescale 1000. Accepted by `@antseed/api-adapter`'s `createMp4Inspector()`.
 */
export function buildSyntheticMp4Header(totalBytes, durationMs = 5000) {
  if (!Number.isInteger(totalBytes) || totalBytes < MP4_HEADER_BYTES || totalBytes > VIDEO_DOWNLOAD_HARD_MAX_BYTES) {
    throw new Error(`totalBytes must be an integer in range ${MP4_HEADER_BYTES}-${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`);
  }
  const resolvedDuration = durationMs ?? 5000;
  if (!Number.isInteger(resolvedDuration) || resolvedDuration < 1 || resolvedDuration > VIDEO_MOCK_MAX_DURATION_MS) {
    throw new Error(`durationMs must be an integer in range 1-${VIDEO_MOCK_MAX_DURATION_MS}`);
  }
  const header = Buffer.alloc(MP4_HEADER_BYTES);
  header.writeUInt32BE(20, 0);
  header.write('ftyp', 4, 'ascii');
  header.write('isom', 8, 'ascii');
  header.writeUInt32BE(0, 12);
  header.write('isom', 16, 'ascii');
  header.writeUInt32BE(36, 20);
  header.write('moov', 24, 'ascii');
  header.writeUInt32BE(28, 28);
  header.write('mvhd', 32, 'ascii');
  header.writeUInt32BE(1000, 48);
  header.writeUInt32BE(resolvedDuration, 52);
  header.writeUInt32BE(totalBytes - 56, 56);
  header.write('mdat', 60, 'ascii');
  return header;
}

function* syntheticMp4Chunks(header, limit) {
  const headerSlice = limit < header.length ? header.subarray(0, limit) : header;
  yield headerSlice;
  let written = headerSlice.length;
  while (written < limit) {
    const size = Math.min(MP4_FILL_CHUNK.length, limit - written);
    yield size === MP4_FILL_CHUNK.length ? MP4_FILL_CHUNK : MP4_FILL_CHUNK.subarray(0, size);
    written += size;
  }
}

/** SHA-256 hex digest of the synthetic MP4 emitted by `streamSyntheticMp4`, computed in O(1) memory. */
export function syntheticMp4Sha256(totalBytes, durationMs = 5000) {
  const header = buildSyntheticMp4Header(totalBytes, durationMs);
  const hash = createHash('sha256');
  for (const chunk of syntheticMp4Chunks(header, totalBytes)) hash.update(chunk);
  return hash.digest('hex');
}

function parseVideoDurationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = Math.round(value * 1000);
    return ms >= 1 && ms <= VIDEO_MOCK_MAX_DURATION_MS ? ms : null;
  }
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d+(?:\.\d+)?)s?$/i);
    if (match) {
      const seconds = Number(match[1]);
      if (Number.isFinite(seconds) && seconds > 0) {
        const ms = Math.round(seconds * 1000);
        return ms >= 1 && ms <= VIDEO_MOCK_MAX_DURATION_MS ? ms : null;
      }
    }
  }
  return null;
}

/**
 * Streams a synthetic valid MP4 of `totalBytes` in O(1) memory (one shared 64 KiB fill buffer) with backpressure.
 * When `cutAfterBytes` is set below `totalBytes`, flushes up to `cutAfterBytes` and destroys the socket mid-stream.
 */
export async function streamSyntheticMp4(response, { totalBytes, durationMs = 5000, omitContentLength = false, cutAfterBytes = null, gone = () => false }) {
  const header = buildSyntheticMp4Header(totalBytes, durationMs);
  if (cutAfterBytes != null && (!Number.isInteger(cutAfterBytes) || cutAfterBytes < 1)) {
    throw new Error('cutAfterBytes must be null or a positive integer');
  }
  if (gone() || response.destroyed || response.writableEnded) return;
  const headers = { 'content-type': 'video/mp4' };
  if (!omitContentLength) headers['content-length'] = String(totalBytes);
  response.writeHead(200, headers);
  const shouldCut = cutAfterBytes != null && cutAfterBytes < totalBytes;
  const limit = shouldCut ? cutAfterBytes : totalBytes;

  const writeChunk = async (chunk, flush = false) => {
    if (gone() || response.destroyed || response.writableEnded) return false;
    if (flush) {
      await new Promise((resolve) => {
        const done = () => {
          response.off('close', done);
          response.off('error', done);
          resolve();
        };
        response.once('close', done);
        response.once('error', done);
        response.write(chunk, done);
      });
      return !(gone() || response.destroyed || response.writableEnded);
    }
    if (response.write(chunk)) return true;
    await new Promise((resolve) => {
      const done = () => {
        response.off('drain', done);
        response.off('close', done);
        response.off('error', done);
        resolve();
      };
      response.once('drain', done);
      response.once('close', done);
      response.once('error', done);
    });
    return !(gone() || response.destroyed || response.writableEnded);
  };

  let written = 0;
  for (const chunk of syntheticMp4Chunks(header, limit)) {
    written += chunk.length;
    const isFinalCutChunk = shouldCut && written === limit;
    if (!await writeChunk(chunk, isFinalCutChunk)) return;
  }

  if (shouldCut) {
    await sleep(50);
    if (!gone() && !response.destroyed) response.socket?.destroy();
    return;
  }
  response.end();
}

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

/** The output limit a Chat Completions request asks for, or null when it sets none. */
function requestedMaxTokens(body) {
  const value = body.max_tokens ?? body.max_completion_tokens;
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
 * `disconnectRate` inject upstream errors and mid-response disconnects on tagged requests; `slowRate` makes that share
 * of tagged requests take `slowMs` instead of their drawn latency (an upstream slower than the buyer waits). Change
 * them with setFaults.
 *
 * `random` only seeds the mock: each request draws from its own stream keyed by tag and attempt, so what a request
 * gets does not depend on the order concurrent requests arrive in. The ledger records the drawn `latencyMs`.
 *
 * `reasoningEfforts` (`{ model: ['low', ...] }`) lists those models' reasoning levels in `/v1/models` the way xAI
 * does (`capabilities.reasoning_effort`); every other model is listed without levels.
 */
export async function startMock({ models, label = 'mock', latencyMs = 0, usage = 'fixed', latencyRangeMs = [50, 3000], outTokens = [100, 4000], fault500Rate = 0, disconnectRate = 0, slowRate = 0, slowMs = 0, pricing = {}, reasoningEfforts = {}, video = {}, random = Math.random }) {
  const png = await readFile(FIXTURE_PNG);
  const state = { latencyMs, faults: { fault500Rate, disconnectRate, slowRate, slowMs }, video: { ...DEFAULT_VIDEO_MOCK, ...normalizeMockVideo(video, 'mock.video') }, videoJobs: new Map(), requests: [], deliveries: new Map(), active: 0, maxActive: 0 };
  let videoSeq = 0;
  let mockUrl = '';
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

  async function chat(request, response, body, gone, requestRecord) {
    const content = JSON.stringify(body.messages ?? '');
    const tagged = content.match(TAG);
    const tag = tagged ? tagged[1] : `untagged-${state.requests.length}`;
    const draw = requestRandom(tag);
    const load = usage === 'load';
    const prompt = load ? Math.max(1, Math.ceil(content.length / 4)) : MOCK_USAGE.prompt_tokens;
    const completion = load ? betweenInt(draw, outTokens) : MOCK_USAGE.completion_tokens;
    let totalMs = load ? between(draw, latencyRangeMs) : state.latencyMs;
    const stream = body.stream === true;
    const entry = record(tag, { status: 'pending', started: false, stream, model: body.model, prompt, completion, latencyMs: totalMs, cost: String(usageCost(pricing[body.model], { prompt, completion })) });
    const usageBody = { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
    // `[no-usage]` in the prompt stands for an upstream that never reports usage, even when asked.
    const reportsUsage = !content.includes(NO_USAGE_MARKER);
    const text = load ? makeText(completion) : `Hello from ${label} (${body.model}).`;
    const id = `chatcmpl-${tag}`;
    const created = Math.floor(Date.now() / 1000);
    // One Chat Completions stream chunk, for every streamed answer below.
    const chunk = (choices, usageChunk = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices, usage: usageChunk })}\n\n`;
    // Ends every streamed answer below: its finish frame, usage only when the request asks for it (as the OpenAI spec
    // says), and the end marker.
    const finishStream = (finishReason, usage = usageBody) => {
      response.write(chunk([{ index: 0, delta: {}, finish_reason: finishReason }]));
      if (reportsUsage && body.stream_options?.include_usage === true) response.write(chunk([], usage));
      response.end('data: [DONE]\n\n');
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
      response.end(JSON.stringify({ error: { message: 'mock upstream internal error', type: 'server_error' } }));
      return;
    }
    const toolNames = (Array.isArray(body.tools) ? body.tools : []).map((tool) => tool?.function?.name).filter((name) => typeof name === 'string');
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
      const maxTokens = requestRecord.maxTokens ?? null;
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
    // Drawn only while the fault is on and after the older draws, so a seed's other draws stay what they were.
    if (tagged && state.faults.slowRate > 0 && draw() < state.faults.slowRate) {
      totalMs = state.faults.slowMs;
      entry.slow = true;
      entry.latencyMs = totalMs;
    }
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
    const sendVideo = (job) => {
      const cfg = state.video;
      return streamSyntheticMp4(response, {
        totalBytes: cfg.bytes,
        durationMs: cfg.durationMs ?? job.durationMs,
        omitContentLength: cfg.omitContentLength,
        cutAfterBytes: cfg.cutAfterBytes,
        gone: () => gone,
      });
    };
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : {};
      const path = (request.url ?? '/').split('?')[0];
      const last = Array.isArray(body.messages) ? body.messages.at(-1) : null;
      const requestRecord = {
        method: request.method, path, model: body.model ?? null, stream: Boolean(body.stream), includeUsage: body.stream_options?.include_usage ?? null, maxTokens: requestedMaxTokens(body), reasoningEffort: body.reasoning_effort ?? null, at: Date.now(),
        // What a client's tool reported back (the start of the last tool message), e.g. how much a write wrote.
        ...(last?.role === 'tool' ? { toolResult: (typeof last.content === 'string' ? last.content : JSON.stringify(last.content)).slice(0, 200) } : {}),
      };
      state.requests.push(requestRecord);
      if (request.method === 'GET' && path === '/v1/models') {
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        const entry = (id) => ({ id, object: 'model', owned_by: 'antseed-testbench', ...(Object.hasOwn(reasoningEfforts, id) ? { capabilities: { reasoning_effort: [...reasoningEfforts[id]] } } : {}) });
        return json(200, { object: 'list', data: models.map(entry) });
      }
      if (request.method === 'GET' && path === '/api/v1/models') {
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        return json(200, {
          data: models.map((id) => ({
            id,
            model_spec: {
              constraints: {
                model_type: 'text-to-video',
                resolutions: ['720p', '1080p'],
                aspect_ratios: ['16:9', '9:16'],
                durations: ['5s', '10s', '20s'],
                audio_configurable: false,
              },
            },
          })),
        });
      }
      if (request.method === 'GET' && path === '/api/v1/api_keys/rate_limits') {
        return json(200, { data: { accessPermitted: true, balances: { USD: 100 } } });
      }
      if (request.method === 'GET' && path.startsWith('/mock-video/')) {
        const id = decodeURIComponent(path.slice('/mock-video/'.length));
        requestRecord.queueId = id;
        const job = state.videoJobs.get(id);
        if (!job || job.deliveryMode !== 'download_url') {
          return json(404, { error: { message: `Video job ${id} not found`, code: 'resource_not_found' } });
        }
        if (state.video.status === 'FAILED') {
          return json(409, { error: { message: `Video job ${id} failed`, code: 'video_failed' } });
        }
        if (!job.downloadReady) {
          return json(409, { error: { message: `Video job ${id} is not ready for download`, code: 'video_not_ready' } });
        }
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        return await sendVideo(job);
      }
      if (request.method !== 'POST') return json(404, { error: { message: `No mock route for ${request.method} ${path}`, type: 'invalid_request_error' } });
      if (body.model !== undefined && !known.has(body.model)) {
        return json(404, { error: { message: `The model ${body.model} does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
      }
      if (path === '/v1/chat/completions') return await chat(request, response, body, () => gone, requestRecord);
      if (path === '/v1/images/generations') {
        if (usage !== 'load' && state.latencyMs > 0) await sleep(state.latencyMs);
        return await image(response, body);
      }
      if (path === '/v1/audio/speech') return speech(response, body);
      if (path === '/api/v1/video/queue') {
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        const id = `mock-video-${++videoSeq}`;
        const cfg = state.video;
        const job = {
          id,
          model: body.model ?? models[0] ?? 'mock-video',
          durationMs: parseVideoDurationMs(body.duration) ?? cfg.durationMs ?? 5000,
          pollsLeft: cfg.pollsBeforeComplete,
          deliveryMode: cfg.deliveryMode,
          downloadReady: false,
        };
        state.videoJobs.set(id, job);
        requestRecord.queueId = id;
        return json(200, {
          model: job.model,
          queue_id: id,
          ...(job.deliveryMode === 'download_url' ? { download_url: `${mockUrl}/mock-video/${id}` } : {}),
        });
      }
      if (path === '/api/v1/video/retrieve') {
        if (state.latencyMs > 0) await sleep(state.latencyMs);
        const queueId = typeof body.queue_id === 'string' ? body.queue_id : null;
        requestRecord.queueId = queueId;
        const job = queueId ? state.videoJobs.get(queueId) : undefined;
        if (!job) return json(404, { error: { message: `Video job ${queueId ?? '(missing)'} not found`, code: 'resource_not_found' } });
        if (job.pollsLeft > 0) {
          job.pollsLeft -= 1;
          return json(200, { status: 'PROCESSING' });
        }
        const cfg = state.video;
        if (cfg.status === 'FAILED') {
          job.downloadReady = false;
          return json(200, { status: 'FAILED', error: 'mock upstream video failed' });
        }
        if (job.deliveryMode === 'download_url') {
          job.downloadReady = true;
          return json(200, { status: 'COMPLETED' });
        }
        return await sendVideo(job);
      }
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
  mockUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: mockUrl,
    port: server.address().port,
    state,
    setLatency(ms) { state.latencyMs = ms; },
    /** Prices the ledger's later responses at `next` (per model, as `pricing`), after the seller's price changed. */
    setPricing(next) { pricing = next; },
    /** Changes the fault rates for requests that arrive from now on. */
    setFaults(next = {}) {
      state.faults = { ...state.faults, ...Object.fromEntries(Object.entries(next).filter(([key, value]) => key in state.faults && value !== undefined)) };
      return state.faults;
    },
    /** Merges new Venice video mock settings (`bytes`, `durationMs`, `pollsBeforeComplete`, `status`, `deliveryMode`, `omitContentLength`, `cutAfterBytes`). */
    setVideo(patch = {}) {
      const validated = normalizeMockVideo(patch, 'mock.video');
      state.video = { ...state.video, ...validated };
      return state.video;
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
 * settle exactly); `startedCost` sums every response that put any byte on the wire (the most the buyer can owe);
 * `slow` counts the requests the slow fault held back.
 */
export function summarizeDeliveries(deliveries, { active = 0, maxActive = 0 } = {}) {
  const byTag = Object.fromEntries(deliveries);
  const counts = {};
  let deliveredCost = 0n;
  let startedCost = 0n;
  let slow = 0;
  for (const entry of deliveries.values()) {
    counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    if (entry.slow) slow += 1;
    if (entry.status === 'ok') deliveredCost += BigInt(entry.cost);
    if (entry.started) startedCost += BigInt(entry.cost);
  }
  return { byTag, counts, slow, deliveredCost: String(deliveredCost), startedCost: String(startedCost), active, maxActive };
}
