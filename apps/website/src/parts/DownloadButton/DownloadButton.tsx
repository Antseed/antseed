import type {JSX} from 'react';
import {Button, type ButtonSize} from '../../components/Button';
import {GET_STARTED} from '../../lib/getStarted';
import {DIRECT_DOWNLOAD_ATTR} from '../../lib/useMobileGetStarted';
import {OS_NAMES, useDesktopDownload} from './useDesktopDownload';
import styles from './DownloadButton.module.css';

/**
 * `product`: "Download Antseed Desktop". `os`: "Download for macOS", for the visitor's system. `nav`: "Download Desktop", shortened
 * on narrow screens. On a phone the product and system labels read "Get Antseed Desktop →".
 */
export type DownloadLabel = 'product' | 'os' | 'nav';

/** `direct`: the download for any computer, a narrow window too; only a phone or tablet gets the /get-started flow. The link carries
 *  DIRECT_DOWNLOAD_ATTR so click tracking counts it the same way. */
type Props = {label?: DownloadLabel; size?: ButtonSize; className?: string; direct?: boolean};

/** Antseed Desktop's download for this computer; on a phone, the /get-started flow. A plain link to the installer, so the site's
 *  download tracking (src/theme/Root.tsx) recognises it by its URL. */
export function DownloadButton({label = 'product', size, className, direct}: Props): JSX.Element {
  const download = useDesktopDownload(direct);
  return (
    <Button href={download.href} size={size} className={className} onClick={download.onClick} data={direct ? {[DIRECT_DOWNLOAD_ATTR]: ''} : undefined}>
      {label === 'nav' ? (
        <>
          <span className={styles.long}>Download Desktop</span>
          <span className={styles.short}>Download</span>
        </>
      ) : download.routesToGetStarted ? GET_STARTED.label
        : label === 'os' ? (download.os ? `Download for ${OS_NAMES[download.os]}` : 'Download')
        : 'Download Antseed Desktop'}
    </Button>
  );
}
