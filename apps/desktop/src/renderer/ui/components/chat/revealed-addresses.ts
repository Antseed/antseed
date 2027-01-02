import { createContext, useContext, useSyncExternalStore } from 'react';
import { ZERO_WIDTH_CHAR_RANGES, findSensitiveChatArtifacts, segmentSensitiveChatText, stripZeroWidthChars } from './chat-safety';

export const HIDDEN_ADDRESS_LABEL = '[address hidden]';

/** Reveals are shared within a chat, but the addresses used for copying belong to each reply. */
export type RevealedAddresses = {
  has: (address: string) => boolean;
  reveal: (address: string) => void;
  subscribe: (listener: () => void) => () => void;
  /** Every address in the reply, revealed or not. */
  inReply: () => string[];
};

type AddressReveals = Omit<RevealedAddresses, 'inReply'>;

// Renderer memory only. Remounting a reply or reopening a chat keeps its reveals until the window closes.
const chatReveals = new Map<string, AddressReveals>();

export function revealsForChat(conversationId?: string): AddressReveals {
  if (!conversationId) return createRevealedAddresses();
  let reveals = chatReveals.get(conversationId);
  if (!reveals) {
    reveals = createRevealedAddresses();
    chatReveals.set(conversationId, reveals);
  }
  return reveals;
}

function createRevealedAddresses(): AddressReveals {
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

/** A part of a reply in the order it was written. */
export type CopyPiece = {
  source: string;
  /** Text the screen shows as one piece, or source it does not show, such as a link's URL. */
  shown: boolean;
  /** Addresses hidden in it also inside a longer value. */
  hidden?: string[];
};

type AsShown = (address: string) => string;

/** The addresses the chat finds in `sources`, each once. */
export function addressesIn(sources: string[]): string[] {
  return [...new Set([...new Set(sources)].flatMap(findSensitiveChatArtifacts).map((artifact) => artifact.value))];
}

/** The addresses in the text of a copy and in its pieces, each once. */
export function addressesInCopy(text: string, pieces: CopyPiece[]): string[] {
  return [...new Set([...addressesIn([text, ...pieces.map((piece) => piece.source)]), ...pieces.flatMap((piece) => piece.hidden ?? [])])];
}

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
    return hidden.length === 0 ? word : clean.replace(new RegExp(hidden.join('|'), 'g'), asShown);
  });
}

/** The words in `text` of at least `minLength` characters, as the screen shows them. */
function longWords(text: string, minLength: number): string {
  return (text.match(WORD_PATTERN) ?? []).map(stripZeroWidthChars).filter((word) => word.length >= minLength).join(' ');
}

/**
 * `text` as a copy button puts it on the clipboard: addresses still hidden on screen stay hidden, and
 * everything else stays as written. `pieces` say how the screen splits `text`, because markdown can separate
 * an address from neighbours (`_0x…_`, `0x…https://…`) that `text` runs together. Each piece is matched to its
 * own place in `text`, so the same characters can be hidden in one place and shown in another. When that
 * does not work out, every address not revealed yet is hidden, also inside a longer value the screen shows.
 * `inReply` are addresses found elsewhere in the reply: `text` can have one of them inside a longer value.
 */
export function withHiddenAddresses(text: string, isRevealed: (address: string) => boolean, pieces: CopyPiece[] = [{ source: text, shown: true }], inReply: string[] = []): string {
  const found = new Set([...addressesInCopy(text, pieces), ...inReply]);
  if (found.size === 0) return text;
  // Longest first, so an address inside a longer one does not split it.
  const addresses = [...found].sort((a, b) => b.length - a.length);
  const asShown: AsShown = (address) => (isRevealed(address) ? address : HIDDEN_ADDRESS_LABEL);
  let between = '';
  let output = '';
  let onScreen = '';
  let cursor = 0;
  // Line by line: a quote or a list puts its own marks before each line.
  const lines = pieces.flatMap(({ source, shown, hidden = [] }) => source.split('\n').map((line) => ({ line: line.trim(), shown, hidden })));
  for (const { line, shown, hidden } of lines) {
    if (!line) continue;
    const start = text.indexOf(line, cursor);
    // Not as it was written. It stays between the pieces, which are checked below.
    if (start === -1) continue;
    const copied = hideAnywhere(shown ? hideAsShown(line, asShown) : line, shown ? addresses.filter((address) => hidden.includes(address)) : addresses, asShown);
    if (shown) onScreen += `${copied}\n`;
    between += `${text.slice(cursor, start)}\n`;
    output += text.slice(cursor, start) + copied;
    cursor = start + line.length;
  }
  between = stripZeroWidthChars(between + text.slice(cursor));
  output += text.slice(cursor);
  // Markdown can drop text, such as a second definition of a link. An address in it can be one the screen
  // shows elsewhere, and then a piece may be matched to the wrong one of the two.
  if (addresses.some((address) => !isRevealed(address) && between.includes(address))) return hideAnywhere(text, addresses, asShown);
  // Last check, for a piece matched to the wrong place: no hidden address can be read more often than on screen.
  const shortest = addresses.at(-1)!.length;
  const copiedWords = longWords(output, shortest);
  const screenWords = longWords(onScreen, shortest);
  const exposed = addresses.some((address) => (
    !isRevealed(address) && copiedWords.split(address).length > screenWords.split(address).length
  ));
  return exposed ? hideAnywhere(text, addresses, asShown) : output;
}
