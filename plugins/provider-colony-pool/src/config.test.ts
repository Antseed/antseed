import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import plugin, { parseBooleanSetting } from './index.js';

const base = { ANTSEED_ALLOWED_SERVICES: 'qwen,llama', COLONY_POOL_SELLER_ADDRESS: `0x${'aa'.repeat(20)}` };

describe('colony pool configuration', () => {
  it('refuses to sell a service for free unless COLONY_POOL_ALLOW_FREE says so, since its workers are paid from what buyers pay', () => {
    expect(() => plugin.createProvider(base)).toThrow(/sells qwen, llama for free only with COLONY_POOL_ALLOW_FREE=true/);
    // A paid default with one service priced at zero still leaves that one free.
    expect(() => plugin.createProvider({
      ...base,
      ANTSEED_OUTPUT_USD_PER_MILLION: '1',
      ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }),
    })).toThrow(/sells llama for free only with COLONY_POOL_ALLOW_FREE=true/);
    // A misspelled opt-in is refused, not read as false.
    expect(() => plugin.createProvider({ ...base, COLONY_POOL_ALLOW_FREE: 'yes' }))
      .toThrow('COLONY_POOL_ALLOW_FREE must be true or false (or 1 or 0), not "yes"');
  });

  it('prices an unpriced constructor service at the paid defaults, beside a priced service', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-constructor-'));
    try {
      // No COLONY_POOL_ALLOW_FREE: constructor is paid by the defaults, so the pool starts.
      const provider = plugin.createProvider({
        ...base,
        ANTSEED_ALLOWED_SERVICES: 'constructor,llama',
        ANTSEED_DATA_DIR: dir,
        ANTSEED_INPUT_USD_PER_MILLION: '3',
        ANTSEED_OUTPUT_USD_PER_MILLION: '15',
        ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } }),
      });
      const welcomePrices = (provider as unknown as { pool: { opts: { prices: Record<string, unknown> } } }).pool.opts.prices;
      expect(Object.entries(welcomePrices)).toEqual([
        ['constructor', { inputUsdPerMillion: 3, outputUsdPerMillion: 15 }],
        ['llama', { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 }],
      ]);
      // A zero-channel (free) request for it is refused as a paid service's.
      const envelope = (channel: string) => ({ recipients: [{ worker: `0x${'bb'.repeat(20)}` }], buyer: `0x${'cc'.repeat(20)}`, sig: '0x00', channel });
      const request = (channel: string) => ({
        requestId: 'r', method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(JSON.stringify({ model: 'constructor', antseed_e2e: envelope(channel) })),
      });
      const free = await provider.handleRequest(request(`0x${'00'.repeat(32)}`));
      expect(free.statusCode).toBe(428);
      expect(JSON.parse(new TextDecoder().decode(free.body)).error.message).toMatch(/bound to its payment channel/);
      // A channel-bound request passes the binding check (and fails later, with no worker to serve it).
      const paid = await provider.handleRequest(request(`0x${'11'.repeat(32)}`));
      expect(JSON.parse(new TextDecoder().decode(paid.body)).error?.code).not.toBe('channel_binding_required');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves free services, alone or next to paid ones, with COLONY_POOL_ALLOW_FREE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-free-'));
    try {
      const provider = plugin.createProvider({
        ...base,
        ANTSEED_DATA_DIR: dir,
        COLONY_POOL_ALLOW_FREE: 'true',
        ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } }),
      });
      // Workers are told the zero price, which is what lets them serve a free request.
      const welcomePrices = (provider as unknown as { pool: { opts: { prices: Record<string, unknown> } } }).pool.opts.prices;
      expect(welcomePrices).toEqual({ qwen: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, llama: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bills, and tells its workers, the tariff buyers read from its announcement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-tariff-'));
    try {
      // Float32 metadata cannot carry 0.70000001 or 0.30000001: everyone prices with the number buyers read.
      const provider = plugin.createProvider({
        ...base,
        ANTSEED_DATA_DIR: dir,
        ANTSEED_OUTPUT_USD_PER_MILLION: '0.70000001',
        ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0.30000001, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0 } }),
      });
      expect(provider.pricing.defaults).toEqual({ inputUsdPerMillion: 0, outputUsdPerMillion: 0.7 });
      // An explicit zero cached-input price stays zero.
      expect(provider.pricing.services?.llama).toEqual({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0 });
      const welcomePrices = (provider as unknown as { pool: { opts: { prices: Record<string, unknown> } } }).pool.opts.prices;
      expect(welcomePrices).toEqual({ qwen: provider.pricing.defaults, llama: provider.pricing.services?.llama });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a protocol fee that is not a whole number of basis points up to 10000', () => {
    for (const fee of ['10001', '1.5']) {
      expect(() => plugin.createProvider({ ...base, ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_PROTOCOL_FEE_BPS: fee }))
        .toThrow(/COLONY_POOL_PROTOCOL_FEE_BPS must be a whole number from 0 to 10000/);
    }
  });

  it('reads a boolean setting as true/false or 1/0 in any case, empty as the default', () => {
    for (const raw of ['true', 'TRUE', ' True ', '1']) expect(parseBooleanSetting(raw, 'K', false)).toBe(true);
    for (const raw of ['false', 'FALSE', '0']) expect(parseBooleanSetting(raw, 'K', true)).toBe(false);
    expect(parseBooleanSetting(undefined, 'K', true)).toBe(true);
    expect(parseBooleanSetting('', 'K', false)).toBe(false);
    expect(parseBooleanSetting('  ', 'K', true)).toBe(true);
  });

  it('refuses to start on an unrecognized value for the required Apple attestation, instead of routing to unverified workers', () => {
    const paid = { ...base, ANTSEED_OUTPUT_USD_PER_MILLION: '1' };
    for (const value of ['yes', 'on', 'enabled', 'ture', '2']) {
      expect(() => plugin.createProvider({ ...paid, COLONY_POOL_REQUIRE_DEVICE_ATTESTATION: value }))
        .toThrow(`COLONY_POOL_REQUIRE_DEVICE_ATTESTATION must be true or false (or 1 or 0), not "${value}"`);
    }
    // `1` and `TRUE` turn the requirement on, so it needs the MDM like `true` does.
    for (const value of ['true', '1', 'TRUE']) {
      expect(() => plugin.createProvider({ ...paid, COLONY_POOL_REQUIRE_DEVICE_ATTESTATION: value }))
        .toThrow('COLONY_POOL_REQUIRE_DEVICE_ATTESTATION needs COLONY_POOL_MDM_URL');
    }
  });

  it('refuses an unrecognized value for verify-on-join', () => {
    expect(() => plugin.createProvider({ ...base, ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_VERIFY_ON_JOIN: 'no' }))
      .toThrow('COLONY_POOL_VERIFY_ON_JOIN must be true or false (or 1 or 0), not "no"');
  });
});
