/**
 * The site links to AntSeedStats (run by a community member, not us) for live prices and network stats. When it is down, those
 * links go to Antscan instead: each page load checks AntSeedStats once, and if it doesn't answer, every link to one of its data
 * pages, including ones rendered later, is pointed at the closest Antscan page. Links that name AntSeedStats itself (its home page,
 * as in the ecosystem directory and the footer) stay as they are.
 */

export const STATS_ORIGIN = 'https://antseedstats.com';
export const ANTSCAN_ORIGIN = 'https://antscan.co';

/** How long AntSeedStats gets to answer. A dead origin behind Cloudflare takes ~20 s to fail, so waiting for that is no use. */
export const STATS_TIMEOUT_MS = 4000;

const ORIGINAL_HREF_ATTR = 'data-stats-href';

/** Antscan's page for an AntSeedStats data page, or null for any other URL (AntSeedStats' home and other pages included). */
export function antscanFallback(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.hostname !== 'antseedstats.com' && url.hostname !== 'www.antseedstats.com') return null;
  const [section] = url.pathname.split('/').filter(Boolean);
  switch (section) {
    // live providers, models and prices; free offers for staking are listed per provider there too
    case 'network':
    case 'models':
    case 'staking':
      return `${ANTSCAN_ORIGIN}/view/marketplace`;
    case 'sellers':
      return `${ANTSCAN_ORIGIN}/view/sellers`;
    default:
      return null;
  }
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

const STATS_LINKS = 'a[href*="antseedstats.com"]';

function redirectLink(a: Element): void {
  const href = a.getAttribute('href') ?? '';
  const fallback = antscanFallback(href);
  if (!fallback) return;
  a.setAttribute(ORIGINAL_HREF_ATTR, href);
  a.setAttribute('href', fallback);
}

/** The node itself if it is a link to AntSeedStats, and every such link inside it. */
function redirectLinks(node: Element | Document): void {
  if (node instanceof Element && node.matches(STATS_LINKS)) redirectLink(node);
  for (const a of node.querySelectorAll(STATS_LINKS)) redirectLink(a);
}

/** Resolves once the page's own `load` event has fired, so the check's image never holds it back. */
function afterPageLoad(): Promise<void> {
  if (document.readyState === 'complete') return Promise.resolve();
  return new Promise((resolve) => window.addEventListener('load', () => resolve(), {once: true}));
}

/** Checks AntSeedStats after the page has loaded and, if it's down, points every link to it at Antscan until the returned function
 *  is called. */
export function fallBackWhenStatsDown(): () => void {
  let stopped = false;
  let observer: MutationObserver | null = null;
  void afterPageLoad().then(() => (stopped ? true : checkStats())).then((up) => {
    if (up || stopped) return;
    redirectLinks(document);
    // links rendered later (another route, a lazy section) and hrefs React sets again
    observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') redirectLinks(record.target as Element);
        for (const node of record.addedNodes) if (node instanceof Element) redirectLinks(node);
      }
    });
    observer.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['href']});
  });
  return () => {
    stopped = true;
    observer?.disconnect();
  };
}
