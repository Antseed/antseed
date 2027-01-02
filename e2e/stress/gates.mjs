// The load gate that the stress CI (ci.mjs) and the testbench (testbench/lib/stress.mjs) judge a load's client results with.

/** The failure of a streamed answer whose connection broke after its 200. */
export const STREAM_BROKEN_OFF = 'stream-broken-off';

/** The failure of one whose connection broke after its `[DONE]`: a client that stops reading there took the answer for a whole one. */
const BROKEN_OFF_AFTER_DONE = 'stream-broken-off-after-done';

/** Whether the part of a Chat stream read so far has its last frame, whole. */
export function hasDoneFrame(text) {
  return /^data: ?\[DONE\]\r?\n\r?\n/m.test(text);
}

/** Faults are injected upstream: only those may fail. A stream cut there has to break off for the client too, not end like a whole answer. */
export const FAULTS_GATE = { minOk: 0.7, allowedFailures: new RegExp(`^(500:server_error|502:Upstream error: fetch failed|${STREAM_BROKEN_OFF})$`) };

/** The failure of a request whose fetch or read threw `error`. */
export function connectionFailure(record, error) {
  if (!record.stream || record.status !== 200) return `fetch:${error.cause?.code ?? error.name ?? error.message}`;
  return record.sawDone ? BROKEN_OFF_AFTER_DONE : STREAM_BROKEN_OFF;
}

/** How many streams broke off for the client that the mock did not cut. `deliveries` is the mock's record of each request, by tag. */
export function brokenOffWithoutFault(results, deliveries) {
  return results.filter((entry) => entry.error === STREAM_BROKEN_OFF && deliveries.get(entry.tag)?.status !== 'disconnect').length;
}

/**
 * Problems a load's client results have against a gate (empty when they pass). Where streams may break off, `client` has to say how
 * many did so with no fault behind it (`brokenOffWithoutFault`): without that count, each one is a problem.
 */
export function gateProblems(client, gate) {
  const problems = [];
  const okShare = client.ok / Math.max(1, client.total - client.clientAborted);
  if (okShare < gate.minOk) problems.push(`${client.ok}/${client.total} ok, below the ${Math.round(gate.minOk * 100)}% floor`);
  if (gate.allowedFailures) {
    for (const kind of Object.keys(client.failures)) {
      if (!gate.allowedFailures.test(kind)) problems.push(`unexpected failure kind: ${kind} (${client.failures[kind]})`);
    }
    const unexplained = client.brokenOffWithoutFault ?? client.failures[STREAM_BROKEN_OFF];
    if (unexplained) problems.push(`${unexplained} streams broke off with no injected disconnect`);
  }
  if (gate.restart && client.failedOutsideRestartWindow) problems.push(`${client.failedOutsideRestartWindow} failures outside the restart window`);
  return problems;
}
