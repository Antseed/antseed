/** What the site offers to paste into an agent: a prompt with the setup skill's link, or the command that installs that skill. */
const SKILL = /antseed\.com\/skill\.md|skill install Antseed\/antseed join-buyer/i;

/** True when the copied text hands an agent the setup skill, wherever on the site it was copied. */
export const isSkillCopy = (text: string): boolean => SKILL.test(text);

/** "Skill prompt copied" in the X Ads account's Events Manager. Fired only from here: an X tag for `copy_prompt` in GTM would count each copy twice. */
const X_EVENT = 'tw-rec5e-roh5w';
const RETRY_MS = 250;
const MAX_TRIES = 40;

type Twq = (command: 'event', id: string, params: Record<string, never>) => void;

/** A function that reports the copy to X once per page load, so a second press on Copy is not a second conversion. The X pixel is a tag
 *  inside GTM, which can still be loading when a visitor's first tap is Copy: it waits up to 10s for it, and sends nothing if it never comes. */
export function xSkillCopyReporter(pixel: () => Twq | undefined, wait: (retry: () => void, ms: number) => void): () => void {
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
    let tries = 0;
    const send = () => {
      const twq = pixel();
      if (twq) twq('event', X_EVENT, {});
      else if (++tries < MAX_TRIES) wait(send, RETRY_MS);
    };
    send();
  };
}
