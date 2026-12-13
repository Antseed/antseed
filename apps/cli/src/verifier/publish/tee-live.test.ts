import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { getAddress, type AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import type { PeerInfo } from '@antseed/node'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { teeControlFileName, type TeeEvidence } from '@antseed/node/tee-status'
import { attestTeeFromProxy, type TeeCheckRecordV1 } from './tee-live.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const OWNER = getAddress('0x' + '9'.repeat(40))
const DIGEST = 'ab'.repeat(32)
const PEER = 'a'.repeat(40)
const TOKEN = 'f'.repeat(64)
/** The current epoch began at this second; the checks below are made after it unless they say otherwise. */
const EPOCH_START_SEC = 1_000n

const NODE_CLAIM = `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)`
const passing = (): Partial<TeeEvidence> => ({
  sellerNodeVerified: true,
  claims: [
    { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: NODE_CLAIM },
    { claim: 'antseed-verifier:seller-bound', ok: true },
  ],
})

/** A TEE contract with a live attestation for agent 7; it counts what is simulated and sent. */
function fakeSuite(live = true) {
  const calls = { simulated: 0, sent: [] as Array<{ level: number; imageDigest: string; evidenceHash: string }> }
  const suite = {
    agentOwner: async () => OWNER,
    auditorRegistry: { payoutOfAt: async () => SELF, canActAt: async () => true },
    registry: { epochStartTime: async () => EPOCH_START_SEC },
    tee: {
      currentEpoch: async () => 9n,
      currentRound: async () => 2n,
      latestAttestation: async () => ({}),
      isTeeVerified: async () => live,
      hasReported: async () => false,
      simulateAttestation: async () => { calls.simulated += 1 },
      submitTeeAttestation: async (_signer: unknown, input: { level: number; imageDigest: string; evidenceHash: string }) => {
        calls.sent.push(input)
        return { hash: '0x' + '01'.repeat(32) }
      },
      errorName: () => null,
    },
  } as unknown as VerificationV2Suite
  return { suite, calls }
}
const signer = { getAddress: async () => SELF } as unknown as AbstractSigner

/**
 * A buyer proxy's verification check route: it answers `POST /_antseed/verification/check` with the evidence the test
 * gives it, refusing a request without the token or with an Origin header as the real route does.
 */
async function fakeProxy(t: TestContext, answer: () => { status: number; body: unknown }) {
  const requests: Array<{ authorization?: string; origin?: string; body: unknown; path?: string }> = []
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ authorization: req.headers.authorization, origin: req.headers.origin, body: JSON.parse(raw), path: req.url })
    const reply = req.headers.authorization === `Bearer ${TOKEN}` && req.headers.origin === undefined
      ? answer()
      : { status: 403, body: { error: 'Local verification authorization required' } }
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port
  const dataDir = await mkdtemp(join(tmpdir(), 'tee-live-'))
  await writeFile(join(dataDir, teeControlFileName(port)), JSON.stringify({ token: TOKEN, sessionId: 'session', port }))
  const peer: PeerInfo = { peerId: PEER as PeerInfo['peerId'], lastSeen: Date.now(), providers: ['example'], onChainAgentId: 7 }
  const loadSnapshot = async () => ({ baseUrl: `http://127.0.0.1:${port}`, statePath: join(dataDir, 'buyer.state.json'), pid: process.pid, peers: [peer] })
  return { dataDir, requests, loadSnapshot }
}

const snapshotOf = (evidence: Partial<TeeEvidence>) => ({
  status: 200,
  body: {
    sessionId: 'session', verificationEnabled: true,
    evidence: [{ peerId: PEER, verifierId: 'antseed-verifier', fingerprint: 'x', checkedAt: Date.now(), expiresAt: Date.now() + 60_000, sellerNodeVerified: false, claims: [], ...evidence }],
  },
})

test('a live proxy check that attests the seller node goes through teeLevelFromVerify and reports NODE for its agent', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const { suite, calls } = fakeSuite()
  const evidenceDir = join(proxy.dataDir, 'evidence')
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir, peerId: `0x${PEER.toUpperCase()}`, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(result.agentId, 7n)
  assert.deepEqual(proxy.requests.map((request) => [request.path, request.body]), [['/_antseed/verification/check', { peerId: PEER }]])
  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0]!.level, TEE_LEVEL.NODE)
  assert.equal(calls.sent[0]!.imageDigest, `0x${DIGEST}`)
  // The report's evidence hash names the record saved under the evidence dir.
  const saved = JSON.parse(await readFile(result.recordPath!, 'utf8')) as TeeCheckRecordV1
  assert.ok(result.recordPath!.startsWith(join(evidenceDir, 'tee')))
  assert.equal(calls.sent[0]!.evidenceHash, canonicalHashBytes32(saved))
  assert.equal(saved.agentId, '7')
  assert.equal(saved.epoch, '9')
  assert.equal(saved.owner, OWNER)
  assert.equal(saved.inconclusive, false)
  assert.equal(saved.reason, 'node attested; provider TDX and GPU confidential computing not attested')
})

test('a live proxy check that could not reach the seller is inconclusive and sends nothing', async (t) => {
  for (const evidence of [
    // The verifier threw (the proxy marks the check unavailable).
    { unavailable: true, reason: 'verify error: verification timed out after 30000ms' },
    // The seller's attestation route failed: the node claim names a transport failure.
    { claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'attestation request failed: connect ECONNREFUSED' }] },
    // No node claim at all.
    { claims: [] },
  ] satisfies Array<Partial<TeeEvidence>>) {
    const proxy = await fakeProxy(t, () => snapshotOf(evidence))
    const { suite, calls } = fakeSuite()
    const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
    assert.equal(result.status, 'skipped', JSON.stringify(evidence))
    assert.match(result.reason, /inconclusive/)
    assert.equal(result.record?.inconclusive, true)
    assert.equal(calls.simulated, 0)
    assert.equal(calls.sent.length, 0)
  }
})

test("a proxy verdict from before the current epoch began is inconclusive: the proxy keeps a pass for a day", async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf({ ...passing(), checkedAt: Number(EPOCH_START_SEC) * 1_000 - 1 }))
  const { suite, calls } = fakeSuite()
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'skipped')
  assert.match(result.reason, /before epoch 9 began/)
  assert.equal(calls.sent.length, 0)
})

test('a live check that judged a quote and failed it votes to revoke a live attestation', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf({
    claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'TCB status not acceptable: OutOfDate' }],
  }))
  const { suite, calls } = fakeSuite()
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(calls.sent[0]!.level, TEE_LEVEL.NONE)
})

test('the check waits out a busy proxy, and the agent must be the seller\'s', async (t) => {
  let answers = 0
  const proxy = await fakeProxy(t, () => (answers++ === 0 ? { status: 429, body: { error: 'Wait before checking another seller' } } : snapshotOf(passing())))
  const { suite, calls } = fakeSuite()
  const options = { suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot, sleep: async () => {} }
  const mismatch = await attestTeeFromProxy({ ...options, agentId: 8n })
  assert.equal(mismatch.status, 'refused')
  assert.match(mismatch.reason, /is agent 7, not agent 8/)
  assert.equal(proxy.requests.length, 0)
  const sent = await attestTeeFromProxy({ ...options, agentId: 7n })
  assert.equal(sent.status, 'sent', sent.reason)
  assert.equal(proxy.requests.length, 2)
  assert.equal(calls.sent.length, 1)
  const unknown = await attestTeeFromProxy({ ...options, peerId: 'b'.repeat(40) })
  assert.equal(unknown.status, 'refused')
  assert.match(unknown.reason, /has not discovered/)
})

test("a proxy that refuses the check (verification off) is an error, never a report", async (t) => {
  const proxy = await fakeProxy(t, () => ({ status: 400, body: { error: 'Verification is disabled by the buyer CLI' } }))
  const { suite, calls } = fakeSuite()
  await assert.rejects(
    attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot }),
    /refused the TEE check \(HTTP 400\): Verification is disabled/,
  )
  assert.equal(calls.sent.length, 0)
})
