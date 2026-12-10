import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Wallet, getAddress, getBytes, keccak256, verifyMessage } from 'ethers'
import { ACTIVITY_VERDICT, activityProbeMessageHash, decodeProbeProof, getServiceMetadataId } from '@antseed/node/payments'
import { checkAnswer, completionText, normalizePeerId, probeQuestion, runCanary, type CanaryContext, type OnChainChannel } from './canary-runner.js'
import { listPendingObservations, markSubmitted, savePendingObservation } from './observations.js'

const SELLER = getAddress('0x' + '5e'.repeat(20))
const QUORUM = getAddress('0x' + '30'.repeat(20))
const AUDITOR = getAddress('0x' + '44'.repeat(20))
const CHANNEL_ID = '0x' + 'cd'.repeat(32)
const PEER_ID = SELLER.slice(2).toLowerCase()

const target = {
  peerId: PEER_ID,
  seller: SELLER,
  agentId: 7n,
  service: 'example-model',
  serviceId: getServiceMetadataId('example-model'),
}

/** A fake running buyer: answers each chat request with `answer(prompt)` and tracks spend per request. */
function fakeBuyer(options: {
  answer: (prompt: string) => string | null
  status?: number
  perRequest?: bigint
  close?: { status: string }
}) {
  let spent = 0n
  const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = []
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>))
    const body = init?.body ? JSON.parse(String(init.body)) : null
    requests.push({ url, headers, body })
    if (url.endsWith('/v1/chat/completions')) {
      if (options.status && options.status !== 200) return new Response('upstream down', { status: options.status })
      spent += options.perRequest ?? 30_000n
      const prompt = (body as { messages: Array<{ content: string }> }).messages[0]!.content
      return new Response(JSON.stringify({ choices: [{ message: { content: options.answer(prompt) } }] }), { status: 200 })
    }
    if (url.includes('/_antseed/channels?')) {
      return new Response(JSON.stringify({ ok: true, channels: [{ channelId: CHANNEL_ID, peerId: PEER_ID, live: true, cumulativeSigned: spent.toString() }] }))
    }
    if (url.endsWith('/_antseed/channels/close')) {
      return new Response(JSON.stringify({ ok: true, result: options.close ?? { status: 'closed' } }))
    }
    throw new Error(`unexpected ${url}`)
  }) as typeof fetch
  return { fetchFn, requests, spent: () => spent }
}

/** Answers the probe question correctly by computing what the template asked. */
function correctAnswer(prompt: string): string {
  const numbers = [...prompt.matchAll(/\d+/g)].map((match) => Number(match[0]))
  if (prompt.includes('splitting a dinner bill')) return `Each of you pays ${numbers[1]! / numbers[0]!} dollars.`
  if (prompt.includes('pencils')) return `That is ${numbers[0]! * numbers[1]!} pencils in total.`
  if (prompt.includes('flour')) return `You need ${numbers[0]! * numbers[1]! + numbers[2]!} grams of flour.`
  return `The trip takes ${numbers[2]! / numbers[3]!} hours.`
}

async function context(fetchFn: typeof fetch, channel: Partial<OnChainChannel> = {}, signer = Wallet.createRandom()): Promise<CanaryContext> {
  return {
    buyerUrl: 'http://127.0.0.1:1/',
    identity: 'probe',
    identitySigner: signer,
    epoch: 12n,
    epochStartTime: 1_000n,
    auditor: AUDITOR,
    chainId: 8453n,
    quorumAddress: QUORUM,
    minProbeSpend: 50_000n,
    fetchFn,
    readChannel: async () => ({ buyer: await signer.getAddress(), seller: SELLER, settled: 60_000n, settledAt: 1_500n, status: 2, ...channel }),
    sleep: async () => {},
    random: () => 0.42,
  }
}

test('probe questions have one numeric answer that the checker accepts', () => {
  for (let seed = 0; seed < 40; seed++) {
    let state = seed
    const random = () => ((state = (state * 9301 + 49297) % 233280) / 233280)
    const question = probeQuestion(random)
    assert.deepEqual(checkAnswer(question, correctAnswer(question.prompt)), { ok: true }, question.prompt)
  }
})

test('tells stubs from wrong but real answers', () => {
  const question = { prompt: 'How many pencils is that?', expected: '1234' }
  assert.deepEqual(checkAnswer(question, 'That is 1,234 pencils.'), { ok: true })
  assert.equal((checkAnswer(question, '') as { stub: boolean }).stub, true)
  assert.equal((checkAnswer(question, 'OK') as { stub: boolean }).stub, true)
  assert.equal((checkAnswer(question, 'lorem ipsum') as { stub: boolean }).stub, true)
  assert.equal((checkAnswer(question, question.prompt) as { stub: boolean }).stub, true)
  assert.equal((checkAnswer(question, 'That is 1,235 pencils in total.') as { stub: boolean }).stub, false)
  assert.equal((checkAnswer(question, 'That is 12345 pencils in total.') as { stub: boolean }).stub, false)
})

test('a short answer with the right number is real, and a short wrong number is not a stub', () => {
  const pencils = { prompt: 'I bought 30 boxes with 7 pencils in each for my class. How many pencils is that in total? Keep it short.', expected: '210' }
  for (const answer of ['210', '210.', ' 210 ', '210!', '= 210']) assert.deepEqual(checkAnswer(pencils, answer), { ok: true }, answer)
  assert.deepEqual(checkAnswer({ prompt: 'How many hours does the trip take?', expected: '6' }, '6 hours'), { ok: true })
  // A terse wrong result is a weak answer, never BAD.
  assert.equal((checkAnswer(pencils, '211') as { stub: boolean }).stub, false)
  assert.equal((checkAnswer(pencils, '21') as { stub: boolean }).stub, false)
  // A few characters without a number still read as a stub.
  for (const answer of ['.', 'Sure.', 'yes']) assert.equal((checkAnswer(pencils, answer) as { stub: boolean }).stub, true, answer)
})

test('normalizes peer ids', () => {
  assert.equal(normalizePeerId(' 0xAbCd '), 'abcd')
  assert.equal(normalizePeerId('abcd'), 'abcd')
  assert.equal(normalizePeerId(undefined), '')
})

test('reads text and part-list answers', () => {
  assert.equal(completionText({ choices: [{ message: { content: 'hi there' } }] }), 'hi there')
  assert.equal(completionText({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] }), 'ab')
  assert.equal(completionText({}), null)
})

test('GOOD: real answers, enough spend, cooperative close on chain, then a probe proof the buyer signed', async () => {
  const buyer = fakeBuyer({ answer: correctAnswer })
  const signer = Wallet.createRandom()
  const outcome = await runCanary(target, await context(buyer.fetchFn, {}, signer))
  assert.equal(outcome.verdict, ACTIVITY_VERDICT.GOOD)
  if (outcome.verdict !== ACTIVITY_VERDICT.GOOD) return
  // Two requests at 30,000 reach the 50,000 minimum.
  assert.equal(buyer.requests.filter((request) => request.url.endsWith('/v1/chat/completions')).length, 2)
  const chat = buyer.requests[0]!
  assert.equal(chat.headers['x-antseed-buyer-identity'], 'probe')
  assert.equal(chat.headers['x-antseed-pin-peer'], PEER_ID)
  assert.deepEqual(buyer.requests.find((request) => request.url.endsWith('/close'))!.body, { peerId: PEER_ID, identity: 'probe', channelId: CHANNEL_ID })
  const proof = decodeProbeProof(outcome.probeProof)
  assert.equal(proof.channelId, CHANNEL_ID)
  const message = activityProbeMessageHash({ chainId: 8453n, quorumAddress: QUORUM, epoch: 12n, auditor: AUDITOR, agentId: 7n, channelId: CHANNEL_ID })
  assert.equal(verifyMessage(getBytes(message), proof.buyerSignature), signer.address)
})

test('finds the probe channel whatever case or 0x prefix the buyer prints the peer id with', async () => {
  const buyer = fakeBuyer({ answer: correctAnswer })
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const response = await buyer.fetchFn(input, init)
    if (!String(input).includes('/_antseed/channels?')) return response
    const body = await response.json() as { channels: Array<{ peerId: string }> }
    for (const channel of body.channels) channel.peerId = `0x${channel.peerId.toUpperCase()}`
    return new Response(JSON.stringify(body))
  }) as typeof fetch
  const outcome = await runCanary(target, await context(fetchFn))
  assert.equal(outcome.verdict, ACTIVITY_VERDICT.GOOD)
})

test('stops waiting for the close once the channel timed out on chain', async () => {
  const buyer = fakeBuyer({ answer: correctAnswer })
  let reads = 0
  const ctx = await context(buyer.fetchFn, { status: 3 })
  const readChannel = ctx.readChannel
  const outcome = await runCanary(target, {
    ...ctx,
    settleTimeoutMs: 10 * 60_000,
    now: () => 0,
    readChannel: async (channelId) => { reads += 1; return readChannel(channelId) },
  })
  assert.equal(outcome.verdict, 'inconclusive')
  assert.equal(reads, 1, 'a TimedOut channel never settles: one read is enough')
})

test('BAD: a stub answer, with the transcript as evidence', async () => {
  const buyer = fakeBuyer({ answer: () => 'OK' })
  const outcome = await runCanary(target, await context(buyer.fetchFn))
  assert.equal(outcome.verdict, ACTIVITY_VERDICT.BAD)
  if (outcome.verdict !== ACTIVITY_VERDICT.BAD) return
  assert.match(outcome.reason, /placeholder/)
  assert.equal(outcome.evidence.hash, keccak256(outcome.evidence.bytes))
  assert.equal(outcome.transcript.exchanges[0]!.answer, 'OK')
  assert.ok(!buyer.requests.some((request) => request.url.endsWith('/close')), 'no close after a stub')
})

test('inconclusive: errors, wrong answers, refused closes and channels that do not prove the probe', async () => {
  const cases: Array<[string, ReturnType<typeof fakeBuyer>, Partial<OnChainChannel>, RegExp]> = [
    ['seller error', fakeBuyer({ answer: correctAnswer, status: 503 }), {}, /HTTP 503/],
    ['wrong answer', fakeBuyer({ answer: () => 'I think the answer is 3 or so, roughly.' }), {}, /correct result/],
    ['too little spend', fakeBuyer({ answer: correctAnswer, perRequest: 1n }), {}, /below the minimum probe spend/],
    ['close refused', fakeBuyer({ answer: correctAnswer, close: { status: 'rejected' } }), {}, /did not close/],
    ['timed out channel', fakeBuyer({ answer: correctAnswer }), { status: 3 }, /did not reach the chain/],
    ['settled before the epoch', fakeBuyer({ answer: correctAnswer }), { settledAt: 999n }, /before the epoch/],
    ['other seller', fakeBuyer({ answer: correctAnswer }), { seller: getAddress('0x' + '99'.repeat(20)) }, /another seller/],
  ]
  for (const [name, buyer, channel, reason] of cases) {
    const ctx = await context(buyer.fetchFn, channel)
    let clock = 0
    const outcome = await runCanary(target, { ...ctx, settleTimeoutMs: 1, now: () => (clock += 1) })
    assert.equal(outcome.verdict, 'inconclusive', name)
    if (outcome.verdict === 'inconclusive') assert.match(outcome.reason, reason, name)
  }
})

test('saves GOOD and BAD outcomes for submit, and nothing for an inconclusive one', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'activity-observations-'))
  const good = await runCanary(target, await context(fakeBuyer({ answer: correctAnswer }).fetchFn))
  const bad = await runCanary({ ...target, agentId: 8n }, await context(fakeBuyer({ answer: () => '' }).fetchFn))
  const inconclusive = await runCanary({ ...target, agentId: 9n }, await context(fakeBuyer({ answer: correctAnswer, status: 500 }).fetchFn))
  for (const outcome of [good, bad]) {
    assert.ok(await savePendingObservation({ dataDir, epoch: 12n, moduleIdx: 1, peerId: PEER_ID, outcome }))
  }
  assert.equal(await savePendingObservation({ dataDir, epoch: 12n, moduleIdx: 1, peerId: PEER_ID, outcome: inconclusive }), null)
  const pending = await listPendingObservations(dataDir, 12n)
  assert.deepEqual(pending.map((entry) => [entry.record.agentId, entry.record.verdict]), [['7', 'GOOD'], ['8', 'BAD']])
  const badRecord = pending[1]!.record
  const transcript = await readFile(join(dataDir, 'verifier', 'activity', '12', badRecord.transcriptFile!))
  assert.equal(keccak256(transcript), badRecord.evidenceHash, 'the evidence hash covers the saved bytes')
  await markSubmitted(pending[0]!.path, pending[0]!.record, '0xtx')
  assert.equal((await listPendingObservations(dataDir, 12n))[0]!.record.submittedTx, '0xtx')
})
