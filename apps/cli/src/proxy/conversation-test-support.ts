/** Test-only: what an older version of the buyer leaves in its data dir. */
import { utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CONVERSATIONS_FILE } from './conversation-store.js'

export const LEGACY_TMP_FILE = `${CONVERSATIONS_FILE}.tmp`

/** Dates a file a minute back: a write that old is not in progress. */
export async function leaveBehind(path: string): Promise<void> {
  const then = new Date(Date.now() - 60_000)
  await utimes(path, then, then)
}

/**
 * A conversations.json whose one row still has the first prompt as a snippet, and the
 * temp file of a write that was interrupted. Returns the file's contents.
 */
export async function writeLegacyFiles(dir: string, prompt: string, extra: Record<string, unknown> = {}): Promise<string> {
  const now = Date.now()
  const legacy = JSON.stringify({
    conversations: [{ tool: 'codex', sessionKey: 's1', snippet: prompt, label: 'Kept name', createdAt: now, lastActiveAt: now, ...extra }],
  })
  await writeFile(join(dir, CONVERSATIONS_FILE), legacy, 'utf8')
  await writeFile(join(dir, LEGACY_TMP_FILE), legacy, 'utf8')
  await leaveBehind(join(dir, LEGACY_TMP_FILE))
  return legacy
}
