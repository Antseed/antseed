import assert from 'node:assert/strict';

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
