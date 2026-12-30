import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { Interface, getAddress, type AbstractProvider } from 'ethers'
import {
  AUDITOR_ROLE, TEE_LEVEL, MULTICALL3_ADDRESS, MULTICALL3_AGGREGATE3, POINTS_POLICY_REGISTRY_ABI, USAGE_ACCOUNTING_ABI,
  VERIFICATION_REGISTRY_ABI, type EpochBoundariesClient, type VerificationV2Suite,
} from '@antseed/node/payments'
import { epochBoundaryLines, parseEpoch, registerVerifierV2Commands, teeAgentStatus, teeModuleStatus, verificationStatus } from './v2.js'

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

test('verifier epoch takes a whole epoch number and shows what is recorded of it', async () => {
  assert.deepEqual([parseEpoch(undefined), parseEpoch(' 12 ')], [undefined, 12n])
  for (const bad of ['-1', '1.5', 'x', '']) assert.throws(() => parseEpoch(bad), /invalid epoch/)
  const hash = '0x' + 'ab'.repeat(32)
  const boundaries = (blocks: Record<string, bigint>) => ({
    epochStartTime: async () => 1_800_000_000n, epochStartBlock: async (epoch: bigint) => blocks[String(epoch)] ?? 0n, epochStartBlockHash: async () => hash,
  }) as unknown as EpochBoundariesClient
  const start = 'Epoch 12: starts at 2027-01-15T08:00:00.000Z'
  assert.deepEqual(await epochBoundaryLines(boundaries({}), 12n), [start, 'First block: not recorded'])
  assert.deepEqual(await epochBoundaryLines(boundaries({ 12: 100n }), 12n), [
    start, `First block: 100 (${hash})`, 'Last block: not known until the next epoch\'s first block is recorded',
  ])
  assert.equal((await epochBoundaryLines(boundaries({ 12: 100n, 13: 250n }), 12n)).at(-1), 'Last block: 249')
})

test('v2-status shows the billing audits and the epoch boundaries only where they are configured', async () => {
  const address = (byte: string) => getAddress('0x' + byte.repeat(20))
  const [kbf, billing, boundaries, auditor] = [address('0a'), address('0b'), address('0c'), address('0d')]
  const suiteWith = (modules: boolean) => ({
    addresses: {
      auditorRegistry: address('01'), verificationRegistry: address('02'), verificationRewards: address('03'), kbfAuditsV2: kbf,
      ...(modules ? { billingAudits: billing, epochBoundaries: boundaries } : {}),
    },
    auditorRegistry: {
      roles: async () => AUDITOR_ROLE.KBF, payoutOfAt: async () => auditor, auditorCount: async () => 3, auditorsAt: async () => [auditor],
      revocationNonce: async () => 0n, canActAt: async (_auditor: string, _epoch: bigint, role: number) => role === AUDITOR_ROLE.KBF,
    },
    registry: {
      currentEpoch: async () => 12n, policyActive: async () => true,
      moduleSlotPlusOne: async (module: string) => (module === kbf ? 1 : 3),
      moduleSlot: async (slot: number) => ({
        enabled: true, canRevokeBonuses: true, minSellerCapBps: 0, minBuyerCapBps: 0, maxSellerBonusBps: slot === 0 ? 2_000 : 0, maxBuyerBonusBps: slot === 0 ? 2_000 : 0,
      }),
    },
    rewards: {
      claimDelayEpochs: async () => 1, firstEpoch: async () => 10n, rewardsStartEpoch: async () => 10n, isAudit: async (audit: string) => audit === kbf,
      maxAuditorShareBpsAt: async () => 2_000, maxCreditsPerAuditorPerEpoch: async () => 100,
    },
    kbf: { requiredReports: async () => 1, diffReplacementReports: async () => 2, validityEpochs: async () => 2 },
    boundaries: modules ? { epochStartBlock: async () => 0n } : null,
    billing: !modules ? null : {
      requiredCleanReports: async () => 1, requiredUndeterminedReports: async () => 1,
      faultReplacementReports: async () => 2, validityEpochs: async () => 2,
      checkConfigs: async () => [1_000, 5_000, 5_000, 0, 5_000].map((penaltyBps, bit) => ({ enabled: bit !== 4, penaltyBps: bit === 4 ? 0 : penaltyBps, requiredReports: bit === 4 ? 0 : 2 })),
    },
  }) as unknown as VerificationV2Suite
  // Without the TEE module its line comes last in both.
  const core = (await verificationStatus(suiteWith(false), auditor)).slice(0, -1).join('\n')
  assert.doesNotMatch(core, /billing|Billing|boundaries/)
  const lines = await verificationStatus(suiteWith(true), auditor)
  const text = lines.join('\n')
  assert.ok(text.startsWith(core), 'the core lines stay as they are')
  assert.match(text, new RegExp(`Epoch boundaries ${boundaries}: epoch 12's first block is not recorded yet`))
  assert.match(text, new RegExp(`Billing audits ${billing}: this auditor does not hold the billing role; billing stopped`))
  assert.match(text, /billing slot 2: enabled; .*highest bonus seller 0%, buyer 0%; can revoke bonuses/)
  assert.match(text, /reports needed CLEAN 1, UNDETERMINED 1, to replace a FAULT 2, for a FAULT per check as listed; a verdict holds 2 epoch\(s\)/)
  const bits = lines.filter((line) => /^ {2}bit \d/.test(line) && /OVERBILL|CACHE|OVERCHARGE|TOKENIZER/.test(line))
  assert.deepEqual(bits.map((line) => /^ {2}bit (\d) (\w+): (.+?) \((?!s\))/.exec(line)?.slice(1)), [
    ['0', 'INPUT_OVERBILL', '10%, 2 auditor(s)'], ['1', 'OUTPUT_OVERBILL', '50%, 2 auditor(s)'], ['2', 'IMPOSSIBLE_CACHE', '50%, 2 auditor(s)'], ['3', 'CLAIM_OVERCHARGE', 'observe, 2 auditor(s)'], ['4', 'TOKENIZER', 'disabled'],
  ])
})

const TEE = addr('99')
const OWNER = addr('aa')

/** `makeSuite` with the TEE module in slot 1, or without it when `tee` is null, in epoch 9. */
function statusSuite(tee: Record<string, unknown> | null = {}): VerificationV2Suite {
  const core = makeSuite({ policyActive: true, livePolicy: POLICY_REGISTRY, registeredOn: new Set([POLICY_REGISTRY]) })
  return {
    ...core,
    auditorRegistry: {
      ...core.auditorRegistry,
      auditorsAt: async (_epoch: bigint, role: number) => (role === AUDITOR_ROLE.KBF ? [AUDITOR] : [OWNER, TEE]),
      canActAt: async (_auditor: string, _epoch: bigint, role: number) => role === AUDITOR_ROLE.KBF,
    },
    registry: {
      ...core.registry,
      currentEpoch: async () => 9n,
      moduleSlotPlusOne: async (module: string) => (module === TEE ? 2 : 1),
      moduleSlot: async (slot: number) => (slot === 1
        ? { module: TEE, enabled: true, minSellerCapBps: 10_000, minBuyerCapBps: 10_000, maxSellerBonusBps: 2_500, maxBuyerBonusBps: 2_500, canRevokeBonuses: false }
        : core.registry.moduleSlot(slot)),
    },
    tee: tee && {
      contractAddress: TEE, currentEpoch: async () => 9n, currentRound: async () => 2n, quorum: async () => 2, validityEpochs: async () => 2,
      nodeSellerBonusBps: async () => 0, fullStackSellerBonusBps: async () => 2_500,
      latestAttestation: async () => ({ owner: OWNER, level: TEE_LEVEL.FULL_STACK, auditedEpoch: 8n, validUntilEpoch: 10n }),
      isTeeVerified: async () => true, hasReported: async (_agentId: bigint, revoke: boolean) => !revoke, ...tee,
    },
  } as unknown as VerificationV2Suite
}

test('v2-status shows the TEE module and its slot limits, or that it is not configured', async () => {
  const lines = await verificationStatus(statusSuite(), AUDITOR)
  assert.ok(lines.some((line) => line.startsWith('  KBF slot 0: enabled; lowest cap seller 0%')), 'the KBF slot as before')
  assert.deepEqual(lines.slice(-3), [
    `TEE attestation audits ${TEE}: reports needed 2; an attestation holds 2 epoch(s); seller and buyer bonus NODE 0%, FULL_STACK 25%`,
    '  TEE slot 1: enabled; lowest cap seller 100%, buyer 100%; highest bonus seller 25%, buyer 25%; cannot revoke bonuses',
    `  2 auditor(s) with the TEE role in epoch 9; ${AUDITOR} does not hold it`,
  ])
  const without = await verificationStatus(statusSuite(null), AUDITOR)
  assert.equal(without.at(-1), 'TEE attestation audits: not configured')
  assert.deepEqual(without.slice(0, -1), lines.slice(0, -3), 'the rest is the same with and without it')
  assert.deepEqual(await teeModuleStatus(statusSuite(null), AUDITOR), ['TEE attestation audits: not configured'])
})

test('tee status says whether an agent\'s attestation counts and what this auditor reported', async () => {
  const status = (tee: Record<string, unknown> = {}) => teeAgentStatus(statusSuite(tee) as Parameters<typeof teeAgentStatus>[0], 7n, AUDITOR)
  assert.equal(await status(), `Agent 7: FULL_STACK of ${OWNER} from epoch 8, live until epoch 10; round 2; this auditor attested in epoch 9`)
  assert.match(await status({ isTeeVerified: async () => false }), /not live \(the agent has another owner now\)/)
  assert.match(await status({
    isTeeVerified: async () => false, latestAttestation: async () => ({ owner: OWNER, level: TEE_LEVEL.NODE, auditedEpoch: 6n, validUntilEpoch: 8n }),
  }), /NODE of .* expired in epoch 8/)
  assert.match(await status({
    latestAttestation: async () => ({ owner: `0x${'0'.repeat(40)}`, level: TEE_LEVEL.NONE, auditedEpoch: 0n, validUntilEpoch: 0n }), hasReported: async () => false,
  }), /^Agent 7: no attestation; round 2; this auditor reported nothing in epoch 9$/)
})

test('the tee commands refuse bad options, and a chain without the module, before they read the chain', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'tee-commands-'))
  const address = (digit: string) => `0x${digit.repeat(40)}`
  const config = join(directory, 'config.json')
  await writeFile(config, JSON.stringify({ payments: { crypto: {
    chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1',
    auditorRegistryAddress: address('1'), verificationRegistryAddress: address('2'), verificationRewardsAddress: address('3'), kbfAuditsV2Address: KBF,
  } } }))
  const result = join(directory, 'result.json')
  await writeFile(result, JSON.stringify({ level: TEE_LEVEL.NODE, imageDigest: `0x${'ab'.repeat(32)}`, reason: 'node attested', inconclusive: false, agentId: '7', owner: address('4'), epoch: '9', round: '2' }))
  t.mock.method(console, 'log', () => undefined)
  const run = async (...args: string[]) => {
    const program = new Command('antseed').exitOverride().option('--config <path>').option('--data-dir <path>').option('--verbose')
    const verifier = program.command('verifier').exitOverride()
    registerVerifierV2Commands(verifier)
    await program.parseAsync(['--config', config, '--data-dir', directory, 'verifier', 'tee', ...args], { from: 'user' })
  }
  const peer = 'a'.repeat(40)
  for (const [args, why] of [
    [['attest'], /pass either --peer <peerId> or --all/],
    [['attest', '--peer', peer, '--all'], /pass either --peer <peerId> or --all/],
    [['attest', '--all', '--agent', '7'], /--agent goes with --peer/],
    [['attest', '--peer', peer, '--agent', '0'], /invalid agent id/],
    [['submit', '--agent', '7,8', '--result', result], /takes one agent id/],
    [['submit', '--agent', '7', '--result', config], /has no numeric level/],
    [['status', '--agent', 'x'], /invalid agent id/],
    [['attest', '--peer', peer], /TEE attestation audits are not configured for chain `base-local`/],
    [['attest', '--all'], /TEE attestation audits are not configured/],
    [['submit', '--agent', '7', '--result', result], /TEE attestation audits are not configured/],
    [['status'], /TEE attestation audits are not configured/],
  ] as const) await assert.rejects(run(...args), why, args.join(' '))
})
