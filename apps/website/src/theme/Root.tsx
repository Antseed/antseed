import type React from 'react';
import {useEffect, useRef} from 'react';
import {useLocation} from '@docusaurus/router';
import '../styles/fonts.css';
import '@fontsource/instrument-sans/latin-400.css';
import '@fontsource/instrument-sans/latin-500.css';
import {
  track,
  isDownloadUrl,
  isGetStartedUrl,
  isOutboundUrl,
  platformFromUrl,
  RELEASE_PAGE_ATTR,
  sectionOf,
  visibleLabel,
  withGaAttribution,
} from '@site/src/lib/analytics';
import {useDocumentReveal} from '@site/src/lib/useDocumentReveal';
import {currentAdCode} from '@site/src/lib/useAdCode';
import {startStatsCheck} from '@site/src/lib/statsFallback';
import {DEVICE_CHECKED_ATTR, MOBILE_DEVICE_ATTR, observeDevice, TOUCH_ONLY_ATTR} from '@site/src/lib/mobileDevice';
import {DESKTOP_DOWNLOAD_ATTR, DIRECT_DOWNLOAD_ATTR, shouldRouteToGetStarted} from '@site/src/lib/useMobileGetStarted';
import {
  RELEASES_URL,
  resolveLatestDesktopDownload,
} from '@site/src/lib/useLatestDesktopDownload';

/**
 * Global scroll state: `data-scrolled` on <html> drives the navbar
 * transformation (transparent bar at top → floating pill when scrolling).
 * `data-anim` gates scroll-reveal styles so content stays visible for
 * SSR/no-JS and only animates once hydrated.
 */
function useScrollState() {
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-anim', 'true');
    let ticking = false;
    const update = () => {
      ticking = false;
      root.setAttribute('data-scrolled', window.scrollY > 24 ? 'true' : 'false');
    };
    const onScroll = () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(update);
      }
    };
    update();
    window.addEventListener('scroll', onScroll, {passive: true});
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
}

/**
 * Click handling delegated from the document so every current and future link
 * is covered without touching individual call sites.
 *
 * Emits:
 *   download_vpr   — a download link (our download proxy on
 *                    download.antseed.com, or the GitHub releases fallback)
 *                    that downloads: any such link except a Desktop download
 *                    button that leads to /get-started on this device and
 *                    window (the desktop conversion event). The proxy then reports
 *                    download started/completed/aborted server-side, so this
 *                    click event is the top of that funnel.
 *   get_started    — the mobile funnel entry: a /get-started link, or a
 *                    Desktop download button tapped on a phone viewport,
 *                    where useMobileGetStarted reroutes to /get-started
 *                    instead of downloading
 *   outbound_click — any link leaving antseed.com
 */
function useClickTracking() {
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      // Only real user input. Programmatic .click() calls are not user intent.
      // Ctrl/Cmd-click still arrives here as a normal `click` and does count —
      // it is a deliberate open-in-new-tab.
      if (!e.isTrusted) return;
      // `auxclick` also fires on right-click (button 2), which opens a context
      // menu rather than navigating. Only the middle button is a real open.
      if (e.type === 'auxclick' && e.button !== 1) return;
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;

      const href = anchor.getAttribute('href') || '';
      if (!href || href.startsWith('#')) return;

      // Resolve relative hrefs so the URL checks see an absolute value.
      let absolute = href;
      try {
        absolute = new URL(href, window.location.href).href;
      } catch {
        return;
      }

      const common = {
        link_url: absolute,
        link_text: visibleLabel(anchor),
        link_section: sectionOf(anchor),
        page_path: window.location.pathname,
      };

      // a link marked as the latest release page itself (the install guide's) opens that page: an outbound visit, not a download
      if (isDownloadUrl(absolute, {releasePage: anchor.hasAttribute(RELEASE_PAGE_ATTR)})) {
        const desktopButton = anchor.hasAttribute(DESKTOP_DOWNLOAD_ATTR);
        // A Desktop download button (DESKTOP_DOWNLOAD_ATTR) that still holds a
        // download href (its first render) reroutes phones to /get-started on
        // tap (useMobileGetStarted, which runs after this capture listener) —
        // count those as funnel entries, not download conversions. A `direct` button downloads in a narrow desktop window too.
        // Once a button links to /get-started itself, isGetStartedUrl below counts it. Any other download link (a build in the
        // versions list, an installer asset, a post's link to the app) does what it says on any device, so it is counted as a download.
        if (desktopButton && shouldRouteToGetStarted(anchor.hasAttribute(DIRECT_DOWNLOAD_ATTR))) {
          track('get_started', common);
          return;
        }
        // a link to the releases page (a Desktop download button before its system is known, Start earning, a post's link to the
        // app) is turned into the latest installer
        if (
          absolute === RELEASES_URL &&
          e.type === 'click' &&
          e.button === 0 &&
          !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
        ) {
          e.preventDefault();
          anchor.classList.add('downloadResolving');
          anchor.setAttribute('aria-busy', 'true');
          resolveLatestDesktopDownload().then(url =>
            window.location.assign(url ? withGaAttribution(url) : RELEASES_URL),
          );
        } else {
          // Attach the visitor's GA ids to proxy links just-in-time, so the
          // server-side download events join this GA session and inherit
          // source/campaign attribution. Rewriting href during the capture
          // phase affects the navigation this same click performs.
          const attributed = withGaAttribution(absolute);
          if (attributed !== absolute) {
            anchor.setAttribute('href', attributed);
          }
        }
        // Conversion event. Marked as the key event in GA4.
        track('download_vpr', {
          ...common,
          platform: platformFromUrl(absolute),
        });
        return;
      }

      if (isGetStartedUrl(absolute)) {
        track('get_started', common);
        return;
      }

      if (isOutboundUrl(absolute)) {
        track('outbound_click', {
          ...common,
          outbound_domain: new URL(absolute).hostname,
        });
      }
    };

    // `click` covers left and Ctrl/Cmd-click; `auxclick` covers the middle
    // button, which opens a new tab and never fires `click`. A given gesture
    // fires exactly one of the two, so nothing is double-counted.
    document.addEventListener('click', onClick, {capture: true});
    document.addEventListener('auxclick', onClick, {capture: true, passive: true});
    return () => {
      document.removeEventListener('click', onClick, {capture: true});
      document.removeEventListener('auxclick', onClick, {capture: true});
    };
  }, []);
}

/** How long after hydration a hash landing is kept on its target while the page settles. */
const HASH_SETTLE_MS = 3000;

/** Signs the visitor is moving the page themselves: a press, a key, a wheel or trackpad scroll, a touch drag. */
const SCROLL_INTENT = ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const;

/**
 * Landing on a #hash: in-page scrolling turns smooth (`data-smooth`, custom.css) only at the first press or key, so the browser's
 * jump to the hash is instant. Sections that change height on hydration (the home Privacy stage) move the target after that jump,
 * so for a few seconds at most it is put back at the top of the screen whenever the page resizes, until the visitor scrolls, presses
 * or types: from then on the page is theirs. The same holds after each in-site link to a #hash (Root stays mounted across routes):
 * there the target is put back only when the page resizes, so an in-page link still scrolls smoothly and a page still loading is
 * landed on once it renders.
 */
function useHashLanding() {
  const {pathname, hash} = useLocation();
  const firstLanding = useRef(true);

  useEffect(() => {
    const root = document.documentElement;
    const smooth = () => {
      root.dataset.smooth = '';
    };
    window.addEventListener('pointerdown', smooth, {once: true, capture: true});
    window.addEventListener('keydown', smooth, {once: true, capture: true});
    return () => {
      window.removeEventListener('pointerdown', smooth, {capture: true});
      window.removeEventListener('keydown', smooth, {capture: true});
    };
  }, []);

  useEffect(() => {
    const initial = firstLanding.current;
    firstLanding.current = false;
    let id = '';
    try {
      id = hash ? decodeURIComponent(hash.slice(1)) : '';
    } catch {
      // a malformed hash: nothing to land on
    }
    if (!id || (initial && !document.getElementById(id))) return;
    // a ResizeObserver calls back once as soon as it observes: on the first landing that puts the target back after hydration,
    // after an in-site link it is skipped so the browser's own (smooth) scroll runs undisturbed
    let skip = !initial;
    const resized = new ResizeObserver(() => {
      if (skip) {
        skip = false;
        return;
      }
      document.getElementById(id)?.scrollIntoView({block: 'start', behavior: 'instant'});
    });
    let stop = 0;
    const settle = () => {
      resized.disconnect();
      window.clearTimeout(stop);
      for (const type of SCROLL_INTENT) window.removeEventListener(type, settle, {capture: true});
    };
    for (const type of SCROLL_INTENT) window.addEventListener(type, settle, {capture: true, passive: true});
    resized.observe(document.getElementById('__docusaurus') ?? document.body);
    stop = window.setTimeout(settle, HASH_SETTLE_MS);
    return settle;
  }, [pathname, hash]);
}

/** Marks a phone or tablet on <html> (MOBILE_DEVICE_ATTR, TOUCH_ONLY_ATTR), for the phone's ways in that CSS shows at any width, and
 *  that the check has run (DEVICE_CHECKED_ATTR); kept current as the primary input changes. */
function useMobileDeviceMark() {
  useEffect(() => observeDevice((kind) => {
    const root = document.documentElement;
    root.toggleAttribute(MOBILE_DEVICE_ATTR, kind !== 'computer');
    root.toggleAttribute(TOUCH_ONLY_ATTR, kind === 'touch-only');
    root.setAttribute(DEVICE_CHECKED_ATTR, '');
  }), []);
}

/** Checks once per page load whether AntSeedStats is up; links built from a StatsLink fall back while it's down (src/lib/statsFallback.ts). */
function useStatsFallback() {
  useEffect(() => startStatsCheck(), []);
}

/** Reads the landing URL's ad on whichever page the visit starts, before in-site navigation drops it; the home page's prompt uses it. */
function useAdLanding() {
  useEffect(() => { currentAdCode(); }, []);
}

export default function Root({children}: {children: React.ReactNode}) {
  useScrollState();
  useMobileDeviceMark();
  useHashLanding();
  useClickTracking();
  useDocumentReveal();
  useStatsFallback();
  useAdLanding();
  return <>{children}</>;
}
