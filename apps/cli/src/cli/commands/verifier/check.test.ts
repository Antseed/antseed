import assert from 'node:assert/strict'
import test from 'node:test'
import { Command } from 'commander'
import type { ModelAuditedEvent } from '@antseed/node/payments'
import { createCheckEndpoint, findLatestPublishedAudit, latestPublishedAudit, registerVerifierCheckCommand, resolveCheckFromBlock } from './check.js'

function event(blockNumber: number, logIndex: number, evidenceUri: string): ModelAuditedEvent {
  return {
    modelHash: `0x${'1'.repeat(64)}`,
    auditor: '0x0000000000000000000000000000000000000001',
    epoch: 1n,
    evidenceHash: `0x${'2'.repeat(64)}`,
    evidenceUri,
    resultCount: 1,
    blockNumber,
    logIndex,
    transactionHash: `0x${'3'.repeat(64)}`,
  }
}

test('latestPublishedAudit picks the newest audit that published evidence to IPFS', () => {
  const latest = latestPublishedAudit([
    event(10, 1, 'ipfs://older'),
    event(12, 0, 'ipfs://newer'),
    event(12, 3, 'ipfs://newest'),
    event(20, 0, ''),
  ])
  assert.equal(latest?.evidenceUri, 'ipfs://newest')
  assert.equal(latestPublishedAudit([event(5, 0, '')]), null)
})

test('findLatestPublishedAudit scans backward from head and stops on the first window with an IPFS audit', async () => {
  const queried: Array<[number, number]> = []
  const logs = [
    event(105, 0, 'ipfs://old'),
    event(185, 1, 'ipfs://latest'),
    event(195, 0, ''), // unpublished audit in newest window must not stop scan
  ]
  const found = await findLatestPublishedAudit({
    latestBlockNumber: async () => 200n,
    queryModelAudits: async (_filter, from, to) => {
      queried.push([from, to])
      return logs.filter((entry) => entry.blockNumber >= from && entry.blockNumber <= to)
    },
    modelHash: `0x${'1'.repeat(64)}`,
    floorBlock: 100,
    windowSize: 10,
  })
  assert.equal(found?.evidenceUri, 'ipfs://latest')
  // Stops after checking [191, 200] and [181, 190], never scanning down to 100.
  assert.deepEqual(queried, [[191, 200], [181, 190]])

  // Respects floorBlock when no published audit exists in range.
  const emptyQueried: Array<[number, number]> = []
  const missing = await findLatestPublishedAudit({
    latestBlockNumber: async () => 200n,
    queryModelAudits: async (_filter, from, to) => {
      emptyQueried.push([from, to])
      return []
    },
    modelHash: `0x${'1'.repeat(64)}`,
    floorBlock: 185,
    windowSize: 10,
  })
  assert.equal(missing, null)
  assert.deepEqual(emptyQueried, [[191, 200], [185, 190]])
})

test('createCheckEndpoint supports openai and anthropic protocols only', () => {
  assert.equal(createCheckEndpoint('openai', 'https://api.example.test/v1', 'key').label.includes('api.example.test'), true)
  assert.ok(createCheckEndpoint('anthropic', 'https://api.example.test/v1', undefined))
  assert.throws(() => createCheckEndpoint('grpc', 'https://api.example.test/v1', undefined), /unsupported --protocol/)
})

test('resolveCheckFromBlock requires --from-block or a configured deploy block', () => {
  assert.equal(resolveCheckFromBlock(undefined, 12345), 12345)
  assert.equal(resolveCheckFromBlock('500', undefined), 500)
  assert.throws(() => resolveCheckFromBlock('-1', 100), /invalid --from-block/)
  assert.throws(
    () => resolveCheckFromBlock(undefined, undefined),
    /verificationV2DeployBlock.*--from-block.*--audit/,
  )
  const verifier = new Command('verifier')
  registerVerifierCheckCommand(verifier)
  const check = verifier.commands.find((c) => c.name() === 'check')!
  assert.ok(check.options.some((opt) => opt.long === '--from-block'))
})
