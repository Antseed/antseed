import assert from 'node:assert/strict'
import http, { createServer, type IncomingMessage } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Interface, ZeroAddress, getAddress, type AbstractSigner } from 'ethers'
import { canonicalHashBytes32 } from '@antseed/fingerprints'
import type { PeerInfo } from '@antseed/node'
import { TEE_LEVEL, type VerificationV2Suite } from '@antseed/node/payments'
import { teeControlFileName, type TeeEvidence } from '@antseed/node/tee-status'
import { TEE_CHECK_LIMIT_MS, TeeControl } from '../../proxy/tee-control.js'
import { TeeVerification } from '../../proxy/tee-verification.js'
import { NODE_ERROR, UNKNOWN_AGENT } from '../own-agents.test-support.js'
import { submitTeeAttestation } from './tee.js'
import { TEE_RECHECK_MS, attestTeeFromProxy, attestTeeSellers, type TeeCheckRecordV1 } from './tee-live.js'

const SELF = getAddress('0x' + '1'.repeat(40))
const POOLS = getAddress('0x' + '7'.repeat(40))
const SELLER_CONTRACT = getAddress('0x' + '8'.repeat(40))
const DIGEST = 'ab'.repeat(32)
const PEER = 'a'.repeat(40)
const PEER_ADDRESS = getAddress(`0x${PEER}`)
const TOKEN = 'f'.repeat(64)

/** The contract's error for a repeated report. */
const ALREADY_REPORTED = new Error('AlreadyReported')

const POOLS_IFACE = new Interface(['function agentIdForSeller(address seller) view returns (uint256)'])

const NODE_CLAIM = `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)`
const passing = (): Partial<TeeEvidence> => ({
  sellerNodeVerified: true,
  claims: [
    { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: NODE_CLAIM },
    { claim: 'antseed-verifier:seller-bound', ok: true },
  ],
})

/** A TEE contract with a live attestation for agent 7; it counts what is simulated and sent. */
function fakeSuite(options: {
  canAct?: boolean
  /** What a send throws. */
  sendError?: Error
  agentBySeller?: Record<string, bigint>
  ownerByAgent?: Record<string, string>
  /** Who the agents' attestation was confirmed for, when the agent has moved since. */
  attested?: string
  validUntilEpoch?: bigint
  payout?: string
  /** The payout address of any other address that has one. */
  payouts?: Record<string, string>
  /** Why an agent's owner cannot be read. */
  ownerErrors?: Record<string, Error>
  /** The payout address each `hasReported` asked about. */
  askedPayouts?: string[]
  kbfPools?: string
  /** The level of agent 7's attestation; NONE for no attestation yet. */
  attestedLevel?: number
  /** The agent's current round; a clear moves it on. */
  round?: () => bigint
} = {}) {
  const agentBySeller = new Map(
    Object.entries(options.agentBySeller ?? { [PEER_ADDRESS]: 7n }).map(([seller, id]) => [getAddress(seller), id]),
  )
  const ownerByAgent = new Map(
    Object.entries(options.ownerByAgent ?? { '7': PEER_ADDRESS }).map(([id, owner]) => [id, getAddress(owner)]),
  )
  const calls = { simulated: 0, sent: [] as Array<{ agentId: bigint; level: number; imageDigest: string; evidenceHash: string; owner: string }> }
  const provider = {
    getCode: async () => '0x',
    call: async (tx: { to?: string; data?: string }) => {
      assert.equal(getAddress(String(tx.to)), POOLS)
      const seller = String(POOLS_IFACE.decodeFunctionData('agentIdForSeller', String(tx.data ?? ''))[0])
      return POOLS_IFACE.encodeFunctionResult('agentIdForSeller', [agentBySeller.get(getAddress(seller)) ?? 0n])
    },
  }
  const suite = {
    provider,
    agentOwner: async (agentId: bigint) => {
      const failure = options.ownerErrors?.[agentId.toString()]
      if (failure) throw failure
      const owner = ownerByAgent.get(agentId.toString())
      if (!owner) throw new Error(`unknown agent ${agentId}`)
      return owner
    },
    auditorRegistry: { payoutOfAt: async (address: string) => options.payouts?.[address] ?? (address === SELF ? options.payout ?? SELF : address), canActAt: async () => options.canAct ?? true },
    registry: { sellerPools: async () => POOLS },
    // KBF V2's own setting, which can name other pools than the ones settlements use.
    kbf: { sellerPools: async () => options.kbfPools ?? POOLS },
    tee: {
      currentEpoch: async () => 9n,
      currentRound: async () => options.round?.() ?? 2n,
      latestAttestation: async (agentId: bigint) => (ownerByAgent.has(agentId.toString())
        ? { owner: options.attested ?? ownerByAgent.get(agentId.toString()), level: options.attestedLevel ?? TEE_LEVEL.NODE, auditedEpoch: 8n, validUntilEpoch: options.validUntilEpoch ?? 10n }
        : { owner: ZeroAddress, level: TEE_LEVEL.NONE, auditedEpoch: 0n, validUntilEpoch: 0n }),
      hasReported: async (agentId: bigint, revoke: boolean, reporter: string) => {
        options.askedPayouts?.push(reporter)
        return calls.sent.some((sent) => sent.agentId === agentId && (sent.level === TEE_LEVEL.NONE) === revoke)
      },
      simulateSubmit: async (_from: string, [audit]: typeof calls.sent) => {
        const last = calls.sent.filter((sent) => sent.agentId === audit!.agentId && (sent.level === TEE_LEVEL.NONE) === (audit!.level === TEE_LEVEL.NONE)).at(-1)
        if (last && last.level === audit!.level && last.imageDigest === audit!.imageDigest) throw ALREADY_REPORTED
        calls.simulated += 1
      },
      submitTeeAttestations: async (_signer: unknown, audits: typeof calls.sent) => {
        if (options.sendError) throw options.sendError
        calls.sent.push(...audits)
        return { hash: '0x' + '01'.repeat(32) }
      },
      errorName: (error: unknown) => (error === ALREADY_REPORTED ? 'AlreadyReported' : null),
    },
  } as unknown as VerificationV2Suite
  return { suite, calls }
}
const signer = { getAddress: async () => SELF } as unknown as AbstractSigner

/**
 * A buyer proxy's verification check route: it answers `POST /_antseed/verification/check` with the evidence the test
 * gives it, refusing a request without the token or with an Origin header as the real route does.
 */
async function fakeProxy(t: TestContext, answer: () => { status: number; body: unknown }, peerOverrides: Partial<PeerInfo> = {}) {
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
  const peer: PeerInfo = { peerId: PEER as PeerInfo['peerId'], lastSeen: Date.now(), providers: ['example'], onChainAgentId: 7, ...peerOverrides }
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
  const askedAt = Date.now()
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir, peerId: `0x${PEER.toUpperCase()}`, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(result.agentId, 7n)
  const { minCheckedAtMs, ...body } = proxy.requests[0]!.body as { minCheckedAtMs: number }
  assert.deepEqual([proxy.requests.length, proxy.requests[0]!.path, body], [1, '/_antseed/verification/check', { peerId: PEER }])
  assert.ok(minCheckedAtMs >= askedAt, 'the check asks for evidence from now on, never a cached pass')
  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0]!.level, TEE_LEVEL.NODE)
  assert.equal(calls.sent[0]!.imageDigest, `0x${DIGEST}`)
  // The report's evidence hash names the record saved under the evidence dir.
  const saved = JSON.parse(await readFile(result.recordPath!, 'utf8')) as TeeCheckRecordV1
  assert.ok(result.recordPath!.startsWith(join(evidenceDir, 'tee')))
  assert.equal(calls.sent[0]!.evidenceHash, canonicalHashBytes32(saved))
  assert.equal(saved.agentId, '7')
  assert.equal(saved.epoch, '9')
  assert.equal(saved.round, '2')
  assert.equal(saved.owner, PEER_ADDRESS)
  assert.equal(saved.inconclusive, false)
  assert.equal(saved.reason, 'node attested; provider TDX and GPU confidential computing not attested')
})

test('a passing node quote whose seller-bound claim is missing or failed is inconclusive and submits nothing', async (t) => {
  for (const claims of [
    [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: NODE_CLAIM }],
    [
      { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: NODE_CLAIM },
      { claim: 'antseed-verifier:seller-bound', ok: false, detail: 'signer 1111… does not match peer aaaa…' },
    ],
  ]) {
    const proxy = await fakeProxy(t, () => snapshotOf({ sellerNodeVerified: false, claims }))
    const { suite, calls } = fakeSuite()
    const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
    assert.equal(result.status, 'skipped')
    assert.equal(result.record?.inconclusive, true)
    assert.equal(result.record?.level, TEE_LEVEL.NONE)
    assert.equal(calls.simulated, 0)
    assert.equal(calls.sent.length, 0)
  }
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

test('a renewal waits when the provider quote is missing and the GPU check fails for want of its nonce; a first attestation does not', async (t) => {
  const attest = async (attestedLevel: number, detail: string, upstream: NonNullable<TeeEvidence['claims']> = []) => {
    const claims = [...passing().claims!, ...upstream, { claim: 'antseed-verifier:seller-provider-gpu-cc', ok: false, detail }]
    const proxy = await fakeProxy(t, () => snapshotOf({ sellerNodeVerified: true, claims }))
    const { suite, calls } = fakeSuite({ attestedLevel })
    const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
    return { result, sent: calls.sent.map((sent) => sent.level) }
  }
  const mismatch = 'NRAS EAR nonce does not match this attestation round'
  const renewal = await attest(TEE_LEVEL.FULL_STACK, mismatch)
  assert.equal(renewal.result.status, 'skipped')
  assert.match(renewal.result.reason, /nothing is reported yet/)
  assert.deepEqual(renewal.sent, [])
  assert.deepEqual((await attest(TEE_LEVEL.NONE, mismatch)).sent, [TEE_LEVEL.NODE])
  // With the quote the same failure is a real verdict. Its record says so, and works as a `tee submit` file.
  const quote = { claim: 'antseed-verifier:seller-provider-tee-genuine', ok: true, detail: 'genuine Intel TDX quote (TCB UpToDate); bound to this round (nonce-pubkey-sha256-v1)' }
  const judged = await attest(TEE_LEVEL.FULL_STACK, mismatch, [quote])
  assert.deepEqual(judged.sent, [TEE_LEVEL.NODE])
  for (const [result, upstreamAbsent, status] of [[judged.result, false, 'sent'], [renewal.result, true, 'skipped']] as const) {
    const saved = JSON.parse(await readFile(result.recordPath!, 'utf8')) as TeeCheckRecordV1
    assert.equal(saved.upstreamAbsent, upstreamAbsent)
    const { suite } = fakeSuite({ attestedLevel: TEE_LEVEL.FULL_STACK })
    assert.equal((await submitTeeAttestation({ suite, signer, agentId: 7n, verdict: saved, evidenceHash: canonicalHashBytes32(saved) })).status, status)
  }
  // A GPU without confidential computing is a real verdict, so the renewal is a NODE at once.
  assert.deepEqual((await attest(TEE_LEVEL.FULL_STACK, 'a GPU reported confidential-compute mode disabled')).sent, [TEE_LEVEL.NODE])
})

test('evidence from before a clear never counts after it: neither a check in flight nor its saved record sends anything', async (t) => {
  const failing: Partial<TeeEvidence> = {
    claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'TCB status not acceptable: OutOfDate' }],
  }
  for (const evidence of [passing(), failing]) {
    let round = 2n
    // The owner clears the attestation while the proxy checks the seller.
    const proxy = await fakeProxy(t, () => { round = 3n; return snapshotOf(evidence) })
    const { suite, calls } = fakeSuite({ round: () => round })
    const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
    assert.equal(proxy.requests.length, 1)
    assert.equal(result.status, 'refused', result.reason)
    assert.match(result.reason, /observed in round 2; agent 7 is in round 3/)
    // `tee submit` of the record it saved.
    const saved = JSON.parse(await readFile(result.recordPath!, 'utf8')) as TeeCheckRecordV1
    const retried = await submitTeeAttestation({ suite, signer, agentId: 7n, verdict: saved, evidenceHash: canonicalHashBytes32(saved) })
    assert.equal(retried.status, 'refused', retried.reason)
    assert.equal(calls.simulated + calls.sent.length, 0)
    // Without the clear, the same record is a valid retry.
    round = 2n
    assert.equal((await submitTeeAttestation({ suite, signer, agentId: 7n, verdict: saved, evidenceHash: canonicalHashBytes32(saved) })).status, 'sent')
  }
})

test('a cached verdict is inconclusive: a buyer from an older release does not check again', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf({ ...passing(), checkedAt: Date.now() - 60_000 }))
  const { suite, calls } = fakeSuite()
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'skipped')
  assert.match(result.reason, /before this check was asked for/)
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

test('--agent names an agent the peer moved to another wallet: its check can revoke the attestation it left, and nothing else', async (t) => {
  const NEW_OWNER = getAddress('0x' + 'b1'.repeat(20))
  const failing: Partial<TeeEvidence> = {
    claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'TCB status not acceptable: OutOfDate' }],
  }
  const attest = async (evidence: Partial<TeeEvidence>, chain: Parameters<typeof fakeSuite>[0], agentId: bigint | null = 7n) => {
    const proxy = await fakeProxy(t, () => snapshotOf(evidence))
    const { suite, calls } = fakeSuite({ ownerByAgent: { '7': NEW_OWNER }, attested: PEER_ADDRESS, ...chain })
    const result = await attestTeeFromProxy({
      suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot,
      ...(agentId === null ? {} : { agentId }),
    })
    return { result, calls, checks: proxy.requests.length }
  }

  // The staking contract may still map the peer to the agent, map it to none, or map it to the peer's next agent.
  for (const chain of [
    {},
    { agentBySeller: {} },
    { agentBySeller: { [PEER_ADDRESS]: 9n }, ownerByAgent: { '7': NEW_OWNER, '9': PEER_ADDRESS } },
  ]) {
    const revoked = await attest(failing, chain)
    assert.equal(revoked.result.status, 'sent', revoked.result.reason)
    assert.equal(revoked.result.record?.owner, PEER_ADDRESS)
    assert.equal(revoked.result.agentId, 7n)
    assert.deepEqual(revoked.calls.sent.map((sent) => [sent.level, sent.owner]), [[TEE_LEVEL.NONE, PEER_ADDRESS]])
  }

  const passed = await attest(passing(), {})
  assert.equal(passed.result.status, 'skipped')
  assert.match(passed.result.reason, /no longer owns agent 7, so its check can only revoke/)
  assert.ok(passed.result.recordPath)
  const unreachable = await attest({ unavailable: true, reason: 'timed out' }, {})
  assert.equal(unreachable.result.status, 'skipped')
  assert.match(unreachable.result.reason, /inconclusive/)
  assert.equal(passed.calls.simulated + unreachable.calls.simulated, 0)

  // Without --agent, or when the attestation expired or is another owner's, the peer is refused unchecked.
  for (const refused of [
    await attest(failing, {}, null),
    await attest(failing, { validUntilEpoch: 9n }),
    await attest(failing, { attested: NEW_OWNER }),
  ]) {
    assert.equal(refused.result.status, 'refused')
    assert.match(refused.result.reason, /agent 7 is owned by/)
    assert.equal(refused.checks, 0)
  }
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

test('the call to the buyer outlasts an older check still running and the fresh one after it', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const request = t.mock.method(http, 'request')
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const { suite } = fakeSuite()
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(request.mock.callCount(), 1)
  const { timeout } = (request.mock.calls[0]!.arguments as unknown[])[1] as { timeout: number }
  assert.ok(timeout > 2 * TEE_CHECK_LIMIT_MS, `${timeout} ms`)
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

test('on-chain agent verification refuses unregistered or mismatched --agent when peer.onChainAgentId is absent', async (t) => {
  // Peer has no onChainAgentId in buyer.state.json AND is unregistered on chain: --agent is refused.
  const proxy = await fakeProxy(t, () => snapshotOf(passing()), { onChainAgentId: undefined })
  const unregistered = fakeSuite({ agentBySeller: {}, ownerByAgent: {} })
  const refusedUnregistered = await attestTeeFromProxy({
    suite: unregistered.suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'),
    peerId: PEER, agentId: 7n, loadSnapshot: proxy.loadSnapshot,
  })
  assert.equal(refusedUnregistered.status, 'refused')
  assert.match(refusedUnregistered.reason, /no registered on-chain agent/)
  assert.equal(proxy.requests.length, 0)
  assert.equal(unregistered.calls.sent.length, 0)

  // Peer resolves on chain to agent 9: --agent 7 is refused.
  const otherAgent = fakeSuite({ agentBySeller: { [PEER_ADDRESS]: 9n }, ownerByAgent: { '9': PEER_ADDRESS } })
  const refusedMismatch = await attestTeeFromProxy({
    suite: otherAgent.suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'),
    peerId: PEER, agentId: 7n, loadSnapshot: proxy.loadSnapshot,
  })
  assert.equal(refusedMismatch.status, 'refused')
  assert.match(refusedMismatch.reason, /is agent 9, not agent 7/)
  assert.equal(proxy.requests.length, 0)
  assert.equal(otherAgent.calls.sent.length, 0)

  // Peer resolves on chain to agent 7 even without peer.onChainAgentId: matching --agent 7 succeeds.
  const matched = fakeSuite()
  const sent = await attestTeeFromProxy({
    suite: matched.suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'),
    peerId: PEER, agentId: 7n, loadSnapshot: proxy.loadSnapshot,
  })
  assert.equal(sent.status, 'sent', sent.reason)
  assert.equal(sent.agentId, 7n)
  assert.equal(matched.calls.sent.length, 1)

  // Stale buyer.state.json onChainAgentId (7) disagrees with on-chain agent (9): refused.
  const staleProxy = await fakeProxy(t, () => snapshotOf(passing()), { onChainAgentId: 7 })
  const refusedStale = await attestTeeFromProxy({
    suite: otherAgent.suite, signer, dataDir: staleProxy.dataDir, evidenceDir: join(staleProxy.dataDir, 'evidence'),
    peerId: PEER, loadSnapshot: staleProxy.loadSnapshot,
  })
  assert.equal(refusedStale.status, 'refused')
  assert.match(refusedStale.reason, /reports .* as agent 7, but on chain it is agent 9/)
  assert.equal(staleProxy.requests.length, 0)
})

test("the seller's agent is read from the pools settlements use, whatever pools KBF V2 is set to", async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const { suite, calls } = fakeSuite({ kbfPools: getAddress('0x' + '5'.repeat(40)) })
  const result = await attestTeeFromProxy({ suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), peerId: PEER, loadSnapshot: proxy.loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(calls.sent.length, 1)
})

test('a seller behind a seller contract is refused by --peer and skipped by --all, unchecked', async (t) => {
  // The agent is the peer's own, so nothing but the seller contract it names stands in the way.
  for (const sellerContract of [SELLER_CONTRACT.slice(2).toLowerCase(), 'not-an-address']) {
    const peer = { onChainAgentId: undefined, capabilities: ['verifier.antseed-verifier'], metadata: { sellerContract } as PeerInfo['metadata'] }
    const proxy = await fakeProxy(t, () => snapshotOf(passing()), peer)
    const { suite, calls } = fakeSuite()
    const options = { suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), loadSnapshot: proxy.loadSnapshot }
    const refused = await attestTeeFromProxy({ ...options, peerId: PEER })
    assert.equal(refused.status, 'refused')
    assert.match(refused.reason, /sells through a seller contract/)
    const { sellers } = await attestTeeSellers(options)
    assert.deepEqual(sellers.map((seller) => seller.status), ['skipped'])
    assert.match(sellers[0]!.reason, /sells through a seller contract/)
    assert.equal(proxy.requests.length + calls.simulated + calls.sent.length, 0)
  }
})

test('a pass the proxy cached earlier in the epoch never counts for a report: the seller is checked again', async (t) => {
  let offset = -60_000
  let verifierRuns = 0
  const verification = new TeeVerification({ require: false, prefer: ['antseed-verifier'] }, () => Date.now() + offset)
  const control = new TeeControl(verification.sessionId)
  const peer: PeerInfo = {
    peerId: PEER as PeerInfo['peerId'],
    lastSeen: Date.now(),
    providers: ['example'],
    capabilities: ['verifier.antseed-verifier'],
    onChainAgentId: 7,
  }
  const runVerifier = async () => {
    verifierRuns += 1
    return {
      ok: true,
      verified: true,
      sellerNodeVerified: true,
      sdk: 'antseed-verifier',
      claims: passing().claims!,
    }
  }
  // The buyer checked the seller a minute ago, before its attestation was revoked.
  await verification.verifyForDisplay(peer, runVerifier)
  assert.equal(verifierRuns, 1)
  offset = 0

  // An ordinary display check reuses that pass for 24h.
  await verification.verifyForDisplay(peer, runVerifier)
  assert.equal(verifierRuns, 1)

  const server = createServer((req, res) => {
    void control.handle(
      req, res, req.method!, req.url!,
      () => verification.snapshot([peer]),
      async (peerId, options) => {
        assert.equal(peerId, PEER)
        await verification.verifyForDisplay(peer, runVerifier, options)
      },
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const dataDir = await mkdtemp(join(tmpdir(), 'tee-live-refresh-'))
  await control.publish(dataDir, port)
  t.after(async () => {
    verification.close()
    await control.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  const { suite, calls } = fakeSuite()
  const askedAt = Date.now()
  const loadSnapshot = async () => ({ baseUrl: `http://127.0.0.1:${port}`, statePath: join(dataDir, 'buyer.state.json'), pid: process.pid, peers: [peer] })
  const result = await attestTeeFromProxy({ suite, signer, dataDir, evidenceDir: join(dataDir, 'evidence'), peerId: PEER, loadSnapshot })
  assert.equal(result.status, 'sent', result.reason)
  assert.equal(verifierRuns, 2, 'the report rests on a new check')
  assert.ok(result.record!.check.checkedAt >= askedAt)
  assert.equal(calls.sent.length, 1)
  assert.equal(calls.sent[0]!.level, TEE_LEVEL.NODE)
})

const OTHER_PEER = 'b'.repeat(40)
const teeSeller = (peerId: string, onChainAgentId: number | undefined, capabilities = ['verifier.antseed-verifier']): PeerInfo => (
  { peerId: peerId as PeerInfo['peerId'], lastSeen: Date.now(), providers: ['example'], capabilities, ...(onChainAgentId === undefined ? {} : { onChainAgentId }) }
)
const twoAgents = {
  agentBySeller: { [PEER_ADDRESS]: 7n, [getAddress(`0x${OTHER_PEER}`)]: 8n },
  ownerByAgent: { '7': PEER_ADDRESS, '8': `0x${OTHER_PEER}` },
}

test('a sweep checks every seller that advertises a TEE, and only those', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const base = await proxy.loadSnapshot()
  const { suite, calls } = fakeSuite(twoAgents)
  const loadSnapshot = async () => ({ ...base, peers: [
    teeSeller('c'.repeat(40), 9, []), // no TEE advertised
    teeSeller('d'.repeat(40), undefined), // not registered on chain
    teeSeller(OTHER_PEER, 8), // the proxy records no evidence for it
    teeSeller(PEER, 7),
  ] })
  const seen: string[] = []
  const { sellers } = await attestTeeSellers({
    suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'), loadSnapshot, onResult: (peerId) => seen.push(peerId),
  })
  assert.deepEqual(seen, ['d'.repeat(40), OTHER_PEER, PEER])
  assert.deepEqual(sellers.map((seller) => seller.status), ['skipped', 'refused', 'sent'], 'one failed check does not stop the next')
  assert.match(sellers[1]!.reason, /^failed: the buyer proxy recorded no TEE check/)
  assert.equal(calls.sent.length, 1)
})

test('a sweep finds the agent on chain when the buyer does not know it, and a failed chain read is never a quiet skip', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const base = await proxy.loadSnapshot()
  const sweep = (suite: VerificationV2Suite) => attestTeeSellers({
    suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'),
    loadSnapshot: async () => ({ ...base, peers: [teeSeller(PEER, undefined)] }),
  })
  assert.deepEqual((await sweep(fakeSuite().suite)).sellers.map((seller) => seller.status), ['sent'])
  const { suite } = fakeSuite()
  const throttled = { ...suite, registry: { sellerPools: async () => { throw new Error('429 Too Many Requests') } } } as unknown as VerificationV2Suite
  const { sellers } = await sweep(throttled)
  assert.deepEqual(sellers.map((seller) => [seller.status, seller.reason]), [['refused', 'failed: 429 Too Many Requests']])
})

test('a seller of the auditor\'s own operator is never checked: --peer and --all skip it, and the sweep goes on', async (t) => {
  const payout = getAddress('0x' + '6'.repeat(40))
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const evidenceDir = join(proxy.dataDir, 'evidence')
  const base = await proxy.loadSnapshot()
  const attest = (chain: Parameters<typeof fakeSuite>[0]) => attestTeeFromProxy({
    suite: fakeSuite(chain).suite, signer, dataDir: proxy.dataDir, evidenceDir, peerId: PEER, agentId: 7n, loadSnapshot: proxy.loadSnapshot,
  })
  const newOwner = getAddress(`0x${OTHER_PEER}`)
  const moved = { ownerByAgent: { '7': newOwner }, attested: PEER_ADDRESS, payout }
  for (const chain of [
    { payout: PEER_ADDRESS },
    { payout, payouts: { [PEER_ADDRESS]: payout } },
    // Only a revocation is left for a moved agent: its previous owner or its new one is the operator's.
    { ...moved, payouts: { [PEER_ADDRESS]: payout } },
    { ...moved, payouts: { [newOwner]: payout } },
  ]) {
    const result = await attest(chain)
    assert.equal(result.status, 'skipped', result.reason)
    assert.match(result.reason, /agent 7 is owned by this auditor, its payout address or another key with that payout address/)
  }
  const { suite, calls } = fakeSuite({ ...twoAgents, payout, payouts: { [PEER_ADDRESS]: payout } })
  const other = { ...base, peers: [teeSeller(PEER, 7), teeSeller(OTHER_PEER, 8)] }
  const { sellers } = await attestTeeSellers({
    suite, signer, dataDir: proxy.dataDir, evidenceDir, loadSnapshot: async () => other,
    post: async (_url, _token, body) => {
      assert.equal((body as { peerId: string }).peerId, OTHER_PEER)
      const answer = snapshotOf(passing())
      return { ...answer, body: { ...answer.body, evidence: answer.body.evidence.map((entry) => ({ ...entry, peerId: OTHER_PEER })) } }
    },
  })
  assert.deepEqual(sellers.map((seller) => seller.status), ['skipped', 'sent'])
  assert.equal(calls.sent.length, 1)
  assert.equal(proxy.requests.length, 0)
})

test('an owner read the node fails is an error before any check, never a seller without an agent; an unknown agent is refused', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const evidenceDir = join(proxy.dataDir, 'evidence')
  const base = await proxy.loadSnapshot()
  const attest = (failure: Error) => attestTeeFromProxy({
    suite: fakeSuite({ ownerErrors: { '7': failure } }).suite, signer, dataDir: proxy.dataDir, evidenceDir, peerId: PEER, loadSnapshot: proxy.loadSnapshot,
  })
  await assert.rejects(attest(NODE_ERROR), /missing revert data/)
  const unknown = await attest(UNKNOWN_AGENT)
  assert.equal(unknown.status, 'refused')
  assert.match(unknown.reason, /could not verify owner of agent 7/)
  const { sellers } = await attestTeeSellers({
    suite: fakeSuite({ ownerErrors: { '7': NODE_ERROR } }).suite, signer, dataDir: proxy.dataDir, evidenceDir,
    loadSnapshot: async () => ({ ...base, peers: [teeSeller(PEER, 7)] }),
  })
  assert.deepEqual(sellers.map((seller) => seller.status), ['refused'], 'not a quiet skip')
  assert.match(sellers[0]!.reason, /^failed: missing revert data/)
  assert.equal(proxy.requests.length, 0)
})

test('a sweep asks the buyer nothing without the role or the module, or for a seller registered as another agent', async (t) => {
  const proxy = await fakeProxy(t, () => snapshotOf(passing()))
  const base = await proxy.loadSnapshot()
  const sweep = (suite: VerificationV2Suite) => attestTeeSellers({
    suite, signer, dataDir: proxy.dataDir, evidenceDir: join(proxy.dataDir, 'evidence'),
    loadSnapshot: async () => ({ ...base, peers: [teeSeller(PEER, 7)] }),
  })
  const noRole = await sweep(fakeSuite({ canAct: false }).suite)
  assert.match(noRole.standing.reason, /does not hold the TEE attestation role/)
  const noModule = await sweep({ ...fakeSuite().suite, tee: null } as unknown as VerificationV2Suite)
  assert.match(noModule.standing.reason, /no TEE attestation audits contract is configured/)
  // A seller registered as another agent than the buyer reports: skipped, so it never fails the auditor's tick.
  const wrongAgent = await sweep(fakeSuite({ agentBySeller: { [PEER_ADDRESS]: 9n }, ownerByAgent: { '9': PEER_ADDRESS } }).suite)
  assert.deepEqual(wrongAgent.sellers.map((seller) => seller.status), ['skipped'])
  assert.equal(proxy.requests.length, 0)
})

test('a sweep checks an attested seller again after a day and replaces the report only when its level or image changed', async (t) => {
  let digest = DIGEST
  let evidence = (): Partial<TeeEvidence> => ({
    sellerNodeVerified: true,
    claims: passing().claims!.map((claim) => ({ ...claim, ...(claim.detail ? { detail: claim.detail.replace(DIGEST, digest) } : {}) })),
  })
  const proxy = await fakeProxy(t, () => snapshotOf({ checkedAt: Date.now(), ...evidence() }), { capabilities: ['verifier.antseed-verifier'] })
  // What counts is the payout address's report, not this key's.
  const payout = '0x' + '6'.repeat(40)
  const askedPayouts: string[] = []
  const chain: Parameters<typeof fakeSuite>[0] = { payout, askedPayouts }
  const { suite, calls } = fakeSuite(chain)
  const evidenceDir = join(proxy.dataDir, 'evidence')
  const options = { suite, signer, dataDir: proxy.dataDir, evidenceDir, loadSnapshot: proxy.loadSnapshot }
  const start = Date.now()
  let now = start
  t.mock.method(Date, 'now', () => now)
  const sweep = async () => {
    const before = proxy.requests.length
    const { sellers } = await attestTeeSellers(options)
    return [sellers[0]!.status, proxy.requests.length - before]
  }
  assert.deepEqual(await sweep(), ['sent', 1])
  assert.deepEqual(await sweep(), ['already', 0], 'the next tick does not check it again')
  assert.deepEqual([...new Set(askedPayouts)], [payout])
  now += TEE_RECHECK_MS
  assert.deepEqual(await sweep(), ['already', 1], 'nothing changed')
  assert.deepEqual(await sweep(), ['already', 0])

  // A check that judged nothing, or a report that was not sent, is tried again on the next tick.
  now += TEE_RECHECK_MS
  digest = 'cd'.repeat(32)
  const working = evidence
  evidence = () => ({ unavailable: true, reason: 'timed out' })
  assert.deepEqual(await sweep(), ['skipped', 1])
  evidence = working
  chain.sendError = new Error('insufficient funds')
  assert.deepEqual(await sweep(), ['refused', 1])
  delete chain.sendError
  assert.deepEqual(await sweep(), ['sent', 1])
  assert.deepEqual(await sweep(), ['already', 0])
  assert.deepEqual(calls.sent.map((sent) => sent.imageDigest), [DIGEST, digest].map((hex) => `0x${hex}`))

  // `--peer` always checks, and an auditor whose computer has no record of a check makes one.
  assert.equal((await attestTeeFromProxy({ ...options, peerId: PEER })).status, 'already')
  assert.equal((await attestTeeSellers({ ...options, evidenceDir: join(proxy.dataDir, 'other') })).sellers[0]!.record?.level, TEE_LEVEL.NODE)
})
