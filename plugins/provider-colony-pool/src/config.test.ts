import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEALED_SPARK_BOOTS } from '@antseed/sealed-boots';
import { afterAll, describe, expect, it, vi } from 'vitest';
import plugin, { parseBooleanSetting, readSealedSparks, trustedSealedSparks } from './index.js';

const reference = { chips: ['ab'.repeat(32)], bootPcrs: {}, files: [], dataPaths: [] };
const sparksDir = mkdtempSync(join(tmpdir(), 'colony-config-sparks-'));
const sparksFile = join(sparksDir, 'sparks.json');
writeFileSync(sparksFile, JSON.stringify([reference]));
afterAll(() => rmSync(sparksDir, { recursive: true, force: true }));
/** A configuration some worker could join: a pool none could join does not start. */
const base = { ANTSEED_ALLOWED_SERVICES: 'qwen,llama', COLONY_POOL_SELLER_ADDRESS: `0x${'aa'.repeat(20)}`, COLONY_POOL_SEALED_SPARKS: sparksFile };

describe('colony pool configuration', () => {
  it('refuses to sell a service for free unless COLONY_POOL_ALLOW_FREE says so, since its workers are paid from what buyers pay', () => {
    expect(() => plugin.createProvider(base)).toThrow(/sells qwen, llama for free only with COLONY_POOL_ALLOW_FREE=true/);
    // A paid default with one service priced at zero still leaves that one free.
    expect(() => plugin.createProvider({
      ...base,
      ANTSEED_OUTPUT_USD_PER_MILLION: '1',
      ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } }),
    })).toThrow(/sells llama for free only with COLONY_POOL_ALLOW_FREE=true/);
    // A misspelled opt-in is refused, not read as false.
    expect(() => plugin.createProvider({ ...base, COLONY_POOL_ALLOW_FREE: 'yes' }))
      .toThrow('COLONY_POOL_ALLOW_FREE must be true or false (or 1 or 0), not "yes"');
  });

  it('serves free services, alone or next to paid ones, with COLONY_POOL_ALLOW_FREE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-free-'));
    try {
      const provider = plugin.createProvider({
        ...base,
        ANTSEED_DATA_DIR: dir,
        COLONY_POOL_ALLOW_FREE: 'true',
        ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } }),
      });
      // Workers are told the zero price, which is what lets them serve a free request.
      const welcomePrices = (provider as unknown as { pool: { opts: { prices: Record<string, unknown> } } }).pool.opts.prices;
      expect(welcomePrices).toEqual({ qwen: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, llama: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bills, and tells its workers, the tariff buyers read from its announcement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-tariff-'));
    try {
      // Float32 metadata cannot carry 0.70000001 or 0.30000001: everyone prices with the number buyers read.
      const provider = plugin.createProvider({
        ...base,
        ANTSEED_DATA_DIR: dir,
        ANTSEED_OUTPUT_USD_PER_MILLION: '0.70000001',
        ANTSEED_SERVICE_PRICING_JSON: JSON.stringify({ llama: { inputUsdPerMillion: 0.30000001, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0 } }),
      });
      expect(provider.pricing.defaults).toEqual({ inputUsdPerMillion: 0, outputUsdPerMillion: 0.7 });
      // An explicit zero cached-input price stays zero.
      expect(provider.pricing.services?.llama).toEqual({ inputUsdPerMillion: 0.3, outputUsdPerMillion: 1, cachedInputUsdPerMillion: 0 });
      const welcomePrices = (provider as unknown as { pool: { opts: { prices: Record<string, unknown> } } }).pool.opts.prices;
      expect(welcomePrices).toEqual({ qwen: provider.pricing.defaults, llama: provider.pricing.services?.llama });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a protocol fee that is not a whole number of basis points up to 10000', () => {
    for (const fee of ['10001', '1.5']) {
      expect(() => plugin.createProvider({ ...base, ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_PROTOCOL_FEE_BPS: fee }))
        .toThrow(/COLONY_POOL_PROTOCOL_FEE_BPS must be a whole number from 0 to 10000/);
    }
  });

  it('reads a boolean setting as true/false or 1/0 in any case, empty as the default', () => {
    for (const raw of ['true', 'TRUE', ' True ', '1']) expect(parseBooleanSetting(raw, 'K', false)).toBe(true);
    for (const raw of ['false', 'FALSE', '0']) expect(parseBooleanSetting(raw, 'K', true)).toBe(false);
    expect(parseBooleanSetting(undefined, 'K', true)).toBe(true);
    expect(parseBooleanSetting('', 'K', false)).toBe(false);
    expect(parseBooleanSetting('  ', 'K', true)).toBe(true);
  });

  it('reads references of sealed DGX Sparks from a file, and refuses one that names no chip', () => {
    const dir = mkdtempSync(join(tmpdir(), 'colony-sparks-'));
    try {
      const path = join(dir, 'sparks.json');
      writeFileSync(path, JSON.stringify([reference]));
      expect(readSealedSparks(path)).toEqual([reference]);
      expect(readSealedSparks(undefined)).toEqual([]);
      for (const bad of [reference, [{ ...reference, chips: [] }], [{ ...reference, chips: undefined }], [{ ...reference, files: undefined }]]) {
        writeFileSync(path, JSON.stringify(bad));
        expect(() => readSealedSparks(path)).toThrow(/COLONY_POOL_SEALED_SPARKS/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has no setting that relies on a worker\'s own report or admits one without a proof', () => {
    const keys = plugin.configSchema!.map((field) => field.key);
    // No switch turns the proof off or on: it is mandatory.
    expect(keys.filter((key) => /ATTESTED|REQUIRE/.test(key))).toEqual([]);
    expect(keys).toEqual(expect.arrayContaining(['COLONY_POOL_SEALED_SPARKS', 'COLONY_POOL_MDM_URL', 'COLONY_POOL_MDM_DEVICES']));
  });

  it('trusts the published boot records without any configuration, and adds the configured ones to them', () => {
    expect(SEALED_SPARK_BOOTS.length).toBeGreaterThan(0);
    expect(trustedSealedSparks(undefined)).toEqual([...SEALED_SPARK_BOOTS]);
    expect(trustedSealedSparks(sparksFile)).toEqual([...SEALED_SPARK_BOOTS, reference]);
  });

  it('starts with neither an MDM nor a configured reference, and passes the pool the published records', async () => {
    const { COLONY_POOL_SEALED_SPARKS: _none, ...unconfigured } = base;
    const dir = mkdtempSync(join(tmpdir(), 'colony-published-'));
    const pools: unknown[] = [];
    vi.resetModules();
    vi.doMock('./pool.js', async (original) => {
      const actual = await original<typeof import('./pool.js')>();
      return { ...actual, ColonyPool: class extends actual.ColonyPool { constructor(options: ConstructorParameters<typeof actual.ColonyPool>[0]) { super(options); pools.push(options.sealedSparks); } } };
    });
    try {
      const { default: fresh } = await import('./index.js');
      fresh.createProvider({ ...unconfigured, ANTSEED_OUTPUT_USD_PER_MILLION: '1', ANTSEED_DATA_DIR: dir });
      expect(pools).toEqual([[...SEALED_SPARK_BOOTS]]);
    } finally {
      vi.doUnmock('./pool.js');
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not start a pool no worker could join, having neither an MDM nor any sealed Spark reference', async () => {
    const { COLONY_POOL_SEALED_SPARKS: _none, ...unprovable } = base;
    // As a release that publishes no record would be.
    vi.resetModules();
    vi.doMock('@antseed/sealed-boots', () => ({ SEALED_SPARK_BOOTS: [] }));
    try {
      const { default: fresh } = await import('./index.js');
      expect(() => fresh.createProvider({ ...unprovable, ANTSEED_OUTPUT_USD_PER_MILLION: '1' }))
        .toThrow(/no worker could join: Macs need COLONY_POOL_MDM_URL.*COLONY_POOL_SEALED_SPARKS/);
    } finally {
      vi.doUnmock('@antseed/sealed-boots');
      vi.resetModules();
    }
  });

  it('refuses an unrecognized value for verify-on-join', () => {
    expect(() => plugin.createProvider({ ...base, ANTSEED_OUTPUT_USD_PER_MILLION: '1', COLONY_POOL_VERIFY_ON_JOIN: 'no' }))
      .toThrow('COLONY_POOL_VERIFY_ON_JOIN must be true or false (or 1 or 0), not "no"');
  });
});
