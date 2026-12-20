import { describe, expect, it } from 'vitest';
import { MAX_CAPABILITY_TOKEN_COUNT, type ServiceApiProtocol, type ServiceCapabilities } from '@antseed/node';
import {
  TOKEN_LIMIT_PROTOCOLS,
  fillTokenLimitCapabilities,
  isOpenRouterUrl,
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

  it('picks only a service whose every format the metadata describes', () => {
    const protocols: Record<string, ServiceApiProtocol[]> = {
      chat: ['openai-chat-completions'],
      mixed: ['openai-chat-completions', 'openai-responses'],
      messages: ['anthropic-messages'],
    };
    expect(servicesAwaitingTokenLimits(['chat', 'mixed', 'messages'], protocols, {}, ['openai-chat-completions'])).toEqual(['chat']);
    expect(servicesAwaitingTokenLimits(['chat', 'mixed', 'messages'], protocols, {}, ['anthropic-messages'])).toEqual(['messages']);
    // A described format outside the text formats still never makes an image service await limits.
    expect(servicesAwaitingTokenLimits(['images'], { images: ['openai-images'] }, {}, ['openai-images'])).toEqual([]);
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
  const CHAT: ServiceApiProtocol[] = ['openai-chat-completions'];
  const RESPONSES: ServiceApiProtocol[] = ['openai-responses'];
  const BOTH: ServiceApiProtocol[] = ['openai-chat-completions', 'openai-responses'];

  it('reads the window from context_length, then context_window, then max_model_len', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: 131072, context_window: 1, max_model_len: 2 }, CHAT)).toEqual({ contextWindow: 131072, maxOutputTokens: undefined });
    expect(openAiModelEntryTokenLimits({ id: 'm', context_length: null, context_window: 65536, max_model_len: 2 }, CHAT)?.contextWindow).toBe(65536);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_model_len: 32768 }, CHAT)?.contextWindow).toBe(32768);
  });

  it('reads one listed output cap as the model\'s, for every format, and never a bare max_tokens', () => {
    for (const protocols of [CHAT, RESPONSES, BOTH]) {
      expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 8192 }, protocols)?.maxOutputTokens).toBe(8192);
      expect(openAiModelEntryTokenLimits({ id: 'm', max_output_tokens: 4096 }, protocols)?.maxOutputTokens).toBe(4096);
      expect(openAiModelEntryTokenLimits({ id: 'm', max_tokens: 131072 }, protocols)).toEqual({ contextWindow: undefined, maxOutputTokens: undefined });
    }
  });

  it('gives each format its own output cap when the listing gives two, and a service with both the smaller', () => {
    const entry = { id: 'm', context_length: 131072, max_completion_tokens: 16384, max_output_tokens: 4096 };
    expect(openAiModelEntryTokenLimits(entry, CHAT)?.maxOutputTokens).toBe(16384);
    expect(openAiModelEntryTokenLimits(entry, RESPONSES)?.maxOutputTokens).toBe(4096);
    expect(openAiModelEntryTokenLimits(entry, BOTH)?.maxOutputTokens).toBe(4096);
    // The other way round too: Chat Completions is never promised more than its own field.
    const reversed = { id: 'm', max_completion_tokens: 4096, max_output_tokens: 16384 };
    expect(openAiModelEntryTokenLimits(reversed, RESPONSES)?.maxOutputTokens).toBe(16384);
    expect(openAiModelEntryTokenLimits(reversed, BOTH)?.maxOutputTokens).toBe(4096);
    // Any other text format gets the smaller of the two.
    expect(openAiModelEntryTokenLimits(entry, ['anthropic-messages'])?.maxOutputTokens).toBe(4096);
  });

  it('treats an output cap that is not a token count as unset, and passes it on when it is the only one', () => {
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 0, max_output_tokens: 4096 }, CHAT)?.maxOutputTokens).toBe(4096);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: 16384, max_output_tokens: 'many' }, RESPONSES)?.maxOutputTokens).toBe(16384);
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: null, max_output_tokens: 4096 }, CHAT)?.maxOutputTokens).toBe(4096);
    // The shared validator refuses it at fill time.
    expect(openAiModelEntryTokenLimits({ id: 'm', max_completion_tokens: -1 }, CHAT)?.maxOutputTokens).toBe(-1);
  });

  it('fills a service offering both formats with the smaller output cap, and keeps the one the seller set', () => {
    const entry = { id: 'm', context_length: 131072, max_completion_tokens: 16384, max_output_tokens: 4096 };
    const caps: Record<string, ServiceCapabilities> = { configured: { maxOutputTokens: 8192 } };
    fillTokenLimitCapabilities(caps, 'both', openAiModelEntryTokenLimits(entry, BOTH));
    fillTokenLimitCapabilities(caps, 'configured', openAiModelEntryTokenLimits(entry, BOTH));
    expect(caps.both).toEqual({ contextWindow: 131072, maxOutputTokens: 4096 });
    expect(caps.configured).toEqual({ contextWindow: 131072, maxOutputTokens: 8192 });
  });

  it('is null for an entry that is not an object', () => {
    expect(openAiModelEntryTokenLimits(null, CHAT)).toBeNull();
    expect(openAiModelEntryTokenLimits('m', CHAT)).toBeNull();
    expect(openAiModelEntryTokenLimits([{ context_length: 1 }], CHAT)).toBeNull();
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

describe('isOpenRouterUrl', () => {
  it('matches OpenRouter hosts only, whatever the path or case', () => {
    for (const url of ['https://openrouter.ai/api', 'https://OpenRouter.AI/api/v1', 'https://eu.openrouter.ai', 'https://openrouter.ai./api']) expect(isOpenRouterUrl(url), url).toBe(true);
    for (const url of ['https://notopenrouter.ai', 'https://openrouter.ai.example.com', 'https://upstream.example/openrouter.ai', 'not a url']) expect(isOpenRouterUrl(url), url).toBe(false);
  });
});
