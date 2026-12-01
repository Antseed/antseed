import {useState} from 'react';
import {useCopy} from './useCopy';

type Share = {
  share: () => Promise<void>;
  /** True for a moment after the link was copied. */
  copied: boolean;
  /** The link to show for copying by hand, once neither sharing nor the clipboard worked; null until then. */
  manual: string | null;
};

/** Shares a page of the site (`path`) through the system sheet. Where there is no sheet, or it fails for any reason but the visitor
 *  closing it, the link is copied; where copying is blocked too, `manual` holds the link to show (LinkField). */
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
        // the visitor closed the share sheet
        if (e instanceof DOMException && e.name === 'AbortError') return;
      }
    }
    if (!(await copy(url))) setManual(url);
  };
  return {share, copied, manual};
}
