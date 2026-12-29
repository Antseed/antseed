import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  acquirePidFileLock,
  isPidFileLocked,
  LockHeldError,
  processStart,
  readJsonIfExists,
  writeJsonAtomic,
  writeTextAtomic,
} from './atomic-files.js'

test('atomic writers create parent directories and replace complete files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-atomic-'))
  const path = join(directory, 'nested', 'value.json')
  try {
    await writeTextAtomic(path, 'first')
    await writeJsonAtomic(path, { value: 'second' })
    assert.equal(await readFile(path, 'utf8'), '{\n  "value": "second"\n}')
    assert.deepEqual(await readJsonIfExists(path), { value: 'second' })
    assert.equal(await readJsonIfExists(join(directory, 'missing.json')), null)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('atomic writers remove temporary files after a failed rename', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-atomic-'))
  const path = join(directory, 'destination')
  try {
    await mkdir(path)
    await assert.rejects(writeTextAtomic(path, 'value'))
    assert.deepEqual(await readdir(directory), ['destination'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('PID locks reject live owners and recover stale owners', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-lock-'))
  const path = join(directory, 'run.lock')
  try {
    const lock = await acquirePidFileLock(path)
    await assert.rejects(acquirePidFileLock(path), /already active/)
    await lock.release()
    await writeFile(path, JSON.stringify({ pid: 2_147_483_647, token: 'stale' }))
    const recovered = await acquirePidFileLock(path)
    const current = JSON.parse(await readFile(path, 'utf8')) as { pid: number }
    assert.equal(current.pid, process.pid)
    await recovered.release()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('PID locks treat a fresh unreadable lock as held, not stale', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-lock-'))
  const path = join(directory, 'run.lock')
  try {
    await writeFile(path, '')
    await assert.rejects(acquirePidFileLock(path), /already active/)
    assert.equal(await readFile(path, 'utf8'), '', 'the other owner keeps its lock')
    const old = new Date(Date.now() - 120_000)
    await utimes(path, old, old)
    const recovered = await acquirePidFileLock(path)
    await recovered.release()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('PID locks never expose a partly written lock and leave no temporary files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-lock-'))
  const path = join(directory, 'run.lock')
  try {
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquirePidFileLock(path)))
    const held = results.filter((result) => result.status === 'fulfilled')
    assert.equal(held.length, 1)
    const current = JSON.parse(await readFile(path, 'utf8')) as { pid: number }
    assert.equal(current.pid, process.pid)
    await (held[0] as PromiseFulfilledResult<{ release(): Promise<void> }>).value.release()
    assert.deepEqual(await readdir(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a held lock says what holds it: a submit publishing evidence holds the run lock for its upload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-lock-'))
  const path = join(directory, '.run.lock')
  try {
    const lock = await acquirePidFileLock(path, { heldMessage: 'a `verifier submit` is publishing audit evidence; run again when it has finished' })
    await assert.rejects(acquirePidFileLock(path), (error: unknown) => error instanceof LockHeldError
      && error.message === `a \`verifier submit\` is publishing audit evidence; run again when it has finished (lock ${path})`)
    await lock.release()
    const plain = await acquirePidFileLock(path)
    await assert.rejects(acquirePidFileLock(path), (error: unknown) => error instanceof LockHeldError
      && error.message === `verifier run already active (lock ${path})`)
    await plain.release()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a crashed owner\'s lock is taken over although another process has its pid now; a held one never is', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'antseed-lock-'))
  const path = join(directory, '.run.lock')
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const exited = once(other, 'exit')
  t.after(async () => {
    other.kill('SIGKILL')
    await exited
    await rm(directory, { recursive: true, force: true })
  })
  const write = (lock: Record<string, unknown>) => writeFile(path, JSON.stringify({ token: 'crashed', createdAt: new Date().toISOString(), ...lock }))
  const assertHeld = async (why: string) => {
    assert.equal(await isPidFileLocked(path), true, why)
    await assert.rejects(acquirePidFileLock(path), LockHeldError, why)
    assert.equal((JSON.parse(await readFile(path, 'utf8')) as { token: string }).token, 'crashed', why)
  }
  const assertTakenOver = async (why: string) => {
    assert.equal(await isPidFileLocked(path), false, why)
    await (await acquirePidFileLock(path)).release()
    await assert.rejects(readFile(path), { code: 'ENOENT' }, why)
  }

  const start = (await processStart(other.pid!))!
  assert.ok(start, 'macOS and Linux say when a process started')
  assert.equal(await processStart(other.pid!), start, 'the same each time')
  await write({ pid: other.pid, processStart: start })
  await assertHeld('its owner lives')
  await write({ pid: other.pid, processStart: 'before the reboot' })
  await assertTakenOver('an ordinary process has the pid now')
  await write({ pid: process.pid, processStart: 'the container before' })
  await assertTakenOver('this very process has the pid now')

  // Older CLIs noted only the time.
  await write({ pid: other.pid })
  await assertHeld('an old lock of a live owner')
  await write({ pid: other.pid, createdAt: new Date(Date.now() - 3_600_000).toISOString() })
  if (process.platform === 'darwin') await assertTakenOver('written before the process with its pid started')
  else await assertHeld('this system does not keep the time of day a process started at')
  await write({ pid: other.pid, createdAt: 'unknown' })
  await assertHeld('in doubt')

  // Where the start can't be read, a live pid is the owner.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  try {
    await write({ pid: other.pid, processStart: 'before the reboot', createdAt: new Date(0).toISOString() })
    await assertHeld('unreadable')
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
