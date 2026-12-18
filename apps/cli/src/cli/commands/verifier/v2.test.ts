import assert from 'node:assert/strict'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import { AUDITOR_ROLE, type EpochBoundariesClient, type VerificationV2Suite } from '@antseed/node/payments'
import { REMAINDER_LOOKBACK_EPOCHS, epochBoundaryLines, parseEpoch, remainderEpochs, runDuties, verificationStatus } from './v2.js'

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

test('duties record the epoch boundary first, and a boundary that fails leaves the remainders to run', async (t) => {
  t.mock.method(console, 'log', () => undefined)
  t.mock.method(console, 'warn', () => undefined)
  const signer = Wallet.createRandom()
  for (const down of [false, true]) {
    const order: string[] = []
    const suite = {
      provider: { getBlock: async () => ({ timestamp: 1_000 }) },
      registry: { currentEpoch: async () => 1n, epochStartTime: async (epoch: bigint) => epoch * 900n },
      auditorRegistry: { auditorsAt: async () => [signer.address], canActAt: async () => true },
      billing: null,
      boundaries: {
        epochStartBlock: async () => { if (down) throw new Error('rpc down'); return 0n },
        buildBoundaryProof: async (epoch: bigint) => ({ epoch, blockNumber: 5, firstHeader: '0x01', previousHeader: '0x02' }),
        latestBlockNumber: async () => 9,
        simulate: async () => {},
        errorName: () => null,
        recordEpochStartBlock: async (_signer: unknown, proof: { epoch: bigint }) => { order.push(`boundary ${proof.epoch}`); return { hash: '0x1', blockNumber: 10, logs: [] } },
      },
      rewards: {
        firstEpoch: async () => 0n, claimDelayEpochs: async () => 1,
        epochRemainderSettled: async (epoch: bigint) => { order.push(`remainder ${epoch}`); return true },
      },
    } as unknown as VerificationV2Suite
    const results = await runDuties({ suite, signer })
    assert.deepEqual(order, down ? ['remainder 0'] : ['boundary 1', 'remainder 0'])
    assert.deepEqual(results.map((result) => result.status), [down ? 'refused' : 'sent', 'already'])
  }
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
      requiredCleanReports: async () => 1, requiredFaultReports: async () => 2, requiredUndeterminedReports: async () => 1,
      faultReplacementReports: async () => 2, validityEpochs: async () => 2,
      checkConfigs: async () => [1_000, 5_000, 5_000, 0, 5_000].map((penaltyBps, bit) => ({ enabled: bit !== 4, penaltyBps: bit === 4 ? 0 : penaltyBps })),
    },
  }) as unknown as VerificationV2Suite
  const core = (await verificationStatus(suiteWith(false), auditor)).join('\n')
  assert.doesNotMatch(core, /billing|Billing|boundaries/)
  const lines = await verificationStatus(suiteWith(true), auditor)
  const text = lines.join('\n')
  assert.ok(text.startsWith(core), 'the core lines stay as they are')
  assert.match(text, new RegExp(`Epoch boundaries ${boundaries}: epoch 12's first block is not recorded yet`))
  assert.match(text, new RegExp(`Billing audits ${billing}: this auditor does not hold the billing role; billing stopped`))
  assert.match(text, /billing slot 2: enabled; .*highest bonus seller 0%, buyer 0%; can revoke bonuses/)
  assert.match(text, /reports needed CLEAN 1, FAULT 2 per check, UNDETERMINED 1, to replace a FAULT 2; a verdict holds 2 epoch\(s\)/)
  const bits = lines.filter((line) => /^ {2}bit \d/.test(line) && /OVERBILL|CACHE|OVERCHARGE|TOKENIZER/.test(line))
  assert.deepEqual(bits.map((line) => /^ {2}bit (\d) (\w+): ([^(]+?) \(/.exec(line)?.slice(1)), [
    ['0', 'INPUT_OVERBILL', '10%'], ['1', 'OUTPUT_OVERBILL', '50%'], ['2', 'IMPOSSIBLE_CACHE', '50%'], ['3', 'CLAIM_OVERCHARGE', 'observe'], ['4', 'TOKENIZER', 'disabled'],
  ])
})
