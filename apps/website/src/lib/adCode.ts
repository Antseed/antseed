/**
 * The short code that says which ad a visit came from. The setup prompt carries it (`/skill.md?r=<code>`), so opens of the skill can be
 * counted per ad (apps/skill-opens, which holds its own copy of AD_CODE). It is a hash of the ad's name alone: everyone who clicks the same ad has the
 * same code, and nothing about the visitor goes into it. `scripts/ad-codes.mts` prints the codes of a list of ads.
 */

const PAID_MEDIA = new Set(['cpc', 'paid_social', 'paid_video']);
const AD_NAME = /^[A-Za-z0-9-]{2,40}$/;

/** No 0/o, 1/i/l: a code can be read out and typed. */
const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
const LENGTH = 5;
export const AD_CODE = /^[2-9a-hjkmnp-z]{5}$/;

const STORAGE_KEY = 'antseed:ad-code';

/** 32-bit FNV-1a, then MurmurHash3's finalizer, so names that differ in one character land far apart. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** The code of the ad named `utmContent`, or null when that isn't an ad's name. Published codes depend on it: never change what it returns. */
export function adCodeFor(utmContent: string): string | null {
  if (!AD_NAME.test(utmContent)) return null;
  let rest = hash(utmContent.toLowerCase());
  let code = '';
  for (let i = 0; i < LENGTH; i++) {
    code += ALPHABET.charAt(rest % ALPHABET.length);
    rest = Math.floor(rest / ALPHABET.length);
  }
  return code;
}

/** The code of the paid ad a landing URL's query names, or null. */
export function adCodeFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!PAID_MEDIA.has((params.get('utm_medium') ?? '').toLowerCase())) return null;
  return adCodeFor(params.get('utm_content') ?? '');
}

type Store = {getItem(key: string): string | null; setItem(key: string, value: string): void};

/** The code for this tab: the ad this page load landed from, else the one the session remembers. `store` may throw (blocked storage). */
export function sessionAdCode(search: string, store: () => Store): string | null {
  const landed = adCodeFromSearch(search);
  try {
    if (landed) {
      store().setItem(STORAGE_KEY, landed);
      return landed;
    }
    const kept = store().getItem(STORAGE_KEY);
    return kept && AD_CODE.test(kept) ? kept : null;
  } catch {
    return landed;
  }
}
