import { createContext, useContext, useSyncExternalStore } from 'react';
import { ZERO_WIDTH_CHAR_RANGES, findSensitiveChatArtifacts, stripZeroWidthChars } from './chat-safety';

export const HIDDEN_ADDRESS_LABEL = '[address hidden]';

/** The hidden wallet addresses the user clicked to reveal in one chat bubble. */
export type RevealedAddresses = {
  has: (address: string) => boolean;
  reveal: (address: string) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createRevealedAddresses(): RevealedAddresses {
  const revealed = new Set<string>();
  const listeners = new Set<() => void>();
  return {
    has: (address) => revealed.has(address),
    reveal: (address) => {
      revealed.add(address);
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const RevealedAddressesContext = createContext<RevealedAddresses | null>(null);

export function useRevealedAddresses(): RevealedAddresses {
  const revealed = useContext(RevealedAddressesContext);
  if (!revealed) throw new Error('Chat text is shown inside a ChatBubble, which keeps its revealed addresses');
  return revealed;
}

export function useIsAddressRevealed(address: string): boolean {
  const revealed = useRevealedAddresses();
  const isRevealed = () => revealed.has(address);
  return useSyncExternalStore(revealed.subscribe, isRevealed, isRevealed);
}

/** Letters and digits in a row, with the zero-width characters the screen drops. */
const WORD_PATTERN = new RegExp(`[a-zA-Z0-9${ZERO_WIDTH_CHAR_RANGES}]+`, 'g');

/**
 * `text` as a copy button puts it on the clipboard: addresses still hidden on screen stay hidden, and
 * everything else stays as written. `shownTexts` are the pieces of `text` as the screen shows them,
 * because markdown can separate an address from neighbours (`_0x…_`, `0x…https://…`) that `text` runs together.
 */
export function withHiddenAddresses(text: string, revealed: RevealedAddresses, shownTexts: string[] = [text]): string {
  const addresses = new Set([text, ...shownTexts].flatMap(findSensitiveChatArtifacts).map((artifact) => artifact.value));
  if (addresses.size === 0) return text;
  const asShown = (address: string) => (revealed.has(address) ? address : HIDDEN_ADDRESS_LABEL);
  // Longest first, so an address inside a longer one does not split it.
  const longestFirst = [...addresses].sort((a, b) => b.length - a.length);
  const shownWords = new Set(shownTexts.flatMap((shown) => shown.match(WORD_PATTERN) ?? []).map(stripZeroWidthChars));
  return text.replace(WORD_PATTERN, (word) => {
    const clean = stripZeroWidthChars(word);
    if (addresses.has(clean)) return asShown(clean);
    // A longer value the screen shows in full, such as calldata, is not the address it contains.
    if (shownWords.has(clean)) return word;
    const inside = longestFirst.filter((address) => clean.includes(address));
    return inside.length === 0 ? word : clean.replace(new RegExp(inside.join('|'), 'g'), asShown);
  });
}
