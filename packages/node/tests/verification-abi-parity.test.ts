import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorFragment, EventFragment, FunctionFragment, Interface, type Fragment } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  AUDITOR_REGISTRY_ABI,
  AUDITOR_ROSTER_ABI,
  AUDITOR_ROLE,
  BILLING_AUDITS_ABI,
  BILLING_CHECK,
  CAPTIVE_BASE_AUDITS_ABI,
  EPOCH_BOUNDARIES_ABI,
  KBF_AUDITS_V2_ABI,
  KBF_V2_CHECK,
  KBF_V2_CHECK_BITS,
  TEE_ATTESTATION_AUDITS_ABI,
  VERIFICATION_POINTS_POLICY_V2_ABI,
  VERIFICATION_REGISTRY_ABI,
  VERIFICATION_REWARDS_ABI,
} from '../src/payments/evm/verification/index.js';

/**
 * Every fragment of every V2 client ABI must exist in the contract's own ABI (exported from the Foundry
 * build by scripts/export-verification-abis.mjs) with the same selector or topic and the same full
 * signature: parameter names, return tuples in field order and `indexed` flags included. A look-alike
 * (a swapped event field, a tuple in another order) decodes without error and returns wrong numbers,
 * so selectors alone are not enough.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'verification-abis');

const CLIENTS: Array<[string, readonly string[], string]> = [
  ['AntseedAuditorRegistry', AUDITOR_REGISTRY_ABI, 'auditor-registry-client.ts'],
  ['AntseedAuditorRoster', AUDITOR_ROSTER_ABI, 'auditor-registry-client.ts'],
  ['AntseedVerificationRegistry', VERIFICATION_REGISTRY_ABI, 'verification-registry-client.ts'],
  ['AntseedVerificationPointsPolicyV2', VERIFICATION_POINTS_POLICY_V2_ABI, 'verification-registry-client.ts'],
  ['AntseedVerificationRewards', VERIFICATION_REWARDS_ABI, 'verification-rewards-client.ts'],
  ['AntseedEpochBoundaries', EPOCH_BOUNDARIES_ABI, 'epoch-boundaries-client.ts'],
  ['AntseedKbfAuditsV2', KBF_AUDITS_V2_ABI, 'kbf-audits-v2-client.ts'],
  ['AntseedBillingAudits', BILLING_AUDITS_ABI, 'billing-audits-client.ts'],
  ['AntseedCaptiveBaseAudits', CAPTIVE_BASE_AUDITS_ABI, 'captive-base-audits-client.ts'],
  ['AntseedTeeAttestationAudits', TEE_ATTESTATION_AUDITS_ABI, 'tee-attestation-audits-client.ts'],
];

function contractInterface(contract: string): Interface {
  const fixture = JSON.parse(readFileSync(join(FIXTURES, `${contract}.json`), 'utf8')) as { contract: string; abi: unknown[] };
  expect(fixture.contract).toBe(contract);
  return new Interface(fixture.abi as never);
}

function identity(fragment: Fragment): string {
  if (fragment instanceof FunctionFragment) return `function ${fragment.selector}`;
  if (fragment instanceof EventFragment) return `event ${fragment.topicHash}`;
  if (fragment instanceof ErrorFragment) return `error ${fragment.selector}`;
  return `${fragment.type}`;
}

describe('V2 verification client ABIs match the contracts', () => {
  for (const [contract, abi] of CLIENTS) {
    it(`${contract}: every fragment has the contract's selector, topic and full signature`, () => {
      const actual = contractInterface(contract);
      const byIdentity = new Map(actual.fragments.map((fragment) => [identity(fragment), fragment]));
      const client = new Interface(abi as unknown as string[]);
      expect(client.fragments.length).toBe(abi.length);
      for (const fragment of client.fragments) {
        const match = byIdentity.get(identity(fragment));
        expect(match, `${contract}: ${fragment.format('full')} is not in the contract ABI`).toBeDefined();
        expect(fragment.format('full'), `${contract}: signature differs`).toBe(match!.format('full'));
      }
    });
  }

  it('every contract method a client calls by name is in that client\'s ABI', () => {
    // A method missing from the ABI strings fails only when it is called, on chain, at the worst time.
    const sources = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'payments', 'evm', 'verification');
    const files = new Map<string, Set<string>>();
    for (const [, abi, file] of CLIENTS) {
      const names = files.get(file) ?? new Set<string>();
      for (const fragment of new Interface(abi as unknown as string[]).fragments) {
        if (fragment instanceof FunctionFragment) names.add(fragment.name);
      }
      files.set(file, names);
    }
    for (const [file, names] of files) {
      const source = readFileSync(join(sources, file), 'utf8');
      const called = [
        ...source.matchAll(/this\.(?:readOne|read)(?:<[^>]*>)?\(\s*'(\w+)'/g),
        ...source.matchAll(/this\.(?:write|simulate)\(\s*\w+,\s*'(\w+)'/g),
      ].map((match) => match[1]!);
      expect(called.length, file).toBeGreaterThan(0);
      for (const name of called) expect(names.has(name), `${file} calls ${name}, which its ABI does not have`).toBe(true);
    }
  });

  it('the paid modules submit with the exact write signatures', () => {
    expect(new Interface(KBF_AUDITS_V2_ABI as unknown as string[]).getFunction('submitModelAudit')!.format('sighash'))
      .toBe('submitModelAudit(uint256,bytes32,bytes32,string,(uint256,bytes32,uint8,uint16)[])');
    expect(new Interface(BILLING_AUDITS_ABI as unknown as string[]).getFunction('submitBillingAudit')!.format('sighash'))
      .toBe('submitBillingAudit(uint256,bytes32,bytes32,string,(uint256,bytes32,uint8,uint16)[])');
    expect(new Interface(TEE_ATTESTATION_AUDITS_ABI as unknown as string[]).getFunction('submitTeeAttestation')!.format('sighash'))
      .toBe('submitTeeAttestation(uint256,uint256,uint256,address,uint8,bytes32,bytes32)');
  });

  it('BillingServiceStatusChanged carries verdict before previous, unlike the KBF event', () => {
    const billing = new Interface(contractInterface('AntseedBillingAudits').fragments);
    const event = billing.getEvent('BillingServiceStatusChanged')!;
    expect(event.inputs.map((input) => input.name)).toEqual(['agentId', 'serviceHash', 'modelHash', 'verdict', 'previous', 'penaltyBps', 'faultFlags', 'validUntilEpoch']);
    const kbf = contractInterface('AntseedKbfAuditsV2').getEvent('ModelServiceStatusChanged')!;
    expect(kbf.inputs.map((input) => input.name)).toEqual(['agentId', 'serviceHash', 'modelHash', 'previous', 'current', 'diffChecks', 'epoch', 'validUntilEpoch']);
  });

  it('role and check-bit constants are the contract values', () => {
    // Both are compile-time constants (BillingCodes is internal), so they are read from the source.
    const contracts = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'contracts');
    for (const file of ['AntseedAuditorRegistry.sol', 'AntseedAuditorRoster.sol']) {
      const source = readFileSync(join(contracts, 'verification', file), 'utf8');
      for (const [name, value] of Object.entries(AUDITOR_ROLE)) {
        const match = new RegExp(`ROLE_${name} = 1 << (\\d+);`).exec(source);
        expect(match, `${file} ROLE_${name}`).not.toBeNull();
        expect(1 << Number(match![1])).toBe(value);
      }
    }
    const billing = readFileSync(join(contracts, 'verification', 'modules', 'AntseedBillingAudits.sol'), 'utf8');
    for (const [name, value] of Object.entries(BILLING_CHECK)) {
      const match = new RegExp(`CHECK_${name} = (\\d+);`).exec(billing);
      expect(match, `CHECK_${name}`).not.toBeNull();
      expect(Number(match![1])).toBe(value);
    }
    const kbf = readFileSync(join(contracts, 'verification', 'modules', 'AntseedKbfAuditsV2.sol'), 'utf8');
    const kbfBits = [...kbf.matchAll(/uint8 internal constant CHECK_([A-Z_]+) = (\d+);/g)].map((m) => [m[1], Number(m[2])]);
    expect(Object.fromEntries(kbfBits)).toEqual(KBF_V2_CHECK);
    expect(KBF_V2_CHECK_BITS).toEqual(Object.values(KBF_V2_CHECK));
    const defaults = /enabledChecks =\s*([^;]+);/.exec(kbf);
    expect(defaults?.[1].replace(/\s+/g, ' ')).toBe('ModelCheckCodes.DIFF_QUESTIONS | ModelCheckCodes.DIFF_TOKENIZER | ModelCheckCodes.DIFF_RANDOMNESS');
  });
});
