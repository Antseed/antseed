import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AntseedNode, DHTNode, METADATA_VERSION, identityFromPrivateKeyHex, toPeerId } from '@antseed/node'
import { configFromObject } from '../config/loader.js'
import { BUYER_SNAPSHOT_MAX_AGE_MS, discoverNetwork, loadBuyerSnapshot } from './network-snapshot.js'

function buyerState(dirs: string[], lastSeen: number, metadataVersion?: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-snapshot-'))
  dirs.push(dir)
  const peer = { peerId: 'd'.repeat(40), providers: ['alpha'], capabilities: ['transport.webrtc.v1'], lastSeen, metadataVersion }
  writeFileSync(join(dir, 'buyer.state.json'), JSON.stringify({ state: 'connected', pid: process.pid, discoveredPeers: [peer] }))
  return dir
}

test('a buyer daemon\'s peer list is used only while its peers are recent, and not from a release that can\'t read long-context prices', async () => {
  const dirs: string[] = []
  try {
    assert.equal((await loadBuyerSnapshot(buyerState(dirs, Date.now(), METADATA_VERSION)))?.peers.length, 1)
    assert.equal(await loadBuyerSnapshot(buyerState(dirs, Date.now())), null)
    // A recycled PID or an idle daemon's old file never serves an old network.
    assert.equal(await loadBuyerSnapshot(buyerState(dirs, Date.now() - BUYER_SNAPSHOT_MAX_AGE_MS - 1_000, METADATA_VERSION)), null)
  } finally {
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
  }
})

test('live CLI discovery finds a loopback seller through an isolated local bootstrap node', async () => {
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
