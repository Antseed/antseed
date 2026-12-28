import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ErrorFragment, EventFragment, FunctionFragment, Interface, type Fragment } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  AUDITOR_REGISTRY_ABI,
  AUDITOR_ROLE,
  BILLING_AUDITS_ABI,
  BILLING_CHECK,
  BILLING_CHECK_BITS,
  BILLING_MAX_RESULTS,
  BILLING_VERDICT,
  EPOCH_BOUNDARIES_ABI,
  KBF_AUDITS_V2_ABI,
  KBF_V2_CHECK,
  KBF_V2_CHECK_COUNT,
  MAX_AUDITOR_PROFILE_NAME_BYTES,
  MAX_AUDITOR_PROFILE_URI_BYTES,
  MAX_RESULTS_PER_MODEL_AUDIT,
  TEE_ATTESTATION_AUDITS_ABI,
  TEE_LEVEL,
  VERIFICATION_REGISTRY_ABI,
  VERIFICATION_REWARDS_ABI,
  VERIFIER_VERDICT,
} from '../src/payments/evm/verification/index.js';

/**
 * Every fragment of every V2 client ABI must exist in the contract's own ABI (exported from the Foundry
 * build by scripts/export-verification-abis.mjs) with the same selector or topic and the same full
 * signature: parameter names, return tuples in field order and `indexed` flags included. A look-alike
 * (a swapped event field, a tuple in another order) decodes without error and returns wrong numbers,
 * so selectors alone are not enough.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT_SOURCES = join(HERE, '..', 'src', 'payments', 'evm', 'verification');
const CONTRACT_SOURCES = join(HERE, '..', '..', 'contracts', 'verification');

const CLIENTS: Array<[contract: string, abi: readonly string[], file: string]> = [
  ['AntseedAuditorRegistry', AUDITOR_REGISTRY_ABI, 'auditor-registry-client.ts'],
  ['AntseedVerificationRegistry', VERIFICATION_REGISTRY_ABI, 'verification-registry-client.ts'],
  ['AntseedVerificationRewards', VERIFICATION_REWARDS_ABI, 'verification-rewards-client.ts'],
  ['AntseedKbfAuditsV2', KBF_AUDITS_V2_ABI, 'kbf-audits-v2-client.ts'],
  ['AntseedEpochBoundaries', EPOCH_BOUNDARIES_ABI, 'epoch-boundaries-client.ts'],
  ['AntseedBillingAudits', BILLING_AUDITS_ABI, 'billing-audits-client.ts'],
  ['AntseedTeeAttestationAudits', TEE_ATTESTATION_AUDITS_ABI, 'tee-attestation-audits-client.ts'],
];

function contractInterface(contract: string): Interface {
  const fixture = JSON.parse(readFileSync(join(HERE, 'fixtures', 'verification-abis', `${contract}.json`), 'utf8')) as { contract: string; abi: unknown[] };
  expect(fixture.contract).toBe(contract);
  return new Interface(fixture.abi as never);
}

function identity(fragment: Fragment): string {
  if (fragment instanceof FunctionFragment) return `function ${fragment.selector}`;
  if (fragment instanceof EventFragment) return `event ${fragment.topicHash}`;
  if (fragment instanceof ErrorFragment) return `error ${fragment.selector}`;
  return fragment.type;
}

describe.each(CLIENTS)('%s client ABI', (contract, abi, file) => {
  it("has the contract's selector, topic and full signature in every fragment", () => {
    const byIdentity = new Map(contractInterface(contract).fragments.map((fragment) => [identity(fragment), fragment]));
    const client = new Interface(abi);
    expect(client.fragments.length).toBe(abi.length);
    for (const fragment of client.fragments) {
      const match = byIdentity.get(identity(fragment));
      expect(match, `${fragment.format('full')} is not in the contract ABI`).toBeDefined();
      expect(fragment.format('full')).toBe(match!.format('full'));
    }
  });

  it('has every contract method and event the client uses by name', () => {
    // A name missing from the ABI strings fails only when it is called, on chain, at the worst time.
    const actual = contractInterface(contract);
    const client = new Interface(abi);
    const source = readFileSync(join(CLIENT_SOURCES, file), 'utf8');
    const methods = [
      ...source.matchAll(/this\.(?:readOne|read)(?:<[^>]*>)?\(\s*'(\w+)'/g),
      ...source.matchAll(/this\.(?:write|simulate)\(\s*\w+,\s*'(\w+)'/g),
    ].map((match) => match[1]!);
    // Every call site names its method literally, so none escapes the patterns above.
    expect(methods.length).toBe([...source.matchAll(/this\.(?:readOne|read|write|simulate)\b/g)].length);
    expect(methods.length).toBeGreaterThan(0);
    for (const name of methods) {
      expect(client.hasFunction(name), `${file} calls ${name}, which its ABI does not have`).toBe(true);
      expect(actual.hasFunction(name), `${file} calls ${name}, which ${contract} does not have`).toBe(true);
    }
    for (const [, name] of source.matchAll(/this\.queryEvents\(\s*'(\w+)'/g)) {
      expect(client.hasEvent(name!), `${file} queries ${name}, which its ABI does not have`).toBe(true);
    }
  });
});

describe('V2 verification constants', () => {
  const source = (file: string) => readFileSync(join(CONTRACT_SOURCES, file), 'utf8');

  it('are the contract values', () => {
    const auditorRegistry = source('AntseedAuditorRegistry.sol');
    const roles = [...auditorRegistry.matchAll(/ROLE_(\w+) = 1 << (\d+);/g)].map((match) => [match[1], 1 << Number(match[2])]);
    expect(Object.fromEntries(roles)).toEqual(AUDITOR_ROLE);
    expect(auditorRegistry).toContain(`MAX_PROFILE_NAME_BYTES = ${MAX_AUDITOR_PROFILE_NAME_BYTES};`);
    expect(auditorRegistry).toContain(`MAX_PROFILE_URI_BYTES = ${MAX_AUDITOR_PROFILE_URI_BYTES};`);

    const kbf = source(join('modules', 'AntseedKbfAuditsV2.sol'));
    const checks = [...kbf.matchAll(/uint8 internal constant CHECK_([A-Z_]+) = (\d+);/g)].map((match) => [match[1], Number(match[2])]);
    expect(Object.fromEntries(checks)).toEqual(KBF_V2_CHECK);
    expect(kbf).toContain(`CHECK_COUNT = ${KBF_V2_CHECK_COUNT};`);
    expect(kbf).toContain(`MAX_RESULTS_PER_AUDIT = ${MAX_RESULTS_PER_MODEL_AUDIT};`);
    const verdicts = /enum ModelVerdict \{([^}]*)\}/.exec(kbf)![1]!.split(',').map((name) => name.trim());
    expect(verdicts).toEqual(Object.keys(VERIFIER_VERDICT));
    expect(Object.values(VERIFIER_VERDICT)).toEqual([0, 1, 2, 3]);

    const levels = /enum TeeLevel \{([^}]*)\}/.exec(source(join('modules', 'AntseedTeeAttestationAudits.sol')))![1]!
      .split(',').map((name) => name.trim());
    expect(levels).toEqual(Object.keys(TEE_LEVEL));
    expect(Object.values(TEE_LEVEL)).toEqual([0, 1, 2]);
  });

  it('are the billing contract values', () => {
    const billing = source(join('modules', 'AntseedBillingAudits.sol'));
    const checks = [...billing.matchAll(/uint8 internal constant CHECK_([A-Z_]+) = (\d+);/g)].map((match) => [match[1], Number(match[2])]);
    expect(Object.fromEntries(checks)).toEqual(BILLING_CHECK);
    expect(Object.values(BILLING_CHECK)).toEqual(BILLING_CHECK_BITS);
    expect(billing).toContain(`MAX_RESULTS_PER_AUDIT = ${BILLING_MAX_RESULTS};`);
    const verdicts = /enum BillingVerdict \{([^}]*)\}/.exec(billing)![1]!.split(',').map((name) => name.trim());
    expect(verdicts).toEqual(Object.keys(BILLING_VERDICT));
    expect(Object.values(BILLING_VERDICT)).toEqual([0, 1, 2, 3]);
  });
});
