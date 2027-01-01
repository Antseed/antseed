import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { AUDITOR_ROLE, VERIFIER_VERDICT, modelHash, serviceHash } from '@antseed/node/payments'
import { extractRevocationPoints, readModuleReports } from './module-reports.js'
import { alreadyOnChainFilter } from './submission-delta.js'
import type { V2ReportSource } from './run-chain.js'

const AUDITOR_A = getAddress('0x' + '11'.repeat(20))
const AUDITOR_B = getAddress('0x' + '22'.repeat(20))
const KBF = getAddress('0x' + 'aa'.repeat(20))
const NEW_AUDITOR_REGISTRY = getAddress('0x' + 'bb'.repeat(20))
const MODEL = modelHash('model-a')
const SERVICE = serviceHash('model-a')

test('extractRevocationPoints detects a partial role removal on the first log of a partial scan when seeded with initialNonce', () => {
  const partialRevocation = {
    auditor: AUDITOR_B,
    roleMask: AUDITOR_ROLE.INTEGRITY, // nonzero remaining role (removed ROLE_KBF only)
    revocationNonce: 3n,
    blockNumber: 120,
    logIndex: 4,
    transactionHash: '0x' + 'a1'.repeat(32),
  }
  const grantLater = {
    auditor: AUDITOR_A,
    roleMask: AUDITOR_ROLE.KBF,
    revocationNonce: 3n,
    blockNumber: 125,
    logIndex: 1,
    transactionHash: '0x' + 'a2'.repeat(32),
  }

  // Without initialNonce on a partial scan, a nonzero roleMask cannot be told apart from a grant.
  assert.deepEqual(extractRevocationPoints([partialRevocation, grantLater], false), [])
  // Seeded with the prior block's revocationNonce (2n), the partial role removal at nonce 3n is detected.
  assert.deepEqual(extractRevocationPoints([partialRevocation, grantLater], false, 2n), [{ blockNumber: 120, logIndex: 4 }])
  // When initialNonce is already 3n, the same log is recognized as non-revoking.
  assert.deepEqual(extractRevocationPoints([partialRevocation, grantLater], false, 3n), [])
})

test('readModuleReports seeds partial role scans from revocationNonceAtBlock and includes auditor-registry swaps as round resets', async () => {
  const ownDiffEvent = {
    agentId: 7n,
    serviceHash: SERVICE,
    auditor: AUDITOR_A,
    reporter: AUDITOR_A,
    modelHash: MODEL,
    verdict: VERIFIER_VERDICT.DIFF,
    checkFlags: 1,
    round: 1,
    reports: 1,
    required: 2,
    blockNumber: 110,
    logIndex: 2,
    transactionHash: '0x' + '10'.repeat(32),
  }
  let nonceRequestedBlock: number | null = null
  const makeSource = (opts: { includePartialRoleRevocation?: boolean; includeRegistrySwap?: boolean }): V2ReportSource => ({
    label: 'KBF V2',
    contractAddress: KBF,
    deploymentBlock: undefined, // partial scan starting from epochStartedAt
    provider: { getBlock: async (b: number) => ({ timestamp: 1_000 + b * 2 }) } as unknown as V2ReportSource['provider'],
    firstBlockAtOrAfter: async () => 100,
    queryServiceAudits: async () => [ownDiffEvent],
    queryModelAudits: async () => [],
    revocationNonceAtBlock: async (blockNumber: number) => {
      nonceRequestedBlock = blockNumber
      return 1n
    },
    queryAuditorRolesSet: async () => (opts.includePartialRoleRevocation
      ? [{
          auditor: AUDITOR_B,
          roleMask: AUDITOR_ROLE.INTEGRITY, // partial removal (still holds INTEGRITY)
          revocationNonce: 2n,
          blockNumber: 115,
          logIndex: 3,
          transactionHash: '0x' + '20'.repeat(32),
        }]
      : []),
    queryAuditorRegistrySet: async () => (opts.includeRegistrySwap
      ? [{
          auditorRegistry: NEW_AUDITOR_REGISTRY,
          blockNumber: 118,
          logIndex: 1,
          transactionHash: '0x' + '30'.repeat(32),
        }]
      : []),
    reportRound: async () => 2,
    serviceStatusByHash: async () => ({ verdict: VERIFIER_VERDICT.UNDETERMINED, epoch: 7n, flags: 0, modelHash: MODEL }),
    recordedStatus: async () => ({ modelHash: MODEL, verdict: VERIFIER_VERDICT.UNDETERMINED, epoch: 7n, flags: 0, updatedAt: 1_100 }),
    requiredDiffReports: async () => 2,
    checkFlags: () => 0,
    raisedFlags: () => 0,
    confirmationRoster: async () => ({ auditors: [AUDITOR_A, AUDITOR_B], payoutByAuditor: new Map([[AUDITOR_A, AUDITOR_A], [AUDITOR_B, AUDITOR_B]]) }),
    payoutOf: async (a) => getAddress(a),
    agentOperators: async () => new Map(),
    revokedAuditors: async () => new Set(),
  })

  // Case 1: partial role removal on first event of partial scan (no deploymentBlock).
  const roleSource = makeSource({ includePartialRoleRevocation: true })
  const roleReports = await readModuleReports(roleSource, {
    epoch: 7n, epochStartedAt: 1_200, now: 1_500, auditor: AUDITOR_A, auditedModels: ['model-a'],
  })
  assert.equal(nonceRequestedBlock, 99, 'queries revocationNonce at fromBlock - 1')
  assert.deepEqual(roleReports.revocations, [{ blockNumber: 115, logIndex: 3 }])

  // Case 2: auditor-registry swap without any role revocation resets open rounds so unchanged DIFF can resubmit,
  // and retires the pre-swap waiting DIFF from pending confirmations.
  const swapSource = makeSource({ includeRegistrySwap: true })
  const swapReports = await readModuleReports(swapSource, {
    epoch: 7n, epochStartedAt: 1_200, now: 1_500, auditor: AUDITOR_A, auditedModels: ['model-a'],
  })
  assert.deepEqual(swapReports.revocations, [{ blockNumber: 118, logIndex: 1 }])
  assert.deepEqual(swapReports.registrySwaps, [{ blockNumber: 118, logIndex: 1 }])
  assert.deepEqual(swapReports.pending, [], 'pre-swap waiting DIFF produces no confirmation turn after swap')

  const filter = alreadyOnChainFilter({
    events: swapReports.events,
    auditor: AUDITOR_A,
    epoch: 7n,
    revocations: swapReports.revocations,
    reader: {
      reportRound: async () => 2,
      // Same-epoch UNDETERMINED sits in storage from before the DIFF vote (updatedAt < block 110's 1_220).
      recordedStatus: async () => ({ modelHash: MODEL, verdict: VERIFIER_VERDICT.UNDETERMINED, epoch: 7n, flags: 0, updatedAt: 1_100 }),
      blockTimestamp: async (b) => 1_000 + b * 2,
    },
  })
  const [already] = await filter(MODEL, [{ agentId: 7n, serviceHash: SERVICE, verdict: VERIFIER_VERDICT.DIFF, flags: 1, auditedAt: 1_200 }])
  assert.equal(already, false, 'unchanged DIFF after an auditor-registry swap is treated as dropped and resubmitted')
})
