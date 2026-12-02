import assert from 'node:assert/strict';
import type { Api, Model } from '@mariozechner/pi-ai';
import { compact } from '@mariozechner/pi-coding-agent';

/** The error every stubbed request answers with, so the caller sees it and nothing is sent. */
export const STOP = 'stop before sending';

/**
 * The request bodies pi's own compaction sends, in the order they left. It
 * calls the provider directly, outside a chat turn, so the only place to see
 * them is the wire: fetch is replaced and answers 400, and nothing leaves.
 * Test support only.
 */
export async function compactionRequestBodies(run: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const bodies: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: STOP } }), { status: 400, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    await assert.rejects(run, new RegExp(STOP));
  } finally {
    globalThis.fetch = originalFetch;
  }
  return bodies;
}

/** A one-message history to summarise. */
export const HISTORY = [{ role: 'user' as const, content: 'hello', timestamp: 0 }];

/**
 * pi's compaction of `HISTORY` with `reserveTokens`, as a run of it: split
 * (two summaries, the history and the turn's prefix) or not (one).
 */
export function compaction(model: Model<Api>, apiKey: string, { split, reserveTokens = 16_384 }: { split: boolean; reserveTokens?: number }): () => Promise<unknown> {
  return () => compact({
    firstKeptEntryId: 'entry-1',
    messagesToSummarize: HISTORY,
    turnPrefixMessages: split ? HISTORY : [],
    isSplitTurn: split,
    tokensBefore: 0,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens, keepRecentTokens: 20_000 },
  }, model, apiKey);
}
