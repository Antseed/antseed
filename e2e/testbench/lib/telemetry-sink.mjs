import { execFile } from 'node:child_process';
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Project key the testbench buyer sends with its batches; the sink accepts no other. */
export const TELEMETRY_SINK_PROJECT_KEY = 'testbench-telemetry-sink';

/**
 * A local stand-in for PostHog that keeps every event the buyer sends (`POST /batch/`). The buyer sends only to an
 * HTTPS host (`resolvePostHogConfig`), so the sink serves a self-signed certificate for 127.0.0.1 that it writes to
 * `dir` and the buyer trusts through `NODE_EXTRA_CA_CERTS`. Nothing leaves the machine.
 */
export async function startTelemetrySink(dir) {
  const key = join(dir, 'telemetry-sink.key');
  const cert = join(dir, 'telemetry-sink.crt');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1']);
  const events = [];
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (request, response) => {
    const chunks = [];
    // A buyer stopped in the middle of an upload drops that batch; the sink keeps serving the next one.
    try {
      for await (const chunk of request) chunks.push(chunk);
    } catch {
      response.destroy();
      return;
    }
    const path = (request.url ?? '/').split('?')[0];
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not a batch */ }
    if (request.method !== 'POST' || path !== '/batch/' || body?.api_key !== TELEMETRY_SINK_PROJECT_KEY || !Array.isArray(body.batch)) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end('{"status":0}');
      return;
    }
    const receivedAt = Date.now();
    for (const event of body.batch) events.push({ ...event, receivedAt });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"status":1}');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `https://127.0.0.1:${server.address().port}`;
  return {
    url,
    events,
    /**
     * What a buyer needs to send its telemetry here. `CI` and `DO_NOT_TRACK` are cleared for this buyer only, since
     * either turns its telemetry off; it can send to nothing but this sink.
     */
    buyerEnv: { POSTHOG_HOST: url, POSTHOG_PROJECT_API_KEY: TELEMETRY_SINK_PROJECT_KEY, NODE_EXTRA_CA_CERTS: cert, CI: '', DO_NOT_TRACK: '' },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
