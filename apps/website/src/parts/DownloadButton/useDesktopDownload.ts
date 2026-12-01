import type {MouseEvent} from 'react';
import {RELEASES_URL, useLatestDesktopDownload} from '../../lib/useLatestDesktopDownload';
import {GET_STARTED} from '../../lib/getStarted';
import {useMobileGetStarted, useRoutesToGetStarted} from '../../lib/useMobileGetStarted';

export type Os = 'mac' | 'win' | 'linux';
export const OS_NAMES: Record<Os, string> = {mac: 'macOS', win: 'Windows', linux: 'Linux'};

export type DesktopDownload = {
  /** The installer for this computer; /get-started/ when routesToGetStarted; the releases page until the system is known. */
  href: string;
  /** The computer's system (macOS until it is known, on the server too); null on a phone. */
  os: Os | null;
  /** The build id ("mac-arm64") once detected. */
  detected: string | null;
  /** The link leads to /get-started instead of downloading: on a phone or tablet, and in a narrow window unless `direct`. */
  routesToGetStarted: boolean;
  /** Sends the visitor to /get-started when routesToGetStarted, while the link still holds a download URL (the first render). Left
   *  out once the link leads to /get-started itself, so a Ctrl/Cmd click or a middle click opens it in a new tab like any link. */
  onClick?: (e: MouseEvent<HTMLAnchorElement>) => void;
};

/**
 * The Antseed Desktop download for the visitor's system. Renders as macOS on the server, then follows the visitor once mounted.
 * Phones and tablets get /get-started instead, and narrow windows too unless `direct` (shouldRouteToGetStarted).
 */
export function useDesktopDownload(direct = false): DesktopDownload {
  const download = useLatestDesktopDownload();
  const onClick = useMobileGetStarted(direct);
  const routesToGetStarted = useRoutesToGetStarted(direct);
  if (routesToGetStarted === null) return {href: RELEASES_URL, os: 'mac', detected: null, routesToGetStarted: false, onClick};
  // a link that leads to /get-started goes there whichever way it is opened (a modified or middle click), not to an installer
  if (routesToGetStarted) return {href: GET_STARTED.href, os: null, detected: null, routesToGetStarted};
  const {href, platform, arch} = download;
  const os = platform === 'unknown' ? null : platform;
  return {href, os, detected: os ? `${os}-${arch}` : null, routesToGetStarted, onClick};
}
