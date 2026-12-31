import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { announcedServicePricing, type AntseedProviderPlugin, type Provider } from '@antseed/node';
import {
  buildServiceApiProtocols,
  COLONY_POOL_LEDGER_FILE,
  COLONY_POOL_LEDGER_POINTER_FILE,
  parseNonNegativeNumber as parseSharedNonNegativeNumber,
  parseServiceCapabilitiesJson,
  parseServicePricingJson,
} from '@antseed/provider-core';
import { APPROVED_SPARK_BOOTS, isChargeablePrice, type SealedSparkReference } from '@antseed/node/worker-e2e';
import { WorkerLedger } from './ledger.js';
import { NanoMdmAttestor, parseDeviceBindings } from './mdm.js';
import { parseModelPins } from './model-pins.js';

import { ColonyPool } from './pool.js';
import { ColonyPoolProvider } from './provider.js';
import { parseWorkerPriority } from './ranking.js';
import { DEFAULT_PROTOCOL_FEE_BPS, readProtocolFeeBps, readWorkerShareBps, WORKER_SHARE_REFRESH_MS } from './share.js';

export { WorkerLedger } from './ledger.js';
export { ColonyPool, NoWorkerAvailableError, WorkerBusyError, WorkerUnavailableError, type ColonyPoolOptions, type WorkerSummary } from './pool.js';
export { ColonyPoolProvider } from './provider.js';
export * from './protocol.js';
export { NanoMdmAttestor, parseDeviceBindings, parsePlist, deviceInformationCommand, type DeviceAttestor, type NanoMdmAttestorOptions } from './mdm.js';

/** Defaults shared by the settings schema and the parsing below, so the shown default is the one used. */
const DEFAULT_WORKER_PORT = 8790;
const DEFAULT_MDM_WEBHOOK_PORT = 8791;
const DEFAULT_WORKER_SHARE_BPS = 9000;
const DEFAULT_MAX_CONCURRENCY = 64;

/** provider-core's parser, with an empty setting meaning the default. */
function parseBasisPoints(raw: string | undefined, key: string, fallback: number): number {
  const value = parseNonNegativeNumber(raw, key, fallback);
  if (!Number.isInteger(value) || value > 10_000) throw new Error(`${key} must be a whole number from 0 to 10000`);
  return value;
}

function parseNonNegativeNumber(raw: string | undefined, key: string, fallback: number): number {
  return parseSharedNonNegativeNumber(raw === '' ? undefined : raw, key, fallback);
}

/**
 * A boolean setting: `true`/`false` or `1`/`0`, in any case, or empty for the default. Anything else is
 * refused, so a misspelled setting never silently takes the default.
 */
export function parseBooleanSetting(raw: string | undefined, key: string, fallback: boolean): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new Error(`${key} must be true or false (or 1 or 0), not "${raw}"`);
}

function parseList(raw: string | undefined): string[] {
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * Read COLONY_POOL_SEALED_SPARKS: a JSON file listing the operator's references
 * of sealed DGX Sparks. A file that isn't one refuses to start the pool.
 */
export function readSealedSparks(path: string | undefined): SealedSparkReference[] {
  if (!path) return [];
  const list: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  const valid = (entry: unknown): boolean => {
    const { chips, bootPcrs, files, dataPaths } = (entry ?? {}) as Partial<SealedSparkReference>;
    return Array.isArray(chips) && chips.length > 0 && chips.every((chip) => typeof chip === 'string' && /^[0-9a-f]{64}$/.test(chip))
      && typeof bootPcrs === 'object' && bootPcrs !== null && Array.isArray(files) && Array.isArray(dataPaths);
  };
  if (!Array.isArray(list) || !list.every(valid)) {
    throw new Error('COLONY_POOL_SEALED_SPARKS must be a JSON list of {chips, bootPcrs, files, dataPaths}, chips being SHA-256 endorsement certificate digests');
  }
  return list as SealedSparkReference[];
}

/** Parse COLONY_POOL_MODELS: `service=repo@revision[#sha256],…`, each for a service the pool sells. */
export function parseModels(raw: string | undefined, catalog: readonly string[]): Map<string, string> {
  return parseModelPins(raw, catalog, 'COLONY_POOL_MODELS', 'ANTSEED_ALLOWED_SERVICES', true);
}

const plugin: AntseedProviderPlugin = {
  name: 'colony-pool',
  displayName: 'Colony Pool',
  version: '0.1.0',
  type: 'provider',
  description: 'Serve buyers from a pool of attested Macs and sealed machines that connect to this seller',
  configSchema: [
    { key: 'COLONY_POOL_PORT', label: 'Worker Port', type: 'number', required: false, default: DEFAULT_WORKER_PORT, description: 'Port workers connect to (WebSocket)' },
    { key: 'COLONY_POOL_HOST', label: 'Worker Bind Host', type: 'string', required: false, default: '0.0.0.0', description: 'Interface the worker server binds to' },
    { key: 'COLONY_POOL_SELLER_ADDRESS', label: 'Seller Address', type: 'string', required: true, description: 'Address buyers pay: the AntseedColonyPool contract (or this seller\'s own address). Workers certify their encryption keys for it.' },
    { key: 'COLONY_POOL_ID', label: 'Pool ID', type: 'string', required: false, description: 'Name workers sign into their join message (defaults to "antseed-pool")' },
    { key: 'COLONY_POOL_TLS_CERT', label: 'TLS Certificate', type: 'string', required: false, description: 'Path to a PEM certificate; serve wss:// directly instead of behind a TLS proxy' },
    { key: 'COLONY_POOL_TLS_KEY', label: 'TLS Key', type: 'string', required: false, description: 'Path to the PEM private key for COLONY_POOL_TLS_CERT' },
    { key: 'COLONY_POOL_RPC_URL', label: 'RPC URL', type: 'string', required: false, description: 'Chain RPC for an AntseedColonyPool seller address: the worker share is read from its operator fee, and the protocol fee from the Channels contract (both refreshed every 10 minutes), so estimates match what it pays' },
    { key: 'COLONY_POOL_WORKER_SHARE_BPS', label: 'Worker Share', type: 'number', required: false, default: DEFAULT_WORKER_SHARE_BPS, description: 'Only when the seller address is this seller\'s own: the share of each paid request it credits workers, in basis points (9000 = 90%). A pool contract\'s share comes from its operator fee instead (COLONY_POOL_RPC_URL)' },
    { key: 'COLONY_POOL_PROTOCOL_FEE_BPS', label: 'Protocol Fee', type: 'number', required: false, default: DEFAULT_PROTOCOL_FEE_BPS, description: 'Only without COLONY_POOL_RPC_URL: the AntseedChannels protocol fee in basis points, for the local earnings estimate workers see (400 = 4%, Base mainnet\'s). With COLONY_POOL_RPC_URL it is read from the Channels contract (PLATFORM_FEE_BPS) instead' },
    { key: 'COLONY_POOL_ALLOWED_WORKERS', label: 'Allowed Workers', type: 'string[]', required: false, description: 'Worker addresses allowed to join (empty = anyone)' },
    { key: 'COLONY_POOL_WORKER_PRIORITY', label: 'Worker Priority', type: 'string[]', required: false, description: 'Weights for ranking workers, as address=weight (default 1; 2 doubles its score; 0 never routes to it)' },
    { key: 'COLONY_POOL_SEALED_SPARKS', label: 'Sealed Spark References', type: 'string', required: false, description: 'Path to a JSON file listing references of sealed DGX Sparks ({chips, bootPcrs, files, dataPaths}). Only a worker that proves it is one of them joins; this package ships none, so without the file no worker joins' },
    { key: 'COLONY_POOL_MDM_URL', label: 'MDM URL', type: 'string', required: false, description: 'Your NanoMDM server (you run it, Macs enroll in it). Without it no Mac can join: a Mac proves itself with Apple\'s device attestation beside its app\'s report' },
    { key: 'COLONY_POOL_MDM_API_KEY', label: 'MDM API Key', type: 'secret', required: false, description: 'NanoMDM API key' },
    { key: 'COLONY_POOL_MDM_WEBHOOK_PORT', label: 'MDM Webhook Port', type: 'number', required: false, default: DEFAULT_MDM_WEBHOOK_PORT, description: 'Port NanoMDM posts command results to, behind an HTTPS proxy or private tunnel' },
    { key: 'COLONY_POOL_MDM_WEBHOOK_HOST', label: 'MDM Webhook Host', type: 'string', required: false, default: '127.0.0.1', description: 'Address the plain-HTTP webhook listens on: loopback by default, so only a local HTTPS proxy or tunnel reaches it' },
    { key: 'COLONY_POOL_MDM_DEVICES', label: 'MDM Devices', type: 'string', required: false, description: 'Each enrolled Mac bound to the worker you expect on it, as UDID=0xworker,… (required with the MDM: Apple attests the Mac, not the worker, so this binding is your word, not Apple\'s)' },
    { key: 'COLONY_POOL_MDM_WEBHOOK_PATH', label: 'MDM Webhook Path', type: 'secret', required: false, description: 'Secret path for that webhook URL, at least 16 random characters (required with the MDM)' },
    { key: 'COLONY_POOL_MODELS', label: 'Models', type: 'string[]', required: false, description: 'The model each service must run, as service=repo@revision (a pinned Hugging Face revision), Optionally with #sha256 (the digest of its files, which a Mac attests). Workers reporting another model for that service, or not attesting those files, are not routed it' },
    { key: 'COLONY_POOL_VERIFY_ON_JOIN', label: 'Verify On Join', type: 'boolean', required: false, default: true, description: 'true or false: send each newly offered model a short test completion before routing buyers to it' },
    { key: 'COLONY_POOL_LEDGER_PATH', label: 'Ledger Path', type: 'string', required: false, description: 'SQLite file for worker earnings (defaults to <data dir>/colony-pool.db)' },
    { key: 'COLONY_POOL_ALLOW_FREE', label: 'Allow Free Services', type: 'boolean', required: false, default: false, description: 'true or false: let a service priced at zero be served for free. Its workers earn nothing for it, and buyers send it bound to no channel. Without it, a free service refuses to start the pool' },
    { key: 'ANTSEED_INPUT_USD_PER_MILLION', label: 'Input Price', type: 'number', required: false, default: 0, description: 'Input price in USD per 1M tokens (zero only with COLONY_POOL_ALLOW_FREE)' },
    { key: 'ANTSEED_OUTPUT_USD_PER_MILLION', label: 'Output Price', type: 'number', required: false, default: 0, description: 'Output price in USD per 1M tokens (zero only with COLONY_POOL_ALLOW_FREE)' },
    { key: 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', label: 'Cached Input Price', type: 'number', required: false, description: 'Cached input price in USD per 1M tokens (defaults to input price)' },
    { key: 'ANTSEED_MAX_CONCURRENCY', label: 'Max Concurrency', type: 'number', required: false, default: DEFAULT_MAX_CONCURRENCY, description: 'Cap on concurrent buyer requests across all workers; more wait for a slot' },
    { key: 'ANTSEED_ALLOWED_SERVICES', label: 'Services', type: 'string[]', required: true, description: 'Services this pool sells; workers offering others are ignored' },
    { key: 'ANTSEED_SERVICE_PRICING_JSON', label: 'Service Pricing JSON', type: 'string', required: false, description: 'Per-service pricing JSON' },
    { key: 'ANTSEED_SERVICE_CAPABILITIES_JSON', label: 'Service Capabilities JSON', type: 'string', required: false, description: 'Per-service model capability JSON' },
  ],

  createProvider(config: Record<string, string>): Provider {
    const catalog = parseList(config['ANTSEED_ALLOWED_SERVICES']);
    if (catalog.length === 0) throw new Error('ANTSEED_ALLOWED_SERVICES must list the services this pool sells');

    const servicePricing = parseServicePricingJson(config['ANTSEED_SERVICE_PRICING_JSON']);
    // At the prices buyers read from the announcement (float32): the seller bills, and workers
    // are told, the same tariff, so a buyer's exact check of a worker answer's cost agrees.
    const pricing: Provider['pricing'] = {
      defaults: announcedServicePricing({
        inputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_INPUT_USD_PER_MILLION'], 'ANTSEED_INPUT_USD_PER_MILLION', 0),
        outputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_OUTPUT_USD_PER_MILLION'], 'ANTSEED_OUTPUT_USD_PER_MILLION', 0),
        ...(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'] ? { cachedInputUsdPerMillion: parseNonNegativeNumber(config['ANTSEED_CACHED_INPUT_USD_PER_MILLION'], 'ANTSEED_CACHED_INPUT_USD_PER_MILLION', 0) } : {}),
      }),
      ...(servicePricing ? { services: Object.fromEntries(Object.entries(servicePricing).map(([service, price]) => [service, announcedServicePricing(price)])) } : {}),
    };
    // Workers are paid from what buyers pay: a free service pays them nothing, so it is the operator's explicit choice.
    const allowFree = parseBooleanSetting(config['COLONY_POOL_ALLOW_FREE'], 'COLONY_POOL_ALLOW_FREE', false);
    const free = catalog.filter((service) => !isChargeablePrice(pricing.services?.[service] ?? pricing.defaults));
    if (free.length > 0 && !allowFree) {
      throw new Error(`A colony pool sells ${free.join(', ')} for free only with COLONY_POOL_ALLOW_FREE=true; otherwise set ANTSEED_INPUT_USD_PER_MILLION and ANTSEED_OUTPUT_USD_PER_MILLION, or ANTSEED_SERVICE_PRICING_JSON`);
    }

    const rpcUrl = config['COLONY_POOL_RPC_URL'] || undefined;
    if (rpcUrl && config['COLONY_POOL_WORKER_SHARE_BPS']) {
      throw new Error('COLONY_POOL_WORKER_SHARE_BPS is read from the pool contract\'s operator fee when COLONY_POOL_RPC_URL is set; remove it');
    }
    if (rpcUrl && config['COLONY_POOL_PROTOCOL_FEE_BPS']) {
      throw new Error('COLONY_POOL_PROTOCOL_FEE_BPS is read from the Channels contract (PLATFORM_FEE_BPS) when COLONY_POOL_RPC_URL is set; remove it');
    }
    const workerShareBps = parseBasisPoints(config['COLONY_POOL_WORKER_SHARE_BPS'], 'COLONY_POOL_WORKER_SHARE_BPS', DEFAULT_WORKER_SHARE_BPS);
    const protocolFeeBps = parseBasisPoints(config['COLONY_POOL_PROTOCOL_FEE_BPS'], 'COLONY_POOL_PROTOCOL_FEE_BPS', DEFAULT_PROTOCOL_FEE_BPS);
    const maxConcurrency = parseNonNegativeNumber(config['ANTSEED_MAX_CONCURRENCY'], 'ANTSEED_MAX_CONCURRENCY', DEFAULT_MAX_CONCURRENCY);
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) throw new Error('ANTSEED_MAX_CONCURRENCY must be a whole number of at least 1');
    const port = parseNonNegativeNumber(config['COLONY_POOL_PORT'], 'COLONY_POOL_PORT', DEFAULT_WORKER_PORT);
    const certPath = config['COLONY_POOL_TLS_CERT'];
    const keyPath = config['COLONY_POOL_TLS_KEY'];
    if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Set both COLONY_POOL_TLS_CERT and COLONY_POOL_TLS_KEY, or neither');
    const allowedWorkers = parseList(config['COLONY_POOL_ALLOWED_WORKERS']).map((address) => address.toLowerCase());
    const models = parseModels(config['COLONY_POOL_MODELS'], catalog);
    const workerPriority = parseWorkerPriority(config['COLONY_POOL_WORKER_PRIORITY']);
    const mdmUrl = config['COLONY_POOL_MDM_URL'];
    const webhookPath = config['COLONY_POOL_MDM_WEBHOOK_PATH'];
    if (mdmUrl && !webhookPath) {
      throw new Error('COLONY_POOL_MDM_URL needs COLONY_POOL_MDM_WEBHOOK_PATH: at least 16 random characters (e.g. `openssl rand -hex 16`)');
    }
    const deviceBindings = parseDeviceBindings(config['COLONY_POOL_MDM_DEVICES']);
    if (mdmUrl && deviceBindings.size === 0) {
      throw new Error('COLONY_POOL_MDM_URL needs COLONY_POOL_MDM_DEVICES: each enrolled Mac\'s UDID bound to its worker address (UDID=0xworker,…)');
    }
    const deviceAttestor = mdmUrl && webhookPath
      ? new NanoMdmAttestor({
        url: mdmUrl,
        apiKey: config['COLONY_POOL_MDM_API_KEY'] ?? '',
        webhookPort: parseNonNegativeNumber(config['COLONY_POOL_MDM_WEBHOOK_PORT'], 'COLONY_POOL_MDM_WEBHOOK_PORT', DEFAULT_MDM_WEBHOOK_PORT),
        webhookHost: config['COLONY_POOL_MDM_WEBHOOK_HOST'] || undefined,
        webhookPath,
        log: (line) => console.log(line),
      })
      : null;
    const sealedSparks = readSealedSparks(config['COLONY_POOL_SEALED_SPARKS'] || undefined);
    if (!deviceAttestor && sealedSparks.length === 0 && APPROVED_SPARK_BOOTS.length === 0) {
      console.warn('[colony-pool] no worker can join: Macs need COLONY_POOL_MDM_URL, and no boot record of a sealed DGX Spark is shipped or named in COLONY_POOL_SEALED_SPARKS');
    }
    const verifyOnJoin = parseBooleanSetting(config['COLONY_POOL_VERIFY_ON_JOIN'], 'COLONY_POOL_VERIFY_ON_JOIN', true);
    const dataDir = config['ANTSEED_DATA_DIR'] ?? '.';
    const seller = config['COLONY_POOL_SELLER_ADDRESS'];
    if (!seller || !/^0x[0-9a-fA-F]{40}$/.test(seller)) {
      throw new Error('COLONY_POOL_SELLER_ADDRESS must be the address buyers pay (the AntseedColonyPool contract)');
    }

    const ledgerPath = resolve(config['COLONY_POOL_LEDGER_PATH'] || join(dataDir, COLONY_POOL_LEDGER_FILE));
    const ledger = new WorkerLedger(ledgerPath);
    // The seller dashboard finds a moved ledger through this pointer (apps/cli seller-monitor).
    const pointer = join(dataDir, COLONY_POOL_LEDGER_POINTER_FILE);
    if (ledgerPath === resolve(join(dataDir, COLONY_POOL_LEDGER_FILE))) rmSync(pointer, { force: true });
    else writeFileSync(pointer, `${ledgerPath}\n`);
    const pool = new ColonyPool({
      poolId: config['COLONY_POOL_ID'] || 'antseed-pool',
      seller: seller.toLowerCase(),
      catalog,
      prices: Object.fromEntries(catalog.map((service) => {
        const { inputUsdPerMillion, outputUsdPerMillion, cachedInputUsdPerMillion } = pricing.services?.[service] ?? pricing.defaults;
        return [service, { inputUsdPerMillion, outputUsdPerMillion, ...(cachedInputUsdPerMillion !== undefined ? { cachedInputUsdPerMillion } : {}) }];
      })),
      workerShareBps,
      ledger,
      port,
      maxConcurrency,
      ...(config['COLONY_POOL_HOST'] ? { host: config['COLONY_POOL_HOST'] } : {}),
      ...(certPath && keyPath ? { tls: { cert: readFileSync(certPath, 'utf-8'), key: readFileSync(keyPath, 'utf-8') } } : {}),
      ...(allowedWorkers.length > 0 ? { allowedWorkers: new Set(allowedWorkers) } : {}),
      ...(workerPriority.size > 0 ? { workerPriority } : {}),
      verifyOnJoin,
      ...(models.size > 0 ? { models } : {}),
      ...(sealedSparks.length > 0 ? { sealedSparks } : {}),
      ...(deviceAttestor ? { deviceAttestor, deviceBindings } : {}),
      log: (line) => console.log(line),
    });

    const serviceApiProtocols = buildServiceApiProtocols(catalog, 'openai-chat-completions') ?? {};
    const serviceCapabilities = parseServiceCapabilitiesJson(config['ANTSEED_SERVICE_CAPABILITIES_JSON']);
    const provider = new ColonyPoolProvider({
      pool,
      ledger,
      pricing,
      workerShareBps,
      protocolFeeBps,
      maxConcurrency,
      serviceApiProtocols,
      ...(serviceCapabilities ? { serviceCapabilities } : {}),
    });
    let stopped: Promise<void> | null = null;
    let shareTimer: ReturnType<typeof setInterval> | undefined;
    const applyShare = (bps: number): void => {
      pool.setWorkerShareBps(bps);
      provider.setWorkerShareBps(bps);
    };
    // Pool (and with it the MDM webhook) before the ledger it writes to.
    const stop = (): Promise<void> => {
      if (stopped) return stopped;
      clearInterval(shareTimer);
      stopped = pool.stop().finally(() => ledger.close());
      return stopped;
    };
    return Object.assign(provider, {
      async init(): Promise<void> {
        try {
          if (rpcUrl) {
            const read = (): Promise<number> => readWorkerShareBps(rpcUrl, seller);
            const readFee = (): Promise<number> => readProtocolFeeBps(rpcUrl, seller);
            const [share, fee] = await Promise.all([read(), readFee()]);
            applyShare(share);
            provider.setProtocolFeeBps(fee);
            shareTimer = setInterval(() => {
              read().then(applyShare, (err: unknown) => console.warn(`[colony-pool] could not refresh the worker share: ${(err as Error).message}`));
              readFee().then((bps) => provider.setProtocolFeeBps(bps), (err: unknown) => console.warn(`[colony-pool] could not refresh the protocol fee: ${(err as Error).message}`));
            }, WORKER_SHARE_REFRESH_MS);
            shareTimer.unref?.();
          }
          await deviceAttestor?.start();
          const boundPort = await pool.start();
          console.log(`[colony-pool] accepting workers on port ${boundPort}`);
        } catch (err) {
          await stop().catch(() => {});
          throw err;
        }
      },
      stop,
    });
  },
};

export default plugin;
