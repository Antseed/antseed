import {useEffect, useState, type MouseEvent} from 'react';
import {RELEASES_URL, useLatestDesktopDownload} from '../../lib/useLatestDesktopDownload';
import {shouldRouteToGetStarted, useMobileGetStarted} from '../../lib/useMobileGetStarted';

export type Os = 'mac' | 'win' | 'linux';
export const OS_NAMES: Record<Os, string> = {mac: 'macOS', win: 'Windows', linux: 'Linux'};

export type DesktopDownload = {
  /** The installer for this computer; the releases page on a phone and until the system is known. */
  href: string;
  /** The computer's system (macOS until it is known, on the server too); null on a phone. */
  os: Os | null;
  /** The build id ("mac-arm64") once detected. */
  detected: string | null;
  /** The link leads to /get-started instead of downloading: on a phone or tablet, and in a narrow window unless `direct`. */
  routesToGetStarted: boolean;
  /** Sends the visitor to /get-started when routesToGetStarted, instead of downloading an installer. */
  onClick: (e: MouseEvent<HTMLAnchorElement>) => void;
};

/**
 * The Antseed Desktop download for the visitor's system. Renders as macOS on the server, then follows the visitor once mounted.
 * Phones and tablets get /get-started instead, and narrow windows too unless `direct` (shouldRouteToGetStarted).
 */
export function useDesktopDownload(direct = false): DesktopDownload {
  const download = useLatestDesktopDownload();
  const onClick = useMobileGetStarted(direct);
  const [routesToGetStarted, setRoutesToGetStarted] = useState<boolean | null>(null);
  useEffect(() => setRoutesToGetStarted(shouldRouteToGetStarted(direct)), [direct]);
  if (routesToGetStarted === null) return {href: RELEASES_URL, os: 'mac', detected: null, routesToGetStarted: false, onClick};
  if (download.platform === 'unknown') return {href: RELEASES_URL, os: null, detected: null, routesToGetStarted, onClick};
  return {href: download.href, os: download.platform, detected: `${download.platform}-${download.arch}`, routesToGetStarted, onClick};
}
