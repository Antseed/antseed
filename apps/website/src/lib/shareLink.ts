/** How a share ended: through the share sheet, copied, or left to copy by hand. */
export type ShareOutcome = 'shared' | 'copied' | 'manual';

/**
 * Shares `url` through the system sheet (`share`, navigator.share where there is one). Where there is no sheet, or it fails, the link
 * is copied (`copy`); where copying fails too, it is left to copy by hand. When the sheet closes without sharing (dismissed, or no
 * share targets: both reject as AbortError) it is also left to copy by hand, so nothing is written to the clipboard unasked.
 */
export async function shareLink(
  url: string,
  title: string,
  share: ((data: {title: string; url: string}) => Promise<void>) | undefined,
  copy: (text: string) => Promise<boolean>,
): Promise<ShareOutcome> {
  if (share) {
    try {
      await share({title, url});
      return 'shared';
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return 'manual';
    }
  }
  try {
    return (await copy(url)) ? 'copied' : 'manual';
  } catch {
    return 'manual';
  }
}

/**
 * Runs one attempt at a time: a call made while the last one is still running (a second tap while the share sheet is open) is
 * ignored and resolves to undefined, so an older attempt can't land after a newer one.
 */
export function oneAtATime(): <T>(attempt: () => Promise<T>) => Promise<T | undefined> {
  let running = false;
  return async (attempt) => {
    if (running) return undefined;
    running = true;
    try {
      return await attempt();
    } finally {
      running = false;
    }
  };
}
