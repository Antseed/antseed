import { describe, expect, it } from 'vitest';
import { MAX_CAPABILITY_TOKEN_COUNT, type ServiceApiProtocol, type ServiceCapabilities } from '@antseed/node';
import {
  TOKEN_LIMIT_PROTOCOLS,
  fillTokenLimitCapabilities,
  indexOpenAiModels,
  openAiModelEntryTokenLimits,
  servicesAwaitingTokenLimits,
} from './upstream-token-limits.js';

describe('servicesAwaitingTokenLimits', () => {
  it('picks text services that leave a limit unset, whatever their reasoning settings', () => {
    const protocols = {
      chat: ['openai-chat-completions' as const],
      mixed: ['openai-chat-completions' as const, 'openai-responses' as const, 'anthropic-messages' as const],
      messages: ['anthropic-messages' as const],
      images: ['openai-images' as const],
      speech: ['openai-audio-speech' as const],
      textAndImages: ['openai-chat-completions' as const, 'openai-images' as const],
      windowOnly: ['openai-chat-completions' as const],
      promptLimit: ['openai-chat-completions' as const],
      promptLimitAndOutput: ['openai-chat-completions' as const],
      both: ['openai-chat-completions' as const],
      off: ['openai-chat-completions' as const],
      listed: ['openai-chat-completions' as const],
    };
    const caps: Record<string, ServiceCapabilities> = {
      windowOnly: { contextWindow: 272000 },
      promptLimit: { maxPromptTokens: 8000 },
      promptLimitAndOutput: { maxPromptTokens: 8000, maxOutputTokens: 16000 },
      both: { contextWindow: 128000, maxOutputTokens: 16000 },
      off: { reasoning: false },
      listed: { reasoningEfforts: ['high'] },
    };
    expect(servicesAwaitingTokenLimits([...Object.keys(protocols), 'unknown'], protocols, caps))
      .toEqual(['chat', 'mixed', 'messages', 'windowOnly', 'promptLimit', 'off', 'listed']);
    expect(servicesAwaitingTokenLimits(['chat'], undefined, undefined)).toEqual([]);
    expect(TOKEN_LIMIT_PROTOCOLS).toEqual(['openai-chat-completions', 'openai-responses', 'anthropic-messages']);
  });

  it('picks only a service whose every format the metadata describes', () => {
    const protocols: Record<string, ServiceApiProtocol[]> = {
      chat: ['openai-chat-completions'],
      mixed: ['openai-chat-completions', 'openai-responses'],
      messages: ['anthropic-messages'],
    };
    expect(servicesAwaitingTokenLimits(['chat', 'mixed', 'messages'], protocols, {}, ['openai-chat-completions'])).toEqual(['chat']);
    expect(servicesAwaitingTokenLimits(['chat', 'mixed', 'messages'], protocols, {}, ['anthropic-messages'])).toEqual(['messages']);
  });

  it('reads a service only from its own entries, whatever its name', () => {
    const protocols = Object.create(null) as Record<string, ['openai-chat-completions']>;
    protocols['__proto__'] = ['openai-chat-completions'];
    expect(servicesAwaitingTokenLimits(['__proto__', 'constructor', 'toString'], protocols, {})).toEqual(['__proto__']);
  });
});

describe('fillTokenLimitCapabilities', () => {
  it('fills both limits on an empty service, keeping the other configured fields', () => {
    const caps: Record<string, ServiceCapabilities> = { m: { toolUse: true, reasoning: false } };
    fillTokenLimitCapabilities(caps, 'm', { contextWindow: 200000, maxOutputTokens: 64000 });
    expect(caps.m).toEqual({ toolUse: true, reasoning: false, contextWindow: 200000, maxOutputTokens: 64000 });
    fillTokenLimitCapabilities(caps, 'new', { contextWindow: 32768 });
    expect(caps.new).toEqual({ contextWindow: 32768 });
  });

  it('fills only a positive integer within the announce cap', () => {
    for (const bad of [0, -1, 1.5, '128000', Number.NaN, Number.POSITIVE_INFINITY, MAX_CAPABILITY_TOKEN_COUNT + 1, 2 ** 53, null, true, [128000], { value: 128000 }]) {
      const caps: Record<string, ServiceCapabilities> = {};
      fillTokenLimitCapabilities(caps, 'm', { contextWindow: bad, maxOutputTokens: bad });
      expect(caps, String(bad)).toEqual({});
    }
    const caps: Record<string, ServiceCapabilities> = {};
    fillTokenLimitCapabilities(caps, 'm', { contextWindow: MAX_CAPABILITY_TOKEN_COUNT, maxOutputTokens: 1 });
    expect(caps.m).toEqual({ contextWindow: MAX_CAPABILITY_TOKEN_COUNT, maxOutputTokens: 1 });
  });

  it('keeps a valid limit when the other is invalid', () => {
    const caps: Record<string, ServiceCapabilities> = {};
    fillTokenLimitCapabilities(caps, 'window', { contextWindow: 131072, maxOutputTokens: -5 });
    fillTokenLimitCapabilities(caps, 'output', { contextWindow: 'large', maxOutputTokens: 8192 });
    expect(caps).toEqual({ window: { contextWindow: 131072 }, output: { maxOutputTokens: 8192 } });
  });

  it('never overrides what the seller configured, field by field', () => {
    const caps: Record<string, ServiceCapabilities> = {
      tier: { contextWindow: 272000 },
      capped: { maxOutputTokens: 4096 },
      both: { contextWindow: 64000, maxOutputTokens: 8000 },
    };
    const upstream = { contextWindow: 1_000_000, maxOutputTokens: 128000 };
    fillTokenLimitCapabilities(caps, 'tier', upstream);
    fillTokenLimitCapabilities(caps, 'capped', upstream);
    fillTokenLimitCapabilities(caps, 'both', upstream);
    // A seller's tier cap on a 1M model stays; the upstream's output cap fits inside it.
    expect(caps.tier).toEqual({ contextWindow: 272000, maxOutputTokens: 128000 });
    expect(caps.capped).toEqual({ maxOutputTokens: 4096, contextWindow: 1_000_000 });
    expect(caps.both).toEqual({ contextWindow: 64000, maxOutputTokens: 8000 });
  });

  it('fills no window beside the prompt limit the seller set, above or below it, and still fills the output cap', () => {
    // Buyers size prompts by the window: next to a 300,000 limit, a 1M window would bring prompts the seller refuses.
    for (const window of [1_000_000, 200_000]) {
      const caps: Record<string, ServiceCapabilities> = { m: { maxPromptTokens: 300_000 } };
      fillTokenLimitCapabilities(caps, 'm', { contextWindow: window, maxOutputTokens: 64_000 });
      expect(caps.m, String(window)).toEqual({ maxPromptTokens: 300_000, maxOutputTokens: 64_000 });
    }
    const own: Record<string, ServiceCapabilities> = { m: { maxPromptTokens: 8_000, contextWindow: 128_000 } };
    fillTokenLimitCapabilities(own, 'm', { contextWindow: 1_000_000 });
    expect(own.m).toEqual({ maxPromptTokens: 8_000, contextWindow: 128_000 });
  });

  it('drops an output cap larger than the window the service announces, rather than clamping it', () => {
    const caps: Record<string, ServiceCapabilities> = { small: { contextWindow: 32000 } };
    fillTokenLimitCapabilities(caps, 'small', { contextWindow: 1_000_000, maxOutputTokens: 64000 });
    expect(caps.small).toEqual({ contextWindow: 32000 });
    // The upstream's own numbers contradict each other: the window is kept, the output cap dropped.
    fillTokenLimitCapabilities(caps, 'bogus', { contextWindow: 8192, maxOutputTokens: 16384 });
    expect(caps.bogus).toEqual({ contextWindow: 8192 });
    // Equal is allowed.
    fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 8192, maxOutputTokens: 8192 });
    expect(caps.equal).toEqual({ contextWindow: 8192, maxOutputTokens: 8192 });
  });

  it('skips a window smaller than the output cap the seller configured, and fills one equal to it', () => {
    const caps: Record<string, ServiceCapabilities> = { smaller: { maxOutputTokens: 16384 }, equal: { maxOutputTokens: 16384 }, larger: { maxOutputTokens: 16384 } };
    fillTokenLimitCapabilities(caps, 'smaller', { contextWindow: 8192, maxOutputTokens: 4096 });
    fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 16384 });
    fillTokenLimitCapabilities(caps, 'larger', { contextWindow: 32768 });
    expect(caps).toEqual({
      smaller: { maxOutputTokens: 16384 },
      equal: { maxOutputTokens: 16384, contextWindow: 16384 },
      larger: { maxOutputTokens: 16384, contextWindow: 32768 },
    });
  });

  it('drops an output cap larger than the upstream\'s own window, even under a larger configured window', () => {
    const caps: Record<string, ServiceCapabilities> = { above: { contextWindow: 200000 }, equal: { contextWindow: 200000 }, below: { contextWindow: 200000 } };
    fillTokenLimitCapabilities(caps, 'above', { contextWindow: 32000, maxOutputTokens: 64000 });
    fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 32000, maxOutputTokens: 32000 });
    fillTokenLimitCapabilities(caps, 'below', { contextWindow: 32000, maxOutputTokens: 8000 });
    expect(caps).toEqual({
      above: { contextWindow: 200000 },
      equal: { contextWindow: 200000, maxOutputTokens: 32000 },
      below: { contextWindow: 200000, maxOutputTokens: 8000 },
    });
    // An invalid upstream window does not bound the output cap; the announced window still does.
    fillTokenLimitCapabilities(caps, 'unknown', { contextWindow: 0, maxOutputTokens: 64000 });
    expect(caps.unknown).toEqual({ maxOutputTokens: 64000 });
  });

  it('fills nothing from a missing answer', () => {
    const caps: Record<string, ServiceCapabilities> = { m: { contextWindow: 1000 } };
    fillTokenLimitCapabilities(caps, 'm', null);
    fillTokenLimitCapabilities(caps, 'm', undefined);
    fillTokenLimitCapabilities(caps, 'm', {});
    expect(caps).toEqual({ m: { contextWindow: 1000 } });
  });

  it('fills a service by its own key, whatever its name', () => {
    const caps: Record<string, ServiceCapabilities> = {};
    fillTokenLimitCapabilities(caps, '__proto__', { contextWindow: 4096 });
    expect(Object.getPrototypeOf(caps)).toBe(Object.prototype);
    expect(Object.hasOwn(caps, '__proto__')).toBe(true);
    fillTokenLimitCapabilities(caps, 'constructor', { contextWindow: 4096 });
    expect(caps.constructor).toEqual({ contextWindow: 4096 });
  });
});

describe('openAiModelEntryTokenLimits', () => {
  it('reads the smallest window the listing states', () => {
    // A model's own length beside the smaller one this server runs it with.
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: 131072, max_model_len: 8192 })).toEqual({ contextWindow: 8192, maxOutputTokens: undefined });
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: null, context_window: 65536, max_model_len: 131072 })?.contextWindow).toBe(65536);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_model_len: 32768 })?.contextWindow).toBe(32768);
  });

  it('skips a field that is not a token count, so it never hides a usable one', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: 0, max_model_len: 32768 })?.contextWindow).toBe(32768);
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: '128k', context_window: -1, max_model_len: 32768 })?.contextWindow).toBe(32768);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 0, max_output_tokens: 4096 })?.maxOutputTokens).toBe(4096);
  });

  it('reads the smaller listed output cap, and never a bare max_tokens', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 8192 })?.maxOutputTokens).toBe(8192);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 16384, max_output_tokens: 4096 })?.maxOutputTokens).toBe(4096);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 4096, max_output_tokens: 16384 })?.maxOutputTokens).toBe(4096);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_tokens: 131072 })).toEqual({ contextWindow: undefined, maxOutputTokens: undefined });
  });

  it('is null for an entry that is not an object', () => {
    for (const entry of [null, 'm', [{ context_length: 1 }]]) expect(openAiModelEntryTokenLimits(entry)).toBeNull();
  });
});

describe('indexOpenAiModels', () => {
  it('indexes entries by string id, the first entry of an id winning', () => {
    const first = { id: 'a', context_length: 1 };
    const byId = indexOpenAiModels({ data: [first, { id: 'a', context_length: 2 }, { id: 7 }, null, 'b', { id: 'c' }] });
    expect([...byId.keys()]).toEqual(['a', 'c']);
    expect(byId.get('a')).toBe(first);
  });

  it('is empty for a listing without a data array', () => {
    expect(indexOpenAiModels({ data: {} }).size).toBe(0);
    expect(indexOpenAiModels(null).size).toBe(0);
  });
});
