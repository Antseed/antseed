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
 * True for a phone or tablet. Explicit mobile signals come first: the UA-CH mobile bit, then mobile UA tokens. A Windows browser is a
 * computer that can run Antseed Desktop, touch-only or not. Touch-only hardware settles the rest: phones and tablets in "Desktop site"
 * mode, which fake a desktop UA (Samsung Internet reports X11/Linux, iPadOS Safari a Mac) but not the hardware.
 */
export function classifyMobileDevice({uaMobile, userAgent, touchOnly}: DeviceSignals): boolean {
  if (uaMobile) return true;
  if (/Android|iPhone|iPad|Mobi|Windows Phone/i.test(userAgent)) return true;
  if (/Windows NT/.test(userAgent)) return false;
  return touchOnly;
}

/**
 * Set on <html> once the page knows it runs on a phone or tablet (Root.tsx), so CSS can show the phone's ways in at any width: a
 * phone in "Desktop site" mode can lay out wider than 760px. Each module that reads it names it literally, `html[data-mobile-device]`.
 */
export const MOBILE_DEVICE_ATTR = 'data-mobile-device';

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
