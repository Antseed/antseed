import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { assertLocalUrl } from './env.mjs';
import { sameProcess } from './lock.mjs';
import { readJson } from './manifest.mjs';
import { isValidVideoDownloadBytes, isValidVideoDownloadCount, VIDEO_DOWNLOAD_HARD_MAX_BYTES } from './topology.mjs';

export function newToken() {
  return randomBytes(24).toString('hex');
}

function tokenMatches(header, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header ?? '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Loopback-only control API for the supervisor. Routes are "METHOD /path" keys; a ":id" segment
 * is passed to the handler as params.id. Every request needs the bearer token; `onRequest` sees each one that has it.
 */
export async function startControlServer({ token, routes, log = () => {}, onRequest = () => {} }) {
  const compiled = Object.entries(routes).map(([key, handler]) => {
    const [method, pattern] = key.split(' ');
    // A segment may hold one colon: a node is named `buyer` or `seller:<id>`.
    const regex = new RegExp(`^${pattern.replace(/:([a-z]+)/g, '(?<$1>[a-z0-9-]+(?::[a-z0-9-]+)?)')}$`);
    return { method, regex, handler };
  });
  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body, (key, value) => (typeof value === 'bigint' ? value.toString() : value)));
    };
    if (!tokenMatches(request.headers.authorization, token)) return send(401, { ok: false, error: 'unauthorized' });
    onRequest();
    const path = (request.url ?? '/').split('?')[0];
    const route = compiled.find((entry) => entry.method === request.method && entry.regex.test(path));
    if (!route) return send(404, { ok: false, error: `No control route ${request.method} ${path}` });
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const body = text ? JSON.parse(text) : {};
      const result = await route.handler({ body, params: path.match(route.regex).groups ?? {} });
      send(200, { ok: true, ...result });
    } catch (error) {
      log(`control ${request.method} ${path} failed: ${error.message}`);
      send(error.statusCode ?? 500, { ok: false, error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function controlClient({ url, token }) {
  assertLocalUrl(url, 'controlUrl');
  const call = async (method, path, body, timeoutMs = 120_000) => {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const value = await response.json();
    if (!response.ok || !value.ok) throw new Error(value.error ?? `Control ${method} ${path} failed with ${response.status}`);
    return value;
  };
  return {
    status: () => call('GET', '/status', undefined, 30_000),
    closeChannels: (sellerId) => call('POST', '/channels/close', sellerId ? { sellerId } : {}, 300_000),
    warp: (seconds) => call('POST', '/chain/warp', { seconds }),
    setBlockTime: (seconds) => call('POST', '/chain/block-time', { seconds }),
    stopSeller: (id) => call('POST', `/sellers/${id}/stop`),
    crashSeller: (id) => call('POST', `/sellers/${id}/crash`),
    startSeller: (id, options = {}) => call('POST', `/sellers/${id}/start`, options, 180_000),
    setSellerPricing: (id, change) => call('POST', `/sellers/${id}/pricing`, change),
    stopBuyer: () => call('POST', '/buyer/stop'),
    startBuyer: () => call('POST', '/buyer/start', {}, 180_000),
    setBuyerConfig: (patch) => call('POST', '/buyer/config', patch),
    setMockLatency: (id, latencyMs) => call('POST', `/sellers/${id}/mock`, { latencyMs }),
    setMockFaults: (id, faults) => call('POST', `/sellers/${id}/mock`, faults),
    setMockVideo: (id, video) => call('POST', `/sellers/${id}/mock`, { video }),
    deliveries: (id) => call('GET', `/sellers/${id}/deliveries`),
    holdTopUp: (id) => call('POST', `/sellers/${id}/top-up-hold`, { action: 'arm' }),
    topUpHold: (id) => call('GET', `/sellers/${id}/top-up-hold`, undefined, 10_000),
    dropHeldTopUp: (id) => call('POST', `/sellers/${id}/top-up-hold`, { action: 'drop' }),
    health: () => call('GET', '/health', undefined, 30_000),
    mockRequests: (id) => call('GET', `/sellers/${id}/mock`),
    loseNeedAuths: (count) => call('POST', '/faults/buyer/need-auth-loss', { count }),
    needAuthLoss: () => call('GET', '/faults/buyer/need-auth-loss'),
    setFailpoints: (who, spec) => call('POST', `/failpoints/${who}`, { spec }),
    clearFailpoints: (who) => call('POST', `/failpoints/${who}`, { clear: true }),
    failpoints: (who) => call('GET', `/failpoints/${who}`),
    /** `supervisor` (its process entry): only that supervisor shuts down; another one refuses. */
    shutdown: (supervisor) => call('POST', '/shutdown', supervisor ? { supervisor } : {}, 10_000),
    heartbeat: (entry) => call('POST', '/heartbeat', entry, 5000),
    releaseStarter: (entry) => call('POST', '/starter/release', entry, 10_000),
  };
}

/** Refuses (409) a shutdown request that names another supervisor than `own`: the slot changed hands since the caller looked. */
export function assertShutdownTarget({ supervisor }, own) {
  if (supervisor && !sameProcess(supervisor, own)) throw Object.assign(new Error(`This testbench belongs to another supervisor (pid ${own?.pid}), not pid ${supervisor.pid}; left it alone`), { statusCode: 409 });
}

export async function loadControlClient(controlPath) {
  const control = await readJson(controlPath);
  if (!control?.url || !control?.token) throw new Error('Testbench control endpoint is not available');
  return controlClient(control);
}

const BUYER_CONFIG_RULES = new Map([
  ['maxVideoDownloadBytes', {
    accepts: isValidVideoDownloadBytes,
    expected: `null or an integer in range 1-${VIDEO_DOWNLOAD_HARD_MAX_BYTES}`,
  }],
  ['maxVideoDownloads', {
    accepts: isValidVideoDownloadCount,
    expected: 'null or a positive integer',
  }],
]);

/**
 * Coordinates buyer start/stop and stopped-only config patches for the supervisor control API.
 * Marks `state.buyerStarting` synchronously before awaiting launch and clears it in `finally`,
 * so a concurrent `POST /buyer/config` while CLI startup is in progress returns 409.
 */
export function createBuyerControl({ state, getRuntime, launchBuyer, stopBuyerProcess }) {
  const start = async (port, { signal } = {}) => {
    if (state.buyer) return { started: false, port: null, limits: null };
    if (state.buyerStarting) {
      throw Object.assign(new Error('Buyer is already starting'), { statusCode: 409 });
    }
    state.buyerStarting = true;
    try {
      const runtime = getRuntime();
      const limits = {
        maxVideoDownloadBytes: runtime.maxVideoDownloadBytes ?? null,
        maxVideoDownloads: runtime.maxVideoDownloads ?? null,
      };
      const boundPort = await launchBuyer(port, { signal });
      return { started: true, port: boundPort, limits };
    } finally {
      state.buyerStarting = false;
    }
  };

  const stop = async () => {
    if (state.buyerStarting) {
      throw Object.assign(new Error('Buyer is starting; wait for startup to finish before stopping'), { statusCode: 409 });
    }
    return await stopBuyerProcess();
  };

  const updateConfig = (body) => {
    if (state.buyer || state.buyerStarting) {
      throw Object.assign(
        new Error(state.buyerStarting
          ? 'Buyer is starting; wait for it to finish and stop it before changing buyer config'
          : 'Buyer is running; stop it before changing buyer config'),
        { statusCode: 409 },
      );
    }
    const runtime = getRuntime();
    const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('buyer config patch must be an object');
    for (const key of Object.keys(body)) {
      if (!BUYER_CONFIG_RULES.has(key)) throw bad(`Unknown buyer config key ${JSON.stringify(key)}`);
    }
    const patch = {};
    for (const [key, rule] of BUYER_CONFIG_RULES) {
      const value = body[key];
      if (value === undefined) continue;
      if (value === null) {
        patch[key] = undefined;
      } else if (!rule.accepts(value)) {
        throw bad(`${key} must be ${rule.expected}`);
      } else {
        patch[key] = value;
      }
    }
    Object.assign(runtime, patch);
    return {
      maxVideoDownloadBytes: runtime.maxVideoDownloadBytes ?? null,
      maxVideoDownloads: runtime.maxVideoDownloads ?? null,
    };
  };

  return { start, stop, updateConfig };
}
