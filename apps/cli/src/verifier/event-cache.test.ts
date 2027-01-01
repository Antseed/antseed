import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { getAddress } from 'ethers'
import { VERIFIER_VERDICT, modelHash, serviceHash, type AuditorRolesSetEvent, type ModelAuditedEvent } from '@antseed/node/payments'
import { REORG_BLOCKS, VerifierEventCache, eventCachePath, type RawV2EventSource } from './event-cache.js'
import { extractRevocationPoints } from './module-reports.js'
import type { ReportEvent } from './pending-confirmations.js'

const CONTRACT = getAddress('0x' + '0a'.repeat(20))
const REGISTRY_1 = getAddress('0x' + '0b'.repeat(20))
const REGISTRY_2 = getAddress('0x' + '0c'.repeat(20))
const AUDITOR = getAddress('0x' + '11'.repeat(20))
const MODEL = modelHash('example-model')
const SERVICE = serviceHash('example-model')

function serviceEvent(blockNumber: number, logIndex = 0): ReportEvent {
  return {
    agentId: 7n,
    serviceHash: SERVICE,
    auditor: AUDITOR,
    reporter: AUDITOR,
    modelHash: MODEL,
    verdict: VERIFIER_VERDICT.DIFF,
    checkFlags: 1,
    round: 0,
    reports: 1,
    required: 2,
    blockNumber,
    logIndex,
    transactionHash: '0x' + blockNumber.toString(16).padStart(64, '0'),
  }
}

function roleEvent(blockNumber: number, revocationNonce: bigint, roleMask = 0, logIndex = 0): AuditorRolesSetEvent {
  return {
    auditor: AUDITOR,
    roleMask,
    revocationNonce,
    blockNumber,
    logIndex,
    transactionHash: '0x' + blockNumber.toString(16).padStart(64, '0'),
  }
}

function mockRaw(input: {
  head?: number
  blockHashPrefix?: string
  auditorRegistryAddress?: string
  serviceEvents?: ReportEvent[]
  modelEvents?: ModelAuditedEvent[]
  roleEvents?: AuditorRolesSetEvent[]
} = {}) {
  let head = input.head ?? 2_000
  const prefix = input.blockHashPrefix ?? '0xaa'
  const serviceCalls: Array<[number, number]> = []
  const roleCalls: Array<[number, number]> = []
  const raw: RawV2EventSource = {
    contractAddress: CONTRACT,
    auditorRegistryAddress: input.auditorRegistryAddress ?? REGISTRY_1,
    deploymentBlock: 10,
    provider: {
      getBlock: async (block: number) => ({
        timestamp: block * 2,
        hash: prefix + block.toString(16).padStart(62, '0'),
      }),
    },
    latestBlockNumber: async () => head,
    firstBlockAtOrAfter: async () => 10,
    queryServiceAudits: async (from = 0, to = head) => {
      const end = to === 'latest' ? head : to
      serviceCalls.push([from, end])
      return (input.serviceEvents ?? []).filter((e) => e.blockNumber >= from && e.blockNumber <= end)
    },
    queryModelAudits: async (_filter, from = 0, to = head) => {
      const end = to === 'latest' ? head : to
      return (input.modelEvents ?? []).filter((e) => e.blockNumber >= from && e.blockNumber <= end)
    },
    queryAuditorRolesSet: async (from = 0, to = head) => {
      const end = to === 'latest' ? head : to
      roleCalls.push([from, end])
      return (input.roleEvents ?? []).filter((e) => e.blockNumber >= from && e.blockNumber <= end)
    },
  }
  return {
    raw,
    serviceCalls,
    roleCalls,
    setHead: (next: number) => { head = next },
  }
}

test('VerifierEventCache scans incrementally and persists across restarts on the same chain', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-event-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = eventCachePath(dir, CONTRACT)

  const events = [serviceEvent(50), serviceEvent(1_950), serviceEvent(2_020)]
  const first = mockRaw({ head: 2_000, serviceEvents: events })
  const cache1 = new VerifierEventCache(first.raw, path)
  const res1 = await cache1.serviceAudits(10, 'latest')
  assert.deepEqual(res1.map((e) => e.blockNumber), [50, 1_950])
  assert.deepEqual(first.serviceCalls, [[10, 2_000]])

  // Reload from disk in a fresh cache instance with head advanced: only the reorg tail + new blocks are fetched.
  const second = mockRaw({ head: 2_050, serviceEvents: events })
  const cache2 = new VerifierEventCache(second.raw, path)
  const res2 = await cache2.serviceAudits(10, 'latest')
  assert.deepEqual(res2.map((e) => e.blockNumber), [50, 1_950, 2_020])
  assert.deepEqual(second.serviceCalls, [[2_000 - REORG_BLOCKS + 1, 2_050]])
})

test('VerifierEventCache discards disk cache when the chain block hash changes (reorg/fork reset)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-event-cache-fork-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = eventCachePath(dir, CONTRACT)

  const first = mockRaw({ head: 2_000, blockHashPrefix: '0xaa', serviceEvents: [serviceEvent(50)] })
  const cache1 = new VerifierEventCache(first.raw, path)
  assert.equal((await cache1.serviceAudits(10, 'latest')).length, 1)

  const logs: string[] = []
  const forked = mockRaw({ head: 2_050, blockHashPrefix: '0xbb', serviceEvents: [serviceEvent(60)] })
  const cache2 = new VerifierEventCache(forked.raw, path, (msg) => logs.push(msg))
  const res = await cache2.serviceAudits(10, 'latest')
  assert.deepEqual(res.map((e) => e.blockNumber), [60])
  assert.deepEqual(forked.serviceCalls, [[10, 2_050]], 'full rescan after chain mismatch')
  assert.ok(logs.some((line) => /another chain or an older fork/.test(line)))
})

test('VerifierEventCache invalidates cached AuditorRolesSet events when auditorRegistry swaps', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'antseed-event-cache-roles-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = eventCachePath(dir, CONTRACT)

  const first = mockRaw({ head: 2_000, auditorRegistryAddress: REGISTRY_1, roleEvents: [roleEvent(50, 1n)] })
  const cache1 = new VerifierEventCache(first.raw, path)
  assert.deepEqual((await cache1.auditorRolesSet(10, 'latest')).map((e) => e.blockNumber), [50])
  assert.deepEqual(first.roleCalls, [[10, 2_000]])

  const swapped = mockRaw({ head: 2_050, auditorRegistryAddress: REGISTRY_2, roleEvents: [roleEvent(70, 1n)] })
  const cache2 = new VerifierEventCache(swapped.raw, path)
  assert.deepEqual((await cache2.auditorRolesSet(10, 'latest')).map((e) => e.blockNumber), [70])
  assert.deepEqual(swapped.roleCalls, [[10, 2_050]], 'rescans roles when auditorRegistry address changes')
})

test('extractRevocationPoints records only nonce bumps and handles partial windows', () => {
  const events = [
    roleEvent(10, 0n, 1), // grant (no nonce bump)
    roleEvent(20, 1n, 0), // revoke (nonce 0 -> 1)
    roleEvent(30, 1n, 1), // re-grant (nonce stays 1)
    roleEvent(40, 2n, 1), // partial revoke of another role bit (nonce 1 -> 2)
  ]
  assert.deepEqual(extractRevocationPoints(events, true), [
    { blockNumber: 20, logIndex: 0 },
    { blockNumber: 40, logIndex: 0 },
  ])
  // Partial window starting at the first revocation (roleMask=0, nonce=1): detects both revocations.
  assert.deepEqual(extractRevocationPoints(events.slice(1), false), [
    { blockNumber: 20, logIndex: 0 },
    { blockNumber: 40, logIndex: 0 },
  ])
})
