/* Primary input is a touchscreen that can't hover — true on phones and
   tablets, and unaffected by "Desktop site" mode, which fakes the UA string
   and the layout viewport but not the hardware. Touchscreen laptops keep a
   fine primary pointer with hover; touch-only Windows computers are caught
   by their UA (classifyMobileDevice). */
const TOUCH_ONLY_QUERY = '(pointer: coarse) and (hover: none)';

/** What the browser says about the device, read by isMobileDevice. */
export type DeviceSignals = {
  /** The UA-CH mobile bit (navigator.userAgentData.mobile). */
  uaMobile: boolean;
  userAgent: string;
  /** The primary input is a touchscreen that can't hover: '(pointer: coarse) and (hover: none)'. */
  touchOnly: boolean;
};

/**
 * `mobile`: a phone or tablet by an explicit signal: the UA-CH mobile bit, mobile UA tokens, or a Mac UA on touch-only hardware (no Mac
 * has a touchscreen: an iPad in desktop mode). `touch-only`: touch-only hardware is the only sign, as for a phone in "Desktop site"
 * mode that reports a desktop Linux UA (Samsung Internet), but also for a touch-only Linux computer, so the page keeps a way to the
 * computer's setup there. `computer`: anything else, a touch-only Windows device included, since it can run Antseed Desktop.
 */
export type DeviceKind = 'mobile' | 'touch-only' | 'computer';

export function classifyDevice({uaMobile, userAgent, touchOnly}: DeviceSignals): DeviceKind {
  if (uaMobile) return 'mobile';
  if (/Android|iPhone|iPad|Mobi|Windows Phone/i.test(userAgent)) return 'mobile';
  if (/Windows NT/.test(userAgent) || !touchOnly) return 'computer';
  return /Macintosh/.test(userAgent) ? 'mobile' : 'touch-only';
}

/** True for a phone or tablet, by an explicit signal or by touch-only hardware alone (classifyDevice). */
export function classifyMobileDevice(signals: DeviceSignals): boolean {
  return classifyDevice(signals) !== 'computer';
}

/**
 * Set on <html> while the page runs on a phone or tablet (Root.tsx), so CSS can show the phone's ways in at any width: a phone in
 * "Desktop site" mode can lay out wider than 760px. Each module that reads it names it literally, `html[data-mobile-device]`.
 */
export const MOBILE_DEVICE_ATTR = 'data-mobile-device';
/** Set on <html> beside MOBILE_DEVICE_ATTR when touch-only hardware is the only sign (classifyDevice): CSS keeps a way to the
 *  computer's setup then, `html[data-touch-only]`. */
export const TOUCH_ONLY_ATTR = 'data-touch-only';

/** This browser's DeviceKind; `computer` on the server. */
export function deviceKind(): DeviceKind {
  if (typeof window === 'undefined') return 'computer';
  const nav = navigator as Navigator & {userAgentData?: {mobile?: boolean}};
  return classifyDevice({
    uaMobile: nav.userAgentData?.mobile === true,
    userAgent: navigator.userAgent,
    touchOnly: window.matchMedia(TOUCH_ONLY_QUERY).matches,
  });
}

/** True on a phone or tablet whatever the window size (classifyDevice); a computer is never counted, however narrow its window. */
export function isMobileDevice(): boolean {
  return deviceKind() !== 'computer';
}

/**
 * Calls `onChange` now and whenever the primary input changes (a convertible switching between tablet and laptop), when the device
 * check can change its answer; returns the unsubscribe, for an effect's cleanup.
 */
export function observeDevice(onChange: () => void): () => void {
  const input = window.matchMedia(TOUCH_ONLY_QUERY);
  onChange();
  input.addEventListener('change', onChange);
  return () => input.removeEventListener('change', onChange);
}
