import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FlaggedPeers } from '../src/flagged-peers.js';

describe('FlaggedPeers', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it('keeps a flag across a restart and flags a peer once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagged-peers-'));
    dirs.push(dir);
    const path = join(dir, 'flagged.json');
    const peerId = 'ab'.repeat(20);

    const flags = new FlaggedPeers(path);
    expect(flags.has(peerId)).toBe(false);
    expect(flags.flag(`0x${peerId.toUpperCase()}`, 'reported usage it could not have served')).toBe(true);
    expect(flags.flag(peerId, 'again')).toBe(false);

    const reloaded = new FlaggedPeers(path);
    expect(reloaded.has(peerId)).toBe(true);
    expect(Object.values(JSON.parse(readFileSync(path, 'utf8')))).toEqual([expect.objectContaining({ reason: 'reported usage it could not have served' })]);
  });
});
