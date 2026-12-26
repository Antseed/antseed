import type {MouseEvent} from 'react';
import {RELEASES_URL, useLatestDesktopDownload} from '../../lib/useLatestDesktopDownload';
import {START_WITH_SKILL} from '../../lib/getStarted';
import {DESKTOP_DOWNLOAD_ATTR, DIRECT_DOWNLOAD_ATTR, useMobileGetStarted, useRoutesToGetStarted} from '../../lib/useMobileGetStarted';

export type Os = 'mac' | 'win' | 'linux';
export const OS_NAMES: Record<Os, string> = {mac: 'macOS', win: 'Windows', linux: 'Linux'};

export type DesktopDownload = {
  /** The installer for this computer; /get-started/ when routesToGetStarted; the releases page until the system is known. */
  href: string;
  /** The computer's system (macOS until it is known, on the server too); null on a phone. */
  os: Os | null;
  /** The build id ("mac-arm64") once detected, for the versions list; a computer's narrow window keeps it while the link leads to
   *  /get-started. */
  detected: string | null;
  /** The link leads to /get-started instead of downloading: on a phone or tablet, and in a narrow window unless `direct`. */
  routesToGetStarted: boolean;
  /** Sends the visitor to /get-started when routesToGetStarted, while the link still holds a download URL (the first render). Left
   *  out once the link leads to /get-started itself, so a Ctrl/Cmd click or a middle click opens it in a new tab like any link. */
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void;
  /** The link's data attributes (DESKTOP_DOWNLOAD_ATTR, and DIRECT_DOWNLOAD_ATTR when `direct`), so click tracking handles it as what it is. */
  data: Record<`data-${string}`, string>;
};

/**
 * The Antseed Desktop download for the visitor's system. Renders as macOS on the server, then follows the visitor once mounted.
 * Phones and tablets get /get-started instead, and narrow windows too unless `direct` (shouldRouteToGetStarted).
 */
export function useDesktopDownload(direct = false): DesktopDownload {
  const download = useLatestDesktopDownload();
  const onClick = useMobileGetStarted(direct);
  const routesToGetStarted = useRoutesToGetStarted(direct);
  const data = direct ? {[DESKTOP_DOWNLOAD_ATTR]: '', [DIRECT_DOWNLOAD_ATTR]: ''} : {[DESKTOP_DOWNLOAD_ATTR]: ''};
  if (routesToGetStarted === null) return {href: RELEASES_URL, os: 'mac', detected: null, routesToGetStarted: false, onClick, data};
  const {href, platform, arch} = download;
  const os = platform === 'unknown' ? null : platform;
  const detected = os ? `${os}-${arch}` : null;
  // a link that leads to /get-started goes there whichever way it is opened (a modified or middle click), not to an installer
  if (routesToGetStarted) return {href: START_WITH_SKILL.href, os: null, detected, routesToGetStarted, data};
  return {href, os, detected, routesToGetStarted, onClick, data};
}
