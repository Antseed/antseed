import { useEffect, useState } from 'react';

/** Long enough that a working seller has usually started answering. */
export const SLOW_AFTER_MS = 30_000;
export const SLOW_MESSAGE = 'Still waiting on this provider. You can stop and try another model.';

/**
 * What a request's status line says: the slow-provider note once the provider
 * is slow, else the step or word given, or nothing without one. The walking
 * ant, Studio's box ant and its covered line all say it the same way.
 */
export function formatThinkingStatus(slow: boolean, label: string): string;
export function formatThinkingStatus(slow: boolean, label: string | null): string | null;
export function formatThinkingStatus(slow: boolean, label: string | null): string | null {
  if (slow) return SLOW_MESSAGE;
  return label === null ? null : `${label}...`;
}

/** Whether a wait on the provider that began at `waitStartedAt` has lasted long enough to say so. */
export function isProviderSlow(waitStartedAt: number | null, now: number): boolean {
  return waitStartedAt !== null && now - waitStartedAt >= SLOW_AFTER_MS;
}

/**
 * True once the request has waited `SLOW_AFTER_MS` on its provider with no
 * output (`waitStartedAt`, null when it isn't waiting). A new wait, like the
 * next agent turn's, starts over.
 */
export function useProviderSlow(waitStartedAt: number | null): boolean {
  const [slowWait, setSlowWait] = useState(() => (isProviderSlow(waitStartedAt, Date.now()) ? waitStartedAt : null));
  useEffect(() => {
    if (waitStartedAt === null) return undefined;
    const timer = window.setTimeout(() => setSlowWait(waitStartedAt), Math.max(0, waitStartedAt + SLOW_AFTER_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [waitStartedAt]);
  return waitStartedAt !== null && slowWait === waitStartedAt;
}
