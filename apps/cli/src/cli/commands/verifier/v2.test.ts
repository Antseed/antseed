import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Command } from 'commander'
import { AUDITOR_ROLE, TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { REMAINDER_LOOKBACK_EPOCHS, registerVerifierV2Commands, remainderEpochs, runDuties, teeAgentStatus, teeModuleStatus, verificationStatus } from './v2.js'

test('the remainder duty looks back at most the claim delay plus the lookback, never before the first epoch', () => {
  assert.deepEqual(remainderEpochs({ current: 3n, first: 0n, delay: 1n }), [0n, 1n, 2n])
  assert.deepEqual(remainderEpochs({ current: 3n, first: 2n, delay: 1n }), [2n])
  const late = remainderEpochs({ current: 1_000n, first: 0n, delay: 2n })
  // A long-running network checks a bounded set, not every epoch since the rewards started.
  assert.equal(late.length, Number(2n + REMAINDER_LOOKBACK_EPOCHS))
  assert.equal(late[0], 1_000n - 2n - REMAINDER_LOOKBACK_EPOCHS)
  assert.equal(late.at(-1), 999n)
  assert.deepEqual(remainderEpochs({ current: 0n, first: 0n, delay: 0n }), [])
  // With the default delay of 0, the epoch that just ended is the newest one checked.
  assert.deepEqual(remainderEpochs({ current: 3n, first: 0n, delay: 0n }), [0n, 1n, 2n])
  assert.equal(remainderEpochs({ current: 100n, first: 0n, delay: 0n }).at(-1), 99n)
})

test('an epoch whose duty throws is refused alone: the epochs after it still run', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  t.mock.method(console, 'warn', () => undefined)
  const claimable: bigint[] = []
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 4n },
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 0,
      isClaimable: async (epoch: bigint) => { claimable.push(epoch); if (epoch === 1n) throw new Error('rpc down'); return false },
      epochRemainderSettled: async () => false,
    },
  } as unknown as VerificationV2Suite
  const results = await runDuties({ suite, signer: {} as never })
  assert.deepEqual(claimable, [0n, 1n, 2n, 3n])
  assert.deepEqual(results.map((result) => result.status), ['skipped', 'refused', 'skipped', 'skipped'])
  assert.match(results[1]!.reason, /^failed: rpc down/)
})

test('the remainder scan follows the rewards\' claim delay', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  const asked: bigint[] = []
  // Rewards delay 8: epoch 100 - 9 = 91 is the newest claimable one, and it must be scanned.
  const suite = {
    provider: { getBlock: async () => ({ timestamp: 1_000 }) },
    registry: { currentEpoch: async () => 100n },
    rewards: {
      firstEpoch: async () => 0n,
      claimDelayEpochs: async () => 8,
      isClaimable: async (epoch: bigint) => epoch <= 91n,
      epochRemainderSettled: async (epoch: bigint) => { asked.push(epoch); return true },
    },
  } as unknown as VerificationV2Suite
  await runDuties({ suite, signer: {} as never })
  assert.equal(asked[0], 100n - 8n - REMAINDER_LOOKBACK_EPOCHS)
  assert.ok(asked.filter((epoch) => epoch <= 91n).length >= Number(REMAINDER_LOOKBACK_EPOCHS), 'the claimable epochs are scanned')
  assert.ok(asked.includes(91n))
})

const AUDITOR = `0x${'1'.repeat(40)}`
const OWNER = `0x${'9'.repeat(40)}`
const TEE = `0x${'5'.repeat(40)}`
const KBF = `0x${'4'.repeat(40)}`

/** A deployment as M005 and, unless `tee` is null, M006 leave it, in epoch 9. */
function statusSuite(tee: Record<string, unknown> | null = {}): VerificationV2Suite {
  return {
    addresses: { auditorRegistry: `0x${'a'.repeat(40)}`, verificationRegistry: `0x${'b'.repeat(40)}`, verificationRewards: `0x${'c'.repeat(40)}`, kbfAuditsV2: KBF },
    auditorRegistry: {
      roles: async () => AUDITOR_ROLE.KBF, payoutOfAt: async () => AUDITOR, auditorCount: async () => 3, revocationNonce: async () => 0n,
      auditorsAt: async (_epoch: bigint, role: number) => (role === AUDITOR_ROLE.KBF ? [AUDITOR] : [OWNER, TEE]),
      canActAt: async (_auditor: string, _epoch: bigint, role: number) => role === AUDITOR_ROLE.KBF,
    },
    registry: {
      currentEpoch: async () => 9n, policyActive: async () => true,
      moduleSlotPlusOne: async (module: string) => (module === TEE ? 3 : 1),
      moduleSlot: async (slot: number) => (slot === 2
        ? { module: TEE, enabled: true, minSellerCapBps: 10_000, minBuyerCapBps: 10_000, maxSellerBonusBps: 2_500, maxBuyerBonusBps: 2_500, canRevokeBonuses: false }
        : { module: KBF, enabled: true, minSellerCapBps: 0, minBuyerCapBps: 0, maxSellerBonusBps: 1_000, maxBuyerBonusBps: 1_000, canRevokeBonuses: true }),
    },
    rewards: {
      claimDelayEpochs: async () => 0, firstEpoch: async () => 0n, rewardsStartEpoch: async () => 1n, isAudit: async () => true,
      maxAuditorShareBpsAt: async () => 2_000, maxCreditsPerAuditorPerEpoch: async () => 100,
    },
    kbf: { requiredReports: async () => 2, diffReplacementReports: async () => 1, validityEpochs: async () => 4 },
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
    '  TEE slot 2: enabled; lowest cap seller 100%, buyer 100%; highest bonus seller 25%, buyer 25%; cannot revoke bonuses',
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
  await writeFile(result, JSON.stringify({ level: TEE_LEVEL.NODE, imageDigest: `0x${'ab'.repeat(32)}`, reason: 'node attested', inconclusive: false }))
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
