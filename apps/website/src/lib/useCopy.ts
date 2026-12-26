import {useCallback, useEffect, useRef, useState} from 'react';

import {trackSkillCopy} from './analytics';
import {writeClipboard} from './clipboard';

const COPIED_MS = 1500;

/** `copy(text)` writes it to the clipboard and resolves to whether it could; `copied` stays true for a moment after a copy succeeds.
 *  A copy of the setup skill is counted (trackSkillCopy). */
export function useCopy(): {copied: boolean; copy: (text: string) => Promise<boolean>} {
  const [copied, setCopied] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback((text: string) => {
    return writeClipboard(text).then((ok) => {
      if (ok) {
        trackSkillCopy(text);
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
      }
      return ok;
    });
  }, []);
  return {copied, copy};
}
