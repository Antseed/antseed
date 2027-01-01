import { getLatestCompactionEntry, type CompactionEntry, type SessionEntry } from '@mariozechner/pi-coding-agent';

/** A chat's last summary: where it is among the chat's entries, and where the first one it kept is, or -1. */
export function findLastSummary(entries: SessionEntry[]): { summary: CompactionEntry | undefined; index: number; keptFrom: number } {
  const summary = getLatestCompactionEntry(entries);
  if (!summary) return { summary: undefined, index: -1, keptFrom: -1 };
  return { summary, index: entries.lastIndexOf(summary), keptFrom: entries.findIndex((entry) => entry.id === summary.firstKeptEntryId) };
}
