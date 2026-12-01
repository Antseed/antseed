import assert from 'node:assert/strict';
import { request } from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { startTelemetrySink, TELEMETRY_SINK_PROJECT_KEY } from '../lib/telemetry-sink.mjs';

/** POSTs `body` to the sink; with `cutAfter`, sends only that many bytes of it and then drops the connection. */
function post(url, body, { cutAfter } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(`${url}/batch/`, { method: 'POST', rejectUnauthorized: false, agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', (error) => (cutAfter === undefined ? reject(error) : resolve('dropped')));
    if (cutAfter === undefined) {
      req.end(body);
    } else {
      req.write(body.slice(0, cutAfter));
      setTimeout(() => { req.destroy(); resolve('dropped'); }, 100);
    }
  });
}

it('a telemetry upload dropped halfway is discarded, and the sink takes the next batch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telemetry-sink-'));
  const sink = await startTelemetrySink(dir);
  try {
    const batch = JSON.stringify({ api_key: TELEMETRY_SINK_PROJECT_KEY, batch: [{ event: 'buyer_request_finished', properties: { outcome: 'success' } }] });
    assert.equal(await post(sink.url, batch, { cutAfter: 20 }), 'dropped');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await post(sink.url, batch), 200);
    assert.deepEqual(sink.events.map((event) => event.event), ['buyer_request_finished']);
  } finally {
    await sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
