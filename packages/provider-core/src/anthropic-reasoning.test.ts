import { describe, expect, it, vi } from 'vitest';
import { anthropicModelReasoning, announceAnthropicReasoning } from './anthropic-reasoning.js';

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
});
