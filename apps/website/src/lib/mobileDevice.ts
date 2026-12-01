/** What the browser says about the device, read by isMobileDevice (useMobileGetStarted.ts). */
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
