import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SILENT_AFTER_SECONDS } from '../audit-handover.js'
import type { AuditorState, SignedAudit } from './messages.js'
import { loadOwnState, saveOwnState, type OwnState } from './own-state.js'
import { EPOCH, kbfAudit, randomHash, state } from './state.test-support.js'
import type { ChannelStore } from './store.js'
import { channelView } from './view.js'

const [A, B] = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002'] as const
const NOW = 100_000
const own = (audits: SignedAudit[] = []): OwnState => ({
  version: 1, auditor: A, epoch: EPOCH, startedAt: 1, confirming: [], answers: [], unfetched: {},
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

test('own state is for this user and this epoch only, and a broken file counts as none', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-own-state-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  assert.equal(await loadOwnState(directory, EPOCH), null)
  const saved = own([kbfAudit(A, 1)])
  await saveOwnState(directory, saved)
  assert.deepEqual(await loadOwnState(directory, EPOCH), saved)
  assert.equal((await stat(join(directory, 'state.json'))).mode & 0o777, 0o600)
  assert.equal(await loadOwnState(directory, EPOCH + 1), null)
  await writeFile(join(directory, 'state.json'), '{')
  assert.equal(await loadOwnState(directory, EPOCH), null)
})
