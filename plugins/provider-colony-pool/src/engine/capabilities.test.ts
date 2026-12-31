import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { probeCapabilities, probeHealth, probeModels } from './capabilities.js';

let fakeEngineSocketCounter = 0;

/** A fake engine's Unix socket, answering `/health` and `/v1/models` the way TensorFold's native server does. */
function fakeEngineSocket(dir: string, handlers: { health?: unknown; models?: unknown }): { socketPath: string; server: Server; requests: string[] } {
  const socketPath = join(dir, `engine-${fakeEngineSocketCounter++}.sock`);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health' && handlers.health !== undefined) {
      res.end(JSON.stringify(handlers.health));
    } else if (req.url === '/v1/models' && handlers.models !== undefined) {
      res.end(JSON.stringify(handlers.models));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    }
  });
  server.listen(socketPath);
  chmodSync(socketPath, 0o600);
  return { socketPath, server, requests };
}

describe('TensorFold capability probing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tensorfold-capabilities-'));
  const servers: Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('reads backend, device, memory and live rates from /health', async () => {
    const { socketPath, server } = fakeEngineSocket(dir, {
      health: {
        status: 'ok', model: 'local-model', model_ids: ['local-model'], max_batch_size: 4,
        backend: 'cuda', device: 'NVIDIA GB10', version: '1.3.9',
        memory: { active: 2_000_000_000, cache: 0, peak: 2_100_000_000, limit: 8_000_000_000 },
        live: { connections: 1, waiting: 0, decode_tokens_per_second: 42.5, prefill_tokens_per_second: 0 },
      },
    });
    servers.push(server);
    const health = await probeHealth(socketPath);
    expect(health).toMatchObject({
      status: 'ok', model: 'local-model', backend: 'cuda', device: 'NVIDIA GB10', maxBatchSize: 4,
      memory: { activeBytes: 2_000_000_000, limitBytes: 8_000_000_000 },
      live: { connections: 1, decodeTokensPerSecond: 42.5 },
    });
  });

  it('reads context_length from /v1/models', async () => {
    const { socketPath, server } = fakeEngineSocket(dir, {
      models: { object: 'list', data: [{ id: 'local-model', object: 'model', created: 0, owned_by: 'tensorfold', context_length: 8192, max_model_len: 8192 }] },
    });
    servers.push(server);
    const models = await probeModels(socketPath);
    expect(models).toEqual([{ id: 'local-model', contextTokens: 8192 }]);
  });

  it('combines both into one EngineCapabilities, with freeMemMiB from the memory limit and active bytes', async () => {
    const { socketPath, server } = fakeEngineSocket(dir, {
      health: {
        status: 'ok', model: 'local-model', max_batch_size: 2, backend: 'cuda', device: 'NVIDIA GB10',
        memory: { active: 1_048_576 * 100, limit: 1_048_576 * 900 },
      },
      models: { object: 'list', data: [{ id: 'local-model', object: 'model', created: 0, owned_by: 'tensorfold', context_length: 32_768, max_model_len: 32_768 }] },
    });
    servers.push(server);
    const caps = await probeCapabilities(socketPath);
    expect(caps).toMatchObject({ ready: true, backend: 'cuda', device: 'NVIDIA GB10', maxParallel: 2, contextTokens: 32_768, freeMemMiB: 800 });
  });

  it('reports not ready when /health fails, whatever its body says', async () => {
    const socketPath = join(dir, 'unhealthy.sock');
    const server = createServer((_req, res) => { res.statusCode = 503; res.end(JSON.stringify({ status: 'ok' })); });
    servers.push(server);
    server.listen(socketPath);
    chmodSync(socketPath, 0o600);
    await expect(probeCapabilities(socketPath)).resolves.toEqual({ ready: false });
  });

  it('reports not ready, without throwing, when the engine refuses the probe', async () => {
    const caps = await probeCapabilities(join(dir, 'does-not-exist.sock'));
    expect(caps).toEqual({ ready: false });
  });

  it('reports not ready when /health answers a status other than "ok" (still warming, or unhealthy)', async () => {
    const { socketPath, server } = fakeEngineSocket(dir, { health: { status: 'unavailable' } });
    servers.push(server);
    const caps = await probeCapabilities(socketPath);
    expect(caps.ready).toBe(false);
  });

  it('never invents a bandwidth figure: TensorFold reports none, and EngineCapabilities has no such field', async () => {
    const { socketPath, server } = fakeEngineSocket(dir, {
      health: { status: 'ok', model: 'local-model', max_batch_size: 1, memory: { active: 0, limit: 100 } },
      models: { object: 'list', data: [] },
    });
    servers.push(server);
    const caps = await probeCapabilities(socketPath);
    expect(caps).not.toHaveProperty('bandwidthMBs');
    expect(caps).not.toHaveProperty('bandwidth');
  });
});
