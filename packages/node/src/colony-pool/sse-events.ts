import { parseSseBlock } from '@antseed/api-adapter';

/**
 * How both ends of a sealed stream split it into events and read their data.
 * The split is this format's own, not a general SSE reader's: the sealed
 * service (spark-seal, `e2e.py`) splits the same way, and an answer's digest
 * and receipt depend on both ends cutting the same records.
 */

export function splitEvents(buffer: string): { events: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  const rest = parts.pop() ?? '';
  return { events: parts.filter((event) => event.trim().length > 0), rest };
}

export function eventData(event: string): string | null {
  return parseSseBlock(event)?.data ?? null;
}
