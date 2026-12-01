import {useHistory} from '@docusaurus/router';

/* Narrow screens get the /get-started flow. */
const MOBILE_GET_STARTED_QUERY = '(max-width: 640px)';

/* Primary input is a touchscreen that can't hover — true on phones and
   tablets, and unaffected by "Desktop site" mode, which fakes the UA string
   and the layout viewport but not the hardware. Touchscreen laptops keep a
   fine primary pointer with hover, so they stay on the download path. */
const TOUCH_ONLY_QUERY = '(pointer: coarse) and (hover: none)';

/**
 * True on a phone or tablet whatever the window size: touch-only hardware, the UA-CH mobile bit, or mobile UA tokens. These catch
 * phones browsing in "Desktop site" mode, which report a desktop-sized layout viewport and a spoofed desktop UA (Samsung Internet
 * uses X11/Linux) and used to be handed an AppImage they can't run. A computer is never counted, however narrow its window.
 */
export function isMobileDevice(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.matchMedia(TOUCH_ONLY_QUERY).matches) return true;
  const nav = navigator as Navigator & {userAgentData?: {mobile?: boolean}};
  if (nav.userAgentData?.mobile) return true;
  return /Android|iPhone|iPad|Mobi/i.test(navigator.userAgent);
}

/**
 * True when the visitor should get the /get-started flow instead of a desktop installer: a narrow screen or a phone or tablet
 * (isMobileDevice). Also used by click tracking (Root.tsx) to classify taps on download links.
 */
export function isMobileGetStartedVisitor(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia(MOBILE_GET_STARTED_QUERY).matches || isMobileDevice();
}

/** The phone's way in: the flow that creates a Telegram bot now and pastes its token into Antseed Desktop later. */
export const GET_STARTED = '/get-started/';

/** The label on every way into GET_STARTED: the download button on a phone, the hero's phone face and the phone menu. */
export const GET_STARTED_LABEL = 'Get Antseed Desktop →';

/* On phones, download links route to the /get-started flow instead of downloading an installer the device can't run. Desktop keeps
   the direct download. `isPhone` decides which visitors are rerouted (isMobileDevice keeps narrow desktop windows on the download). */
export function useMobileGetStarted(isPhone: () => boolean = isMobileGetStartedVisitor): (e: {preventDefault: () => void}) => void {
  const history = useHistory();
  return (e) => {
    if (isPhone()) {
      e.preventDefault();
      history.push(GET_STARTED);
    }
  };
}
