import {useEffect, useState} from 'react';
import {useHistory} from '@docusaurus/router';
import {START_WITH_SKILL} from './getStarted';
import {observeMediaQuery} from './useMediaQuery';
import {isMobileDevice, observeDevice} from './mobileDevice';

/* Narrow screens get the /get-started flow. */
const MOBILE_GET_STARTED_QUERY = '(max-width: 640px)';

/**
 * Marks a download link built by useDesktopDownload: it leads phones to /get-started (useMobileGetStarted). Click tracking (Root.tsx)
 * counts a tap as a Get started entry only on links that carry it; a plain link to an installer is a download on any device. A link
 * to the releases page is a download too (turned into the latest installer), unless it means the page itself (RELEASE_PAGE_ATTR in
 * analytics.ts, an outbound visit).
 */
export const DESKTOP_DOWNLOAD_ATTR = 'data-desktop-download';

/** Marks a download link that downloads on any computer, a narrow window too (DownloadButton `direct`); click tracking reads it. */
export const DIRECT_DOWNLOAD_ATTR = 'data-direct-download';

/**
 * True when a download link should lead to /get-started instead: on a phone or tablet, and for a link that isn't `direct`, in a narrow
 * window too. Used by the download buttons and by click tracking (Root.tsx), so a tap is counted as what it does.
 */
export function shouldRouteToGetStarted(direct = false): boolean {
  if (typeof window === 'undefined') return false;
  return routeFor(!direct && window.matchMedia(MOBILE_GET_STARTED_QUERY).matches);
}

/** The routing rule, given whether the narrow-screen width counts: a narrow window, or a phone or tablet (`mobile`, when the caller
 *  has the device check's answer already). */
function routeFor(narrow: boolean, mobile?: boolean): boolean {
  return narrow || (mobile ?? isMobileDevice());
}

/* On phones, download links route to the /get-started flow instead of downloading an installer the device can't run. Desktop keeps
   the direct download; a `direct` link keeps it in a narrow window too (shouldRouteToGetStarted). */
export function useMobileGetStarted(direct = false): (e: {preventDefault: () => void}) => void {
  const history = useHistory();
  return (e) => {
    if (shouldRouteToGetStarted(direct)) {
      e.preventDefault();
      history.push(START_WITH_SKILL.href);
    }
  };
}

/** shouldRouteToGetStarted, kept current as the window crosses the narrow-screen width and as the primary input changes; null until
 *  mounted. */
export function useRoutesToGetStarted(direct = false): boolean | null {
  const [routes, setRoutes] = useState<boolean | null>(null);
  useEffect(() => {
    // a direct link's destination doesn't depend on the window's width
    if (direct) return observeDevice((kind) => setRoutes(routeFor(false, kind !== 'computer')));
    let narrow = false;
    let mobile = false;
    const update = () => setRoutes(routeFor(narrow, mobile));
    const stopWidth = observeMediaQuery(MOBILE_GET_STARTED_QUERY, (matches) => { narrow = matches; update(); });
    const stopInput = observeDevice((kind) => { mobile = kind !== 'computer'; update(); });
    return () => { stopWidth(); stopInput(); };
  }, [direct]);
  return routes;
}
