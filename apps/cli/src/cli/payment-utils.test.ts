import test from 'node:test';
import assert from 'node:assert/strict';
import { getAddress } from 'ethers';
import { VERIFICATION_V2_ADDRESS_KEYS, type NodePaymentsConfig } from '@antseed/node';
import type { AntseedConfig } from '../config/types.js';
import { buildPaymentsConfig } from './commands/network/chain-config-helper.js';
import { createVerificationSuite, parseUsdcToBaseUnits, requireCryptoConfig, requireTeeVerificationSuite, requireVerificationSuite } from './payment-utils.js';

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

const v2Addresses = Object.fromEntries(
  VERIFICATION_V2_ADDRESS_KEYS.map((key, index) => [`${key}Address`, `0x${String(index + 1).padStart(40, '0')}`]),
);
const configWith = (crypto: Record<string, unknown>) => (
  { payments: { crypto: { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1', ...crypto } } } as unknown as AntseedConfig
);

test('a command that needs the verification contracts says which addresses to set; a partial set is refused', () => {
  assert.equal(createVerificationSuite(configWith({})), null);
  assert.throws(() => requireVerificationSuite(configWith({})), /not configured for chain `base-local`.*auditorRegistryAddress.*kbfAuditsV2Address/);
  const { auditorRegistryAddress, ...partial } = v2Addresses;
  assert.throws(() => requireVerificationSuite(configWith(partial)), /partly configured; missing auditorRegistryAddress/);
  assert.equal(requireVerificationSuite(configWith(v2Addresses)).addresses.auditorRegistry, auditorRegistryAddress);
});

test('the epoch boundary and billing modules are optional, and join the suite when configured', () => {
  const core = requireVerificationSuite(configWith(v2Addresses));
  assert.equal(core.boundaries, null);
  assert.equal(core.billing, null);

  // The suite reports checksummed addresses.
  const epochBoundariesAddress = getAddress(`0x${'a'.repeat(40)}`);
  const billingAuditsAddress = getAddress(`0x${'b'.repeat(40)}`);
  const config = configWith({ ...v2Addresses, epochBoundariesAddress, billingAuditsAddress });
  assert.equal(requireCryptoConfig(config).epochBoundariesAddress, epochBoundariesAddress);
  assert.equal(requireCryptoConfig(config).billingAuditsAddress, billingAuditsAddress);
  const suite = requireVerificationSuite(config);
  assert.equal(suite.addresses.epochBoundaries, epochBoundariesAddress);
  assert.equal(suite.addresses.billingAudits, billingAuditsAddress);
  assert.ok(suite.boundaries && suite.billing);
  assert.equal(
    buildPaymentsConfig({ ...config.payments!.crypto!, chainId: 'base-local' })?.verificationV2?.billingAudits,
    billingAuditsAddress,
  );

  assert.throws(() => requireVerificationSuite(configWith({ billingAuditsAddress })), /partly configured/);
});

test('the TEE module is optional: only a command that needs it refuses to run without its address', () => {
  const teeAttestationAuditsAddress = `0x${'9'.repeat(40)}`;
  assert.equal(requireVerificationSuite(configWith(v2Addresses)).tee, null);
  assert.throws(
    () => requireTeeVerificationSuite(configWith(v2Addresses)),
    /TEE attestation audits are not configured for chain `base-local`.*payments\.crypto\.teeAttestationAuditsAddress/,
  );
  const configured = configWith({ ...v2Addresses, teeAttestationAuditsAddress });
  assert.equal(requireCryptoConfig(configured).teeAttestationAuditsAddress, teeAttestationAuditsAddress);
  assert.equal(requireTeeVerificationSuite(configured).tee.contractAddress.toLowerCase(), teeAttestationAuditsAddress);
  assert.throws(() => createVerificationSuite(configWith({ teeAttestationAuditsAddress })), /partly configured; missing auditorRegistryAddress/);
  const buyer = (crypto: Record<string, string>) => buildPaymentsConfig({ chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1', ...v2Addresses, ...crypto })?.verificationV2;
  assert.deepEqual(
    buyer({ teeAttestationAuditsAddress }), { ...buyer({}), teeAttestationAudits: getAddress(teeAttestationAuditsAddress) },
    'a buyer gets the module address like that of any other optional module, and the core ones stay the same',
  );
});

test('a short-lived buyer node reads the configured verification contracts; a partial set only turns them off', () => {
  const build = (crypto: Record<string, unknown>): NodePaymentsConfig | undefined => (
    buildPaymentsConfig({ chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1', ...crypto })
  );
  assert.equal(build(v2Addresses)?.verificationV2?.kbfAuditsV2, v2Addresses['kbfAuditsV2Address']);
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (line: string) => { warnings.push(line); };
  try {
    const partial = build({ kbfAuditsV2Address: v2Addresses['kbfAuditsV2Address'] });
    assert.ok(partial, 'the rest of the on-chain stats still work');
    assert.equal(partial.verificationV2, undefined);
  } finally {
    console.warn = warn;
  }
  assert.match(warnings.join('\n'), /V2 verification signals are off: .*partly configured/);
  const customPolicyRegistry = `0x${'ab'.repeat(20)}`;
  assert.equal(build({ ...v2Addresses, pointsPolicyRegistryAddress: customPolicyRegistry })?.pointsPolicyRegistryAddress, customPolicyRegistry);
  assert.ok(buildPaymentsConfig({ chainId: 'base-mainnet', rpcUrl: 'http://127.0.0.1:1' })?.pointsPolicyRegistryAddress);
});
