import {useEffect, useState} from 'react';

/** Calls `onMatch` with whether `query` matches, now and on every change; returns the unsubscribe, for an effect's cleanup. */
export function observeMediaQuery(query: string, onMatch: (matches: boolean) => void): () => void {
  const mq = window.matchMedia(query);
  const update = () => onMatch(mq.matches);
  update();
  mq.addEventListener('change', update);
  return () => mq.removeEventListener('change', update);
}

/** Whether a media query matches, following its changes. False during SSR and the first render. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => observeMediaQuery(query, setMatches), [query]);
  return matches;
}
