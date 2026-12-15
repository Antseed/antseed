import { describe, expect, it } from 'vitest';
import { MAX_CAPABILITY_TOKEN_COUNT, type ServiceCapabilities } from '@antseed/node';
import {
  TOKEN_LIMIT_PROTOCOLS,
  fillTokenLimitCapabilities,
  isOpenRouterUrl,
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
      both: ['openai-chat-completions' as const],
      off: ['openai-chat-completions' as const],
      listed: ['openai-chat-completions' as const],
    };
    const caps: Record<string, ServiceCapabilities> = {
      windowOnly: { contextWindow: 272000 },
      both: { contextWindow: 128000, maxOutputTokens: 16000 },
      off: { reasoning: false },
      listed: { reasoningEfforts: ['high'] },
    };
    expect(servicesAwaitingTokenLimits([...Object.keys(protocols), 'unknown'], protocols, caps))
      .toEqual(['chat', 'mixed', 'messages', 'windowOnly', 'off', 'listed']);
    expect(servicesAwaitingTokenLimits(['chat'], undefined, undefined)).toEqual([]);
    expect(TOKEN_LIMIT_PROTOCOLS).toEqual(['openai-chat-completions', 'openai-responses', 'anthropic-messages']);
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
    expect(fillTokenLimitCapabilities(caps, 'm', { contextWindow: 200000, maxOutputTokens: 64000 })).toBe(true);
    expect(caps.m).toEqual({ toolUse: true, reasoning: false, contextWindow: 200000, maxOutputTokens: 64000 });
    expect(fillTokenLimitCapabilities(caps, 'new', { contextWindow: 32768 })).toBe(true);
    expect(caps.new).toEqual({ contextWindow: 32768 });
  });

  it('fills only a positive integer within the announce cap', () => {
    for (const bad of [0, -1, 1.5, '128000', Number.NaN, Number.POSITIVE_INFINITY, MAX_CAPABILITY_TOKEN_COUNT + 1, 2 ** 53, null, true, [128000], { value: 128000 }]) {
      const caps: Record<string, ServiceCapabilities> = {};
      expect(fillTokenLimitCapabilities(caps, 'm', { contextWindow: bad, maxOutputTokens: bad }), String(bad)).toBe(false);
      expect(caps, String(bad)).toEqual({});
    }
    const caps: Record<string, ServiceCapabilities> = {};
    expect(fillTokenLimitCapabilities(caps, 'm', { contextWindow: MAX_CAPABILITY_TOKEN_COUNT, maxOutputTokens: 1 })).toBe(true);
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
    expect(fillTokenLimitCapabilities(caps, 'tier', upstream)).toBe(true);
    expect(fillTokenLimitCapabilities(caps, 'capped', upstream)).toBe(true);
    expect(fillTokenLimitCapabilities(caps, 'both', upstream)).toBe(false);
    // A seller's tier cap on a 1M model stays; the upstream's output cap fits inside it.
    expect(caps.tier).toEqual({ contextWindow: 272000, maxOutputTokens: 128000 });
    expect(caps.capped).toEqual({ maxOutputTokens: 4096, contextWindow: 1_000_000 });
    expect(caps.both).toEqual({ contextWindow: 64000, maxOutputTokens: 8000 });
  });

  it('drops an output cap larger than the window the service announces, rather than clamping it', () => {
    const caps: Record<string, ServiceCapabilities> = { small: { contextWindow: 32000 } };
    expect(fillTokenLimitCapabilities(caps, 'small', { contextWindow: 1_000_000, maxOutputTokens: 64000 })).toBe(false);
    expect(caps.small).toEqual({ contextWindow: 32000 });
    // The upstream's own numbers contradict each other: the window is kept, the output cap dropped.
    expect(fillTokenLimitCapabilities(caps, 'bogus', { contextWindow: 8192, maxOutputTokens: 16384 })).toBe(true);
    expect(caps.bogus).toEqual({ contextWindow: 8192 });
    // Equal is allowed.
    expect(fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 8192, maxOutputTokens: 8192 })).toBe(true);
    expect(caps.equal).toEqual({ contextWindow: 8192, maxOutputTokens: 8192 });
  });

  it('skips a window smaller than the output cap the seller configured, and fills one equal to it', () => {
    const caps: Record<string, ServiceCapabilities> = { smaller: { maxOutputTokens: 16384 }, equal: { maxOutputTokens: 16384 }, larger: { maxOutputTokens: 16384 } };
    expect(fillTokenLimitCapabilities(caps, 'smaller', { contextWindow: 8192, maxOutputTokens: 4096 })).toBe(false);
    expect(fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 16384 })).toBe(true);
    expect(fillTokenLimitCapabilities(caps, 'larger', { contextWindow: 32768 })).toBe(true);
    expect(caps).toEqual({
      smaller: { maxOutputTokens: 16384 },
      equal: { maxOutputTokens: 16384, contextWindow: 16384 },
      larger: { maxOutputTokens: 16384, contextWindow: 32768 },
    });
  });

  it('drops an output cap larger than the upstream\'s own window, even under a larger configured window', () => {
    const caps: Record<string, ServiceCapabilities> = { above: { contextWindow: 200000 }, equal: { contextWindow: 200000 }, below: { contextWindow: 200000 } };
    expect(fillTokenLimitCapabilities(caps, 'above', { contextWindow: 32000, maxOutputTokens: 64000 })).toBe(false);
    expect(fillTokenLimitCapabilities(caps, 'equal', { contextWindow: 32000, maxOutputTokens: 32000 })).toBe(true);
    expect(fillTokenLimitCapabilities(caps, 'below', { contextWindow: 32000, maxOutputTokens: 8000 })).toBe(true);
    expect(caps).toEqual({
      above: { contextWindow: 200000 },
      equal: { contextWindow: 200000, maxOutputTokens: 32000 },
      below: { contextWindow: 200000, maxOutputTokens: 8000 },
    });
    // An invalid upstream window does not bound the output cap; the announced window still does.
    expect(fillTokenLimitCapabilities(caps, 'unknown', { contextWindow: 0, maxOutputTokens: 64000 })).toBe(true);
    expect(caps.unknown).toEqual({ maxOutputTokens: 64000 });
  });

  it('fills nothing from a missing answer', () => {
    const caps: Record<string, ServiceCapabilities> = { m: { contextWindow: 1000 } };
    expect(fillTokenLimitCapabilities(caps, 'm', null)).toBe(false);
    expect(fillTokenLimitCapabilities(caps, 'm', undefined)).toBe(false);
    expect(fillTokenLimitCapabilities(caps, 'm', {})).toBe(false);
    expect(caps).toEqual({ m: { contextWindow: 1000 } });
  });

  it('fills a service by its own key, whatever its name', () => {
    const caps: Record<string, ServiceCapabilities> = {};
    expect(fillTokenLimitCapabilities(caps, '__proto__', { contextWindow: 4096 })).toBe(true);
    expect(Object.getPrototypeOf(caps)).toBe(Object.prototype);
    expect(Object.hasOwn(caps, '__proto__')).toBe(true);
    expect(fillTokenLimitCapabilities(caps, 'constructor', { contextWindow: 4096 })).toBe(true);
    expect(caps.constructor).toEqual({ contextWindow: 4096 });
  });
});

describe('openAiModelEntryTokenLimits', () => {
  it('reads the window from context_length, then context_window, then max_model_len', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: 131072, context_window: 1, max_model_len: 2 })).toEqual({ contextWindow: 131072, maxOutputTokens: undefined });
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: null, context_window: 65536, max_model_len: 2 })?.contextWindow).toBe(65536);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_model_len: 32768 })?.contextWindow).toBe(32768);
  });

  it('reads the output cap from max_completion_tokens, then max_output_tokens, never a bare max_tokens', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 8192, max_output_tokens: 1 })?.maxOutputTokens).toBe(8192);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_output_tokens: 4096 })?.maxOutputTokens).toBe(4096);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_tokens: 131072 })).toEqual({ contextWindow: undefined, maxOutputTokens: undefined });
  });

  it('is null for an entry that is not an object', () => {
    expect(openAiModelEntryTokenLimits(null)).toBeNull();
    expect(openAiModelEntryTokenLimits('m')).toBeNull();
    expect(openAiModelEntryTokenLimits([{ context_length: 1 }])).toBeNull();
  });
});

describe('isOpenRouterUrl', () => {
  it('matches OpenRouter hosts only, whatever the path or case', () => {
    for (const url of ['https://openrouter.ai/api', 'https://OpenRouter.AI/api/v1', 'https://eu.openrouter.ai', 'https://openrouter.ai./api']) expect(isOpenRouterUrl(url), url).toBe(true);
    for (const url of ['https://notopenrouter.ai', 'https://openrouter.ai.example.com', 'https://upstream.example/openrouter.ai', 'not a url']) expect(isOpenRouterUrl(url), url).toBe(false);
  });
});
