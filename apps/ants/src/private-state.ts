import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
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
