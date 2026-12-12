import {observeMediaQuery} from './useMediaQuery.ts';

/* Primary input is a touchscreen that can't hover — true on phones and
   tablets, and unaffected by "Desktop site" mode, which fakes the UA string
   and the layout viewport but not the hardware. Touchscreen laptops keep a
   fine primary pointer with hover; touch-only Windows computers are caught
   by their UA (classifyDevice). */
const TOUCH_ONLY_QUERY = '(pointer: coarse) and (hover: none)';

/** What the browser says about the device, read by deviceKind. */
export type DeviceSignals = {
  /** The UA-CH mobile bit (navigator.userAgentData.mobile). */
  uaMobile: boolean;
  userAgent: string;
  /** The primary input is a touchscreen that can't hover: '(pointer: coarse) and (hover: none)'. */
  touchOnly: boolean;
  /** How many touch points the hardware supports (navigator.maxTouchPoints): 0 on every Mac, 5 on an iPad, whichever input it uses now. */
  touchPoints: number;
  /** The system the browser runs on, which "Desktop site" mode leaves alone: navigator.userAgentData.platform and navigator.platform,
   *  joined ("Android Linux armv81" on an Android phone, "Windows Win32" on a Windows computer). */
  platform: string;
};

/**
 * `mobile`: a phone or tablet by an explicit signal: the UA-CH mobile bit, mobile UA tokens, an Android system, a Mac UA on a
 * touchscreen (no Mac has one: an iPad in desktop mode, recognised by its touch points even with a trackpad or mouse as its primary
 * pointer), or a Windows UA from a touch-only Linux system (a phone in "Desktop site" mode).
 * `touch-only`: touch-only hardware is the only sign, as for a phone in "Desktop site" mode that reports a desktop Linux UA (Samsung
 * Internet), but also for a touch-only Linux computer, so the page keeps a way to the computer's setup there.
 * `computer`: anything else, a touch-only Windows device included, since it can run Antseed Desktop.
 */
export type DeviceKind = 'mobile' | 'touch-only' | 'computer';

export function classifyDevice({uaMobile, userAgent, touchOnly, touchPoints, platform}: DeviceSignals): DeviceKind {
  if (uaMobile) return 'mobile';
  if (/Android|iPhone|iPad|Mobi|Windows Phone/i.test(userAgent)) return 'mobile';
  // an Android system, where the browser says so (UA-CH, which "Desktop site" mode leaves alone), is a phone or tablet whatever UA it
  // sends and whatever its primary pointer (a keyboard cover); a browser without UA-CH (Firefox) is caught by touch-only input alone
  if (/Android/i.test(platform)) return 'mobile';
  if (/Macintosh/.test(userAgent) && (touchPoints > 1 || touchOnly)) return 'mobile';
  // a touch-only device whose Windows UA comes from a Linux system is a phone in "Desktop site" mode that hides Android (Edge for
  // Android), not a Windows computer
  if (/Windows NT/.test(userAgent) && touchOnly && /Linux/i.test(platform)) return 'mobile';
  if (/Windows NT/.test(userAgent) || !touchOnly) return 'computer';
  return 'touch-only';
}

/**
 * Set on <html> while the page runs on a phone or tablet (Root.tsx), so CSS can show the phone's ways in at any width: a phone in
 * "Desktop site" mode can lay out wider than 760px. Each module that reads it names it literally, `html[data-mobile-device]`.
 */
export const MOBILE_DEVICE_ATTR = 'data-mobile-device';
/** Set on <html> beside MOBILE_DEVICE_ATTR when touch-only hardware is the only sign (classifyDevice): CSS keeps a way to the
 *  computer's setup then, `html[data-touch-only]`. */
export const TOUCH_ONLY_ATTR = 'data-touch-only';
/** Set on <html> once the device has been checked (Root.tsx), so CSS can tell a computer, `html[data-device-checked]:not([data-mobile-device])`,
 *  from a first paint that doesn't know yet. */
export const DEVICE_CHECKED_ATTR = 'data-device-checked';

/** This browser's DeviceKind; `computer` on the server. */
export function deviceKind(): DeviceKind {
  if (typeof window === 'undefined') return 'computer';
  return readDeviceKind(window.matchMedia(TOUCH_ONLY_QUERY).matches);
}

/** This browser's DeviceKind, given whether its primary input is touch-only (TOUCH_ONLY_QUERY), as an observer has just read it. */
function readDeviceKind(touchOnly: boolean): DeviceKind {
  const nav = navigator as Navigator & {userAgentData?: {mobile?: boolean; platform?: string}};
  return classifyDevice({
    uaMobile: nav.userAgentData?.mobile === true,
    userAgent: navigator.userAgent,
    touchOnly,
    touchPoints: navigator.maxTouchPoints ?? 0,
    platform: `${nav.userAgentData?.platform ?? ''} ${navigator.platform ?? ''}`,
  });
}

/** True for a phone or tablet and for an ambiguous touch-only device (classifyDevice), which can be a touch-only Linux computer; the
 *  window's width plays no part. */
export function isMobileDevice(): boolean {
  return deviceKind() !== 'computer';
}

/**
 * Calls `onChange` with this browser's DeviceKind now and whenever the primary input changes (a convertible switching between tablet
 * and laptop), when the device check can change its answer; returns the unsubscribe, for an effect's cleanup.
 */
export function observeDevice(onChange: (kind: DeviceKind) => void): () => void {
  return observeMediaQuery(TOUCH_ONLY_QUERY, (touchOnly) => onChange(readDeviceKind(touchOnly)));
}
