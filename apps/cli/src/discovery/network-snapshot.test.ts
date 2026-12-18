import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { toPeerId, type PeerInfo } from '@antseed/node'
import { BUYER_SNAPSHOT_MAX_AGE_MS, discoverPeersIncluding, loadBuyerSnapshot } from './network-snapshot.js'

function buyerState(lastSeen: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-snapshot-'))
  const peer = { peerId: 'd'.repeat(40), providers: ['alpha'], capabilities: ['transport.webrtc.v1'], lastSeen }
  writeFileSync(join(dir, 'buyer.state.json'), JSON.stringify({ state: 'connected', pid: process.pid, discoveredPeers: [peer] }))
  return dir
}

test('a buyer daemon\'s peer list is used only while its peers are recent', async () => {
  assert.equal((await loadBuyerSnapshot(buyerState(Date.now())))?.peers.length, 1)
  // A recycled PID or an idle daemon's old file never serves an old network.
  assert.equal(await loadBuyerSnapshot(buyerState(Date.now() - BUYER_SNAPSHOT_MAX_AGE_MS - 1_000)), null)
})

test('a seller reading its own standing is looked up directly when the bounded scan misses it', async () => {
  const trust = (score: number) => ({ score }) as PeerInfo['trust']
  const peer = (digit: string, extra: Partial<PeerInfo> = {}): PeerInfo => ({ peerId: toPeerId(digit.repeat(40)), providers: ['alpha'], lastSeen: 1, ...extra })
  const me = peer('a', { trust: trust(7) })
  const lookups: unknown[] = []
  const node = (scan: PeerInfo[], found: () => Promise<PeerInfo | null>) => ({
    discoverPeers: async () => scan,
    findPeer: async (id: string, options?: object) => { lookups.push([id, options]); return found() },
  })

  assert.deepEqual(await discoverPeersIncluding(node([peer('b')], async () => me), { includePeerId: me.peerId }), [me, peer('b')])
  assert.deepEqual(lookups, [[me.peerId, { awaitExternalVerification: true }]])
  // Found by both: listed once, the scan's row when it is scored (it reuses the lookup's identity checks).
  const scannedMe = peer('a', { trust: trust(8) })
  assert.deepEqual(await discoverPeersIncluding(node([peer('b'), scannedMe], async () => me), { includePeerId: me.peerId }), [scannedMe, peer('b')])
  // The lookup's chain read failed but the scan's retry did not: the scored scan row stays.
  assert.deepEqual(await discoverPeersIncluding(node([scannedMe], async () => peer('a')), { includePeerId: me.peerId }), [scannedMe])
  // The scan's read failed: the scored direct row wins.
  assert.deepEqual(await discoverPeersIncluding(node([peer('a')], async () => me), { includePeerId: me.peerId }), [me])
  // Not found, or a failed lookup: the scan still serves the view.
  assert.deepEqual(await discoverPeersIncluding(node([peer('b')], async () => null), { includePeerId: me.peerId }), [peer('b')])
  assert.deepEqual(await discoverPeersIncluding(node([peer('b')], async () => { throw new Error('dht down') }), { includePeerId: me.peerId }), [peer('b')])
  lookups.length = 0
  await discoverPeersIncluding(node([peer('b')], async () => me))
  assert.deepEqual(lookups, [], 'network browse looks nobody up')
})
