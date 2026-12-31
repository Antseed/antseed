import { describe, expect, it } from 'vitest';
import { applyRamOnly, resolveRamOnly } from './ram-ledger.js';

describe('applyRamOnly', () => {
  it('strips payment wiring from a worker\'s options while ram-only, so bound (paid) requests are refused the same way as with no RPC endpoint at all', () => {
    const channelVerifier = async () => true;
    const options = applyRamOnly({ baseUrl: 'http://127.0.0.1:8080', channelVerifier, channelsDomain: {}, poolCredit: async () => null, poolCode: async () => ({ kind: 'no-contract' as const }) }, true);
    expect(options).toEqual({ baseUrl: 'http://127.0.0.1:8080' });
  });

  it('passes options through unchanged once an operator opted into paid channels', () => {
    const channelVerifier = async () => true;
    const options = { baseUrl: 'http://127.0.0.1:8080', channelVerifier };
    expect(applyRamOnly(options, false)).toBe(options);
  });

  it('leaves options with no payment wiring alone either way', () => {
    const options = { baseUrl: 'http://127.0.0.1:8080', services: { chat: 'local-model' } };
    expect(applyRamOnly(options, true)).toEqual(options);
    expect(applyRamOnly(options, false)).toBe(options);
  });
});

describe('resolveRamOnly', () => {
  it('defaults on for a TensorFold engine', () => {
    expect(resolveRamOnly({ usingTensorFoldEngine: true, ramOnlyFlag: false, allowPaidChannelsFlag: false })).toBe(true);
  });

  it('defaults off for --base-url, so an existing paid deployment keeps working on upgrade', () => {
    expect(resolveRamOnly({ usingTensorFoldEngine: false, ramOnlyFlag: false, allowPaidChannelsFlag: false })).toBe(false);
  });

  it('--allow-paid-channels overrides the TensorFold default off', () => {
    expect(resolveRamOnly({ usingTensorFoldEngine: true, ramOnlyFlag: false, allowPaidChannelsFlag: true })).toBe(false);
  });

  it('--ram-only overrides the --base-url default on, even without --tensorfold-binary', () => {
    expect(resolveRamOnly({ usingTensorFoldEngine: false, ramOnlyFlag: true, allowPaidChannelsFlag: false })).toBe(true);
  });

  it('--allow-paid-channels wins if both explicit flags are somehow set', () => {
    expect(resolveRamOnly({ usingTensorFoldEngine: true, ramOnlyFlag: true, allowPaidChannelsFlag: true })).toBe(false);
  });
});
