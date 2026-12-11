import { describe, expect, it } from 'vitest';
import plugin, { parseBooleanSetting } from './index.js';

const base = { ANTSEED_ALLOWED_SERVICES: 'qwen,llama', COLONY_POOL_SELLER_ADDRESS: `0x${'aa'.repeat(20)}` };

describe('colony pool configuration', () => {
  it('refuses to sell a service for free, since its workers are paid from what buyers pay', () => {
    expect(() => plugin.createProvider(base)).toThrow(/can't sell qwen, llama for free/);
    // A paid default with one service priced at zero still leaves that one free.
    expect(() => plugin.createProvider({
      ...base,
      ANTSEED_OUTPUT_USD_PER_MILLION: '1',
      ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }),
    })).toThrow(/can't sell llama for free/);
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
