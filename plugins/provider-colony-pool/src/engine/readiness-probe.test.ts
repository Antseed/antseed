import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { externalReadinessProbe } from './readiness-probe.js';

describe('externalReadinessProbe', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function startServer(handler: Parameters<typeof createServer>[0]): Promise<string> {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    return `http://127.0.0.1:${port}/health`;
  }

  it('is true for a 2xx response', async () => {
    const url = await startServer((_req, res) => res.end('ok'));
    await expect(externalReadinessProbe(url)()).resolves.toBe(true);
  });

  it('is false for a non-2xx response', async () => {
    const url = await startServer((_req, res) => { res.statusCode = 503; res.end('not ready'); });
    await expect(externalReadinessProbe(url)()).resolves.toBe(false);
  });

  it('is false for a redirect, even one that leads to a 2xx page', async () => {
    const url = await startServer((req, res) => {
      if (req.url === '/health') res.writeHead(302, { location: '/login' });
      res.end();
    });
    await expect(externalReadinessProbe(url)()).resolves.toBe(false);
  });

  it('is false, not thrown, when nothing is listening', async () => {
    await expect(externalReadinessProbe('http://127.0.0.1:1')()).resolves.toBe(false);
  });

  it('is false, not thrown, once the timeout passes with no response', async () => {
    const url = await startServer(() => { /* never responds */ });
    await expect(externalReadinessProbe(url, 50)()).resolves.toBe(false);
  });
});
