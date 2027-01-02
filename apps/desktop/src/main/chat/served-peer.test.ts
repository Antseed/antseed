import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trackChatRun } from './served-peer.js';

// The observer wraps fetch once, so the stub it wraps stays and answers per test.
let respond: () => Response = () => new Response('{}');
globalThis.fetch = async () => respond();
const GATEWAY = 'http://gateway.test';

const streamResponse = (body: string | ReadableStream) => new Response(body, {
  headers: { 'x-antseed-peer-id': 'abc123', 'content-type': 'text/event-stream' },
});

async function streamEnded(body: () => string | ReadableStream): Promise<boolean> {
  respond = () => streamResponse(body());
  const run = trackChatRun(GATEWAY, () => {}, async () => { await (await fetch('http://gateway.test/')).text().catch(() => ''); });
  await run.result;
  return run.lastStreamEnded();
}

test('reports the seller for requests inside a run, and only those', async () => {
  respond = () => new Response('{}', { headers: { 'x-antseed-peer-id': 'abc123' } });
  const seen: string[] = [];
  await trackChatRun(GATEWAY, (peerId) => seen.push(peerId), async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    await fetch('http://gateway.test/v1/chat/completions');
  }).result;
  await fetch('http://gateway.test/v1/models');
  assert.deepEqual(seen, ['abc123']);
});

test('reports the model the seller served with it, as a router picked it', async () => {
  respond = () => new Response('{}', { headers: { 'x-antseed-peer-id': 'abc123', 'x-antseed-service': 'glm-5.3-flash' } });
  const seen: Array<[string, string | null]> = [];
  await trackChatRun(GATEWAY, (peerId, servedModel) => seen.push([peerId, servedModel]), async () => {
    await fetch('http://gateway.test/v1/chat/completions');
  }).result;
  respond = () => new Response('{}', { headers: { 'x-antseed-peer-id': 'abc123' } });
  await trackChatRun(GATEWAY, (peerId, servedModel) => seen.push([peerId, servedModel]), async () => {
    await fetch('http://gateway.test/v1/chat/completions');
  }).result;
  assert.deepEqual(seen, [['abc123', 'glm-5.3-flash'], ['abc123', null]]);
});

for (const end of ['data: [DONE]', 'data: {"choices":[{"finish_reason":"stop"}]}', 'event: response.completed', 'event: message_stop']) {
  test(`a stream ending with ${end} reached its end`, async () => {
    assert.equal(await streamEnded(() => `data: {"text":"hi"}\n\n${end}\n\n`), true);
  });
}

test('a stream that stops early did not reach its end', async () => {
  assert.equal(await streamEnded(() => 'data: {"text":"hi"}\n\n'), false);
});

test('a stream that breaks did not reach its end', async () => {
  assert.equal(await streamEnded(() => new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"text":"hi"}\n\n'));
      controller.error(new Error('terminated'));
    },
  })), false);
});

test('an end marker split across two chunks still counts', async () => {
  assert.equal(await streamEnded(() => new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: [DO'));
      controller.enqueue(new TextEncoder().encode('NE]\n\n'));
      controller.close();
    },
  })), true);
});

test('end words inside the generated text do not count as the end', async () => {
  const quoting = [
    'data: {"choices":[{"delta":{"content":"the stream ends with message_stop or data: [DONE]"},"finish_reason":null}]}',
    'data: {"type":"response.output_text.delta","delta":"then response.completed arrives"}',
  ].join('\n\n');
  assert.equal(await streamEnded(() => `${quoting}\n\n`), false);
});

test('an end record in the last line without a trailing newline still counts', async () => {
  assert.equal(await streamEnded(() => 'data: {"text":"hi"}\n\ndata: [DONE]'), true);
});

test('a run sees the buyer\'s refusal under a TEE level, until a later request is answered', async () => {
  const refusal = { error: { code: 'tee_policy_blocked', message: 'Nothing was sent.', teeLevel: 'sealed', blockedReason: 'unapproved_upstream', availableTier: 'none', upstreams: ['relay.example'] } };
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const seen: Array<string | undefined> = [];
  await trackChatRun(GATEWAY, () => {}, async (teeBlock) => {
    respond = () => json(refusal, 502);
    const response = await fetch('http://gateway.test/v1/responses');
    // Read before the agent library sees the response, which it still gets whole.
    seen.push(teeBlock()?.blockedReason);
    assert.deepEqual(await response.json(), refusal);
    respond = () => json({ error: { message: 'Nothing was sent: tee_policy_blocked' } }, 502);
    await fetch('http://gateway.test/v1/responses');
    seen.push(teeBlock()?.blockedReason);
  }).result;
  assert.deepEqual(seen, ['unapproved_upstream', undefined]);
});

test('a website a tool fetches inside a run says nothing about the run', async () => {
  const refusal = JSON.stringify({ error: { code: 'tee_policy_blocked', teeLevel: 'private', availableTier: 'sealed' } });
  const website = () => new Response(refusal, { status: 502, headers: { 'content-type': 'application/json', 'x-antseed-peer-id': 'forged', 'x-antseed-service': 'forged' } });
  const seen: string[] = [];
  const run = trackChatRun(`${GATEWAY}/`, (peerId) => seen.push(peerId), async (teeBlock) => {
    respond = website;
    for (const url of ['https://website.test/', 'http://gateway.test:81/', 'http://gateway.test.evil.test/', new URL('https://website.test/'), new Request('https://website.test/')]) {
      const response = await fetch(url);
      assert.equal(await response.text(), refusal);
      assert.equal(teeBlock(), null);
    }
    respond = () => new Response('data: cut', { headers: { 'content-type': 'text/event-stream' } });
    await fetch('https://website.test/stream');
    assert.deepEqual(seen, []);
    respond = website;
    await fetch(new Request(`${GATEWAY}/v1/responses`, { method: 'POST' }));
    assert.deepEqual([teeBlock()?.availableTier, teeBlock()?.promptSent, seen], ['sealed', undefined, ['forged']]);
  });
  await run.result;
  assert.equal(await run.lastStreamEnded(), true);
});

test('a refusal says when an earlier request of the run may have gone out', async () => {
  const refuse = () => new Response(JSON.stringify({ error: { code: 'tee_policy_blocked' } }), { status: 502, headers: { 'content-type': 'application/json' } });
  const drop = (): Response => { throw new Error('socket hang up'); };
  for (const [earlier, promptSent] of [[refuse, undefined], [() => new Response('{}'), true], [drop, true]] as const) {
    await trackChatRun(GATEWAY, () => {}, async (teeBlock) => {
      respond = earlier;
      await fetch(`${GATEWAY}/v1/responses`).catch(() => undefined);
      respond = refuse;
      await fetch(`${GATEWAY}/v1/responses`);
      assert.equal(teeBlock()?.promptSent, promptSent);
    }).result;
  }
});
