import assert from 'node:assert/strict'
import test from 'node:test'
import { Wallet, getAddress } from 'ethers'
import { ACTIVITY_STATE_RULE, ACTIVITY_VERDICT, type ActivityStateRule } from '@antseed/node/payments'
import { buildStateWitness, submitStateWitness, type StateAuditWriter } from './state-witness.js'

const AGENT = 7n
const addr = (byte: string) => getAddress('0x' + byte.repeat(20))

function accrued(buyer: string, agentId: bigint, buyerPoints: bigint, epoch = 12n) {
  return { epoch, buyer, agentId, buyerPoints }
}

test('sorts buyers ascending by address, merges repeats and drops buyers without points', () => {
  const witness = buildStateWitness({
    rule: ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS,
    epoch: 12,
    agentId: AGENT,
    epochLogs: [
      accrued(addr('cc'), AGENT, 5n),
      accrued(addr('0a'), AGENT, 1n),
      accrued(addr('cc'), AGENT, 2n),
      accrued(addr('5b'), AGENT, 0n),
      accrued(addr('99'), 8n, 9n),
      accrued(addr('77'), AGENT, 3n, 11n),
    ],
    operatorMode: false,
  })
  assert.deepEqual(witness.buyers.map((entry) => entry.buyer), [addr('0a'), addr('cc')])
})

test('lists other agents ascending without the audited agent', () => {
  const witness = buildStateWitness({
    rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE,
    epoch: 12,
    agentId: AGENT,
    epochLogs: [accrued(addr('11'), AGENT, 5n)],
    otherAgentLogs: [
      { buyer: addr('11'), agentId: 103n },
      { buyer: addr('11'), agentId: AGENT },
      { buyer: addr('11'), agentId: 101n },
      { buyer: addr('11'), agentId: 103n },
      { buyer: addr('11'), agentId: 0n },
      { buyer: addr('22'), agentId: 101n },
    ],
    operatorMode: true,
  })
  assert.deepEqual(witness.buyers, [{ buyer: addr('11'), otherGoodAgents: [101n, 103n] }])
})

test('leaves captive lists empty for a stager that is not a witness operator', () => {
  const witness = buildStateWitness({
    rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE,
    epoch: 12,
    agentId: AGENT,
    epochLogs: [accrued(addr('11'), AGENT, 5n)],
    otherAgentLogs: [{ buyer: addr('11'), agentId: 101n }],
    operatorMode: false,
  })
  assert.deepEqual(witness.buyers[0]!.otherGoodAgents, [])
})

test('splits the witness into chunks that keep the order across chunks', () => {
  const epochLogs = Array.from({ length: 95 }, (_, i) => accrued(getAddress('0x' + (i + 1).toString(16).padStart(40, '0')), AGENT, 1n))
  const witness = buildStateWitness({ rule: ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS, epoch: 12, agentId: AGENT, epochLogs: [...epochLogs].reverse(), operatorMode: false, chunkSize: 40 })
  assert.deepEqual(witness.chunks.map((chunk) => chunk.length), [40, 40, 15])
  const flat = witness.chunks.flat().map((entry) => BigInt(entry.buyer))
  assert.ok(flat.every((value, i) => i === 0 || value > flat[i - 1]!), 'strictly ascending across chunks')
  assert.throws(() => buildStateWitness({ rule: ACTIVITY_STATE_RULE.NONE, epoch: 1, agentId: 1, epochLogs: [], operatorMode: false }), /No witness/)
  assert.throws(() => buildStateWitness({ rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE, epoch: 1, agentId: 1, epochLogs: [], operatorMode: false, chunkSize: 0 }), /chunk size/)
})

function recordingWriter(failChunk?: number) {
  const calls: string[] = []
  let chunk = 0
  const writer: StateAuditWriter = {
    stageStateAudit: async () => { calls.push('stage'); return { txHash: '0xstage', subId: '0x' + '5a'.repeat(32) } },
    simulateWitnessChunk: async (_from: string, _rule: ActivityStateRule, _subId: string, buyers: readonly string[]) => {
      chunk += 1
      calls.push(`simulate:${buyers.length}`)
      if (chunk === failChunk) throw new Error('BuyerNotActive')
    },
    addWitnessChunk: async (_signer, _rule, _subId, buyers) => { calls.push(`chunk:${buyers.length}`); return `0xchunk${calls.length}` },
    simulateFinalize: async () => { calls.push('simulate-finalize'); return { verdict: ACTIVITY_VERDICT.BAD, tier: 1 } },
    finalizeStateAudit: async () => { calls.push('finalize'); return '0xfinal' },
  }
  return { writer, calls }
}

test('stages, simulates each chunk before sending it, then finalizes', async () => {
  const epochLogs = Array.from({ length: 5 }, (_, i) => accrued(getAddress('0x' + (i + 1).toString(16).padStart(40, '0')), AGENT, 1n))
  const witness = buildStateWitness({ rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE, epoch: 12, agentId: AGENT, epochLogs, operatorMode: false, chunkSize: 2 })
  const { writer, calls } = recordingWriter()
  const result = await submitStateWitness({ client: writer, signer: Wallet.createRandom(), from: addr('ee'), witness, moduleIdx: 0 })
  assert.deepEqual(calls, ['stage', 'simulate:2', 'chunk:2', 'simulate:2', 'chunk:2', 'simulate:1', 'chunk:1', 'simulate-finalize', 'finalize'])
  assert.equal(result.verdict, ACTIVITY_VERDICT.BAD)
  assert.equal(result.transactions.length, 5)
})

test('sends nothing more once a chunk fails its simulation', async () => {
  const epochLogs = Array.from({ length: 4 }, (_, i) => accrued(getAddress('0x' + (i + 1).toString(16).padStart(40, '0')), AGENT, 1n))
  const witness = buildStateWitness({ rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE, epoch: 12, agentId: AGENT, epochLogs, operatorMode: false, chunkSize: 2 })
  const { writer, calls } = recordingWriter(2)
  await assert.rejects(
    submitStateWitness({ client: writer, signer: Wallet.createRandom(), from: addr('ee'), witness, moduleIdx: 0 }),
    /chunk 2\/2 would revert.*BuyerNotActive/,
  )
  assert.deepEqual(calls, ['stage', 'simulate:2', 'chunk:2', 'simulate:2'])
})

test('refuses an empty witness before staging', async () => {
  const witness = buildStateWitness({ rule: ACTIVITY_STATE_RULE.CAPTIVE_BASE, epoch: 12, agentId: AGENT, epochLogs: [], operatorMode: false })
  const { writer, calls } = recordingWriter()
  await assert.rejects(submitStateWitness({ client: writer, signer: Wallet.createRandom(), from: addr('ee'), witness, moduleIdx: 0 }), /no buyers/)
  assert.deepEqual(calls, [])
})
