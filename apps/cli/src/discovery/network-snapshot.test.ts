import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntseedNode, DHTNode, identityFromPrivateKeyHex, toPeerId } from '@antseed/node'
import { computeBuyerDiscoveryScope } from '../config/buyer-network.js'
import { configFromObject } from '../config/loader.js'
import { BUYER_SNAPSHOT_MAX_AGE_MS, discoverNetwork, loadBuyerSnapshot } from './network-snapshot.js'

function buyerState(dirs: string[], lastSeen: number, scope?: string, extra: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-snapshot-'))
  dirs.push(dir)
  const peer = { peerId: 'd'.repeat(40), providers: ['alpha'], capabilities: ['transport.webrtc.v1'], lastSeen }
  const payload: Record<string, unknown> = {
    state: 'connected',
    pid: process.pid,
    discoveredPeers: [peer],
    peersUpdatedAt: lastSeen,
    ...(scope
      ? {
        scopedDiscoveredPeers: {
          version: 1,
          scope,
          peers: [peer],
          updatedAt: lastSeen,
        },
      }
      : {}),
    ...extra,
  }
  writeFileSync(join(dir, 'buyer.state.json'), JSON.stringify(payload))
  return dir
}

test('a buyer daemon\'s peer list is used only while its peers are recent and match the active discovery scope', async () => {
  const dirs: string[] = []
  try {
    assert.equal((await loadBuyerSnapshot(buyerState(dirs, Date.now())))?.peers.length, 1)
    // A recycled PID or an idle daemon's old file never serves an old network.
    assert.equal(await loadBuyerSnapshot(buyerState(dirs, Date.now() - BUYER_SNAPSHOT_MAX_AGE_MS - 1_000)), null)

    const publicScope = computeBuyerDiscoveryScope({ bootstrapNodes: [] })
    const isolatedScope = computeBuyerDiscoveryScope({
      bootstrapNodes: ['127.0.0.1:16881'],
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
    })
    const publicDir = buyerState(dirs, Date.now(), publicScope.scope)
    assert.equal((await loadBuyerSnapshot(publicDir, publicScope))?.peers.length, 1)
    assert.equal(await loadBuyerSnapshot(publicDir, isolatedScope), null)
    // Legacy unscoped caches (missing scopedDiscoveredPeers, even with a stale top-level discoveryScope) are rejected.
    const unscopedDir = buyerState(dirs, Date.now(), undefined, { discoveryScope: isolatedScope.scope })
    assert.equal(await loadBuyerSnapshot(unscopedDir, isolatedScope), null)
    assert.equal(await loadBuyerSnapshot(unscopedDir, publicScope), null)
    // Downgraded buyer overwriting discoveredPeers / peersUpdatedAt invalidates the stale scoped envelope.
    const now = Date.now()
    const downgradedDir = buyerState(dirs, now, isolatedScope.scope, {
      discoveredPeers: [{ peerId: 'e'.repeat(40), providers: ['openai'], lastSeen: now }],
      peersUpdatedAt: now + 5_000,
    })
    assert.equal(await loadBuyerSnapshot(downgradedDir, isolatedScope), null)
    // Callers may override maxPeerAgeMs (e.g., `network peer` passes null to use carry-forward TTL).
    const olderPublicDir = buyerState(dirs, Date.now() - BUYER_SNAPSHOT_MAX_AGE_MS - 1_000, publicScope.scope)
    assert.equal(await loadBuyerSnapshot(olderPublicDir, publicScope), null)
    assert.equal((await loadBuyerSnapshot(olderPublicDir, publicScope, { maxPeerAgeMs: null }))?.peers.length, 1)
  } finally {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  }
})

test('live CLI discovery honors isolated local network settings without contacting official bootstrap nodes', async () => {
  const bootstrap = new DHTNode({
    peerId: toPeerId('0'.repeat(40)),
    port: 0,
    bindHost: '127.0.0.1',
    bootstrapNodes: [],
    reannounceIntervalMs: 60_000,
    operationTimeoutMs: 500,
    allowPrivateIPs: true,
  })
  const sellerDir = await mkdtemp(join(tmpdir(), 'cli-isolated-seller-'))
  let seller: AntseedNode | undefined
  try {
    await bootstrap.start()
    const bootstrapAddr = `127.0.0.1:${bootstrap.getPort()}`
    seller = new AntseedNode({
      role: 'seller',
      dataDir: sellerDir,
      identity: identityFromPrivateKeyHex('11'.repeat(32)),
      dhtPort: 0,
      signalingPort: 0,
      bindHost: '127.0.0.1',
      natTraversal: false,
      bootstrapNodes: [{ host: '127.0.0.1', port: bootstrap.getPort() }],
      noOfficialBootstrap: true,
      allowPrivateIPs: true,
      dhtOperationTimeoutMs: 500,
      relayer: { enabled: false },
    })
    seller.registerProvider({
      name: 'local-llm',
      services: ['test-model'],
      pricing: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } },
      maxConcurrency: 1,
      getCapacity: () => ({ current: 0, max: 1 }),
      handleRequest: async () => { throw new Error('unused') },
    })
    await seller.start()

    const isolatedConfig = configFromObject({
      network: {
        bootstrapNodes: [bootstrapAddr],
        bindHost: '127.0.0.1',
        natTraversal: false,
        noOfficialBootstrap: true,
        allowPrivateIPs: true,
        dhtOperationTimeoutMs: 500,
      },
    })
    isolatedConfig.payments.crypto = undefined

    let found = false
    const deadline = Date.now() + 8_000
    while (!found && Date.now() < deadline) {
      const snapshot = await discoverNetwork(isolatedConfig, { rpcSource: 'test-isolated' })
      const peer = snapshot.peers.find((p) => p.peerId === seller!.peerId)
      if (peer) {
        assert.equal(peer.publicAddress, `127.0.0.1:${seller.signalingPort}`)
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    assert.equal(found, true, 'expected isolated discoverNetwork to find local loopback seller')
  } finally {
    await seller?.stop().catch(() => {})
    await bootstrap.stop().catch(() => {})
    await rm(sellerDir, { recursive: true, force: true })
  }
})
