import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsdcToBaseUnits, stuckUsdcHint } from './payment-utils.js';

test('parseUsdcToBaseUnits parses plain and fractional amounts exactly', () => {
  assert.equal(parseUsdcToBaseUnits('5'), 5_000_000n);
  assert.equal(parseUsdcToBaseUnits('0.29'), 290_000n);
  assert.equal(parseUsdcToBaseUnits('1.234567'), 1_234_567n);
  assert.equal(parseUsdcToBaseUnits('.5'), 500_000n);
  assert.equal(parseUsdcToBaseUnits(' 12 '), 12_000_000n);
});

test('parseUsdcToBaseUnits rejects an amount that rounds to zero base units', () => {
  assert.throws(() => parseUsdcToBaseUnits('0.0000004'), Error);
  assert.throws(() => parseUsdcToBaseUnits('0'), Error);
});

test('parseUsdcToBaseUnits rejects more than 6 decimals instead of rounding', () => {
  assert.throws(() => parseUsdcToBaseUnits('1.0000005'), Error);
});

test('parseUsdcToBaseUnits rejects text that is not a plain decimal number', () => {
  for (const bad of ['5,5', '5abc', '1e3', '-1', '+1', 'Infinity', '1e400', '', '.', '0x10']) {
    assert.throws(() => parseUsdcToBaseUnits(bad), Error, `should reject ${JSON.stringify(bad)}`);
  }
});

test('stuckUsdcHint only recommends an amount the credit limit allows', () => {
  assert.equal(stuckUsdcHint(0n, 10_000_000n), null);
  assert.match(stuckUsdcHint(5_000_000n, 10_000_000n)!, /--onchain 5\.0`/);
  assert.match(stuckUsdcHint(25_000_000n, 10_000_000n)!, /holds 25\.0 USDC.*what your credit limit allows.*--onchain 10\.0`/);
  const full = stuckUsdcHint(25_000_000n, 0n)!;
  assert.match(full, /at its credit limit/);
  assert.doesNotMatch(full, /--onchain/);
});
