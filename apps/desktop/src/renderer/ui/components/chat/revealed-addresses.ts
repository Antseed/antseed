import { createContext, useContext, useSyncExternalStore } from 'react';
import { ZERO_WIDTH_CHAR_RANGES, findSensitiveChatArtifacts, segmentSensitiveChatText, stripZeroWidthChars } from './chat-safety';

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
const ZERO_WIDTH_CHAR = new RegExp(`[${ZERO_WIDTH_CHAR_RANGES}]`);
/** The length of the shortest address the chat hides. */
const MIN_ADDRESS_LENGTH = 26;

/** A part of a reply in the order it was written: text the screen shows as one piece, or source it does not show, such as a link's URL. */
export type CopyPiece = { source: string; shown: boolean };

type AsShown = (address: string) => string;

/** Hides addresses in text exactly where the screen hides them when it shows `text` as one piece. */
function hideAsShown(text: string, asShown: AsShown): string {
  let output = '';
  let cursor = 0;
  for (const segment of segmentSensitiveChatText(text)) {
    const start = cursor;
    let left = segment.type === 'text' ? segment.text.length : segment.artifact.value.length;
    // The segments come without the zero-width characters.
    for (; left > 0; cursor += 1) if (!ZERO_WIDTH_CHAR.test(text[cursor]!)) left -= 1;
    output += segment.type === 'text' ? text.slice(start, cursor) : asShown(segment.artifact.value);
  }
  return output + text.slice(cursor);
}

/** Hides `addresses` wherever they are in `text`, also inside a longer value, unless they are part of a revealed one. */
function hideAnywhere(text: string, addresses: string[], asShown: AsShown): string {
  return text.replace(WORD_PATTERN, (word) => {
    const clean = stripZeroWidthChars(word);
    if (addresses.includes(clean)) return asShown(clean);
    const inside = addresses.filter((address) => clean.includes(address));
    if (inside.length === 0) return word;
    const revealed = inside.filter((address) => asShown(address) === address);
    const hidden = inside.filter((address) => !revealed.some((shown) => shown.includes(address)));
    return hidden.length === 0 ? clean : clean.replace(new RegExp(hidden.join('|'), 'g'), asShown);
  });
}

/** The words in `text` long enough to hold an address, as the screen shows them. */
function longWords(text: string): string {
  return (text.match(WORD_PATTERN) ?? []).map(stripZeroWidthChars).filter((word) => word.length >= MIN_ADDRESS_LENGTH).join(' ');
}

/**
 * `text` as a copy button puts it on the clipboard: addresses still hidden on screen stay hidden, and
 * everything else stays as written. `pieces` say how the screen splits `text`, because markdown can separate
 * an address from neighbours (`_0x…_`, `0x…https://…`) that `text` runs together. Each piece is matched to its
 * own place in `text`, so the same characters can be hidden in one place and shown in another. When that
 * does not work out, every address in `text` is hidden, also inside a longer value.
 */
export function withHiddenAddresses(text: string, revealed: RevealedAddresses, pieces: CopyPiece[] = [{ source: text, shown: true }]): string {
  const found = new Set([text, ...pieces.map((piece) => piece.source)].flatMap(findSensitiveChatArtifacts).map((artifact) => artifact.value));
  if (found.size === 0) return text;
  // Longest first, so an address inside a longer one does not split it.
  const addresses = [...found].sort((a, b) => b.length - a.length);
  const asShown: AsShown = (address) => (revealed.has(address) ? address : HIDDEN_ADDRESS_LABEL);
  let output = '';
  let onScreen = '';
  let cursor = 0;
  // Line by line: a quote or a list puts its own marks before each line.
  const lines = pieces.flatMap(({ source, shown }) => source.split('\n').map((line) => ({ line: line.trim(), shown })));
  for (const { line, shown } of lines) {
    if (!line) continue;
    const copied = shown ? hideAsShown(line, asShown) : hideAnywhere(line, addresses, asShown);
    if (shown) onScreen += `${copied}\n`;
    const start = text.indexOf(line, cursor);
    // Not as it was written: `\|` in a table is shown as `|`.
    if (start === -1) return hideAnywhere(text, addresses, asShown);
    output += hideAnywhere(text.slice(cursor, start), addresses, asShown) + copied;
    cursor = start + line.length;
  }
  output += hideAnywhere(text.slice(cursor), addresses, asShown);
  // Last check, for a piece matched to the wrong place: no hidden address can be read more often than on screen.
  const copiedWords = longWords(output);
  const screenWords = longWords(onScreen);
  const exposed = addresses.some((address) => (
    !revealed.has(address) && copiedWords.split(address).length > screenWords.split(address).length
  ));
  return exposed ? hideAnywhere(text, addresses, asShown) : output;
}
