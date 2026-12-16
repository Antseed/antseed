import { describe, expect, it, vi } from 'vitest';
import { Interface, type AbstractSigner, type TransactionReceipt, type TransactionRequest, type TransactionResponse } from 'ethers';
import {
  REWARDS_AUDIT_MODE,
  VerificationContractClient,
  VerificationV2Suite,
  VerificationV2WiringError,
  type AuditRewardsConfig,
  type VerificationV2Addresses,
} from '../src/payments/evm/verification/index.js';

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
const LISTED_PRO_RATA: AuditRewardsConfig = {
  listed: true,
  allowed: true,
  mode: REWARDS_AUDIT_MODE.PRO_RATA,
  maxCreditsPerAuditorPerEpoch: 100,
  rewardsStartEpoch: 0n,
};

/** A suite whose clients answer from `overrides`, wired as one deployment by default; no RPC is reached. */
function stubbedSuite(overrides: {
  billingIdentity?: string;
  teeIdentity?: string;
  billingPools?: string;
  captivePools?: string;
  kbfAuditConfig?: Partial<AuditRewardsConfig>;
  billingAuditConfig?: Partial<AuditRewardsConfig>;
} = {}) {
  const suite = new VerificationV2Suite({ addresses: ADDRESSES, rpcUrl: 'http://127.0.0.1:1', evmChainId: 31337 });
  const value = (result: unknown) => async () => result;
  const module = (extra: Record<string, unknown>) => ({
    emissionsGate: value(GATE), auditorRegistry: value(ADDRESSES.auditorRegistry), verificationRegistry: value(ADDRESSES.verificationRegistry), ...extra,
  });
  Object.assign(suite.registry, { emissionsGate: value(GATE), slotOf: value(1) });
  Object.assign(suite.auditorRegistry, { emissionsGate: value(GATE) });
  Object.assign(suite.rewards, {
    emissionsGate: value(GATE),
    auditConfig: async (audit: string): Promise<AuditRewardsConfig> => {
      if (audit.toLowerCase() === ADDRESSES.kbfAuditsV2.toLowerCase()) {
        return { ...LISTED_PRO_RATA, ...overrides.kbfAuditConfig };
      }
      if (audit.toLowerCase() === ADDRESSES.billingAudits.toLowerCase()) {
        return { ...LISTED_PRO_RATA, ...overrides.billingAuditConfig };
      }
      return { ...LISTED_PRO_RATA, listed: false, allowed: false };
    },
  });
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

  it('keeps working when an audit stops earning rewards (listed: true, allowed: false)', async () => {
    await expect(stubbedSuite({
      billingAuditConfig: { listed: true, allowed: false, mode: REWARDS_AUDIT_MODE.PRO_RATA },
    }).assertWiring()).resolves.toBeUndefined();
  });

  it('refuses unlisted audits or audits registered in the wrong rewards mode', async () => {
    const error = await stubbedSuite({
      kbfAuditConfig: { listed: false, allowed: false },
      billingAuditConfig: { listed: true, allowed: true, mode: REWARDS_AUDIT_MODE.BOUNTY },
    }).assertWiring().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(VerificationV2WiringError);
    const mismatches = (error as VerificationV2WiringError).mismatches.join('\n');
    expect(mismatches).toMatch(/kbfAuditsV2 is not listed/);
    expect(mismatches).toMatch(/billingAudits has rewards mode 1, expected PRO_RATA \(0\)/);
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

describe('VerificationContractClient.write', () => {
  const ABI = [
    'function ping(uint256 value) external',
    'event Pinged(uint256 value)',
  ] as const;

  class PingClient extends VerificationContractClient {
    constructor(contractAddress: string) {
      super({ rpcUrl: 'http://127.0.0.1:1', contractAddress, evmChainId: 31337 }, ABI);
    }
    ping(signer: AbstractSigner, value: bigint) {
      return this.write(signer, 'ping', value);
    }
  }

  it('decodes logs from the mined receipt without fetching the receipt a second time', async () => {
    const contractAddress = address('d1');
    const client = new PingClient(contractAddress);
    const iface = new Interface(ABI);
    const encoded = iface.encodeEventLog(iface.getEvent('Pinged')!, [42n]);
    const receipt = {
      hash: '0x' + '11'.repeat(32),
      status: 1,
      blockNumber: 123,
      logs: [
        { address: address('ff'), topics: encoded.topics, data: encoded.data },
        { address: contractAddress, topics: encoded.topics, data: encoded.data },
      ],
    } as unknown as TransactionReceipt;
    const getReceipt = vi.spyOn(client.provider, 'getTransactionReceipt').mockResolvedValueOnce(receipt);
    vi.spyOn(client.provider, 'getTransactionCount').mockResolvedValue(0);
    vi.spyOn(client.provider, 'getBlock').mockResolvedValue(null);
    const signer = {
      provider: client.provider,
      getAddress: async () => address('ee'),
      connect() { return signer; },
      estimateGas: async (_tx: TransactionRequest) => 50_000n,
      sendTransaction: async (tx: TransactionRequest): Promise<TransactionResponse> => ({
        hash: receipt.hash,
        from: address('ee'),
        nonce: tx.nonce,
      }) as unknown as TransactionResponse,
    } as unknown as AbstractSigner;

    const result = await client.ping(signer, 42n);
    expect(result.hash).toBe(receipt.hash);
    expect(result.blockNumber).toBe(123);
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0]!.name).toBe('Pinged');
    expect(result.logs[0]!.args[0]).toBe(42n);
    expect(getReceipt).toHaveBeenCalledTimes(1);
  });
});
