import test from 'node:test'
import assert from 'node:assert/strict'
import { getChainConfig } from '@antseed/node'
import { buildPaymentsConfig, resolveBuyerChainConfig, usableVerificationV2 } from './chain-config-helper.js'

const CUSTOM_USAGE_ACCOUNTING = '0x' + '11'.repeat(20)
const CUSTOM_POINTS_POLICY_REGISTRY = '0x' + '22'.repeat(20)
const CUSTOM_SELLER_POOLS = '0x' + '33'.repeat(20)
const CUSTOM_WASH_TRADING = '0x' + '44'.repeat(20)
const CUSTOM_AUDITOR_REGISTRY = '0x' + '55'.repeat(20)
const CUSTOM_VERIFICATION_REGISTRY = '0x' + '66'.repeat(20)
const CUSTOM_VERIFICATION_REWARDS = '0x' + '77'.repeat(20)
const CUSTOM_KBF_V2 = '0x' + '88'.repeat(20)

test('resolveBuyerChainConfig and buildPaymentsConfig preserve configured usageAccounting and pointsPolicyRegistry overrides', () => {
  const overrides = {
    chainId: 'base-local' as const,
    rpcUrl: 'http://127.0.0.1:8545',
    usageAccountingAddress: CUSTOM_USAGE_ACCOUNTING,
    pointsPolicyRegistryAddress: CUSTOM_POINTS_POLICY_REGISTRY,
    sellerPoolsAddress: CUSTOM_SELLER_POOLS,
    washTradingRegistryAddress: CUSTOM_WASH_TRADING,
    auditorRegistryAddress: CUSTOM_AUDITOR_REGISTRY,
    verificationRegistryAddress: CUSTOM_VERIFICATION_REGISTRY,
    verificationRewardsAddress: CUSTOM_VERIFICATION_REWARDS,
    kbfAuditsV2Address: CUSTOM_KBF_V2,
  }

  const resolved = resolveBuyerChainConfig(overrides)
  assert.equal(resolved.usageAccountingAddress, CUSTOM_USAGE_ACCOUNTING)
  assert.equal(resolved.pointsPolicyRegistryAddress, CUSTOM_POINTS_POLICY_REGISTRY)
  assert.equal(resolved.sellerPoolsAddress, CUSTOM_SELLER_POOLS)
  assert.equal(resolved.washTradingRegistryAddress, CUSTOM_WASH_TRADING)

  const payments = buildPaymentsConfig(overrides)
  assert.ok(payments)
  assert.equal(payments.usageAccountingAddress, CUSTOM_USAGE_ACCOUNTING)
  assert.equal(payments.pointsPolicyRegistryAddress, CUSTOM_POINTS_POLICY_REGISTRY)
  assert.equal(payments.sellerPoolsAddress, CUSTOM_SELLER_POOLS)
  assert.equal(payments.washTradingRegistryAddress, CUSTOM_WASH_TRADING)
  assert.deepEqual(payments.verificationV2, {
    auditorRegistry: CUSTOM_AUDITOR_REGISTRY,
    verificationRegistry: CUSTOM_VERIFICATION_REGISTRY,
    verificationRewards: CUSTOM_VERIFICATION_REWARDS,
    kbfAuditsV2: CUSTOM_KBF_V2,
  })
})

test('usableVerificationV2 and buildPaymentsConfig disable V2 signals with a warning when an optional V2 address is malformed', () => {
  const badValue = 'not-a-valid-address-secret-value'
  const warnings: string[] = []
  const result = usableVerificationV2({
    auditorRegistryAddress: CUSTOM_AUDITOR_REGISTRY,
    verificationRegistryAddress: CUSTOM_VERIFICATION_REGISTRY,
    verificationRewardsAddress: CUSTOM_VERIFICATION_REWARDS,
    kbfAuditsV2Address: badValue,
  }, (message) => warnings.push(message))
  assert.equal(result, null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /V2 verification signals are off: invalid kbfAuditsV2Address/)
  assert.equal(warnings[0]!.includes(badValue), false, 'warning does not echo the malformed value')

  const payments = buildPaymentsConfig({
    chainId: 'base-local',
    rpcUrl: 'http://127.0.0.1:8545',
    auditorRegistryAddress: CUSTOM_AUDITOR_REGISTRY,
    verificationRegistryAddress: CUSTOM_VERIFICATION_REGISTRY,
    verificationRewardsAddress: CUSTOM_VERIFICATION_REWARDS,
    kbfAuditsV2Address: badValue,
  })
  assert.ok(payments, 'buyer payments config still initializes without throwing')
  assert.equal(payments.verificationV2, undefined)
})

test('a default Base buyer keeps the V1 contracts and the policies the cutover is read from', () => {
  const payments = buildPaymentsConfig({ chainId: 'base-mainnet' })
  const chain = getChainConfig('base-mainnet')
  assert.ok(chain.verificationContractAddress)
  assert.ok(chain.verificationPointsPolicyAddress)
  for (const key of ['verificationContractAddress', 'verificationResultsAddress', 'verificationPointsPolicyAddress', 'pointsPolicyRegistryAddress'] as const) {
    assert.equal(payments?.[key], chain[key], key)
  }
})
