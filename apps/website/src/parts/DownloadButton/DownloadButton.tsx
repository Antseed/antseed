import type {JSX} from 'react';
import {Button, type ButtonSize} from '../../components/Button';
import {START_WITH_SKILL} from '../../lib/getStarted';
import {OS_NAMES, useDesktopDownload} from './useDesktopDownload';
import styles from './DownloadButton.module.css';

/**
 * `product`: "Download Antseed Desktop". `get`: "Get Antseed Desktop". `os`: "Download for macOS", for the visitor's system. `nav`:
 * "Download Desktop", shortened on narrow screens. On a phone the product, get and system labels read "Get Antseed Desktop →".
 */
export type DownloadLabel = 'product' | 'get' | 'os' | 'nav';

/**
 * `direct`: the download for any computer, a narrow window too; only a phone or tablet gets the /get-started flow. The link carries
 * useDesktopDownload's data attributes so click tracking counts it the same way. `text`: a label of its own in place of `label`'s, on
 * a phone too (Start earning). `variant`: the Button's.
 */
type Props = {label?: DownloadLabel; text?: string; size?: ButtonSize; variant?: 'primary' | 'ghost'; className?: string; direct?: boolean};

/** Antseed Desktop's download for this computer; on a phone, the /get-started flow. A plain link to the installer, which the site's
 *  download tracking (src/theme/Root.tsx) recognises by its URL and, for the phone routing, by useDesktopDownload's data attributes. */
export function DownloadButton({label = 'product', text, size, variant, className, direct}: Props): JSX.Element {
  const download = useDesktopDownload(direct);
  return (
    <Button href={download.href} size={size} variant={variant} className={className} onClick={download.onClick} data={download.data}>
      {text ?? (label === 'nav' ? (
        <>
          <span className={styles.long}>Download Desktop</span>
          <span className={styles.short}>Download</span>
        </>
      ) : download.routesToGetStarted ? START_WITH_SKILL.label
        : label === 'os' ? (download.os ? `Download for ${OS_NAMES[download.os]}` : 'Download')
        : label === 'get' ? 'Get Antseed Desktop'
        : 'Download Antseed Desktop')}
    </Button>
  );
}
