import {useHistory} from '@docusaurus/router';
import {classifyMobileDevice} from './mobileDevice';

/* Narrow screens get the /get-started flow. */
const MOBILE_GET_STARTED_QUERY = '(max-width: 640px)';

/* Primary input is a touchscreen that can't hover — true on phones and
   tablets, and unaffected by "Desktop site" mode, which fakes the UA string
   and the layout viewport but not the hardware. Touchscreen laptops keep a
   fine primary pointer with hover; touch-only Windows computers are caught
   by their UA (classifyMobileDevice). */
const TOUCH_ONLY_QUERY = '(pointer: coarse) and (hover: none)';

/** True on a phone or tablet whatever the window size (classifyMobileDevice); a computer is never counted, however narrow its window. */
export function isMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & {userAgentData?: {mobile?: boolean}};
  return classifyMobileDevice({
    uaMobile: nav.userAgentData?.mobile === true,
    userAgent: navigator.userAgent,
    touchOnly: window.matchMedia(TOUCH_ONLY_QUERY).matches,
  });
}

/**
 * True when the visitor should get the /get-started flow instead of a desktop installer: a narrow screen or a phone or tablet
 * (isMobileDevice).
 */
export function isMobileGetStartedVisitor(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia(MOBILE_GET_STARTED_QUERY).matches || isMobileDevice();
}

/** Marks a download link that downloads on any computer, a narrow window too (DownloadButton `direct`); click tracking reads it. */
export const DIRECT_DOWNLOAD_ATTR = 'data-direct-download';

/**
 * True when a download link should lead to /get-started instead: on a phone or tablet, and for a link that isn't `direct`, in a narrow
 * window too. Used by the download buttons and by click tracking (Root.tsx), so a tap is counted as what it does.
 */
export function shouldRouteToGetStarted(direct = false): boolean {
  return direct ? isMobileDevice() : isMobileGetStartedVisitor();
}

/** The phone's way in: the flow that creates a Telegram bot now and pastes its token into Antseed Desktop later. */
export const GET_STARTED = '/get-started/';

/** The label on every way into GET_STARTED: the download button on a phone, the hero's phone face and the phone menu. */
export const GET_STARTED_LABEL = 'Get Antseed Desktop →';

/* On phones, download links route to the /get-started flow instead of downloading an installer the device can't run. Desktop keeps
   the direct download; a `direct` link keeps it in a narrow window too (shouldRouteToGetStarted). */
export function useMobileGetStarted(direct = false): (e: {preventDefault: () => void}) => void {
  const history = useHistory();
  return (e) => {
    if (shouldRouteToGetStarted(direct)) {
      e.preventDefault();
      history.push(GET_STARTED);
    }
  };
}
