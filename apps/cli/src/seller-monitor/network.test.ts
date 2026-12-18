import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { toPeerId, type PeerInfo } from '@antseed/node'
import type { NetworkSnapshot } from '../discovery/network-snapshot.js'
import { loadSellerOnlyNetwork, type SellerNetworkReads } from './network.js'

const peer = (digit: string): PeerInfo => ({ peerId: toPeerId(digit.repeat(40)), providers: ['alpha'], lastSeen: 1 })
const ME = 'a'.repeat(40)

function setup(buyer: NetworkSnapshot | null, found: PeerInfo | null) {
  const dir = mkdtempSync(join(tmpdir(), 'seller-network-'))
  writeFileSync(join(dir, 'config.json'), '{}')
  const calls: string[] = []
  const reads: SellerNetworkReads = {
    buyerSnapshot: async () => buyer,
    discover: async (_config, options) => { calls.push(`discover ${options.includePeerId ?? '-'}`); return { peers: [peer('c')], onChainStatsRefreshedAt: null, sourceLabel: 'live DHT discovery' } },
    lookup: async (_config, peerId) => { calls.push(`lookup ${peerId}`); return found },
  }
  return { options: { dataDir: dir, configPath: join(dir, 'config.json'), peerId: ME }, reads, calls }
}

const ids = (rows: Array<Record<string, unknown>>) => rows.map((row) => String(row['peerId'])[0])

test('a buyer daemon\'s list that lacks this seller gets it from a direct lookup; the rest is reused', async () => {
  const buyer = { peers: [peer('b')], onChainStatsRefreshedAt: null, sourceLabel: 'buyer daemon (pid 1)' }
  const missing = setup(buyer, peer('a'))
  const load = await loadSellerOnlyNetwork(missing.options, missing.reads)
  assert.deepEqual([ids(load.rows), load.source, missing.calls], [['a', 'b'], 'buyer daemon (pid 1)', [`lookup ${ME}`]])

  const offline = setup(buyer, null)
  assert.deepEqual(ids((await loadSellerOnlyNetwork(offline.options, offline.reads)).rows), ['b'])

  const listed = setup({ ...buyer, peers: [peer('b'), peer('a')] }, null)
  await loadSellerOnlyNetwork(listed.options, listed.reads)
  assert.deepEqual(listed.calls, [], 'already listed: no lookup')

  const noBuyer = setup(null, null)
  assert.deepEqual(ids((await loadSellerOnlyNetwork(noBuyer.options, noBuyer.reads)).rows), ['c'])
  assert.deepEqual(noBuyer.calls, [`discover ${ME}`], 'the discovery pass looks this seller up itself')
})
