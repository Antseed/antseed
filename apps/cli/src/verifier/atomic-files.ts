import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, link, mkdir, open, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import { readFileSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { canonicalJsonStringify } from '@antseed/fingerprints'

export async function writeJsonAtomic(path: string, value: unknown, canonical = false): Promise<void> {
  const text = canonical ? canonicalJsonStringify(value) : JSON.stringify(value, null, 2)
  await writeTextAtomic(path, text)
}

export async function readJsonIfExists<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** A saved file that does not hold what it should, after a full disk or a power cut say. Its message says what to do. */
export class DamagedFileError extends Error {
  constructor(readonly path: string, what: string, step: string) {
    super(`${what} is damaged (${path}); ${step}`)
    this.name = 'DamagedFileError'
  }
}

/** Keeps a damaged file under another name, so that nothing reads it again, and returns that name. */
export async function moveDamagedAside(path: string): Promise<string> {
  const aside = asideName(path)
  await rename(path, aside)
  return aside
}

/** As `moveDamagedAside` for a file that must not be missing in between: it stays until the caller has written it again. */
export async function copyDamagedAside(path: string): Promise<string> {
  const aside = asideName(path)
  await copyFile(path, aside)
  return aside
}

function asideName(path: string): string {
  return `${path}.damaged-${Date.now()}`
}

/** `readJsonIfExists` for a file that can be done without: a damaged one is moved aside, with a warning, and counts as none. */
export async function readJsonOrMoveAside<T>(path: string, what: string): Promise<T | null> {
  try {
    return await readJsonIfExists<T>(path)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    console.warn(`${what} was damaged and is started again (kept as ${await moveDamagedAside(path)})`)
    return null
  }
}

/** `mode`: permissions of the file, for one that other local users must not read. */
export function writeTextAtomic(path: string, text: string, mode?: number): Promise<void> {
  return writeBytesAtomic(path, text, mode)
}

export async function writeBytesAtomic(path: string, text: string | Uint8Array, mode?: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeExclusive(temporary, text, mode)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

const UNREADABLE_LOCK_STALE_MS = 60_000

export interface FileLock {
  release(): Promise<void>
  /** `release` for a process's `exit` handler, which cannot wait. */
  releaseSync(): void
}

/** A lock another live process holds. Its message says what holds it (`heldMessage`), or that a verifier run does. */
export class LockHeldError extends Error {
  constructor(readonly path: string, heldMessage: string | null) {
    super(`${heldMessage ?? 'verifier run already active'} (lock ${path})`)
    this.name = 'LockHeldError'
  }
}

/**
 * When process `pid` started, as text that no other process with this pid ever has; null when it can't be read. A pid
 * alone names no process: after a restart another one has it, in a container often this one.
 */
export async function processStart(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') {
      const [stat, boot] = await Promise.all([readFile(`/proc/${pid}/stat`, 'utf8'), readFile('/proc/sys/kernel/random/boot_id', 'utf8')])
      // Clock ticks since the boot: field 22, counted behind the name, which can hold spaces and brackets itself.
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      return ticks && /^\d+$/.test(ticks) && boot.trim() ? `${boot.trim()} ${ticks}` : null
    }
    if (process.platform === 'darwin') {
      const { stdout } = await promisify(execFile)('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 5_000 })
      const startedAt = Date.parse(`${stdout.trim()} UTC`)
      return Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : null
    }
  } catch {
    // No such process any more, or this system does not say.
  }
  return null
}

let ownStart: Promise<string | null> | undefined

/** A lock without `processStart` (older CLIs) is another process's when its pid started this much after it was written. */
const PID_REUSE_MARGIN_MS = 60_000

/** Whether the live process `pid` is not the one that wrote the lock. In doubt it is. */
async function isPidReused(pid: number, lock: { processStart?: unknown; createdAt?: unknown }): Promise<boolean> {
  const start = await processStart(pid)
  if (start === null) return false
  if (typeof lock.processStart === 'string') return lock.processStart !== start
  // Only macOS keeps the time of day a process started at. Linux computes it from a clock that may have been set since.
  if (process.platform !== 'darwin' || typeof lock.createdAt !== 'string') return false
  return Date.parse(start) > Date.parse(lock.createdAt) + PID_REUSE_MARGIN_MS
}

/**
 * Takes the lock at `path` without waiting; a dead owner's lock is taken over. `heldMessage` is what
 * another process trying the lock is told while this one holds it.
 */
export async function acquirePidFileLock(path: string, options: { heldMessage?: string } = {}): Promise<FileLock> {
  await mkdir(dirname(path), { recursive: true })
  const token = randomUUID()
  const start = await (ownStart ??= processStart(process.pid))
  const contents = JSON.stringify({
    pid: process.pid, token, createdAt: new Date().toISOString(),
    ...(start ? { processStart: start } : {}),
    ...(options.heldMessage ? { heldMessage: options.heldMessage } : {}),
  })
  const temporary = `${path}.tmp-${process.pid}-${token}`
  await writeExclusive(temporary, contents)
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await link(temporary, path)
        return {
          async release() {
            try {
              const current = JSON.parse(await readFile(path, 'utf8')) as { token?: unknown }
              if (current.token === token) await unlink(path)
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
          },
          releaseSync() {
            try {
              const current = JSON.parse(readFileSync(path, 'utf8')) as { token?: unknown }
              if (current.token === token) unlinkSync(path)
            } catch {
              // Gone already, or unreadable: a lock whose process has exited is stale for the next one anyway.
            }
          },
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const stale = await readStaleLock(path)
        if (stale === null) throw new LockHeldError(path, await readHeldMessage(path))
        await removeStaleLock(path, stale)
      }
    }
    throw new Error(`could not acquire verifier lock ${path}`)
  } finally {
    await rm(temporary, { force: true })
  }
}

/** Whether a live process holds the lock at `path` now. */
export async function isPidFileLocked(path: string): Promise<boolean> {
  return await readStaleLock(path) === null
}

async function writeExclusive(path: string, text: string | Uint8Array, mode?: number): Promise<void> {
  const handle = await open(path, 'wx', mode)
  try {
    await handle.writeFile(text)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Returns the lock's contents when its owner process is gone, also when another one has its pid now, or null when the
 * lock is held.
 * Locks are linked into place fully written, so an unreadable lock is treated as held,
 * unless it is older than a minute (left behind by a crashed older build).
 */
async function readStaleLock(path: string): Promise<string | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
  let lock: { pid?: unknown; processStart?: unknown; createdAt?: unknown }
  try {
    lock = JSON.parse(text) as typeof lock
  } catch {
    return (await isOlderThan(path, UNREADABLE_LOCK_STALE_MS)) ? text : null
  }
  const pid = Number(lock.pid)
  if (!Number.isInteger(lock.pid) || pid <= 0) return null
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return text
  }
  return await isPidReused(pid, lock) ? text : null
}

async function readHeldMessage(path: string): Promise<string | null> {
  try {
    const message = (JSON.parse(await readFile(path, 'utf8')) as { heldMessage?: unknown }).heldMessage
    return typeof message === 'string' && message.length > 0 ? message : null
  } catch {
    return null
  }
}

async function isOlderThan(path: string, ageMs: number): Promise<boolean> {
  try {
    return Date.now() - (await stat(path)).mtimeMs > ageMs
  } catch {
    return false
  }
}

/** Removes the lock only if it still holds the stale contents, so a fresh owner's lock survives. */
async function removeStaleLock(path: string, staleText: string): Promise<void> {
  const aside = `${path}.stale-${process.pid}-${randomUUID()}`
  try {
    await rename(path, aside)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  try {
    if ((await readFile(aside, 'utf8')) !== staleText) {
      await link(aside, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error
      })
    }
  } finally {
    await rm(aside, { force: true })
  }
}
