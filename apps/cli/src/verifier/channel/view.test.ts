import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SILENT_AFTER_SECONDS } from '../audit-handover.js'
import type { AuditorState, SignedAudit, SignedTeeAudit } from './messages.js'
import { loadOwnState, saveOwnState, type OwnState } from './own-state.js'
import { EPOCH, kbfAudit, randomHash, state } from './state.test-support.js'
import { loadChannelStore, replaceDamagedStore, updateChannelStore, type ChannelStore } from './store.js'
import { channelView } from './view.js'

const [A, B] = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002'] as const
const NOW = 100_000
const own = (audits: SignedAudit[] = []): OwnState => ({
  version: 1, auditor: A, epoch: EPOCH, startedAt: 1, nones: [], confirming: [], answers: [], unfetched: {},
  audits: audits.map((audit) => ({ audit, shared: true, model: 'kimi-k3', key: 'kimi-k3', runId: 'run', evidencePath: '/e.json', packagePath: null })),
})
const store = (ownPostAt: number, audits: SignedAudit[]): ChannelStore => ({
  version: 1, epoch: EPOCH, publicKeys: {}, addresses: {}, sealed: {}, sharedAt: { '0xab': 5 },
  posts: {
    [A]: { id: 'a', createdAt: ownPostAt, state: state({ progressAt: 7 }) },
    [B]: { id: 'b', createdAt: NOW - 60, state: state({ progressAt: 9, audits }) },
  },
})

test('the view joins this auditor\'s audits with the others\', while its own posts come back', () => {
  const [mine, theirs] = [kbfAudit(A, 1), kbfAudit(B, 2)]
  const view = channelView(own([mine]), store(NOW - 60, [theirs]), NOW)
  assert.equal(view.usable, true)
  assert.deepEqual(new Set(view.reports.audits), new Set([mine, theirs]))
  assert.deepEqual([...view.progress], [[A, 7], [B, 9]])
})

test('while its own posts do not come back, others\' silence and audits mean nothing', () => {
  const view = channelView(own([kbfAudit(A, 1)]), store(NOW - 3_600, [kbfAudit(B, 2)]), NOW)
  assert.equal(view.usable, false)
  assert.deepEqual([view.reports.audits, view.progress.size, view.reports.lastPostAt.size], [[], 0, 0])
  assert.deepEqual(view.reports.sharedAt, { '0xab': 5 }, 'a report keeps its time')
})

test('a model counts as worked on until the auditor that said so last makes no progress for 12 hours, in reach or not', () => {
  const model = randomHash()
  const workedOn = (postAt: number, theirs: Partial<AuditorState>, now = NOW, ownPostAt = now) => {
    const posts = { [A]: { id: 'a', createdAt: ownPostAt, state: state({ progressAt: now, working: [randomHash()] }) }, [B]: { id: 'b', createdAt: postAt, state: state(theirs) } }
    return [...channelView(own(), { ...store(now, []), posts }, now).workedOn]
  }
  const working = [model]
  assert.deepEqual(workedOn(NOW, { working, progressAt: NOW - SILENT_AFTER_SECONDS + 1 }), [model], 'not this auditor\'s own')
  assert.deepEqual(workedOn(NOW, { working, progressAt: NOW - SILENT_AFTER_SECONDS }), [], 'no progress')
  assert.deepEqual(workedOn(NOW - 3_700, { working, progressAt: NOW - 3_700 }), [model], 'its computer sleeps')
  assert.deepEqual(workedOn(NOW, { working, progressAt: NOW }, NOW, NOW - 3_600), [], 'the channel does not work')
})

test('a confirmation this auditor took on counts from its own state, the others\' from their posts', () => {
  const turn = (since: number) => ({ kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), since })
  const [mine, theirs] = [turn(1), turn(2)]
  const posts = { [A]: { id: 'a', createdAt: NOW, state: state({ confirming: [turn(3)] }) }, [B]: { id: 'b', createdAt: NOW, state: state({ confirming: [theirs] }) } }
  const { reports } = channelView({ ...own(), confirming: [mine] }, { ...store(NOW, []), posts }, NOW)
  assert.deepEqual(reports.turns, [{ ...theirs, auditor: B }, { ...mine, auditor: A }])
})

test('NONEs and what was found on them are apart from the reports on services; an attestation is no request', () => {
  const none = (auditor: string, level = 0): SignedTeeAudit => {
    const { evidenceHash, signature } = kbfAudit(auditor, 1)
    return { kind: 'tee', auditor, epoch: EPOCH, round: 3, agentId: '5', owner: B, level, imageDigest: `0x${'0'.repeat(64)}`, evidenceHash, signature, finishedAt: 1 }
  }
  const [mine, theirs] = [none(A), none(B)]
  const answer = { kind: 'tee' as const, agentId: '5', owner: B, round: 3, to: A, level: 1, answeredAt: 2 }
  const posts = { [A]: { id: 'a', createdAt: NOW, state: state() }, [B]: { id: 'b', createdAt: NOW, state: state({ audits: [theirs, none(B, 1)], answers: [answer] }) } }
  const view = channelView({ ...own(), nones: [{ audit: mine, shared: true }] }, { ...store(NOW, []), posts }, NOW)
  assert.deepEqual(view.tee, { nones: [theirs, mine], answers: [{ ...answer, auditor: B }] })
  assert.deepEqual([view.reports.audits, view.reports.answers], [[], []])
})

test('a confirmation is announced once another auditor has the post with it', () => {
  const turn = { kind: 'kbf' as const, modelHash: randomHash(), agentId: '1', serviceHash: randomHash(), since: 1 }
  const announced = (posted: typeof turn[], ownPostAt = NOW) => {
    const posts = { [A]: { id: 'a', createdAt: ownPostAt, state: state({ confirming: posted }) } }
    return channelView({ ...own(), confirming: [turn] }, { ...store(NOW, []), posts }, NOW).announcedTurns
  }
  assert.deepEqual(announced([]), [], 'only this machine knows yet')
  assert.deepEqual(announced([turn]), [turn])
  assert.deepEqual(announced([turn], NOW - 3_600), [], 'the channel does not work')
})

test('own state is for this user and this epoch only, and a damaged file is never taken as none', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-own-state-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  assert.equal(await loadOwnState(directory, EPOCH), null)
  const saved = own([kbfAudit(A, 1)])
  await saveOwnState(directory, saved)
  assert.deepEqual(await loadOwnState(directory, EPOCH), saved)
  assert.equal((await stat(join(directory, 'state.json'))).mode & 0o777, 0o600)
  assert.equal(await loadOwnState(directory, EPOCH + 1), null)
  for (const damaged of ['{', '', '{"version":1}']) {
    await writeFile(join(directory, 'state.json'), damaged)
    await assert.rejects(loadOwnState(directory, EPOCH), /damaged \(.*state\.json\).*`antseed verifier exchange` rebuilds it/)
  }
})

test('damaged posts are never taken as none, also not by a swap, and are started again with what is known', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-channel-store-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'posts.json')
  assert.deepEqual((await loadChannelStore(path, EPOCH)).posts, {})
  await writeFile(path, '{"version":1,"epo')
  await assert.rejects(loadChannelStore(path, EPOCH), /damaged \(.*posts\.json\)/)
  await assert.rejects(updateChannelStore(path, EPOCH, () => {}), /damaged/)
  const aside = await replaceDamagedStore(path, EPOCH, { '0xab': 5 })
  assert.equal(await readFile(aside, 'utf8'), '{"version":1,"epo')
  const { posts, sharedAt } = await loadChannelStore(path, EPOCH)
  assert.deepEqual([posts, sharedAt], [{}, { '0xab': 5 }])
})
