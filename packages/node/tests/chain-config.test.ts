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

  const V2_FIELDS = {
    auditorRegistryAddress: '0x0000000000000000000000000000000000000a01',
    verificationRegistryAddress: '0x0000000000000000000000000000000000000a02',
    verificationRewardsAddress: '0x0000000000000000000000000000000000000a03',
    kbfAuditsV2Address: '0x0000000000000000000000000000000000000a04',
  };

  it('treats the four V2 verification addresses as one deployment', () => {
    expect(verificationV2Addresses(getChainConfig('base-local'))).toBeNull();
    const config = resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS, verificationV2DeployBlock: 7 });
    expect(config).toMatchObject({ ...V2_FIELDS, verificationV2DeployBlock: 7 });
    expect(verificationV2Addresses(config)).toEqual({
      auditorRegistry: V2_FIELDS.auditorRegistryAddress,
      verificationRegistry: V2_FIELDS.verificationRegistryAddress,
      verificationRewards: V2_FIELDS.verificationRewardsAddress,
      kbfAuditsV2: V2_FIELDS.kbfAuditsV2Address,
    });
  });

  const TEE = '0x0000000000000000000000000000000000000a05';

  it('adds the optional TEE module to the V2 addresses only when it is set', () => {
    const config = resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS, teeAttestationAuditsAddress: TEE });
    expect(verificationV2Addresses(config)).toEqual({
      auditorRegistry: V2_FIELDS.auditorRegistryAddress,
      verificationRegistry: V2_FIELDS.verificationRegistryAddress,
      verificationRewards: V2_FIELDS.verificationRewardsAddress,
      kbfAuditsV2: V2_FIELDS.kbfAuditsV2Address,
      teeAttestationAudits: TEE,
    });
    expect(verificationV2Addresses(resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS }))).not.toHaveProperty('teeAttestationAudits');
  });

  it('refuses the TEE module without the core it plugs into', () => {
    const config = resolveChainConfig({ chainId: 'base-local', teeAttestationAuditsAddress: TEE });
    expect(() => verificationV2Addresses(config)).toThrow(/partly configured; missing auditorRegistryAddress/);
  });

  it('a TEE override joins the default core; a core override drops the default TEE module', () => {
    const local = CHAIN_CONFIGS['base-local'];
    const other = '0x0000000000000000000000000000000000000b05';
    CHAIN_CONFIGS['base-local'] = { ...local, ...V2_FIELDS, teeAttestationAuditsAddress: TEE, verificationV2DeployBlock: 7 };
    try {
      expect(resolveChainConfig({ chainId: 'base-local' }).teeAttestationAuditsAddress).toBe(TEE);
      expect(resolveChainConfig({ chainId: 'base-local', teeAttestationAuditsAddress: other }))
        .toMatchObject({ ...V2_FIELDS, teeAttestationAuditsAddress: other, verificationV2DeployBlock: 7 });
      expect(resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS }).teeAttestationAuditsAddress).toBeUndefined();
    } finally {
      CHAIN_CONFIGS['base-local'] = local;
    }
  });

  it('refuses a partial V2 set and names what is missing', () => {
    const config = resolveChainConfig({ chainId: 'base-local', kbfAuditsV2Address: V2_FIELDS.kbfAuditsV2Address });
    expect(() => verificationV2Addresses(config))
      .toThrow('missing auditorRegistryAddress, verificationRegistryAddress, verificationRewardsAddress');
  });

  it('an override of one V2 address inherits neither the other three nor the deploy block', () => {
    const local = CHAIN_CONFIGS['base-local'];
    CHAIN_CONFIGS['base-local'] = { ...local, ...V2_FIELDS, verificationV2DeployBlock: 7 };
    try {
      expect(resolveChainConfig({ chainId: 'base-local' })).toMatchObject({ ...V2_FIELDS, verificationV2DeployBlock: 7 });
      const other = '0x0000000000000000000000000000000000000b04';
      const config = resolveChainConfig({ chainId: 'base-local', kbfAuditsV2Address: other });
      expect(config.kbfAuditsV2Address).toBe(other);
      expect(config.auditorRegistryAddress).toBeUndefined();
      expect(config.verificationV2DeployBlock).toBeUndefined();
      const blockOnly = resolveChainConfig({ chainId: 'base-local', verificationV2DeployBlock: 99 });
      expect(blockOnly).toMatchObject({ ...V2_FIELDS, verificationV2DeployBlock: 99 });
    } finally {
      CHAIN_CONFIGS['base-local'] = local;
    }
  });

  const MODULE_FIELDS = {
    epochBoundariesAddress: '0x0000000000000000000000000000000000000a05',
    billingAuditsAddress: '0x0000000000000000000000000000000000000a06',
  };

  it('adds the optional V2 modules that are set to the four core addresses', () => {
    const core = Object.keys(verificationV2Addresses(resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS }))!);
    expect(core).toEqual(['auditorRegistry', 'verificationRegistry', 'verificationRewards', 'kbfAuditsV2']);
    const both = verificationV2Addresses(resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS, ...MODULE_FIELDS }))!;
    expect(both.epochBoundaries).toBe(MODULE_FIELDS.epochBoundariesAddress);
    expect(both.billingAudits).toBe(MODULE_FIELDS.billingAuditsAddress);
    const boundariesOnly = verificationV2Addresses(resolveChainConfig({
      chainId: 'base-local', ...V2_FIELDS, epochBoundariesAddress: MODULE_FIELDS.epochBoundariesAddress,
    }))!;
    expect(Object.keys(boundariesOnly)).toEqual([...core, 'epochBoundaries']);
  });

  it('refuses a V2 module without the core', () => {
    const config = resolveChainConfig({ chainId: 'base-local', billingAuditsAddress: MODULE_FIELDS.billingAuditsAddress });
    expect(() => verificationV2Addresses(config)).toThrow(/partly configured; missing auditorRegistryAddress/);
  });

  it('a module alone overrides the default deployment, and another core drops its modules', () => {
    const local = CHAIN_CONFIGS['base-local'];
    CHAIN_CONFIGS['base-local'] = { ...local, ...V2_FIELDS, ...MODULE_FIELDS, verificationV2DeployBlock: 7 };
    try {
      const other = '0x0000000000000000000000000000000000000b06';
      expect(resolveChainConfig({ chainId: 'base-local', billingAuditsAddress: other })).toMatchObject({
        ...V2_FIELDS, ...MODULE_FIELDS, billingAuditsAddress: other, verificationV2DeployBlock: 7,
      });
      const moved = resolveChainConfig({ chainId: 'base-local', ...V2_FIELDS, epochBoundariesAddress: other });
      expect(moved.epochBoundariesAddress).toBe(other);
      expect(moved.billingAuditsAddress).toBeUndefined();
    } finally {
      CHAIN_CONFIGS['base-local'] = local;
    }
  });

  it('keeps the live V1 contracts beside V2 addresses set for the same stack, and drops them for a separate deployment', () => {
    const v1 = {
      verificationContractAddress: DEPLOYED_CONTRACT_ADDRESSES['base-mainnet'].verificationContractAddress,
      verificationResultsAddress: DEPLOYED_CONTRACT_ADDRESSES['base-mainnet'].verificationResultsAddress,
      verificationPointsPolicyAddress: DEPLOYED_CONTRACT_ADDRESSES['base-mainnet'].verificationPointsPolicyAddress,
    };
    expect(v1.verificationContractAddress).toBeDefined();
    expect(resolveChainConfig({ chainId: 'base-mainnet' })).toMatchObject(v1);
    // V2 beside V1 on Base: the buyer reads V1 until the points policy registry swaps it out.
    expect(resolveChainConfig({ chainId: 'base-mainnet', ...V2_FIELDS })).toMatchObject({ ...v1, ...V2_FIELDS });
    const base = getChainConfig('base-mainnet');
    expect(resolveChainConfig({
      chainId: 'base-mainnet', ...V2_FIELDS, channelsContractAddress: base.channelsContractAddress.toLowerCase(),
    })).toMatchObject(v1);
    for (const field of ['channelsContractAddress', 'usageAccountingAddress', 'pointsPolicyRegistryAddress'] as const) {
      const own = resolveChainConfig({ chainId: 'base-mainnet', ...V2_FIELDS, [field]: '0x0000000000000000000000000000000000000b01' });
      for (const key of Object.keys(v1) as Array<keyof typeof v1>) expect(own[key], `${field}: ${key}`).toBeUndefined();
    }
  });

  it('does not expose mainnet deployment metadata for local chains', () => {
    expect(getChainConfig('base-local').recognizedUsage).toBeUndefined();
  });
});
