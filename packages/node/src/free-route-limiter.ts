import { normalizeRemoteIp } from './payments/seller-free-tier-limiter.js';

interface RateWindow {
  start: number;
  count: number;
}

export interface FreeRouteLimiterOptions {
  /** Requests one buyer peer may make per window. */
  maxPerPeer: number;
  /** Requests one remote address (IPv6: its /64) may make per window, across its peers. Default: 10 × maxPerPeer. */
  maxPerAddress?: number;
  /** Peers, and separately addresses, tracked at once. Default 4096. */
  maxTracked?: number;
  windowMs?: number;
  now?: () => number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_TRACKED = 4096;

/**
 * Fixed-window limits for the seller's free routes, keyed by buyer peer and by
 * the connection's remote address. Peer IDs cost nothing, so a full table
 * never refuses a newcomer and never evicts a live window: a caller with no
 * room on either key draws from one shared budget instead. Throwaway peers
 * from a few addresses then use up their addresses' limits, not the slots
 * every new buyer needs.
 */
export class FreeRouteLimiter {
  private readonly peers = new Map<string, RateWindow>();
  private readonly addresses = new Map<string, RateWindow>();
  private overflow: RateWindow = { start: 0, count: 0 };
  private readonly maxPerPeer: number;
  private readonly maxPerAddress: number;
  private readonly maxTracked: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(opts: FreeRouteLimiterOptions) {
    this.maxPerPeer = opts.maxPerPeer;
    this.maxPerAddress = opts.maxPerAddress ?? opts.maxPerPeer * 10;
    this.maxTracked = opts.maxTracked ?? DEFAULT_MAX_TRACKED;
    this.windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Counts one request from `peerId` over a connection from `remoteAddress`; false when it is over a limit. */
  allow(peerId: string, remoteAddress: string | null): boolean {
    const now = this.now();
    const peerKey = peerId.toLowerCase();
    const addressKey = normalizeRemoteIp(remoteAddress);
    let peer = this.live(this.peers, peerKey, now);
    let address = addressKey ? this.live(this.addresses, addressKey, now) : undefined;
    if (peer && peer.count >= this.maxPerPeer) return false;
    if (address && address.count >= this.maxPerAddress) return false;
    const trackPeer = !peer && this.hasRoom(this.peers, now);
    const trackAddress = addressKey !== null && !address && this.hasRoom(this.addresses, now);
    if (!peer && !trackPeer && !address && !trackAddress) {
      // Neither key has a window or room for one: the shared budget, one address's worth a window.
      if (now - this.overflow.start >= this.windowMs) this.overflow = { start: now, count: 0 };
      if (this.overflow.count >= this.maxPerAddress) return false;
      this.overflow.count += 1;
      return true;
    }
    // Windows are only opened for requests that are served, so refused ones fill nothing.
    if (trackPeer) this.peers.set(peerKey, (peer = { start: now, count: 0 }));
    if (trackAddress) this.addresses.set(addressKey, (address = { start: now, count: 0 }));
    if (peer) peer.count += 1;
    if (address) address.count += 1;
    return true;
  }

  /** The key's window while it lasts; an expired one is dropped. */
  private live(windows: Map<string, RateWindow>, key: string, now: number): RateWindow | undefined {
    const window = windows.get(key);
    if (!window) return undefined;
    if (now - window.start < this.windowMs) return window;
    windows.delete(key);
    return undefined;
  }

  /** Drops expired windows, oldest first (each starts no earlier than the one before it), and says whether one more fits. */
  private hasRoom(windows: Map<string, RateWindow>, now: number): boolean {
    for (const [key, window] of windows) {
      if (now - window.start < this.windowMs) break;
      windows.delete(key);
    }
    return windows.size < this.maxTracked;
  }
}
