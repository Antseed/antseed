import { describe, expect, it } from 'vitest';
import { CHAIN_CONFIGS, getChainConfig, resolveChainConfig, verificationV2Addresses } from '../src/payments/chain-config.js';
import { DEPLOYED_CONTRACT_ADDRESSES } from '../src/payments/generated-contract-addresses.js';

describe('recognized-usage deployment configuration', () => {
  it.each(['base-mainnet', 'base-sepolia', 'base-local'] as const)('has a complete payment stack for %s', (chainId) => {
    const config = getChainConfig(chainId);

    expect(config.evmChainId).toBeGreaterThan(0);
    expect(config.rpcUrl).toMatch(/^https?:\/\//);
    for (const address of [config.usdcContractAddress, config.depositsContractAddress, config.channelsContractAddress]) {
      expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
  });

  it('exposes the generated inventory separately from active endpoints', () => {
    const config = getChainConfig('base-mainnet');
    const generated = DEPLOYED_CONTRACT_ADDRESSES['base-mainnet'];
    expect(config.recognizedUsage).toEqual(generated.recognizedUsage);
    expect(config.recognizedUsage?.contracts.emissionsGate).toBeDefined();
    expect(config.registryContractAddress).toBe(generated.registryContractAddress);
    expect(config.emissionsContractAddress).toBe(generated.emissionsContractAddress);
    expect(config.stakingContractAddress).toBe(generated.stakingContractAddress);
    expect(config.recognizedUsage?.status).toBe('active');
    expect(config.emissionsContractAddress).toBe(config.recognizedUsage?.contracts.usageAccounting);
    expect(config.stakingContractAddress).toBe(config.recognizedUsage?.contracts.sellerRegistry);
    expect(config.legacyEmissionsContractAddress).toBe('0xF13bE52c4A3afC6AE29536f073588d01A0564088');
    expect(config.legacyStakingContractAddress).toBe('0x3652E6B22919bd322A25723B94BB207602E5c8e6');
    expect(config.legacyEmissionsV1ContractAddress).toBe('0x36877fBa8Fa333aa46a1c57b66D132E4995C86b5');
  });

  it('preserves inventory when overriding an RPC endpoint', () => {
    const config = resolveChainConfig({ chainId: 'base-mainnet', rpcUrl: 'http://localhost:8545' });
    expect(config.recognizedUsage).toEqual(getChainConfig('base-mainnet').recognizedUsage);
    expect(config.rpcUrl).toBe('http://localhost:8545');
    expect(config.fallbackRpcUrls).toEqual([]);
  });

  it('allows payment contract overrides without changing the selected chain', () => {
    const config = resolveChainConfig({
      chainId: 'base-sepolia',
      depositsContractAddress: '0x1111111111111111111111111111111111111111',
      channelsContractAddress: '0x2222222222222222222222222222222222222222',
    });

    expect(config.chainId).toBe('base-sepolia');
    expect(config.evmChainId).toBe(84532);
    expect(config.depositsContractAddress).toBe('0x1111111111111111111111111111111111111111');
    expect(config.channelsContractAddress).toBe('0x2222222222222222222222222222222222222222');
    expect(config.usdcContractAddress).toBe(getChainConfig('base-sepolia').usdcContractAddress);
  });

  it('treats the nine V2 verification addresses as one deployment', () => {
    const addresses = {
      auditorRegistryAddress: '0x0000000000000000000000000000000000000a01',
      verificationRegistryAddress: '0x0000000000000000000000000000000000000a02',
      verificationRewardsAddress: '0x0000000000000000000000000000000000000a03',
      epochBoundariesAddress: '0x0000000000000000000000000000000000000a04',
      kbfAuditsV2Address: '0x0000000000000000000000000000000000000a05',
      billingAuditsAddress: '0x0000000000000000000000000000000000000a06',
      captiveBaseAuditsAddress: '0x0000000000000000000000000000000000000a07',
      teeAttestationAuditsAddress: '0x0000000000000000000000000000000000000a08',
      verificationPointsPolicyV2Address: '0x0000000000000000000000000000000000000a09',
    };
    expect(verificationV2Addresses(getChainConfig('base-local'))).toBeNull();
    const config = resolveChainConfig({ chainId: 'base-local', ...addresses, verificationV2DeployBlock: 7 });
    expect(verificationV2Addresses(config)).toEqual({
      auditorRegistry: addresses.auditorRegistryAddress,
      verificationRegistry: addresses.verificationRegistryAddress,
      verificationRewards: addresses.verificationRewardsAddress,
      epochBoundaries: addresses.epochBoundariesAddress,
      kbfAuditsV2: addresses.kbfAuditsV2Address,
      billingAudits: addresses.billingAuditsAddress,
      captiveBaseAudits: addresses.captiveBaseAuditsAddress,
      teeAttestationAudits: addresses.teeAttestationAuditsAddress,
      verificationPointsPolicyV2: addresses.verificationPointsPolicyV2Address,
    });
    expect(config.verificationV2DeployBlock).toBe(7);
    expect(() => verificationV2Addresses({ auditorRegistryAddress: addresses.auditorRegistryAddress }))
      .toThrow(/partly configured; missing verificationRegistryAddress/);
  });

  it('an override of one V2 address does not inherit the other eight', () => {
    const config = resolveChainConfig({ chainId: 'base-local', kbfAuditsV2Address: '0x0000000000000000000000000000000000000a05' });
    expect(config.auditorRegistryAddress).toBeUndefined();
    expect(() => verificationV2Addresses(config)).toThrow(/partly configured/);
  });

  it('exposes no retired V1 verification field on any chain', () => {
    const retired = ['verificationContractAddress', 'verificationResultsAddress', 'verificationPointsPolicyAddress', 'verificationDeployBlock'];
    for (const config of [...Object.values(CHAIN_CONFIGS), resolveChainConfig({ chainId: 'base-mainnet' })]) {
      expect(Object.keys(config).filter((key) => retired.includes(key)), config.chainId).toEqual([]);
    }
  });

  it('does not expose mainnet deployment metadata for local chains', () => {
    expect(getChainConfig('base-local').recognizedUsage).toBeUndefined();
  });
});
