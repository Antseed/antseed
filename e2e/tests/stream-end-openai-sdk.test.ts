import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PeerInfo, RequestStreamCallbacks, SerializedHttpRequest } from '@antseed/node';
import type OpenAI from 'openai';
import { Stream } from 'openai/core/streaming';
import { describe, expect, it } from 'vitest';
import { BuyerProxy } from '../../apps/cli/src/proxy/buyer-proxy.js';

/** What the OpenAI SDK reads of a chat answer for which the seller sends `frames` and closes. */
async function readWithSdk(frames: string, contentType: string, bytewise: boolean): Promise<{ text: string; finishReason: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-sdk-stream-end-'));
  const proxy = new BuyerProxy({
    port: 0,
    dataDir: dir,
    node: {
      router: { allowsPeerForPolicy: () => true, onResult: () => {} },
      sendRequestStream: async (_peer: PeerInfo, sent: SerializedHttpRequest, callbacks: RequestStreamCallbacks) => {
        const head = { requestId: sent.requestId, statusCode: 200, headers: { 'content-type': contentType }, body: new Uint8Array() };
        const body = Buffer.from(frames);
        callbacks.onResponseStart?.(head, { streaming: true });
        for (const data of bytewise ? Array.from(body, (byte) => Buffer.of(byte)) : [body]) callbacks.onResponseChunk?.({ requestId: sent.requestId, data, done: false });
        callbacks.onResponseChunk?.({ requestId: sent.requestId, data: new Uint8Array(), done: true });
        return { ...head, body };
      },
    } as never,
  });
  (proxy as any)._getPeers = async () => [{
    peerId: 'b'.repeat(40), lastSeen: Date.now(), providers: ['openai'],
    providerServiceApiProtocols: { openai: { services: { 'open-model': ['openai-chat-completions'] } } },
  } as unknown as PeerInfo];
  const buyer = createServer((req, res) => { void (proxy as any)._handleRequest(req, res); });
  await new Promise<void>((resolve) => buyer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(buyer.address() as AddressInfo).port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-antseed-hold-stream-end': '1' },
      body: JSON.stringify({ model: 'open-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    let text = '';
    let finishReason: string | null = null;
    for await (const chunk of Stream.fromSSEResponse<OpenAI.ChatCompletionChunk>(response, new AbortController())) {
      text += chunk.choices[0]?.delta.content ?? '';
      finishReason = chunk.choices[0]?.finish_reason ?? finishReason;
    }
    return { text, finishReason };
  } finally {
    buyer.closeAllConnections();
    await new Promise<void>((resolve) => buyer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('A chat answer with one object per line, read with the OpenAI SDK by a client that asked for the hold', () => {
  const line = (content: string, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n`;
  const lines = line('A', null) + line('B', 'stop');
  for (const [label, frames] of [
    ['a blank line at its end', `${lines}\n`],
    ['one line break at its end', lines],
    ['one line break after its [DONE]', `${lines}data: [DONE]\n`],
    ['no line break at its end', lines.trimEnd()],
  ] as const) for (const contentType of ['text/event-stream', 'text/plain']) for (const bytewise of [false, true]) {
    it(`${label}, sent as ${contentType}${bytewise ? ', byte by byte' : ''}: all of its text and its finish reason`, async () => {
      expect(await readWithSdk(frames, contentType, bytewise)).toEqual({ text: 'AB', finishReason: 'stop' });
    });
  }
});
