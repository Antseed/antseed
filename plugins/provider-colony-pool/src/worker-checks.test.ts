import { describe, expect, it } from 'vitest';
import { Wallet } from 'ethers';
import { generateWorkerEncryptionKey } from '@antseed/node/worker-e2e';
import { checkRequestBody, poolSocketUrl, PoolWorker, queryWorkerStats } from './worker.js';

const messages = [{ role: 'user', content: 'Reply with the single word: ready' }];
const thinkingOff = { reasoning_effort: 'none', chat_template_kwargs: { enable_thinking: false } };

describe('pool check budget', () => {
  it('runs one completion of at most 16 tokens', () => {
    expect(checkRequestBody({ messages, max_tokens: 4096 })).toEqual({ messages, max_tokens: 16, ...thinkingOff });
    expect(checkRequestBody({ messages, max_tokens: 8 })).toEqual({ messages, max_tokens: 8, ...thinkingOff });
    expect(checkRequestBody({ messages })).toEqual({ messages, max_tokens: 16, ...thinkingOff });
    expect(checkRequestBody({ messages, max_completion_tokens: 2000 })).toEqual({ messages, max_tokens: 16, ...thinkingOff });
  });

  it('never keeps a zero, negative or non-numeric budget', () => {
    expect(checkRequestBody({ messages, max_tokens: -5 })['max_tokens']).toBe(1);
    expect(checkRequestBody({ messages, max_tokens: 0 })['max_tokens']).toBe(1);
    expect(checkRequestBody({ messages, max_tokens: 2.9 })['max_tokens']).toBe(2);
    expect(checkRequestBody({ messages, max_tokens: Number.NaN })['max_tokens']).toBe(16);
    expect(checkRequestBody({ messages, max_tokens: '100000' })['max_tokens']).toBe(16);
    expect(checkRequestBody({ messages, max_tokens: -1, max_completion_tokens: 9999 })['max_tokens']).toBe(1);
  });

  it('drops every field that multiplies work', () => {
    const body = checkRequestBody({
      messages, max_tokens: 16, stream: true, n: 64, best_of: 64, logprobs: true, top_logprobs: 20,
      tools: [{ type: 'function', function: { name: 'f' } }], tool_choice: 'required', response_format: { type: 'json_schema' },
    });
    expect(body).toEqual({ messages, max_tokens: 16, stream: true, ...thinkingOff });
  });

  it('turns thinking off, whatever the check asked for', () => {
    const body = checkRequestBody({
      messages, reasoning_effort: 'high', reasoning: { effort: 'high' }, chat_template_kwargs: { enable_thinking: true }, think: true,
    });
    expect(body).toEqual({ messages, max_tokens: 16, ...thinkingOff });
  });

  it('refuses a check without messages', () => {
    expect(() => checkRequestBody({ prompt: 'x'.repeat(100) })).toThrow(/need messages/);
  });
});

describe('pool connection URL', () => {
  it('takes wss:// anywhere, and ws:// only to a pool on this machine', () => {
    expect(poolSocketUrl('wss://pool.example.com')).toBe('wss://pool.example.com/');
    for (const local of ['ws://127.0.0.1:8790', 'ws://localhost:8790', 'ws://[::1]:8790', 'ws://127.8.9.10:8790']) {
      expect(() => poolSocketUrl(local)).not.toThrow();
    }
    // The control frames the worker records what it is owed by would cross the network in the clear.
    for (const remote of ['ws://pool.example.com', 'ws://10.0.0.5:8790', 'ws://127.0.0.1.example.com']) {
      expect(() => poolSocketUrl(remote)).toThrow(/must use wss:\/\//);
    }
    expect(() => poolSocketUrl('https://pool.example.com')).toThrow(/must be wss:\/\//);
  });

  it('refuses a plaintext remote pool for serving and for stats', () => {
    const key = Wallet.createRandom().privateKey;
    expect(() => new PoolWorker({
      poolUrl: 'ws://pool.example.com', baseUrl: 'http://127.0.0.1:8080', services: { s: 'm' }, privateKey: key, encryptionKey: generateWorkerEncryptionKey(),
    })).toThrow(/must use wss:\/\//);
    expect(() => queryWorkerStats('ws://pool.example.com', key)).toThrow(/must use wss:\/\//);
  });
});
