/**
 * Think markup a seller leaks at the start of an answer's text: some chat servers split the model's reasoning
 * out of `content` but leave its closing tag behind (`</mm:think>`, alone or before the text), or leave a whole
 * `<think>…</think>` block in. Only the very start of the text is read, after optional whitespace, so a tag in
 * the middle of an answer, in code, or in an explanation of the tags is never touched.
 */

import { partialSuffixLength } from './utils.js';

const THINK_TAGS = ['think', 'mm:think'] as const;

export interface ThinkMarkupPiece {
  kind: 'text' | 'reasoning';
  text: string;
}

export interface LeadingThinkMarkupFilter {
  /** The text and reasoning that `delta` decides; text that could still be the start of a tag is held back. */
  push(delta: string): ThinkMarkupPiece[];
  /**
   * What is held, now that a tool call starts, so it keeps its place before the call. Text so far is text; an
   * open block is reasoning (the model thought, then acted), and so is what follows until it closes.
   */
  release(): ThinkMarkupPiece[];
  /**
   * What is still held when the answer ends. A block that never closed is reasoning when the turn went on
   * (`turnEnded` false: the answer was cut off, or called a tool); in an answer that finished there, it was the
   * answer's own text (`<think> is the tag…`) and comes back whole, opening tag included. That holds for a block
   * the hold bound already streamed as reasoning too: all of it comes back as text, so the answer reaches every
   * client, and a client that takes reasoning sees it twice.
   */
  end(turnEnded: boolean): ThinkMarkupPiece[];
}

const LEADING_WHITESPACE = /^\s*/;
const WHITESPACE = /\s/;

/**
 * How much of an open block is held before it is settled as reasoning. A leaked block this long is the model
 * thinking, not an answer that names the tag; holding it any longer would only delay the client.
 */
export const MAX_HELD_BLOCK_CHARS = 32_768;

export interface LeadingThinkMarkupFilterOptions {
  /**
   * How much of an open block is held before it streams as reasoning (default `MAX_HELD_BLOCK_CHARS`). A whole
   * answer read at once passes `Infinity`: nothing waits on it, so it decides at the end whatever the length.
   */
  maxHeldBlockChars?: number;
}

/** Strips a leading think block or a lone closing think tag from an answer's text, streamed delta by delta. */
export function createLeadingThinkMarkupFilter(options: LeadingThinkMarkupFilterOptions = {}): LeadingThinkMarkupFilter {
  const maxHeldBlockChars = options.maxHeldBlockChars ?? MAX_HELD_BLOCK_CHARS;
  // start: still deciding whether the text opens with a tag. block: inside a leading <tag>…</tag>, held whole
  // until it closes or a tool call settles it. thinking: a block a tool call settled as reasoning, still open.
  // afterTag: a tag was dropped; whitespace after it is dropped too. text: the rest passes as it comes.
  let state: 'start' | 'block' | 'thinking' | 'afterTag' | 'text' = 'start';
  let held = '';
  let closeTag = '';
  // The whitespace and opening tag of a held block, given back if the block turns out to be text.
  let blockOpening = '';
  // How much of `held` has been searched for the closing tag: each delta is read once, not the block again.
  let searched = 0;
  // At the start, how much of `held` is known whitespace: each delta is read once, not the start again.
  let leadingWhitespace = 0;
  // A block the hold bound settled as reasoning, opening tag first: everything sent of it, given back as text if
  // the answer finishes with it still open. A tool call settles a block as thinking for good, and drops this.
  let settledByBound: string[] | null = null;

  const afterTag = (rest: string, pieces: ThinkMarkupPiece[]): void => {
    state = 'afterTag';
    const text = rest.replace(LEADING_WHITESPACE, '');
    if (text.length === 0) return;
    state = 'text';
    pieces.push({ kind: 'text', text });
  };

  const inBlock = (pieces: ThinkMarkupPiece[]): void => {
    // A closing tag can straddle the last delta: search from just before where the last search ended.
    const end = held.indexOf(closeTag, Math.max(0, searched - (closeTag.length - 1)));
    searched = held.length;
    if (end >= 0) {
      const reasoning = held.slice(0, end);
      const rest = held.slice(end + closeTag.length);
      held = '';
      searched = 0;
      blockOpening = '';
      settledByBound = null;
      if (reasoning.length > 0) pieces.push({ kind: 'reasoning', text: reasoning });
      afterTag(rest, pieces);
      return;
    }
    if (state === 'block' && held.length <= maxHeldBlockChars) return;
    if (state === 'block') {
      state = 'thinking';
      settledByBound = [blockOpening];
      blockOpening = '';
    }
    // Settled as reasoning: it streams, holding back only what could be the start of the closing tag.
    const keep = partialSuffixLength(held, closeTag);
    if (held.length > keep) {
      const reasoning = held.slice(0, held.length - keep);
      settledByBound?.push(reasoning);
      pieces.push({ kind: 'reasoning', text: reasoning });
    }
    held = held.slice(held.length - keep);
    searched = held.length;
  };

  const atStart = (pieces: ThinkMarkupPiece[]): void => {
    while (leadingWhitespace < held.length && WHITESPACE.test(held[leadingWhitespace]!)) leadingWhitespace++;
    const start = held.slice(leadingWhitespace);
    // Whitespace past the bound is the answer's own: the start is decided, and it goes out as text.
    if (start.length === 0 && held.length > maxHeldBlockChars) {
      state = 'text';
      pieces.push({ kind: 'text', text: held });
      held = '';
      leadingWhitespace = 0;
      return;
    }
    for (const tag of THINK_TAGS) {
      if (start.startsWith(`</${tag}>`)) {
        held = '';
        searched = 0;
        leadingWhitespace = 0;
        afterTag(start.slice(tag.length + 3), pieces);
        return;
      }
      if (start.startsWith(`<${tag}>`)) {
        state = 'block';
        closeTag = `</${tag}>`;
        blockOpening = held.slice(0, held.length - start.length + tag.length + 2);
        held = start.slice(tag.length + 2);
        searched = 0;
        leadingWhitespace = 0;
        inBlock(pieces);
        return;
      }
    }
    if (start.length === 0 || THINK_TAGS.some((tag) => `<${tag}>`.startsWith(start) || `</${tag}>`.startsWith(start))) return;
    state = 'text';
    pieces.push({ kind: 'text', text: held });
    held = '';
    searched = 0;
    leadingWhitespace = 0;
  };

  return {
    push(delta) {
      const pieces: ThinkMarkupPiece[] = [];
      if (delta.length === 0) return pieces;
      if (state === 'text') return [{ kind: 'text', text: delta }];
      if (state === 'afterTag') {
        afterTag(delta, pieces);
        return pieces;
      }
      held += delta;
      if (state === 'block' || state === 'thinking') inBlock(pieces);
      else atStart(pieces);
      return pieces;
    },
    release() {
      settledByBound = null;
      if (state === 'block') {
        state = 'thinking';
        blockOpening = '';
        const pieces: ThinkMarkupPiece[] = [];
        inBlock(pieces);
        return pieces;
      }
      if (state !== 'start' || held.length === 0) return [];
      // The start stays undecided: a lone closing tag right after the call is still the seller's markup.
      const text = held;
      held = '';
      searched = 0;
      leadingWhitespace = 0;
      return [{ kind: 'text', text }];
    },
    end(turnEnded) {
      const open = state === 'block' || state === 'thinking';
      const asText = (state === 'block' || settledByBound !== null) && turnEnded;
      const rest = !asText ? held : state === 'block' ? blockOpening + held : settledByBound!.join('') + held;
      held = '';
      searched = 0;
      leadingWhitespace = 0;
      blockOpening = '';
      settledByBound = null;
      if (rest.length === 0) return [];
      return [{ kind: open && !asText ? 'reasoning' : 'text', text: rest }];
    },
  };
}

/**
 * The tokens of the text a LeadingThinkMarkupFilter lets out, for log probabilities a seller gives per token
 * (`logprobs.content`, "The log probabilities of the tokens in the delta"). The filter takes only markup and
 * reasoning off the start of the text, so each text piece it lets out is the end of the text pushed so far (a
 * block it gives back whole as text included): its tokens are the ones that end within it. Tokens of the markup
 * and the reasoning before it go with no text.
 */
export interface ThinkMarkupTokens<T> {
  /** Records a delta's tokens, before the delta is pushed to the filter. */
  push(delta: string, tokens: T[] | undefined): void;
  /** The tokens of a text piece of `length` characters the filter let out now. */
  take(length: number): T[];
}

export function createThinkMarkupTokens<T extends { token: string }>(): ThinkMarkupTokens<T> {
  let pushed = 0;
  let pending: Array<{ start: number; end: number; token: T }> = [];
  return {
    push(delta, tokens) {
      const start = pushed;
      pushed += delta.length;
      if (!tokens || tokens.length === 0) return;
      // Each token covers its own text when the tokens spell the delta; otherwise (bytes of a split character)
      // every token covers the whole delta.
      const spelled = tokens.map((entry) => entry.token).join('') === delta;
      let at = start;
      for (const token of tokens) {
        const end = spelled ? at + token.token.length : pushed;
        pending.push({ start: spelled ? at : start, end, token });
        at = end;
      }
    },
    take(length) {
      const from = pushed - length;
      const taken = pending.filter((entry) => entry.end > from || entry.start >= from).map((entry) => entry.token);
      pending = [];
      return taken;
    },
  };
}
