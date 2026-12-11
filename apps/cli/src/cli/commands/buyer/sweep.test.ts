import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import {
  EIP1271_PROBE_DIGEST,
  EIP1271_SWEEP_ADAPTERS,
  buildReceiveAuthorization,
  hashSweepEip3009Digest,
  loadOrCreateIdentity,
  makeUsdcDomain,
  verifyAnySweepSignature,
  type Eip3009SignerSupportResult,
  type SweepRequestPayload,
} from '@antseed/node';
import { registerBuyerSweepCommand, resolveSweepSignature } from './sweep.js';
import { createDefaultConfig } from '../../../config/defaults.js';
import { validateConfig } from '../../../config/validation.js';

test('buyer sweep command registers with expected options', () => {
  const buyerCmd = new Command('buyer');
  registerBuyerSweepCommand(buyerCmd);

  const sweep = buyerCmd.commands.find((c) => c.name() === 'sweep');
  assert.ok(sweep, 'sweep subcommand registered');
  const optionNames = sweep!.options.map((o) => o.long);
  assert.ok(optionNames.includes('--amount'));
  assert.ok(optionNames.includes('--timeout'));
  assert.ok(!optionNames.includes('--max-fee'), 'fixed-fee design has no --max-fee');
});

test('resolveSweepSignature handles plain EOAs, compatible smart accounts, transient errors, allowlisted EIP-1271 adapters, and unsupported contracts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-sweep-resolve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { wallet } = await loadOrCreateIdentity(dir);
  const usdcAddress = '0x' + '22'.repeat(20);
  const relayAddress = '0x' + '11'.repeat(20);
  const unknownDelegate = '0x000000000000000000000000000000000000dEaD';
  const domain = makeUsdcDomain(8453, usdcAddress);
  const { message, signature: rawSig } = await buildReceiveAuthorization(wallet, domain, {
    to: relayAddress,
    value: 5_000_000n,
    validAfter: 0n,
    validBefore: 2_000_000_000n,
  });
  const payload: SweepRequestPayload = {
    version: 1,
    evmChainId: 8453,
    relayAddress,
    from: wallet.address,
    amount: '5000000',
    validAfter: 0,
    validBefore: 2_000_000_000,
    nonce: message.nonce,
    sig3009: rawSig,
  };
  const expectedDigest = hashSweepEip3009Digest(payload, usdcAddress);

  // Plain EOA, compatible smart account, indeterminate probe, and throwing probe -> standard raw sig.
  for (const checkSignerSupport of [
    async (): Promise<Eip3009SignerSupportResult> => ({ supported: true, hasCode: false }),
    async (): Promise<Eip3009SignerSupportResult> => ({ supported: true, hasCode: true, delegatedTo: unknownDelegate }),
    async (): Promise<Eip3009SignerSupportResult> => ({ supported: true, hasCode: false, indeterminate: true }),
    async (): Promise<Eip3009SignerSupportResult> => { throw new Error('rpc timeout'); },
  ]) {
    const res = await resolveSweepSignature({ wallet, payload, usdcAddress, checkSignerSupport });
    assert.deepEqual(res, { kind: 'standard', sig3009: rawSig });
  }

  // Non-7702 smart contract and unknown EIP-7702 delegate -> unsupported (no-adapter).
  assert.deepEqual(
    await resolveSweepSignature({
      wallet,
      payload,
      usdcAddress,
      checkSignerSupport: async () => ({ supported: false, hasCode: true }),
    }),
    { kind: 'unsupported', reason: 'no-adapter' },
  );
  assert.deepEqual(
    await resolveSweepSignature({
      wallet,
      payload,
      usdcAddress,
      checkSignerSupport: async () => ({ supported: false, hasCode: true, delegatedTo: unknownDelegate }),
    }),
    { kind: 'unsupported', reason: 'no-adapter', delegatedTo: unknownDelegate },
  );

  // Allowlisted EIP-1271 adapters (Biz.v1.0.0 65B and SemiModularAccount7702 72B) wrap & self-verify.
  for (const adapter of EIP1271_SWEEP_ADAPTERS) {
    const seen: Array<{ digest: string; sig: string; from?: string }> = [];
    const res = await resolveSweepSignature({
      wallet,
      payload,
      usdcAddress,
      checkSignerSupport: async (_signer, digest, sig, opts) => {
        seen.push({ digest, sig, from: opts?.from });
        return seen.length === 1
          ? { supported: false, hasCode: true, delegatedTo: adapter.delegateAddress }
          : { supported: true, hasCode: true, delegatedTo: adapter.delegateAddress };
      },
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.digest, EIP1271_PROBE_DIGEST);
    assert.equal(seen[1]!.digest, EIP1271_PROBE_DIGEST);
    assert.notEqual(seen[0]!.digest, expectedDigest);
    assert.notEqual(seen[0]!.sig, rawSig);
    assert.equal(seen[0]!.from, usdcAddress);
    assert.equal(seen[1]!.from, usdcAddress);
    assert.equal(res.kind, 'eip1271');
    if (res.kind === 'eip1271') {
      assert.equal(res.adapterId, adapter.id);
      assert.equal(res.delegatedTo, adapter.delegateAddress);
      assert.notEqual(seen[1]!.sig, res.sig3009);
      assert.equal(verifyAnySweepSignature({ ...payload, sig3009: res.sig3009 }, usdcAddress), 'eip1271');
    }
  }

  // Known adapter whose custom account config rejects wrapped signature -> unsupported (wrapped-rejected).
  const smaDelegate = EIP1271_SWEEP_ADAPTERS.find((a) => a.id === 'SemiModularAccount7702')!.delegateAddress;
  assert.deepEqual(
    await resolveSweepSignature({
      wallet,
      payload,
      usdcAddress,
      checkSignerSupport: async () => ({ supported: false, hasCode: true, delegatedTo: smaDelegate }),
    }),
    { kind: 'unsupported', reason: 'wrapped-rejected', delegatedTo: smaDelegate },
  );

  // Known adapter whose wrapped self-verification hits transient indeterminate RPC error -> fails open to eip1271.
  let callNum = 0;
  const failOpenRes = await resolveSweepSignature({
    wallet,
    payload,
    usdcAddress,
    checkSignerSupport: async () => {
      callNum++;
      return callNum === 1
        ? { supported: false, hasCode: true, delegatedTo: smaDelegate }
        : { supported: true, hasCode: true, delegatedTo: smaDelegate, indeterminate: true };
    },
  });
  assert.equal(failOpenRes.kind, 'eip1271');
});

test('default config enables the relayer and passes validation', () => {
  const config = createDefaultConfig();
  assert.equal(config.relayer?.enabled, true);
  assert.deepEqual(validateConfig(config), []);
});

test('relayer config validation rejects malformed values', () => {
  const config = createDefaultConfig();
  config.relayer = {
    enabled: 'yes' as unknown as boolean,
    minProfitBaseUnits: '1.5',
    maxInFlight: 0,
    maxPerPeerPerMinute: 1.5,
  };
  const errors = validateConfig(config);
  assert.ok(errors.some((e) => e.includes('relayer.enabled')));
  assert.ok(errors.some((e) => e.includes('relayer.minProfitBaseUnits')));
  assert.ok(errors.some((e) => e.includes('relayer.maxInFlight')));
  assert.ok(errors.some((e) => e.includes('relayer.maxPerPeerPerMinute')));
});

test('relayer config accepts valid values including negative min profit', () => {
  const config = createDefaultConfig();
  config.relayer = {
    enabled: false,
    minProfitBaseUnits: '-100000000',
    maxInFlight: 3,
    maxPerPeerPerMinute: 10,
  };
  assert.deepEqual(validateConfig(config), []);
});
