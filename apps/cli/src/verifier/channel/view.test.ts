import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { SignedAudit } from './messages.js'
import { loadOwnState, saveOwnState, type OwnState } from './own-state.js'
import { EPOCH, kbfAudit, state } from './state.test-support.js'
import type { ChannelStore } from './store.js'
import { channelView } from './view.js'

const [A, B] = ['0x1000000000000000000000000000000000000001', '0x2000000000000000000000000000000000000002'] as const
const NOW = 100_000
const own = (audits: SignedAudit[] = []): OwnState => ({
  version: 1, auditor: A, epoch: EPOCH, startedAt: 1, answers: [],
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
