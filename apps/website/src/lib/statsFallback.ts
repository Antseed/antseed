/**
 * The site links to AntSeedStats (run by a community member, not us) for live prices and network stats. Each page load checks once,
 * after the page has loaded, whether AntSeedStats answers. A link opts in to a fallback by being built from a `StatsLink`
 * (`useStatsLink`, `<StatsAnchor>`, or a nav/footer/listing item's `fallback`): while AntSeedStats is down it shows its fallback,
 * usually the matching Antscan page. Links that don't opt in are never changed.
 */
import {useSyncExternalStore} from 'react';

export const STATS_ORIGIN = 'https://antseedstats.com';
export const ANTSCAN_ORIGIN = 'https://antscan.co';

/** How long AntSeedStats gets to answer. A dead origin behind Cloudflare takes ~20 s to fail, so waiting for that is no use. */
export const STATS_TIMEOUT_MS = 4000;

/** A link to AntSeedStats and where it goes while AntSeedStats is down. `label`s are optional: without one the link keeps its own. */
export type StatsLink = {href: string; label?: string; fallback: {href: string; label?: string}};

export const STATS_LINKS = {
  /** Live providers, models and prices. */
  livePrices: {href: `${STATS_ORIGIN}/network`, fallback: {href: `${ANTSCAN_ORIGIN}/view/marketplace`}},
  /** Free AI offered for staking; Antscan's marketplace lists each provider's free tier. */
  freeOffers: {href: `${STATS_ORIGIN}/staking/free`, label: 'AntSeedStats', fallback: {href: `${ANTSCAN_ORIGIN}/view/marketplace`, label: 'Antscan'}},
  /** AntSeedStats as a site: falls back to Antscan, named as such. */
  home: {href: STATS_ORIGIN, label: 'AntSeedStats', fallback: {href: ANTSCAN_ORIGIN, label: 'Antscan'}},
} as const satisfies Record<string, StatsLink>;

/** The href and label a stats link shows: its own while AntSeedStats is up or not yet checked, its fallback while it's down. */
export function pickStatsLink(link: StatsLink, statsDown: boolean): {href: string; label?: string} {
  return statsDown ? link.fallback : link;
}

// ---- whether AntSeedStats is down: one check per page load, shared by every link ----

let statsDown = false;
let started = false;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True once this page load's check found AntSeedStats down. False on the server, before the check, and while it's up. */
export function useStatsDown(): boolean {
  return useSyncExternalStore(subscribe, () => statsDown, () => false);
}

/** The href and label to render for `link` right now. */
export function useStatsLink(link: StatsLink): {href: string; label?: string} {
  return pickStatsLink(link, useStatsDown());
}

/** Resolves true when AntSeedStats answers within the timeout. Loads its icon as an image, which needs no CORS: a Cloudflare error
 *  page (522 and the like) isn't an image, so it fails too. The query is per minute, so Cloudflare's cache can't answer for a dead
 *  origin for long, while repeat visits in the same minute share one copy. */
export function checkStats(timeoutMs = STATS_TIMEOUT_MS, now = Date.now()): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const done = (up: boolean) => {
      window.clearTimeout(timer);
      img.onload = img.onerror = null;
      // stop a request still hanging on a dead origin
      if (!up) img.src = '';
      resolve(up);
    };
    const timer = window.setTimeout(() => done(false), timeoutMs);
    img.onload = () => done(true);
    img.onerror = () => done(false);
    img.src = `${STATS_ORIGIN}/icon.png?up=${Math.floor(now / 60_000)}`;
  });
}

/** Resolves once the page's own `load` event has fired, so the check's image never holds it back. */
function afterPageLoad(): Promise<void> {
  if (document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => window.addEventListener('load', () => resolve(), {once: true}));
}

/** Runs this page load's check (once, however often it's called). */
export function startStatsCheck(): void {
  if (started) return;
  started = true;
  void afterPageLoad().then(() => checkStats()).then((up) => {
    if (up) return;
    statsDown = true;
    for (const listener of listeners) listener();
  });
}
