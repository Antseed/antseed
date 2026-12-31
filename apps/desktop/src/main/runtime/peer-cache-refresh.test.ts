import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The state file is found from the home directory when the module loads. Point it at a temp dir, and
// stand in for Electron, before importing it. node --test runs each file in its own process.
const homeDir = mkdtempSync(path.join(tmpdir(), 'antseed-desktop-peers-'));
process.env['HOME'] = homeDir;
process.env['USERPROFILE'] = homeDir;
delete process.env['ANTSEED_CONFIG_PATH'];
delete process.env['ANTSEED_DESKTOP_ATTACH_ONLY'];
delete process.env['ANTSEED_DESKTOP_CONNECT_DATA_DIR'];
globalThis.fetch = async () => { throw new Error('no buyer runs in this test'); };
// In Node 24, but not in the installed type definitions.
type Resolve = (specifier: string, context: unknown) => { url: string; shortCircuit?: boolean };
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: (specifier: string, context: unknown, nextResolve: Resolve) => ReturnType<Resolve> }) => void };
registerHooks({
  resolve: (specifier, context, nextResolve) => specifier === 'electron'
    ? { url: 'data:text/javascript,export const net = { isOnline: () => true }', shortCircuit: true }
    : nextResolve(specifier, context),
});
const { getNetworkSnapshot, refreshPeerCache } = await import('./peer-cache.js');

after(() => rmSync(homeDir, { recursive: true, force: true }));

test('a score the buyer saves as null is cleared, and one it leaves out is kept', async (t) => {
  let now = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  mkdirSync(path.join(homeDir, '.antseed'), { recursive: true });
  /** The score shown after a refresh from a saved seller with these fields. */
  const refreshed = async (fields: Record<string, unknown>): Promise<number | null> => {
    now += 60_000;
    t.mock.timers.setTime(now);
    writeFileSync(path.join(homeDir, '.antseed', 'buyer.state.json'), JSON.stringify({ discoveredPeers: [{ peerId: 'a'.repeat(40), lastSeen: now, ...fields }] }));
    await refreshPeerCache();
    const { peers } = getNetworkSnapshot();
    assert.equal(peers.length, 1);
    return peers[0]!.onChainReputationScore;
  };
  assert.equal(await refreshed({ onChainReputationScore: 85 }), 85);
  assert.equal(await refreshed({}), 85);
  assert.equal(await refreshed({ onChainReputationScore: null }), null);
  assert.equal(await refreshed({}), null);
  assert.equal(await refreshed({ onChainReputationScore: 0 }), 0);
});

test('a seller whose times the buyer discarded is not shown as seen or online', async (t) => {
  const now = 1_700_100_000_000;
  t.mock.timers.enable({ apis: ['Date'], now: now + 301_000 });
  mkdirSync(path.join(homeDir, '.antseed'), { recursive: true });
  /** What is shown after a refresh at `at` from a saved seller with these fields. */
  const refreshed = async (at: number, fields: Record<string, unknown>) => {
    t.mock.timers.setTime(at);
    writeFileSync(path.join(homeDir, '.antseed', 'buyer.state.json'), JSON.stringify({ discoveredPeers: [{ peerId: 'b'.repeat(40), ...fields }] }));
    await refreshPeerCache();
    const { lastSeen, lastReachedAt, online } = getNetworkSnapshot().peers.find((peer) => peer.peerId === 'b'.repeat(40))!;
    return { lastSeen, lastReachedAt, online };
  };
  assert.deepEqual(await refreshed(now + 301_000, { lastSeen: now + 300_500, lastReachedAt: now + 301_000 }), { lastSeen: now + 300_500, lastReachedAt: now + 301_000, online: true });
  const discarded = { lastSeen: 0, lastReachedAt: 0, retainedAt: now };
  // The clock is set back, so the refresh interval counts from the time before.
  for (const at of [now + 360_000, now + 2 * 60 * 60_000 + 1]) {
    assert.deepEqual(await refreshed(at, discarded), { lastSeen: 0, lastReachedAt: null, online: false });
  }
  const seenAt = now + 3 * 60 * 60_000;
  assert.deepEqual(await refreshed(seenAt, { ...discarded, lastSeen: seenAt }), { lastSeen: seenAt, lastReachedAt: null, online: true });
});
