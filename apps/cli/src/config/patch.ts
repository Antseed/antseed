import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock } from '@antseed/node'
import { ConsoleError } from '../console-error.js'
import { configFromObject, resolveConfigPath } from './loader.js'
import type { AntseedConfig } from './types.js'

/**
 * The one way Antseed edits a config file in place: the gateway console's
 * buyer settings, the seller dashboard and `antseed seller settings`, and
 * `antseed config set`. Only the fields a caller changes are touched, so
 * everything else (defaults left implicit included) stays as written.
 */
type JsonObject = Record<string, unknown>

/** The file a (possibly symlinked) config path points at, so the edit replaces the target rather than the link. */
async function configTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path
    throw error
  }
}

/**
 * Edits the config file in place: reads the raw JSON, lets `mutate` touch
 * only the fields it changes (so everything else, defaults left implicit
 * included, stays as the operator wrote it), and replaces the file
 * atomically with the same mode. A file that does not parse is never
 * overwritten; a missing one is created with just the changed fields.
 * Edits are serialized across processes (CLI, gateway, seller dashboard,
 * payments page) by a lock file next to the config, and a symlinked config
 * is written through to its target.
 */
export async function patchConfigFile<T = void>(configPath: string, mutate: (config: JsonObject) => T, options: { backup?: boolean } = {}): Promise<T> {
  const target = await configTarget(resolveConfigPath(configPath))
  // The lock file lives next to the config, so a new config directory is made first.
  await mkdir(dirname(target), { recursive: true })
  return withFileLock(target, () => patchConfigTarget(target, mutate, options.backup === true))
}

async function patchConfigTarget<T>(path: string, mutate: (config: JsonObject) => T, backup: boolean): Promise<T> {
  let raw: string | null = null
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let config: JsonObject = {}
  if (raw !== null && raw.trim() !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new ConsoleError(409, 'config_unreadable', `The config file ${path} is not valid JSON; fix it before changing settings here`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ConsoleError(409, 'config_unreadable', `The config file ${path} is not a JSON object`)
    }
    config = parsed as JsonObject
  }
  const result = mutate(config)
  const mode = raw === null ? 0o600 : (await stat(path)).mode & 0o777
  // The backup is the exact file this edit replaces, written only once the edit is accepted.
  // Both are replaced through a fresh file, so each always gets the config's current mode.
  if (backup && raw !== null) await replaceFile(`${path}.bak`, raw, mode)
  await replaceFile(path, `${JSON.stringify(config, null, 2)}\n`, mode)
  return result
}

async function replaceFile(path: string, contents: string, mode: number): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, contents, { mode })
    await chmod(temp, mode)
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}


/** The directory itself, or the closest ancestor that exists (a missing config directory is created on save). */
async function nearestDirectory(dir: string): Promise<string> {
  for (let current = dir; ; current = dirname(current)) {
    try {
      await stat(current)
      return current
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(current) === current) throw error
    }
  }
}

/** Saving needs the file and its directory writable (atomic replace); a ConfigMap mount is neither. */
export async function configWritable(configPath: string): Promise<{ writable: boolean; reason: string | null }> {
  const path = await configTarget(resolveConfigPath(configPath))
  const readOnly = { writable: false, reason: `${configPath} is read-only here (for example mounted from a Kubernetes ConfigMap). Change it where it is managed, then restart.` }
  try {
    await access(await nearestDirectory(dirname(path)), constants.W_OK)
  } catch {
    return readOnly
  }
  try {
    await access(path, constants.W_OK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return readOnly
  }
  return { writable: true, reason: null }
}

/**
 * `patchConfigFile` for edits a person makes: refused (409 `config_read_only`)
 * when the file cannot be written, the previous file kept as `config.json.bak`,
 * and the result validated exactly as the node loads it (400 with the reason), then by `check` when given.
 * A file that is already invalid is refused (409 `config_invalid`).
 */
export async function patchValidatedConfig<T = void>(configPath: string, mutate: (raw: JsonObject) => T, check?: ConfigEditCheck<T>): Promise<T> {
  const access = await configWritable(configPath)
  if (!access.writable) throw new ConsoleError(409, 'config_read_only', access.reason!)
  return patchConfigFile(configPath, validatedEdit(mutate, check), { backup: true })
}

/**
 * An edit of a raw config, as both the config file and the dashboard's overrides save one: refused (409
 * `config_invalid`) on a config the loader can't read, applied, then validated exactly as the node loads it (400 with
 * the reason) and by `check` on the configs read before and after.
 */
export function validatedEdit<T>(mutate: (raw: JsonObject) => T, check?: ConfigEditCheck<T>): (raw: JsonObject) => T {
  return (raw) => {
    let before: AntseedConfig
    try {
      before = configFromObject(structuredClone(raw))
    } catch (error) {
      throw new ConsoleError(409, 'config_invalid', `The config file is not valid (${(error as Error).message}); fix it before changing settings here`)
    }
    const result = mutate(raw)
    let after: AntseedConfig
    try {
      after = configFromObject(structuredClone(raw))
    } catch (error) {
      throw new ConsoleError(400, 'invalid_request', (error as Error).message.replace(/^Invalid config:\s*(- )?/i, '').replace(/\n- /g, '; '))
    }
    check?.(before, after, result)
    return result
  }
}

/**
 * A check on a whole config edit, given the config as the loader reads it before and after and what the edit returned;
 * it refuses by throwing.
 */
export type ConfigEditCheck<T = void> = (before: AntseedConfig, after: AntseedConfig, result: T) => void
