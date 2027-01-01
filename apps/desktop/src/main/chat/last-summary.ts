import type { CompactionEntry, SessionEntry } from '@mariozechner/pi-coding-agent';

/** A chat's last summary: where it is among the chat's entries, and where the first one it kept is, or -1. */
export function findLastSummary(entries: SessionEntry[]): { summary: CompactionEntry | undefined; index: number; keptFrom: number } {
  let index = entries.length - 1;
  while (index >= 0 && entries[index]!.type !== 'compaction') index--;
  const summary = entries[index] as CompactionEntry | undefined;
  return { summary, index, keptFrom: summary ? entries.findIndex((entry) => entry.id === summary.firstKeptEntryId) : -1 };
}
