import { requestOverUnixSocket } from './unix-socket.js';

/**
 * What TensorFold reports about itself, over its Unix socket. TensorFold has
 * no single `/v1/capabilities` route: this reads the two it does have,
 * `GET /health` (backend, device, served model, memory, live rates) and
 * `GET /v1/models` (context window), and answers the whole an operator or a
 * pool wants from both. It never reports memory bandwidth: no TensorFold
 * route does, so this never invents one.
 */

/** Backends TensorFold's native server is built with. */
const TENSORFOLD_BACKENDS = ['metal', 'cuda', 'hip', 'xpu'] as const;
export type TensorFoldBackend = (typeof TENSORFOLD_BACKENDS)[number];

export interface TensorFoldHealth {
  status: string;
  model?: string;
  modelIds?: string[];
  /** The lanes the engine serves at once. */
  maxBatchSize?: number;
  backend?: TensorFoldBackend;
  device?: string;
  version?: string;
  memory?: { activeBytes?: number; cacheBytes?: number; peakBytes?: number; limitBytes?: number };
  live?: { connections?: number; waiting?: number; decodeTokensPerSecond?: number; prefillTokensPerSecond?: number };
}

export interface TensorFoldModel {
  id: string;
  contextTokens?: number;
}

/** What a colony-pool worker driver learns of the engine it runs, to report and to gate scheduling on. */
export interface EngineCapabilities {
  /** Whether the engine answered `/health` with `"status": "ok"`. */
  ready: boolean;
  backend?: TensorFoldBackend;
  device?: string;
  model?: string;
  version?: string;
  maxParallel?: number;
  contextTokens?: number;
  /** `memory.limitBytes - memory.activeBytes`, in MiB; absent when the engine reports no limit. */
  freeMemMiB?: number;
  connections?: number;
  waiting?: number;
  decodeTokensPerSecond?: number;
  prefillTokensPerSecond?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A small JSON reply (2xx only) from one of the engine's own routes, given `timeoutMs` for all of it. */
async function getJson(socketPath: string, path: string, timeoutMs = 10_000): Promise<unknown> {
  const res = await requestOverUnixSocket(socketPath, { path, signal: AbortSignal.timeout(timeoutMs) });
  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    res.destroy();
    throw new Error(`The engine answered ${path} with HTTP ${status}`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
}

export async function probeHealth(socketPath: string, timeoutMs?: number): Promise<TensorFoldHealth> {
  const body = await getJson(socketPath, '/health', timeoutMs);
  if (!isRecord(body) || typeof body['status'] !== 'string') throw new Error('Malformed /health response');
  const memorySource = isRecord(body['memory']) ? body['memory'] : undefined;
  const liveSource = isRecord(body['live']) ? body['live'] : undefined;
  return {
    status: body['status'],
    model: typeof body['model'] === 'string' ? body['model'] : undefined,
    modelIds: Array.isArray(body['model_ids']) ? body['model_ids'].filter((id): id is string => typeof id === 'string') : undefined,
    maxBatchSize: num(body['max_batch_size']),
    backend: TENSORFOLD_BACKENDS.find((backend) => backend === body['backend']),
    device: typeof body['device'] === 'string' ? body['device'] : undefined,
    version: typeof body['version'] === 'string' ? body['version'] : undefined,
    memory: memorySource ? {
      activeBytes: num(memorySource['active']),
      cacheBytes: num(memorySource['cache']),
      peakBytes: num(memorySource['peak']),
      limitBytes: num(memorySource['limit']),
    } : undefined,
    live: liveSource ? {
      connections: num(liveSource['connections']),
      waiting: num(liveSource['waiting']),
      decodeTokensPerSecond: num(liveSource['decode_tokens_per_second']),
      prefillTokensPerSecond: num(liveSource['prefill_tokens_per_second']),
    } : undefined,
  };
}

/** The served model's `context_length` (equal to `max_model_len`), absent when the engine reports no window. */
export async function probeModels(socketPath: string, timeoutMs?: number): Promise<TensorFoldModel[]> {
  const body = await getJson(socketPath, '/v1/models', timeoutMs);
  const data = isRecord(body) && Array.isArray(body['data']) ? body['data'] : [];
  return data.filter(isRecord).map((entry) => ({
    id: typeof entry['id'] === 'string' ? entry['id'] : '',
    contextTokens: num(entry['context_length']) ?? num(entry['max_model_len']),
  })).filter((entry) => entry.id.length > 0);
}

/**
 * `/health` and `/v1/models`, combined into what a driver reports and
 * schedules on. `ready` is false, with every other field absent, when the
 * engine refuses the health probe (still starting, or down): the caller
 * decides what to do with that (retry, refuse new work), this never throws
 * for it.
 */
export async function probeCapabilities(socketPath: string, timeoutMs?: number): Promise<EngineCapabilities> {
  let health: TensorFoldHealth;
  try {
    health = await probeHealth(socketPath, timeoutMs);
  } catch {
    return { ready: false };
  }
  if (health.status !== 'ok') return { ready: false, backend: health.backend, device: health.device, model: health.model, version: health.version };
  const models = await probeModels(socketPath, timeoutMs).catch(() => []);
  const contextTokens = models.find((m) => m.id === health.model)?.contextTokens ?? models[0]?.contextTokens;
  const freeMemMiB = health.memory?.limitBytes !== undefined && health.memory.activeBytes !== undefined
    ? Math.max(0, Math.floor((health.memory.limitBytes - health.memory.activeBytes) / (1024 * 1024)))
    : undefined;
  return {
    ready: true,
    backend: health.backend,
    device: health.device,
    model: health.model,
    version: health.version,
    maxParallel: health.maxBatchSize,
    contextTokens,
    freeMemMiB,
    connections: health.live?.connections,
    waiting: health.live?.waiting,
    decodeTokensPerSecond: health.live?.decodeTokensPerSecond,
    prefillTokensPerSecond: health.live?.prefillTokensPerSecond,
  };
}
