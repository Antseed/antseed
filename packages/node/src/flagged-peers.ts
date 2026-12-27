import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { normalizePeerId } from './discovery/verification-utils.js';
import { debugWarn } from './utils/debug.js';

/** Why and when a peer was flagged. */
export interface PeerFlag {
  flaggedAt: number;
  reason: string;
}

/**
 * Peers this node caught cheating on usage, kept in a JSON file so the flag
 * outlives a restart. A flagged peer is no longer served or used; deleting its
 * entry from the file (with the node stopped) lifts the flag.
 */
export class FlaggedPeers {
  private readonly _flags = new Map<string, PeerFlag>();

  constructor(private readonly _path: string) {
    try {
      const stored = JSON.parse(readFileSync(_path, 'utf8')) as Record<string, PeerFlag>;
      for (const [peerId, flag] of Object.entries(stored)) {
        const id = normalizePeerId(peerId);
        if (id) this._flags.set(id, flag);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') debugWarn(`[FlaggedPeers] Ignoring unreadable ${_path}: ${err instanceof Error ? err.message : err}`);
    }
  }

  has(peerId: string): boolean {
    return this._flags.has(normalizePeerId(peerId));
  }

  /** Flag a peer; false when it was flagged already. */
  flag(peerId: string, reason: string): boolean {
    const id = normalizePeerId(peerId);
    if (!id || this._flags.has(id)) return false;
    this._flags.set(id, { flaggedAt: Date.now(), reason });
    try {
      mkdirSync(dirname(this._path), { recursive: true });
      const tmp = `${this._path}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(this._flags), null, 2)}\n`);
      renameSync(tmp, this._path);
    } catch (err) {
      debugWarn(`[FlaggedPeers] Could not save ${this._path}: ${err instanceof Error ? err.message : err}`);
    }
    return true;
  }
}
