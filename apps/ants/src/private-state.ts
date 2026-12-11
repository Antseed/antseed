import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The temporary file a state file is written to before it is renamed into place. */
function temporaryFor(file: string): string {
  return `${file}.${randomBytes(8).toString('hex')}.tmp`;
}

/** Write `value` as JSON readable only by this user, atomically (temporary file, then rename). */
export async function writePrivateJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = temporaryFor(file);
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, file);
}

/** `writePrivateJson`, synchronously (the activity journal saves inside synchronous job updates). */
export function writePrivateJsonSync(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = temporaryFor(file);
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * Runs `write` one call at a time, in call order, so an older snapshot can
 * never land after a newer one. A failed write fails its own call only.
 */
export function oneAtATime<T>(write: (value: T) => Promise<void>): (value: T) => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  return (value) => {
    const next = last.then(() => write(value));
    last = next.catch(() => {});
    return next;
  };
}

/** Saves of one private JSON state file, queued (`oneAtATime`) so overlapping saves keep the latest. */
export function privateJsonFile<T>(file: string): (value: T) => Promise<void> {
  return oneAtATime((value: T) => writePrivateJson(file, value));
}

/** The queue of each file `updatePrivateJson` changes, shared by every dashboard in this process. */
const updateQueues = new Map<string, (step: () => Promise<void>) => Promise<void>>();

/**
 * Change one private JSON state file: `update` gets what the file holds now
 * (undefined when there is none yet) and returns what to write. Changes of a
 * file run one at a time across every caller in this process (the console
 * gateway runs a dashboard per sign-in session, and those of one member and
 * workspace share their files), so each applies its change to what the others
 * saved rather than overwrite it. A file that can't be read or parsed is left
 * as is and fails the change.
 */
export async function updatePrivateJson<T>(file: string, update: (saved: unknown) => T): Promise<T> {
  const key = path.resolve(file);
  let queue = updateQueues.get(key);
  if (!queue) {
    queue = oneAtATime((step: () => Promise<void>) => step());
    updateQueues.set(key, queue);
  }
  let written: T | undefined;
  await queue(async () => {
    let saved: unknown;
    try {
      saved = JSON.parse(await readFile(file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    written = update(saved);
    await writePrivateJson(file, written);
  });
  return written as T;
}
