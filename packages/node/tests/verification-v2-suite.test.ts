import { describe, expect, it } from 'vitest';
import { VerificationV2Suite, VerificationV2WiringError, type VerificationV2Addresses } from '../src/payments/evm/verification/index.js';

const address = (byte: string) => '0x' + byte.repeat(20);
const ADDRESSES: VerificationV2Addresses = {
  auditorRegistry: address('a1'),
  verificationRegistry: address('a2'),
  verificationRewards: address('a3'),
  epochBoundaries: address('a4'),
  kbfAuditsV2: address('a5'),
  billingAudits: address('a6'),
  captiveBaseAudits: address('a7'),
  teeAttestationAudits: address('a8'),
  verificationPointsPolicyV2: address('a9'),
};
const GATE = address('b1');
const IDENTITY = address('b2');
const POOLS = address('b3');

/** A suite whose clients answer from `overrides`, wired as one deployment by default; no RPC is reached. */
function stubbedSuite(overrides: { billingIdentity?: string; teeIdentity?: string; billingPools?: string; captivePools?: string } = {}) {
  const suite = new VerificationV2Suite({ addresses: ADDRESSES, rpcUrl: 'http://127.0.0.1:1', evmChainId: 31337 });
  const value = (result: unknown) => async () => result;
  const module = (extra: Record<string, unknown>) => ({
    emissionsGate: value(GATE), auditorRegistry: value(ADDRESSES.auditorRegistry), verificationRegistry: value(ADDRESSES.verificationRegistry), ...extra,
  });
  Object.assign(suite.registry, { emissionsGate: value(GATE), slotOf: value(1) });
  Object.assign(suite.auditorRegistry, { emissionsGate: value(GATE) });
  Object.assign(suite.rewards, { emissionsGate: value(GATE), isAudit: value(true) });
  Object.assign(suite.boundaries, { emissionsGate: value(GATE) });
  Object.assign(suite.policy, { verificationRegistry: value(ADDRESSES.verificationRegistry) });
  Object.assign(suite.kbf, module({ rewards: value(ADDRESSES.verificationRewards), identityRegistry: value(IDENTITY), sellerPools: value(POOLS) }));
  Object.assign(suite.billing, module({
    rewards: value(ADDRESSES.verificationRewards), identityRegistry: value(overrides.billingIdentity ?? IDENTITY), sellerPools: value(overrides.billingPools ?? POOLS),
  }));
  Object.assign(suite.captive, module({ sellerPools: value(overrides.captivePools ?? POOLS) }));
  Object.assign(suite.tee, module({ identityRegistry: value(overrides.teeIdentity ?? IDENTITY) }));
  return suite;
}

describe('VerificationV2Suite.assertWiring', () => {
  it('accepts one deployment', async () => {
    await expect(stubbedSuite().assertWiring()).resolves.toBeUndefined();
  });

  it('refuses modules that name another identity registry or seller pools contract than KBF V2', async () => {
    const error = await stubbedSuite({
      billingIdentity: address('c1'), teeIdentity: address('c2'), billingPools: address('c3'), captivePools: address('c4'),
    }).assertWiring().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VerificationV2WiringError);
    const mismatches = (error as VerificationV2WiringError).mismatches.join('\n');
    expect(mismatches).toMatch(/billing\.identityRegistry\(\)/);
    expect(mismatches).toMatch(/tee\.identityRegistry\(\)/);
    expect(mismatches).toMatch(/billing\.sellerPools\(\)/);
    expect(mismatches).toMatch(/captive\.sellerPools\(\)/);
  });
});
