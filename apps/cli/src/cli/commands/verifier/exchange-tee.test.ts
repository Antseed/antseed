import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Interface, Wallet, ZeroHash, getAddress } from 'ethers'
import { TEE_LEVEL, type TeeAuditSubmission, type VerificationV2Suite } from '@antseed/node/payments'
import { teeControlFileName, type TeeEvidence } from '@antseed/node/tee-status'
import { loadOwnState, ownStateDirectory, saveOwnState, type OwnState } from '../../../verifier/channel/own-state.js'
import { ANSWER_SECONDS, LAPSE_SECONDS } from '../../../verifier/channel/reports.js'
import { channelStorePath, updateChannelStore } from '../../../verifier/channel/store.js'
import { state } from '../../../verifier/channel/state.test-support.js'
import { channelView } from '../../../verifier/channel/view.js'
import { attestTeeFromProxy, attestTeeSellers } from '../../../verifier/publish/tee-live.js'
import type { ExchangeContext } from './exchange-context.js'
import { teeExchange, waitingNones } from './exchange-tee.js'
import { stageErrorsOf } from './exchange-context.js'
import type { SendHealth } from './submit-health.js'

const EPOCH = 7
const EPOCH_ENDS_AT = 604_800
const HOUR = 3_600
const AGENT = 5n
const SELLER = Wallet.createRandom().address
const POOLS = getAddress(`0x${'7'.repeat(40)}`)
const REGISTRY = getAddress(`0x${'8'.repeat(40)}`)
const DIGEST = 'ab'.repeat(32)
const POOLS_IFACE = new Interface(['function agentIdForSeller(address seller) view returns (uint256)'])

const CHECKS = {
  pass: { sellerNodeVerified: true, claims: [
    { claim: 'antseed-verifier:seller-node-tee-genuine', ok: true, detail: `genuine Intel TDX quote (TCB UpToDate); Antseed TEE seller image 0.0.0-test (sha256:${DIGEST}) on dstack test, bound to this connection; bound to this round (antseed-rd-v1)` },
    { claim: 'antseed-verifier:seller-bound', ok: true },
  ] },
  fail: { sellerNodeVerified: false, claims: [{ claim: 'antseed-verifier:seller-node-tee-genuine', ok: false, detail: 'TCB status not acceptable: OutOfDate' }] },
  offline: { sellerNodeVerified: false, unavailable: true, reason: 'timed out', claims: [] },
} satisfies Record<string, Partial<TeeEvidence>>

interface Auditor {
  wallet: Wallet
  dataDir: string
  own: OwnState
  /** What its buyer finds on the seller. */
  finds: keyof typeof CHECKS
  /** How often its buyer was asked. */
  checks: number
  online: boolean
}

/** Auditors with the seller attested as NODE: a contract that counts votes per payout address, and a channel where every state arrives at once. */
async function setUp(t: TestContext, options: { auditors?: number; quorum?: number; payoutOf?: (auditors: Auditor[], address: string) => string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-exchange-tee-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const world = { now: 100_000, round: 3, attested: true, sent: [] as Array<{ from: string; auditors: string[] }>, attestations: [] as string[] }
  const auditors: Auditor[] = []
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const auditor = auditors.find(({ wallet }) => req.headers.authorization === `Bearer ${wallet.address}`)!
    auditor.checks += 1
    res.end(JSON.stringify({ evidence: [{ peerId: SELLER.slice(2).toLowerCase(), verifierId: 'antseed-verifier', fingerprint: 'x', checkedAt: Date.now(), expiresAt: Date.now(), ...CHECKS[auditor.finds] }] }))
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise((resolve) => { server.close(resolve) }))
  const { port } = server.address() as AddressInfo
  const setSellers = async (auditor: Auditor, capabilities: string[] = ['verifier.antseed-verifier']) => writeFile(join(auditor.dataDir, 'buyer.state.json'), JSON.stringify({
    state: 'connected', pid: process.pid, port, discoveredPeers: [{ peerId: SELLER.slice(2).toLowerCase(), providers: ['example'], lastSeen: Date.now(), capabilities }],
  }))
  for (let index = 0; index < (options.auditors ?? 2); index += 1) {
    const wallet = new Wallet(Wallet.createRandom().privateKey)
    const dataDir = join(directory, String(index))
    await mkdir(dataDir)
    const auditor: Auditor = {
      wallet, dataDir, finds: 'fail', checks: 0, online: true,
      own: { version: 1, auditor: wallet.address, epoch: EPOCH, startedAt: 0, audits: [], nones: [], confirming: [], answers: [], unfetched: {} },
    }
    await writeFile(join(dataDir, teeControlFileName(port)), JSON.stringify({ token: wallet.address }))
    await setSellers(auditor)
    auditors.push(auditor)
  }

  const payoutOf = (address: string) => options.payoutOf?.(auditors, address) ?? address
  const quorum = options.quorum ?? 2
  let votes = new Map<string, number>()
  const refuse = (name: string): never => { throw Object.assign(new Error(name), { revert: name }) }
  /** The votes after `audits`, or the contract's refusal. */
  const count = (audits: readonly TeeAuditSubmission[]) => {
    const next = new Map(votes)
    let revoked = false
    for (const audit of audits) {
      if (BigInt(audit.epoch) !== BigInt(EPOCH)) refuse('StaleEpoch')
      if (revoked || Number(audit.round) !== world.round) refuse('StaleRound')
      const voter = `${payoutOf(audit.auditor)}:${audit.level === TEE_LEVEL.NONE}`
      if (next.get(voter) === audit.level) refuse('AlreadyReported')
      next.set(voter, audit.level)
      revoked = [...next.values()].filter((level) => level === TEE_LEVEL.NONE).length >= quorum
    }
    return { next, revoked }
  }
  const suite = {
    provider: {
      getCode: async () => '0x', getNetwork: async () => ({ chainId: 1n }), getBlock: async () => ({ timestamp: world.now }), getTransactionCount: async () => 0,
      call: async () => POOLS_IFACE.encodeFunctionResult('agentIdForSeller', [AGENT]),
    },
    agentOwner: async () => SELLER,
    registry: { sellerPools: async () => POOLS, currentEpoch: async () => BigInt(EPOCH), epochStartTime: async () => BigInt(EPOCH_ENDS_AT) },
    auditorRegistry: {
      contractAddress: REGISTRY, canActAt: async () => true, payoutOfAt: async (address: string) => payoutOf(address),
      auditorsAt: async () => auditors.map(({ wallet }) => wallet.address),
    },
    tee: {
      currentEpoch: async () => BigInt(EPOCH), currentRound: async () => BigInt(world.round), quorum: async () => quorum,
      latestAttestation: async () => ({ owner: SELLER, level: world.attested ? TEE_LEVEL.NODE : TEE_LEVEL.NONE, auditedEpoch: 7n, validUntilEpoch: 9n }),
      hasReported: async (_agentId: bigint, revoke: boolean, reporter: string) => votes.has(`${reporter}:${revoke}`),
      reportKey: async () => ZeroHash, reportCount: async () => [...votes.values()].filter((level) => level === TEE_LEVEL.NONE).length,
      signingDomain: async () => ({ name: 'AntseedVerification', version: '1', chainId: 1, verifyingContract: REGISTRY }),
      simulateSubmit: async (_from: string, audits: readonly TeeAuditSubmission[]) => { count(audits) },
      submitTeeAttestations: async (signer: Wallet, audits: readonly TeeAuditSubmission[]) => {
        const { next, revoked } = count(audits)
        for (const audit of audits) assert.equal(audit.signature === '0x', audit.auditor === signer.address)
        votes = next
        if (audits[0]!.level === TEE_LEVEL.NONE) world.sent.push({ from: signer.address, auditors: audits.map(({ auditor }) => auditor) })
        else world.attestations.push(signer.address)
        if (revoked) Object.assign(world, { attested: false, round: world.round + 1 })
        return { hash: ZeroHash }
      },
      errorName: (error: unknown) => (error as { revert?: string }).revert ?? null,
    },
  } as unknown as VerificationV2Suite

  const post = (auditor: Auditor) => {
    for (const held of auditor.own.nones) if (!held.shared) Object.assign(held, { shared: true, audit: { ...held.audit, finishedAt: world.now } })
  }
  const exchange = async (auditor: Auditor, health: SendHealth = { report: { errors: [] } }) => {
    const posts = () => Object.fromEntries(auditors.map(({ wallet, own, online }) => [wallet.address, {
      id: wallet.address, createdAt: online ? world.now : world.now - 2 * HOUR,
      state: state({ audits: own.nones.map(({ audit }) => audit), answers: own.answers }),
    }]))
    const context = {
      suite, signer: auditor.wallet, auditor: auditor.wallet.address, dataDir: auditor.dataDir, evidenceDir: join(auditor.dataDir, 'evidence'),
      health, own: auditor.own, now: async () => world.now, window: { epoch: BigInt(EPOCH), startedAt: 0, endsAt: EPOCH_ENDS_AT },
      save: async () => {}, share: async () => post(auditor),
      view: async () => channelView(auditor.own, { version: 1, epoch: EPOCH, posts: posts(), publicKeys: {}, addresses: {}, sealed: {}, sharedAt: {} }, world.now),
    } as unknown as ExchangeContext
    await teeExchange.settle(context)
    post(auditor)
    await teeExchange.hold(context)
    await teeExchange.send(context)
  }
  const nones = (auditor: Auditor) => waitingNones({ suite, signer: auditor.wallet, config: {} as never, dataDir: auditor.dataDir, evidenceDir: join(auditor.dataDir, 'evidence') })
  /** Its files as an exchange leaves them, with or without a post of the last hour. */
  const saveChannel = async (auditor: Auditor, createdAt = world.now) => {
    await mkdir(join(auditor.dataDir, 'evidence'), { recursive: true })
    await saveOwnState(ownStateDirectory(auditor.dataDir, 1, REGISTRY), auditor.own)
    await updateChannelStore(channelStorePath(auditor.dataDir, 1, REGISTRY), EPOCH, (store) => { store.posts[auditor.wallet.address] = { id: 'a', createdAt, state: state() } })
  }
  const commandOf = (auditor: Auditor) => ({
    suite, signer: auditor.wallet, dataDir: auditor.dataDir, evidenceDir: join(auditor.dataDir, 'evidence'), nones: nones(auditor),
  })
  /** `tee attest --all` and `--peer`, as a command of its own. */
  const attestAll = async (auditor: Auditor) => (await attestTeeSellers(commandOf(auditor))).sellers[0]!
  const attest = async (auditor: Auditor) => {
    const result = await attestTeeFromProxy({ ...commandOf(auditor), peerId: SELLER })
    auditor.own = await loadOwnState(ownStateDirectory(auditor.dataDir, 1, REGISTRY), EPOCH) ?? auditor.own
    return result
  }
  /** The auditor finds that the seller fails, and shares it. */
  const share = async (auditor: Auditor) => {
    await saveChannel(auditor)
    assert.match((await attest(auditor)).reason, /goes to the other auditors first/)
    await exchange(auditor)
  }
  return { world, suite, auditors, exchange, saveChannel, setSellers, attest, attestAll, share }
}

test('a NONE waits for the other auditors, and one that agrees sends both', async (t) => {
  const { world, auditors: [first, second], share, exchange } = await setUp(t)
  await share(first!)
  assert.deepEqual([world.sent, first!.own.nones.length], [[], 1])
  await exchange(second!)
  assert.deepEqual(world.sent, [{ from: second!.wallet.address, auditors: [first!.wallet.address, second!.wallet.address] }])
  await exchange(first!)
  assert.deepEqual([first!.own.nones, second!.own.nones, first!.checks, second!.checks], [[], [], 1, 1])
})

test('the health snapshot hears of a NONE that was sent, could not be sent, or waits behind another transaction', async (t) => {
  const { suite, auditors: [first, second], share, exchange } = await setUp(t)
  const failing = async () => {
    const health: SendHealth = { report: { errors: [] }, readBalance: async () => 1n }
    const error = await exchange(second!, health).then(() => null, (thrown: unknown) => thrown)
    return { health, stages: error ? stageErrorsOf(error).map(({ stage }) => stage) : null }
  }
  await share(first!)
  const { tee, provider } = suite as unknown as { tee: Record<string, unknown>; provider: Record<string, unknown> }
  const { submitTeeAttestations } = tee
  const { getTransactionCount } = provider
  tee['submitTeeAttestations'] = async () => { throw new Error('insufficient funds for gas') }
  const outOfGas = await failing()
  assert.deepEqual([outOfGas.stages, outOfGas.health.report.sent, typeof outOfGas.health.readBalance], [['transaction'], undefined, 'function'])
  tee['submitTeeAttestations'] = submitTeeAttestations
  provider['getTransactionCount'] = async (_address: string, tag: string) => (tag === 'pending' ? 1 : 0)
  const pending = await failing()
  assert.deepEqual([pending.stages, pending.health.report.pendingTxCount], [[], 1])
  provider['getTransactionCount'] = getTransactionCount
  const sent = await failing()
  assert.deepEqual([sent.stages, sent.health.report.sent, sent.health.report.errors], [null, true, []])
})

test('of three NONEs with a quorum of two only the oldest two go out, since the contract refuses the third', async (t) => {
  const { world, auditors: [first, second, third], attest, saveChannel, exchange } = await setUp(t, { auditors: 3 })
  for (const auditor of [first!, second!, third!]) {
    await saveChannel(auditor)
    await attest(auditor)
    Object.assign(auditor.own.nones[0]!, { shared: true, audit: { ...auditor.own.nones[0]!.audit, finishedAt: world.now += 1 } })
  }
  await exchange(second!)
  assert.deepEqual(world.sent.map(({ auditors }) => auditors), [[first!.wallet.address, second!.wallet.address]])
  await exchange(third!)
  assert.deepEqual([world.sent.length, third!.own.nones], [1, []])
})

test('a pass is answered once, and after a day the author drops the NONE when the seller passes for it too', async (t) => {
  const { world, auditors: [first, second], share, exchange } = await setUp(t)
  await share(first!)
  second!.finds = 'pass'
  for (let round = 0; round < 3; round += 1) await exchange(second!)
  assert.equal(second!.checks, 1)
  assert.deepEqual(second!.own.answers.map((answer) => answer.kind === 'tee' && [answer.to, answer.agentId, answer.level]), [[first!.wallet.address, '5', TEE_LEVEL.NODE]])
  world.now += ANSWER_SECONDS - 60
  await exchange(first!)
  assert.deepEqual([first!.checks, first!.own.nones.length], [1, 1])
  world.now += 60
  first!.finds = 'pass'
  await exchange(first!)
  assert.deepEqual([first!.checks, first!.own.nones, world.sent], [2, [], []])
  assert.deepEqual(world.attestations, [second!.wallet.address, first!.wallet.address])
  // The same seller fails again later: a new NONE needs a new check.
  first!.finds = 'fail'
  second!.finds = 'fail'
  await share(first!)
  await exchange(second!)
  assert.deepEqual([second!.checks, world.sent.length], [2, 1])
})

test('without an answer a NONE goes out alone after a day, also when the seller can\'t be checked any more', async (t) => {
  for (const last of ['fail', 'offline', 'no longer advertised'] as const) {
    const { world, auditors: [first, second], share, exchange, setSellers, saveChannel, attest } = await setUp(t)
    await share(first!)
    second!.finds = 'offline'
    for (let round = 0; round < 2; round += 1) await exchange(second!)
    assert.deepEqual([second!.checks, second!.own.answers], [2, []], 'tried again at the next exchange')
    world.now += ANSWER_SECONDS
    if (last === 'no longer advertised') await setSellers(first!, [])
    else first!.finds = last
    await exchange(first!)
    assert.deepEqual(world.sent, [{ from: first!.wallet.address, auditors: [first!.wallet.address] }], last)
    assert.deepEqual(first!.own.nones, [])
    // Now that one is public, the next one need not wait.
    second!.finds = 'fail'
    await saveChannel(second!)
    assert.equal((await attest(second!)).status, 'sent')
  }
})

test('while its buyer does not run the author sends nothing; the NONE lapses and the seller is checked again', async (t) => {
  const { world, auditors: [first, second], share, exchange, setSellers } = await setUp(t)
  await share(first!)
  await rm(join(first!.dataDir, 'buyer.state.json'))
  world.now += ANSWER_SECONDS
  await assert.rejects(exchange(first!), /buyer proxy state not found/)
  assert.equal(first!.own.nones.length, 1)
  world.now += LAPSE_SECONDS
  await exchange(second!)
  assert.deepEqual([second!.checks, world.sent], [0, []], 'a lapsed one is no request')
  await setSellers(first!)
  await exchange(first!)
  assert.deepEqual([first!.checks, first!.own.nones[0]!.audit.finishedAt, world.sent], [2, world.now, []], 'it waits as a new one')
})

test('when the round moved, the author checks again and nobody sends the old NONE', async (t) => {
  const { world, auditors: [first, second], share, exchange } = await setUp(t)
  await share(first!)
  world.round += 1
  await exchange(second!)
  assert.deepEqual([second!.checks, world.sent], [0, []])
  await exchange(first!)
  assert.deepEqual([first!.checks, first!.own.nones.map(({ audit }) => audit.round)], [2, [4]])
  world.round += 1
  first!.finds = 'pass'
  await exchange(first!)
  assert.deepEqual([first!.checks, first!.own.nones], [3, []])
  await share(second!)
  Object.assign(world, { round: world.round + 1, attested: false })
  await exchange(second!)
  assert.deepEqual([second!.checks, second!.own.nones], [1, []], 'nothing is left to revoke')
})

test('two keys of one payout address are one vote, and do not check for each other', async (t) => {
  const { world, auditors: [first, sibling, other], share, exchange, saveChannel, attest } = await setUp(t, {
    auditors: 3, payoutOf: (all, address) => (address === all[1]!.wallet.address ? all[0]!.wallet.address : address),
  })
  await share(first!)
  await exchange(sibling!)
  assert.equal(sibling!.checks, 0)
  await saveChannel(sibling!)
  await attest(sibling!)
  await exchange(sibling!)
  await exchange(sibling!)
  assert.deepEqual([world.sent, sibling!.checks], [[], 1])
  await exchange(other!)
  assert.deepEqual(world.sent.map(({ auditors }) => auditors), [[first!.wallet.address, other!.wallet.address]])
})

test('another auditor sends the NONEs when their auditors don\'t', async (t) => {
  const { world, auditors: [first, second, third], attest, saveChannel, exchange } = await setUp(t, { auditors: 3 })
  for (const auditor of [first!, second!]) {
    await saveChannel(auditor)
    await attest(auditor)
    auditor.own.nones[0]!.shared = true
    auditor.online = false
  }
  third!.finds = 'pass'
  await exchange(third!)
  assert.deepEqual(world.sent.map(({ from }) => from), [third!.wallet.address])
})

test('tee attest leaves a seller alone while its NONE waits, and sends without the channel', async (t) => {
  const { world, auditors: [first, second], attest, saveChannel } = await setUp(t)
  // No exchange yet this epoch.
  assert.equal((await attest(second!)).status, 'sent')
  assert.equal(world.sent.length, 1)

  // One is public already.
  await saveChannel(first!)
  assert.equal((await attest(first!)).status, 'sent')
  assert.equal(world.sent.length, 2)

  const { world: next, auditors: [author], ...run } = await setUp(t)
  await run.saveChannel(author!)
  assert.equal((await run.attest(author!)).status, 'skipped')
  const { audit } = author!.own.nones[0]!
  assert.equal((await run.attestAll(author!)).status, 'already')
  assert.equal(author!.checks, 1)
  // `--peer` always checks, and a second failure keeps the first NONE.
  assert.equal((await run.attest(author!)).status, 'skipped')
  assert.deepEqual(author!.own.nones, [{ audit, shared: false }])

  // Its posts no longer come back: one the others have still waits, up to a day; any other one is sent.
  next.now += 2 * HOUR
  author!.own.nones[0]!.shared = true
  await run.saveChannel(author!, next.now - 2 * HOUR)
  assert.equal((await run.attestAll(author!)).status, 'already')
  author!.own.nones[0]!.shared = false
  await run.saveChannel(author!, next.now - 2 * HOUR)
  assert.equal((await run.attestAll(author!)).status, 'sent')
  assert.equal(next.sent.length, 1)
})

test('no NONE goes out while the channel\'s files are damaged, or for an hour after they were rebuilt with nobody in touch', async (t) => {
  const { world, auditors: [author], attest, attestAll, saveChannel } = await setUp(t)
  await saveChannel(author!)
  const path = join(ownStateDirectory(author!.dataDir, 1, REGISTRY), 'state.json')
  await writeFile(path, '{"version":1,"epo')
  await assert.rejects(attest(author!), /is damaged \(.*state\.json\)/)
  assert.match((await attestAll(author!)).reason, /is damaged/)
  author!.own.rebuiltAt = world.now
  await saveChannel(author!, 0)
  await assert.rejects(attest(author!), /files were damaged and rebuilt.*nothing is sent for another 60 minute/)
  assert.deepEqual(world.sent, [])
  world.now += HOUR
  assert.equal((await attest(author!)).status, 'sent')
})

test('a check the seller passes drops the NONE that waits, and in the epoch\'s last day none waits', async (t) => {
  const { world, auditors: [first, second], attest, saveChannel } = await setUp(t)
  await saveChannel(first!)
  await attest(first!)
  assert.equal(first!.own.nones.length, 1)
  first!.finds = 'offline'
  await attest(first!)
  assert.equal(first!.own.nones.length, 1, 'an offline seller passed nothing')
  first!.finds = 'pass'
  assert.equal((await attest(first!)).status, 'sent')
  assert.deepEqual([first!.own.nones, world.sent], [[], []])
  world.now = EPOCH_ENDS_AT - ANSWER_SECONDS
  await saveChannel(second!)
  assert.equal((await attest(second!)).status, 'sent')
  assert.equal(world.sent.length, 1)
})
