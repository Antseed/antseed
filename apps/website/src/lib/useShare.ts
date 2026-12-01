import {useState} from 'react';
import {shareLink} from './shareLink';
import {useCopy} from './useCopy';

type Share = {
  share: () => Promise<void>;
  /** True for a moment after the link was copied. */
  copied: boolean;
  /** The URL to show for manual copying after a share AbortError or a failed clipboard write; null until then. */
  manual: string | null;
};

/** Shares a page of the site (`path`) through the system sheet, copies its link, or shows it to copy by hand (shareLink). */
export function useShare(title: string, path: string): Share {
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState<string | null>(null);
  const share = async () => {
    const url = `${window.location.origin}${path}`;
    const outcome = await shareLink(url, title, navigator.share ? (data) => navigator.share(data) : undefined, copy);
    if (outcome === 'manual') setManual(url);
  };
  return {share, copied, manual};
}
