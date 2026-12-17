import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Command } from 'commander';
import { writeSellerFixture } from '../../../seller-monitor/fixture.js';
import { registerSellerAlertsCommand } from './alerts.js';
import { freeTierSummary, missingTrustText, parseModelFreeTier, parsePrice, parseSince, parseStakeTiers, registerSellerMonitorCommands, resolvePriceTarget } from './monitor.js';

const PEER = '5e11e5' + '0'.repeat(34);

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'seller-cli-'));
  const now = Date.now();
  writeSellerFixture(dir, {
    state: { updatedAt: now, peerId: PEER, modelHealth: [{ provider: 'openai', service: 'glm-5.3', advertised: false, consecutiveFailures: 3, lastProbeAt: now, lastStatusCode: 402, lastDetail: 'HTTP 402' }] },
    events: [{ at: now - 1_000, kind: 'model_down', severity: 'warning', title: 'glm-5.3 withdrawn' }],
    requests: [{ at: now - 60_000, sessionId: 's1', service: 'glm-5.3', tokens: 100, costCents: 2 }, { at: now - 30_000, sessionId: 's1', service: 'glm-5.3', tokens: 50, costCents: 1 }],
  });
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ identity: { displayName: 'Demo Seller' }, seller: { providers: { openai: { plugin: 'openai', baseUrl: 'https://upstream.example', services: { 'glm-5.3': { pricing: { inputUsdPerMillion: 0.7, outputUsdPerMillion: 2.2 } } } } } } }, null, 2));
  return { dir, config };
}

/** Runs `antseed --data-dir … --config … seller <args>` and returns what it printed. */
async function run(env: { dir: string; config: string }, args: string[]): Promise<{ out: string; json: () => any }> {
  const program = new Command().option('--data-dir <dir>').option('-c, --config <path>').exitOverride();
  const seller = program.command('seller');
  registerSellerMonitorCommands(seller);
  registerSellerAlertsCommand(seller);
  const lines: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
  try {
    await program.parseAsync(['node', 'antseed', '--data-dir', env.dir, '--config', env.config, 'seller', ...args]);
  } finally {
    console.log = log;
  }
  const out = lines.join('\n');
  return { out, json: () => JSON.parse(out) };
}

test('flag parsing: --since and --price', () => {
  assert.equal(parseSince('2h', 10_000_000), 10_000_000 - 7_200_000);
  assert.equal(parseSince('2026-10-25T00:00:00Z'), Date.parse('2026-10-25T00:00:00Z'));
  assert.throws(() => parseSince('yesterday'));
  assert.deepEqual(parsePrice('glm-5.3=0.7/2.2/0.08'), { service: 'glm-5.3', input: 0.7, output: 2.2, cached: 0.08 });
  // Without a cached price the saved one stays; "none" removes it.
  assert.deepEqual(parsePrice('glm-5.3=0.7/2.2'), { service: 'glm-5.3', input: 0.7, output: 2.2 });
  assert.deepEqual(parsePrice('glm-5.3=0.7/2.2/none'), { service: 'glm-5.3', input: 0.7, output: 2.2, cached: null });
  assert.throws(() => parsePrice('glm-5.3=cheap'));
});

test('--price names the provider when two offer the same model', () => {
  const services = [{ provider: 'openai', service: 'glm-5.3' }, { provider: 'openforge', service: 'glm-5.3' }, { provider: 'openai', service: 'kimi-k3' }];
  assert.equal(resolvePriceTarget(services, 'kimi-k3'), services[2]);
  assert.equal(resolvePriceTarget(services, 'openforge/glm-5.3'), services[1]);
  assert.throws(() => resolvePriceTarget(services, 'glm-5.3'), /more than one provider; name one: openai\/glm-5\.3, openforge\/glm-5\.3/);
  assert.throws(() => resolvePriceTarget(services, 'qwen'), /not one of this seller's services/);
});

test('events, usage and logs read the same service the dashboard does', async () => {
  const env = fixture();
  assert.equal((await run(env, ['events', '--json'])).json()[0].title, 'glm-5.3 withdrawn');
  const usage = (await run(env, ['usage', '--days', '1', '--json'])).json();
  assert.equal(usage.days[0].requests, 2);
  const page = (await run(env, ['logs', '--limit', '1', '--json'])).json();
  assert.equal(page.entries.length, 1);
  assert.ok(page.next);
  const older = (await run(env, ['logs', '--limit', '1', '--cursor', page.next, '--json'])).json();
  assert.equal(older.entries[0].costUsd, 0.02);
  // Printed commands keep the seller this run read (its --data-dir and --config) and the page size.
  const printed = (await run(env, ['logs', '--limit', '1'])).out;
  const olderCommand = /Older: (antseed .*)$/m.exec(printed)![1]!;
  assert.equal(olderCommand, `antseed --data-dir ${env.dir} --config ${env.config} seller logs --limit 1 --cursor ${page.next}`);
  assert.ok(printed.includes(`One request in full: antseed --data-dir ${env.dir} --config ${env.config} seller logs --id <Id>`));
  // The next page keeps the filters.
  assert.match((await run(env, ['logs', '--limit', '1', '--model', 'glm-5.3'])).out, /seller logs --limit 1 --model glm-5\.3 --cursor /);
});

test('settings set writes through the validated writer; alerts set keeps the token out of argv and config.json', async () => {
  const env = fixture();
  const saved = (await run(env, ['settings', 'set', '--price', 'glm-5.3=0.6/2/0.05', '--max-buyers', '10', '--json'])).json();
  assert.deepEqual(saved.changed, ['maxConcurrentBuyers', 'pricing']);
  const config = JSON.parse(readFileSync(env.config, 'utf-8'));
  assert.deepEqual(config.seller.providers.openai.services['glm-5.3'].pricing, { inputUsdPerMillion: 0.6, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.05 });
  await run(env, ['settings', 'set', '--price', 'glm-5.3=0.5/2']);
  assert.deepEqual(JSON.parse(readFileSync(env.config, 'utf-8')).seller.providers.openai.services['glm-5.3'].pricing, { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.05 });
  assert.equal(JSON.parse(readFileSync(`${env.config}.bak`, 'utf-8')).seller.providers.openai.services['glm-5.3'].pricing.inputUsdPerMillion, 0.6);
  const alerts = (await run(env, ['alerts', 'set', '--telegram-chat', '-1001', '--idle', '30', '--json'])).json();
  assert.equal(alerts.alerts.telegram.chatId, '-1001');
  assert.equal(alerts.alerts.idleMinutes, 30);
  assert.equal(JSON.parse(readFileSync(env.config, 'utf-8')).seller.alerts, undefined, 'alert settings live in the data dir');
  assert.match((await run(env, ['alerts'])).out, /chat -1001/);
});

test('alerts set refuses two stdin secrets at once and changes nothing', async () => {
  const { existsSync } = await import('node:fs');
  const env = fixture();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
  try {
    await run(env, ['alerts', 'set', '--telegram-token-stdin', '--webhook-url-stdin']);
  } finally {
    console.error = original;
  }
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  assert.match(errors.join('\n'), /both read stdin; set them in two commands/);
  assert.equal(existsSync(join(env.dir, 'secrets', 'seller-alerts.json')), false);
});

test('alerts set refuses a stdin secret together with its clear flag', async () => {
  const env = fixture();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
  try {
    await run(env, ['alerts', 'set', '--webhook-url-stdin', '--clear-webhook']);
  } finally {
    console.error = original;
  }
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;
  assert.match(errors.join('\n'), /contradict each other; pick one/);
});

test('free-tier flags: staked tiers, a model\'s own program, and the summary line', async () => {
  assert.deepEqual(parseStakeTiers('10000:5,200000:unlimited'), [{ minPower: 520_000, multiplier: 5 }, { minPower: 10_400_000, multiplier: 'unlimited' }]);
  assert.equal(parseStakeTiers('default'), null);
  assert.deepEqual(parseStakeTiers('none'), []);
  assert.throws(() => parseStakeTiers('lots'));
  assert.deepEqual(parseModelFreeTier('openai/glm-5.3=100/none/6/stakers'), { service: 'openai/glm-5.3', freeTier: { maxRequestsPerAddress: 100, maxRequestsPerIp: null, windowMs: 21_600_000, stakersOnly: true } });
  assert.deepEqual(parseModelFreeTier('glm-5.3=off'), { service: 'glm-5.3', freeTier: null });
  assert.throws(() => parseModelFreeTier('glm-5.3=100'));
  assert.equal(freeTierSummary({ base: { maxRequestsPerAddress: 100, maxRequestsPerIp: null, windowMs: 86_400_000 }, stakeTiers: [{ minPower: 520_000, multiplier: 5 }] }, true),
    '100/day per address, then paid · staked: 10000 ANTS 5×');

  const env = fixture();
  const saved = (await run(env, ['settings', 'set', '--price', 'glm-5.3=0.6/2', '--model-free-tier', 'glm-5.3=50/none', '--free-per-address', '100', '--free-stake-tiers', '1000:2', '--json'])).json();
  assert.deepEqual(saved.changed, ['freeTier', 'pricing']);
  const service = JSON.parse(readFileSync(env.config, 'utf-8')).seller.providers.openai.services['glm-5.3'];
  assert.deepEqual(service.freeTier, { maxRequestsPerAddress: 50 });
  assert.equal(service.pricing.inputUsdPerMillion, 0.6);
  assert.match((await run(env, ['settings'])).out, /50\/day per address, then paid · staked: 10000 ANTS 5×/);
});

test('a missing trust score says which of the three reasons it is', () => {
  const network = { source: 'test', refreshedAt: 1, refreshing: false, error: null, peers: 3 };
  assert.match(missingTrustText({ found: true, network }), /no on-chain data/);
  assert.match(missingTrustText({ found: false, network }), /not found on the network this time/);
  assert.match(missingTrustText({ found: false, network: { ...network, refreshedAt: null, error: 'dht down' } }), /could not be read \(dht down\)/);
});
