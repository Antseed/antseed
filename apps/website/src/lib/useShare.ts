import {useState} from 'react';
import {useCopy} from './useCopy';

type Share = {
  share: () => Promise<void>;
  /** True for a moment after the link was copied. */
  copied: boolean;
  /** The URL to show for manual copying after a share AbortError or a failed clipboard write; null until then. */
  manual: string | null;
};

/** Shares a page of the site (`path`) through the system sheet. Where there is no sheet, or it fails, the link is copied; where
 *  copying is blocked too, `manual` holds the link to show (LinkField). When the sheet closes without sharing (dismissed, or no
 *  share targets: both reject as AbortError) the link is shown rather than copied, so nothing is written to the clipboard unasked. */
export function useShare(title: string, path: string): Share {
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState<string | null>(null);
  const share = async () => {
    const url = `${window.location.origin}${path}`;
    if (navigator.share) {
      try {
        await navigator.share({title, url});
        return;
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') {
          setManual(url);
          return;
        }
      }
    }
    if (!(await copy(url))) setManual(url);
  };
  return {share, copied, manual};
}
