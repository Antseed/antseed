// What the stress harness (harness.mjs, ci.mjs) and the testbench (testbench/lib/stress.mjs) make of a streamed answer
// that failed, and which failures a load with faults injected upstream may see.

/** The failure kind of a stream whose transfer ended normally with `text`, or null for a whole answer. */
export function endedStreamFailure(text) {
  if (text.includes('[DONE]')) return null;
  const at = text.lastIndexOf('"error"');
  return at === -1 ? 'stream-truncated' : `stream-error:${text.slice(at, at + 80)}`;
}

/** The failure kind of a request whose `fetch` or read threw `error`: a stream that had started was broken off. */
export function brokenRequestFailure({ stream, status }, error) {
  return stream && status === 200 ? 'stream-broken-off' : `fetch:${error.cause?.code ?? error.name ?? error.message}`;
}

/**
 * The `faults` gate. Faults are injected upstream: only those may fail. A stream cut there has to break off for the
 * client too: one that ends normally without its [DONE] (`stream-truncated`) looks like a whole answer.
 */
export const FAULTS_GATE = { minOk: 0.7, allowedFailures: /^(500:server_error|502:Upstream error: fetch failed|stream-broken-off)$/ };
