import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'ethers'
import { ACTIVITY_STATE_RULE, getServiceMetadataId } from '@antseed/node/payments'
import type { AntseedConfig } from '../../../config/types.js'
import { VerifierConfigSchema } from '../../../verifier/config-schema.js'
import { verifierRulesHash } from '../../../verifier/verifier-compat.js'
import { createProgram } from '../../program.js'
import { createActivityAuditsClient, requireCryptoConfig } from '../../payment-utils.js'
import {
  DEFAULT_ACTIVITY_MODULES,
  activityPeersFromBuyer,
  defaultBuyerUrl,
  parseAgentList,
  parseEpoch,
  parseStateRule,
  probeCandidates,
  resolveActivityModules,
  selectPendingToSubmit,
} from './activity.js'
import { activityQuorumConfigured, parseRewardsAudit, describeRewardSettings } from './rewards.js'
import { epochBlocks } from '../../../verifier/activity/settlements.js'
import { selectTopServices } from '../../../verifier/activity/top-services.js'

function config(overrides: Partial<AntseedConfig> = {}): AntseedConfig {
  return { buyer: { proxyPort: 8377 }, ...overrides } as AntseedConfig
}

test('registers the activity subcommands beside the KBF ones', () => {
  const verifier = createProgram().commands.find((command) => command.name() === 'verifier')!
  const activity = verifier.commands.find((command) => command.name() === 'activity')!
  assert.deepEqual(activity.commands.map((command) => command.name()).sort(), ['assignment', 'run', 'status', 'submit'])
  for (const kbf of ['run', 'assignment', 'submit', 'status', 'rewards']) {
    assert.ok(verifier.commands.some((command) => command.name() === kbf), `KBF ${kbf} stays`)
  }
  const rewards = verifier.commands.find((command) => command.name() === 'rewards')!
  const audit = rewards.options.find((option) => option.long === '--audit')!
  assert.equal(audit.defaultValue, 'kbf', 'rewards stay KBF unless asked')
})

test('parses agent lists, epochs and state rules', () => {
  assert.deepEqual(parseAgentList('12, 7,12'), [7n, 12n])
  assert.throws(() => parseAgentList('0'), /invalid agent id/)
  assert.throws(() => parseAgentList('x'), /invalid agent id/)
  assert.throws(() => parseAgentList(' , '), /at least one/)
  assert.equal(parseEpoch(' 14 '), 14n)
  assert.throws(() => parseEpoch('-1'), /invalid epoch/)
  assert.equal(parseStateRule('captive'), ACTIVITY_STATE_RULE.CAPTIVE_BASE)
  assert.equal(parseStateRule('Established-Buyers'), ACTIVITY_STATE_RULE.ESTABLISHED_BUYERS)
  assert.throws(() => parseStateRule('quorum'), /captive or established/)
})

test('parses --audit for rewards', () => {
  assert.deepEqual(parseRewardsAudit(undefined), ['kbf'])
  assert.deepEqual(parseRewardsAudit('KBF'), ['kbf'])
  assert.deepEqual(parseRewardsAudit('quorum'), ['quorum'])
  assert.deepEqual(parseRewardsAudit('all'), ['kbf', 'quorum'])
  assert.throws(() => parseRewardsAudit('state'), /kbf, quorum or all/)
  assert.match(describeRewardSettings({ rewardsStartEpoch: 3n, shareBps: 1_000, maxAuditorShareBps: 500 }, 'Activity quorum'), /Activity quorum share 10%/)
})

test('reads module slots and the buyer URL from verifier.activity, with defaults', () => {
  assert.deepEqual(resolveActivityModules(config()), DEFAULT_ACTIVITY_MODULES)
  const custom = config({ verifier: { activity: { quorumModule: 4, buyerUrl: 'http://127.0.0.1:9000' } } } as Partial<AntseedConfig>)
  assert.deepEqual(resolveActivityModules(custom), { ...DEFAULT_ACTIVITY_MODULES, quorum: 4 })
  assert.equal(defaultBuyerUrl(custom), 'http://127.0.0.1:9000')
  assert.equal(defaultBuyerUrl(config()), 'http://127.0.0.1:8377')
})

test('verifier.activity validates and leaves the KBF rules hash alone', () => {
  const before = verifierRulesHash()
  assert.equal(VerifierConfigSchema.safeParse({ activity: { buyerIdentity: 'probe', topServices: 3, quorumModule: 1 } }).success, true)
  assert.equal(VerifierConfigSchema.safeParse({ activity: { topServices: 0 } }).success, false)
  assert.equal(VerifierConfigSchema.safeParse({ activity: { unknownKey: true } }).success, false)
  assert.equal(verifierRulesHash(), before)
})

test('reads sellers from the buyer\'s peer list', () => {
  const peerId = 'ab'.repeat(20)
  const peers = activityPeersFromBuyer([
    {
      peerId,
      onChainAgentId: 7,
      providerPricing: { openai: { services: { 'Model-B': {}, 'model-a': {} } }, other: { services: { 'model-a': {} } } },
    },
    { peerId: 'not-an-address', onChainAgentId: 8 },
    { peerId: 'cd'.repeat(20), onChainAgentId: null },
  ])
  assert.deepEqual(peers, [
    { peerId, seller: getAddress(`0x${peerId}`), agentId: 7n, services: ['Model-B', 'model-a'] },
    { peerId: 'cd'.repeat(20), seller: getAddress(`0x${'cd'.repeat(20)}`), agentId: null, services: [] },
  ])
})

test('probes advertised services by revenue, then the other advertised services in name order', () => {
  const id = (name: string) => getServiceMetadataId(name).toLowerCase()
  const top = [
    { service: null, serviceId: id('gone'), serviceHash: null, revenue: 9n },
    { service: 'model-b', serviceId: id('model-b'), serviceHash: null, revenue: 5n },
  ]
  assert.deepEqual(probeCandidates(top, ['model-a', 'model-b'], 3).map((entry) => entry.service), ['model-b', 'model-a'])
  assert.deepEqual(probeCandidates([], ['model-a', 'model-b', 'model-c'], 2).map((entry) => entry.service), ['model-a', 'model-b'])
})

test('delisted top earners do not take probe slots from advertised ones', () => {
  const advertised = ['model-3', 'model-4', 'model-5', 'model-6']
  const revenue = new Map([
    ['model-1', 900n], ['model-2', 800n], ['model-3', 700n], ['model-4', 600n], ['model-5', 500n],
  ].map(([name, amount]) => [getServiceMetadataId(name as string).toLowerCase(), amount as bigint]))
  const ranking = selectTopServices(revenue, advertised, Number.POSITIVE_INFINITY)
  assert.deepEqual(probeCandidates(ranking, advertised, 3).map((entry) => entry.service), ['model-3', 'model-4', 'model-5'])
})

test('submits only the chosen agents, and one --evidence-uri for at most one BAD', () => {
  const entry = (agentId: string, verdict: string, submittedTx?: string) => ({ record: { agentId, verdict, ...(submittedTx ? { submittedTx } : {}) } })
  const pending = [entry('7', 'BAD'), entry('8', 'BAD'), entry('9', 'GOOD'), entry('10', 'GOOD', '0xtx')]
  assert.deepEqual(selectPendingToSubmit(pending, null, undefined).map((item) => item.record.agentId), ['7', '8', '9'])
  assert.deepEqual(selectPendingToSubmit(pending, [8n, 9n], undefined).map((item) => item.record.agentId), ['8', '9'])
  assert.throws(() => selectPendingToSubmit(pending, null, 'ipfs://bafyexample'), /2 BAD outcomes.*--agents/)
  assert.deepEqual(selectPendingToSubmit(pending, [7n], 'ipfs://bafyexample').map((item) => item.record.agentId), ['7'])
})

test('reads epoch blocks from the store when both boundaries are recorded, else from block times', async () => {
  const provider = {
    getBlockNumber: async () => 100,
    getBlock: async (n: number) => ({ timestamp: n * 10 }) as never,
  }
  const recorded = { epochPeriod: async () => ({ startBlock: 40, endBlock: 59 }) }
  assert.deepEqual(await epochBlocks(recorded, provider, 3n, { startedAt: 0, endsAt: 1 }), { fromBlock: 40, toBlock: 59 })
  const open = { epochPeriod: async () => ({ startBlock: 40, endBlock: 0 }) }
  assert.deepEqual(await epochBlocks(open, provider, 3n, { startedAt: 300, endsAt: 500 }), { fromBlock: 30, toBlock: 49 })
  const failing = { epochPeriod: async () => { throw new Error('rpc down') } }
  assert.deepEqual(await epochBlocks(failing, provider, 3n, { startedAt: 300, endsAt: 500 }), { fromBlock: 30, toBlock: 49 })
})

test('--audit all includes quorum audits only when both activity addresses resolve', () => {
  const crypto = { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1' }
  const withCrypto = (extra: Record<string, string>) => ({ payments: { crypto: { ...crypto, ...extra } } }) as unknown as AntseedConfig
  assert.equal(activityQuorumConfigured(withCrypto({})), false)
  assert.equal(activityQuorumConfigured(withCrypto({ activityQuorumAuditsAddress: '0x' + '33'.repeat(20) })), false, 'no store: skipped, not a crash')
  assert.equal(activityQuorumConfigured(withCrypto({
    activityStoreAddress: '0x' + '11'.repeat(20), activityQuorumAuditsAddress: '0x' + '33'.repeat(20),
  })), true)
})

test('floors scans at the built-in deploy blocks, and not for custom contracts', () => {
  const builtIn = requireCryptoConfig({ payments: { crypto: { chainId: 'base-mainnet' } } } as unknown as AntseedConfig)
  assert.equal(typeof builtIn.channelsDeployBlock, 'number')
  assert.equal(typeof builtIn.usageAccountingDeployBlock, 'number')
  const custom = requireCryptoConfig({
    payments: { crypto: { chainId: 'base-mainnet', channelsContractAddress: '0x' + '55'.repeat(20), usageAccountingAddress: '0x' + '66'.repeat(20) } },
  } as unknown as AntseedConfig)
  assert.equal(custom.channelsDeployBlock, undefined)
  assert.equal(custom.usageAccountingDeployBlock, undefined)
})

test('the activity client needs a configured store and takes the activity addresses from the crypto config', () => {
  const crypto = { chainId: 'base-local', rpcUrl: 'http://127.0.0.1:1' }
  assert.throws(() => createActivityAuditsClient({ payments: { crypto } } as unknown as AntseedConfig), /activityStoreAddress/)
  const client = createActivityAuditsClient({
    payments: {
      crypto: {
        ...crypto,
        activityStoreAddress: '0x' + '11'.repeat(20),
        activityStateAuditsAddress: '0x' + '22'.repeat(20),
        activityQuorumAuditsAddress: '0x' + '33'.repeat(20),
      },
    },
  } as unknown as AntseedConfig)
  assert.equal(client.storeAddress, getAddress('0x' + '11'.repeat(20)))
  assert.equal(client.stateAuditsAddress, getAddress('0x' + '22'.repeat(20)))
  assert.equal(client.quorumAuditsAddress, getAddress('0x' + '33'.repeat(20)))
})
