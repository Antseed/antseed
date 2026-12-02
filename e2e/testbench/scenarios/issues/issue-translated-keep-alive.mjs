// A translated stream stays alive while its seller is silent mid-answer: the buyer proxy writes its client's own
// keep-alive event every 15 s of silence (apps/cli/src/proxy/stream-keep-alive.ts), so a client's idle timer never
// fires on a seller that writes a whole tool call at the end. A Messages client gets `event: ping`, Anthropic's own
// keep-alive (platform.claude.com/docs/en/build-with-claude/streaming, "Ping events"); a Responses client gets
// `response.in_progress`, a Responses event that carries no output. The answer still arrives whole, and is paid once.
import { pauseMarker, SCRIPTED, scriptMarker } from '../../lib/mock.mjs';

export const meta = {
  description: 'A translated stream whose Chat Completions seller goes silent for 16 s mid-answer: the Messages client gets a ping event and the Responses client a response.in_progress event during the silence, between the text before it and the text after it, and each still reads the whole answer, charged once at the mock\'s cost.',
  targets: ['local', 'fork'],
  requires: ['mockControl'],
};

export const topology = { mode: 'cli', sellers: [{ id: 'seller' }] };

// Longer than the proxy's 15 s keep-alive interval.
const SILENCE_MS = 16_500;

/** One entry per SSE block: its event name and its data parsed, when JSON. */
const frames = (sse) => sse.split('\n\n').filter(Boolean).map((block) => {
  const event = block.match(/^event: ?(.*)$/m)?.[1] ?? null;
  const data = block.match(/^data: ?(.*)$/m)?.[1] ?? '';
  let json = null;
  try { json = JSON.parse(data); } catch { /* [DONE] */ }
  return { event: event ?? json?.type ?? null, json };
});

export async function run(tb) {
  const [seller] = tb.sellers;
  const [model] = seller.models;
  const prompt = (tag) => `${scriptMarker('text')} ${pauseMarker(SILENCE_MS)} [req:${tag}] Say something.`;
  const earlier = (await tb.mockRequests(seller.id)).filter((entry) => entry.method === 'POST');
  tb.check('scenario starts on a fresh testbench (no upstream requests)', earlier.length === 0, earlier);

  const clients = {
    messages: {
      keepAlive: 'ping',
      delta: (frame) => frame.event === 'content_block_delta' ? frame.json?.delta?.text ?? '' : null,
      end: 'message_stop',
      ask: () => tb.request('/v1/messages', { stream: true, headers: { 'anthropic-version': '2023-06-01' }, body: { model, max_tokens: 256, stream: true, messages: [{ role: 'user', content: prompt('keep-alive-messages') }] }, timeoutMs: 60_000 }),
    },
    responses: {
      keepAlive: 'response.in_progress',
      delta: (frame) => frame.event === 'response.output_text.delta' ? frame.json?.delta ?? '' : null,
      end: 'response.completed',
      ask: () => tb.request('/v1/responses', { stream: true, body: { model, max_output_tokens: 256, stream: true, input: prompt('keep-alive-responses') }, timeoutMs: 60_000 }),
    },
  };
  const replies = {};
  const costs = {};
  for (const [client, spec] of Object.entries(clients)) {
    const before = (await tb.sellerCosts(seller.id)).length;
    replies[client] = await spec.ask();
    await tb.waitFor(async () => (await tb.sellerCosts(seller.id)).length > before, `the seller's charge for the ${client} answer`, { timeoutMs: 10_000, intervalMs: 200 }).catch(() => {});
    costs[client] = (await tb.sellerCosts(seller.id)).slice(before);
  }
  const { byTag } = await tb.deliveries(seller.id);

  for (const [client, spec] of Object.entries(clients)) {
    const reply = replies[client];
    const list = frames(reply.text);
    const names = list.map((frame) => frame.event);
    const deltas = list.map((frame, index) => [index, spec.delta(frame)]).filter(([, text]) => text !== null && text.length > 0);
    const keepAlives = names.map((name, index) => [index, name]).filter(([, name]) => name === spec.keepAlive).map(([index]) => index);
    // The first keep-alive after the stream opened, when the answer's first piece had arrived.
    const firstDelta = deltas[0]?.[0] ?? -1;
    const lastDelta = deltas.at(-1)?.[0] ?? -1;
    const tag = `keep-alive-${client}`;
    tb.check(`the ${client} answer streamed`, reply.status === 200 && (reply.headers['content-type'] ?? '').includes('text/event-stream'), { status: reply.status, body: reply.text.slice(0, 400) });
    tb.check(`the seller was silent mid-answer for longer than the keep-alive interval (${client})`, byTag[tag]?.status === 'ok' && reply.latencyMs >= SILENCE_MS, { latencyMs: reply.latencyMs, delivery: byTag[tag] });
    tb.check(`the ${client} client got ${spec.keepAlive} during the silence, between the text before it and after it`, keepAlives.some((index) => index > firstDelta && index < lastDelta), { names });
    tb.check(`the ${client} client read the whole answer, then its end`, deltas.map(([, text]) => text).join('') === SCRIPTED.text && names.includes(spec.end), { names });
    tb.check(`the ${client} answer was charged once, at the mock's cost`, costs[client].length === 1 && String(costs[client][0].cost) === byTag[tag]?.cost, { charged: costs[client].map((line) => String(line.cost)), cost: byTag[tag]?.cost });
  }
}
