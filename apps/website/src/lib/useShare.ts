import {useState} from 'react';
import {oneAtATime, shareLink} from './shareLink';
import {useCopy} from './useCopy';

type Share = {
  share: () => Promise<void>;
  /** True for a moment after the link was copied. */
  copied: boolean;
  /** The URL to show for manual copying after the last share ended in an AbortError or a failed clipboard write; null otherwise. */
  manual: string | null;
};

/** A page of the site to share: its path and the title the share sheet shows (GET_STARTED, GATEWAY). */
export type ShareDestination = {href: string; shareTitle: string};

/** Shares a page of the site through the system sheet, copies its link, or shows it to copy by hand (shareLink). */
export function useShare({href, shareTitle}: ShareDestination): Share {
  const {copied, copy} = useCopy();
  const [manual, setManual] = useState<string | null>(null);
  // a tap while the sheet is still open is ignored, so a late answer from the first share can't follow the second's
  const [gate] = useState(oneAtATime);
  const share = async () => {
    await gate(async () => {
      const url = `${window.location.origin}${href}`;
      setManual(null);
      const outcome = await shareLink(url, shareTitle, navigator.share ? (data) => navigator.share(data) : undefined, copy);
      if (outcome === 'manual') setManual(url);
    });
  };
  return {share, copied, manual};
}
