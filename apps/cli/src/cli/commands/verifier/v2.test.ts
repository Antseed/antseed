import test from 'node:test'
import assert from 'node:assert/strict'
import { Interface, type AbstractProvider } from 'ethers'
import {
  AUDITOR_ROLE, MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3, POINTS_POLICY_REGISTRY_ABI, USAGE_ACCOUNTING_ABI,
  VERIFICATION_REGISTRY_ABI, type VerificationV2Suite,
} from '@antseed/node/payments'
import { verificationStatus } from './v2.js'

const addr = (byte: string) => `0x${byte.repeat(20)}`
const AUDITOR = addr('11')
const AUDITOR_REGISTRY = addr('22')
const VERIFICATION_REGISTRY = addr('33')
const REWARDS = addr('44')
const KBF = addr('55')
const USAGE_ACCOUNTING = addr('66')
const POLICY_REGISTRY = addr('77')
const REPLACEMENT_POLICY_REGISTRY = addr('88')

const MULTICALL_IFACE = new Interface([MULTICALL3_AGGREGATE3])
const IFACES: Record<string, Interface> = {
  [VERIFICATION_REGISTRY]: new Interface(VERIFICATION_REGISTRY_ABI),
  [USAGE_ACCOUNTING]: new Interface(USAGE_ACCOUNTING_ABI),
  [POLICY_REGISTRY]: new Interface(POINTS_POLICY_REGISTRY_ABI),
  [REPLACEMENT_POLICY_REGISTRY]: new Interface(POINTS_POLICY_REGISTRY_ABI),
}

function makeSuite(config: {
  policyActive: boolean
  livePolicy?: string | null
  registeredOn?: Set<string>
  failMulticall?: boolean
  slotPlusOne?: number
}): VerificationV2Suite {
  const provider = {
    getCode: async () => '0x6080',
    call: async (tx: { to?: string; data?: string }) => {
      if (config.failMulticall) throw new Error('rpc down')
      assert.equal(tx.to?.toLowerCase(), MULTICALL3_ADDRESS.toLowerCase())
      const [requests] = MULTICALL_IFACE.decodeFunctionData('aggregate3', tx.data!) as unknown as [Array<{ target: string; callData: string }>]
      const results = requests.map(({ target, callData }) => {
        const iface = IFACES[target.toLowerCase()]
        if (!iface) return { success: false, returnData: '0x' }
        const parsed = iface.parseTransaction({ data: callData })!
        try {
          let values: unknown[]
          if (parsed.name === 'policyActive') values = [config.policyActive]
          else if (parsed.name === 'usageAccounting') values = [USAGE_ACCOUNTING]
          else if (parsed.name === 'pointsPolicy') {
            if (!config.livePolicy) throw new Error('revert')
            values = [config.livePolicy]
          } else if (parsed.name === 'isPolicyRegistered') {
            values = [config.registeredOn?.has(target.toLowerCase()) ?? false]
          } else if (parsed.name === 'policyCount') {
            values = [1n]
          } else {
            throw new Error(`unexpected ${parsed.name}`)
          }
          return { success: true, returnData: iface.encodeFunctionResult(parsed.fragment, values) }
        } catch {
          return { success: false, returnData: '0x' }
        }
      })
      return MULTICALL_IFACE.encodeFunctionResult('aggregate3', [results])
    },
  } as unknown as AbstractProvider

  return {
    provider,
    addresses: {
      auditorRegistry: AUDITOR_REGISTRY,
      verificationRegistry: VERIFICATION_REGISTRY,
      verificationRewards: REWARDS,
      kbfAuditsV2: KBF,
    },
    auditorRegistry: {
      contractAddress: AUDITOR_REGISTRY,
      roles: async () => AUDITOR_ROLE.KBF,
      payoutOfAt: async () => AUDITOR,
      auditorCount: async () => 1,
      auditorsAt: async () => [AUDITOR],
      revocationNonce: async () => 0n,
    },
    registry: {
      currentEpoch: async () => 7n,
      policyActive: async () => config.policyActive,
      moduleSlotPlusOne: async () => config.slotPlusOne ?? 1,
      moduleSlot: async () => ({
        module: KBF, enabled: true, minSellerCapBps: 0, minBuyerCapBps: 0,
        maxSellerBonusBps: 5_000, maxBuyerBonusBps: 5_000, canRevokeBonuses: false,
      }),
    },
    rewards: {
      claimDelayEpochs: async () => 0,
      firstEpoch: async () => 1n,
      rewardsStartEpoch: async () => 1n,
      isAudit: async () => true,
      maxAuditorShareBpsAt: async () => 2_000,
      maxCreditsPerAuditorPerEpoch: async () => 100n,
    },
    kbf: {
      requiredReports: async () => 2,
      diffReplacementReports: async () => 1,
      validityEpochs: async () => 2,
    },
  } as unknown as VerificationV2Suite
}

test('verificationStatus reports active, inactive, detached, replaced, and unknown registration accurately', async () => {
  const opts = { usageAccounting: USAGE_ACCOUNTING, pointsPolicyRegistry: POLICY_REGISTRY }

  const active = await verificationStatus(makeSuite({
    policyActive: true, livePolicy: POLICY_REGISTRY, registeredOn: new Set([POLICY_REGISTRY]),
  }), AUDITOR, opts)
  assert.ok(active.some((line) => line.includes('multipliers active')))

  const inactive = await verificationStatus(makeSuite({
    policyActive: false, livePolicy: POLICY_REGISTRY, registeredOn: new Set([POLICY_REGISTRY]),
  }), AUDITOR, opts)
  assert.ok(inactive.some((line) => line.includes('multipliers not applied (policy inactive)')))

  const detached = await verificationStatus(makeSuite({
    policyActive: true, livePolicy: POLICY_REGISTRY, registeredOn: new Set(),
  }), AUDITOR, opts)
  assert.ok(detached.some((line) => line.includes('multipliers not applied (detached from settlement points policy)')))

  // Old registry still lists V2, but usageAccounting moved to a replacement registry without V2.
  const replaced = await verificationStatus(makeSuite({
    policyActive: true, livePolicy: REPLACEMENT_POLICY_REGISTRY, registeredOn: new Set([POLICY_REGISTRY]),
  }), AUDITOR, opts)
  assert.ok(replaced.some((line) => line.includes('multipliers not applied (detached from settlement points policy)')))

  // Direct V2 wiring on usageAccounting.pointsPolicy() is incompatible and treated as detached.
  const direct = await verificationStatus(makeSuite({
    policyActive: true, livePolicy: VERIFICATION_REGISTRY, registeredOn: new Set([POLICY_REGISTRY]),
  }), AUDITOR, opts)
  assert.ok(direct.some((line) => line.includes('multipliers not applied (detached from settlement points policy)')))

  // When policyActive is true but settlement registration cannot be read (or follow-up fails), report unknown rather than active.
  const unknown = await verificationStatus(makeSuite({
    policyActive: true, failMulticall: true,
  }), AUDITOR, opts)
  assert.ok(unknown.some((line) => line.includes('multipliers registration unknown')))
  assert.ok(!unknown.some((line) => line.includes('multipliers active')))

  const followUpUnknown = await verificationStatus(makeSuite({
    policyActive: true, livePolicy: addr('99'), registeredOn: new Set([POLICY_REGISTRY]),
  }), AUDITOR, opts)
  assert.ok(followUpUnknown.some((line) => line.includes('multipliers registration unknown')))
  assert.ok(!followUpUnknown.some((line) => line.includes('multipliers active')))
})
