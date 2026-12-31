import { describe, expect, it } from 'vitest';
import { RamLedger } from './ram-ledger.js';

describe('RamLedger (--ram-only)', () => {
  it('defaults to ram-only: refusing paid channels unless an operator opts in', () => {
    const ledger = new RamLedger();
    expect(ledger.allowsPaidChannels).toBe(false);
  });

  it('strips payment wiring from a worker\'s options while ram-only, so bound (paid) requests are refused the same way as with no RPC endpoint at all', () => {
    const ledger = new RamLedger(true);
    const channelVerifier = async () => true;
    const options = ledger.apply({ baseUrl: 'http://127.0.0.1:8080', channelVerifier, channelsDomain: {}, poolCredit: async () => null, poolCode: async () => ({ kind: 'no-contract' as const }) });
    expect(options).toEqual({ baseUrl: 'http://127.0.0.1:8080' });
    expect(ledger.snapshot()).toEqual({ ramOnly: true, strippedPaidWiringCount: 1 });
  });

  it('counts only once per apply() call, however many payment fields it had', () => {
    const ledger = new RamLedger(true);
    ledger.apply({ channelVerifier: async () => true, poolCode: async () => ({ kind: 'no-contract' as const }) });
    ledger.apply({});
    expect(ledger.snapshot().strippedPaidWiringCount).toBe(1);
  });

  it('passes options through unchanged once an operator opts into paid channels', () => {
    const ledger = new RamLedger(false);
    expect(ledger.allowsPaidChannels).toBe(true);
    const channelVerifier = async () => true;
    const options = { baseUrl: 'http://127.0.0.1:8080', channelVerifier };
    expect(ledger.apply(options)).toBe(options);
    expect(ledger.snapshot()).toEqual({ ramOnly: false, strippedPaidWiringCount: 0 });
  });

  it('leaves options with no payment wiring alone either way', () => {
    const ledger = new RamLedger(true);
    const options = { baseUrl: 'http://127.0.0.1:8080', services: { chat: 'local-model' } };
    expect(ledger.apply(options)).toEqual(options);
    expect(ledger.snapshot().strippedPaidWiringCount).toBe(0);
  });
});
