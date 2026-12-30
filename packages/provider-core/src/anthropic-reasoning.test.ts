import { describe, expect, it, vi } from 'vitest';
import type { ServiceCapabilities } from '@antseed/node';
import { anthropicModelReasoning, anthropicModelTokenLimits, announceAnthropicCapabilities, announceAnthropicReasoning } from './anthropic-reasoning.js';

// The plugin-level tests (headers, paging, lookups through `fillCapabilities`) are in plugins/provider-anthropic.
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const yes = { supported: true };
const listing = (data: unknown[]) => ({ data, first_id: null, has_more: false, last_id: null });

describe('announceAnthropicReasoning and anthropicModelReasoning', () => {
  it('ends the whole read at one deadline, however many lookups are left', async () => {
    // Every lookup hangs until the read is aborted.
    const hang = vi.fn().mockImplementation(async (input: string, init: RequestInit) => {
      if (new URL(input).pathname === '/v1/models') return json(listing([]));
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    const capabilities = {};
    const services = Array.from({ length: 12 }, (_, i) => `alias-${i}`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = Date.now();
    try {
      await announceAnthropicReasoning(
        'https://api.anthropic.com', {}, services, Object.fromEntries(services.map((s) => [s, ['anthropic-messages' as const]])),
        capabilities, (service) => service, hang as unknown as typeof fetch, 50,
      );
      expect(warn).toHaveBeenCalledTimes(1);
      // The first four lookups were sent; the rest were not, once the deadline passed.
      expect(hang).toHaveBeenCalledTimes(5);
    } finally {
      warn.mockRestore();
    }
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(capabilities).toEqual({});
  });

  it('reads only the documented levels', () => {
    expect(anthropicModelReasoning(null)).toBeNull();
    expect(anthropicModelReasoning({ capabilities: null })).toBeNull();
    expect(anthropicModelReasoning({ capabilities: { effort: { supported: 'yes', low: yes } } })).toBeNull();
    expect(anthropicModelReasoning({ capabilities: { effort: { supported: true, low: yes, ultra: yes, high: { supported: 'true' } } } }))
      .toEqual({ efforts: ['low'], reasons: false });
  });

  it('reads max_input_tokens as the window and max_tokens as the output cap', () => {
    expect(anthropicModelTokenLimits({ id: 'm', max_input_tokens: 200000, max_tokens: 64000 })).toEqual({ contextWindow: 200000, maxOutputTokens: 64000 });
    expect(anthropicModelTokenLimits({ id: 'm', max_input_tokens: null, max_tokens: null })).toEqual({ contextWindow: null, maxOutputTokens: null });
    expect(anthropicModelTokenLimits(null)).toBeNull();
    expect(anthropicModelTokenLimits([])).toBeNull();
  });

  it('fills token limits from the same listing, for a service that awaits no reasoning levels', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json(listing([
      { type: 'model', id: 'model-a', max_input_tokens: 200000, max_tokens: 64000, capabilities: { effort: { supported: true, low: yes, high: yes } } },
    ])));
    const capabilities: Record<string, ServiceCapabilities> = { off: { reasoning: false }, listed: { reasoningEfforts: ['high'], maxOutputTokens: 32000 } };
    const services = ['off', 'listed', 'fresh'];
    await announceAnthropicCapabilities(
      'https://api.anthropic.com', {}, services, Object.fromEntries(services.map((s) => [s, ['anthropic-messages' as const]])),
      capabilities, () => 'model-a', { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capabilities).toEqual({
      off: { reasoning: false, contextWindow: 200000, maxOutputTokens: 64000 },
      listed: { reasoningEfforts: ['high'], maxOutputTokens: 32000, contextWindow: 200000 },
      fresh: { reasoningEfforts: ['low', 'high'], contextWindow: 200000, maxOutputTokens: 64000 },
    });
  });

  it('keeps announceAnthropicReasoning to reasoning levels: no token limits, and no read for a service that awaits only those', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => json(listing([
      { type: 'model', id: 'model-a', max_input_tokens: 200000, max_tokens: 64000, capabilities: { effort: { supported: true, low: yes } } },
    ])));
    const protocols = { off: ['anthropic-messages' as const], fresh: ['anthropic-messages' as const] };
    const capabilities: Record<string, ServiceCapabilities> = { off: { reasoning: false } };
    await announceAnthropicReasoning('https://api.anthropic.com', {}, ['off'], protocols, capabilities, () => 'model-a', fetchMock as unknown as typeof fetch);
    expect(fetchMock).not.toHaveBeenCalled();
    await announceAnthropicReasoning('https://api.anthropic.com', {}, ['off', 'fresh'], protocols, capabilities, () => 'model-a', fetchMock as unknown as typeof fetch);
    expect(capabilities).toEqual({ off: { reasoning: false }, fresh: { reasoningEfforts: ['low'] } });
  });
});
