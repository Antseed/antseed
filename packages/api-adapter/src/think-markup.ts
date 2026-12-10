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
   * open block is settled and flushed as reasoning (the model thought, then acted), and text after the call
   * passes through normally.
   */
  release(): ThinkMarkupPiece[];
  /**
   * What is still held when the answer ends. A block that never closed is reasoning when the turn went on
   * (`turnEnded` false: the answer was cut off, or called a tool); in an answer that finished there, it was the
   * answer's own text (`<think> is the tag…`) and comes back whole, opening tag included.
   */
  end(turnEnded: boolean): ThinkMarkupPiece[];
}

const LEADING_WHITESPACE = /^\s*/;
/**
 * Matches inline prose right after an opening or closing think tag (e.g. `<think> is a tag name.</think>
 * describes markup`, `<think> and </think> wrap…`, `<think>example</think>.`) so literal explanations of the
 * tags stay visible answer text rather than being stripped as leaked reasoning. Quotes and backticks are
 * excluded so leaked thoughts opening with a quote or answers opening with a quote/code fence still strip.
 */
const INLINE_OPEN_PROSE = /^[ \t]+[a-z]/;
const INLINE_CLOSE_PROSE = /^(?:[ \t]+[a-z]|[.,;:!?])/;

/**
 * How much leading whitespace is held while waiting for a possible leaked think tag. Past this bound the
 * stream is plain text, so whitespace flushes instead of buffering unboundedly.
 */
export const MAX_LEADING_WHITESPACE_CHARS = 1_024;

/**
 * How much of an open block is held before it is settled as reasoning. A leaked block this long is the model
 * thinking, not an answer that names the tag; holding it any longer would only delay the client.
 */
export const MAX_HELD_BLOCK_CHARS = 32_768;

/** Strips a leading think block or a lone closing think tag from an answer's text, streamed delta by delta. */
export function createLeadingThinkMarkupFilter(): LeadingThinkMarkupFilter {
  // start: still deciding whether the text opens with a tag. block: inside a leading <tag>…</tag>, held whole
  // until it closes or exceeds the hold bound. thinking: a block settled as reasoning past the hold bound, still open.
  // afterTag: a tag was dropped; whitespace after it is dropped too. text: the rest passes as it comes.
  let state: 'start' | 'block' | 'thinking' | 'afterTag' | 'text' = 'start';
  let held = '';
  let closeTag = '';
  // The whitespace and opening tag of a held block, given back if the block turns out to be text.
  let blockOpening = '';
  // How much of `held` has been searched for the closing tag: each delta is read once, not the block again.
  let searched = 0;
  // How many leading whitespace characters in `held` have already been scanned while in `start`.
  let leadingWs = 0;
  // A closed leading block held while waiting to see whether answer text or a tool call follows.
  // If the turn ends with nothing after it, the block was the answer's literal text and comes back whole.
  let pendingBlock: { raw: string; reasoning: string; trailingWs: string } | null = null;

  const flushPendingAsReasoning = (pieces: ThinkMarkupPiece[]): void => {
    if (!pendingBlock) return;
    if (pendingBlock.reasoning.length > 0) pieces.push({ kind: 'reasoning', text: pendingBlock.reasoning });
    pendingBlock = null;
  };

  const afterTag = (rest: string, pieces: ThinkMarkupPiece[]): void => {
    state = 'afterTag';
    const text = rest.replace(LEADING_WHITESPACE, '');
    if (text.length === 0) {
      if (pendingBlock) {
        pendingBlock.trailingWs += rest;
        if (pendingBlock.trailingWs.length > MAX_LEADING_WHITESPACE_CHARS) {
          const ws = pendingBlock.trailingWs;
          flushPendingAsReasoning(pieces);
          state = 'text';
          pieces.push({ kind: 'text', text: ws });
        }
      }
      return;
    }
    if (pendingBlock && (INLINE_OPEN_PROSE.test(pendingBlock.reasoning) || INLINE_CLOSE_PROSE.test(pendingBlock.trailingWs + rest))) {
      const literal = pendingBlock.raw + pendingBlock.trailingWs + rest;
      pendingBlock = null;
      state = 'text';
      pieces.push({ kind: 'text', text: literal });
      return;
    }
    flushPendingAsReasoning(pieces);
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
      const raw = state === 'block' && end <= MAX_HELD_BLOCK_CHARS ? blockOpening + held.slice(0, end + closeTag.length) : '';
      held = '';
      searched = 0;
      blockOpening = '';
      if (raw.length > 0) {
        pendingBlock = { raw, reasoning, trailingWs: '' };
      } else if (reasoning.length > 0) {
        pieces.push({ kind: 'reasoning', text: reasoning });
      }
      afterTag(rest, pieces);
      return;
    }
    const keep = partialSuffixLength(held, closeTag);
    if (state === 'block' && held.length - keep <= MAX_HELD_BLOCK_CHARS) return;
    if (state === 'block') {
      state = 'thinking';
      blockOpening = '';
    }
    // Settled as reasoning: it streams, holding back only what could be the start of the closing tag.
    if (held.length > keep) pieces.push({ kind: 'reasoning', text: held.slice(0, held.length - keep) });
    held = held.slice(held.length - keep);
    searched = held.length;
  };

  const atStart = (pieces: ThinkMarkupPiece[]): void => {
    if (leadingWs <= MAX_LEADING_WHITESPACE_CHARS) {
      const start = held.slice(leadingWs);
      for (const tag of THINK_TAGS) {
        if (start.startsWith(`</${tag}>`)) {
          held = '';
          leadingWs = 0;
          afterTag(start.slice(tag.length + 3), pieces);
          return;
        }
        if (start.startsWith(`<${tag}>`)) {
          state = 'block';
          closeTag = `</${tag}>`;
          blockOpening = held.slice(0, leadingWs + tag.length + 2);
          held = start.slice(tag.length + 2);
          searched = 0;
          leadingWs = 0;
          inBlock(pieces);
          return;
        }
      }
      if (start.length === 0 || THINK_TAGS.some((tag) => `<${tag}>`.startsWith(start) || `</${tag}>`.startsWith(start))) return;
    }
    state = 'text';
    pieces.push({ kind: 'text', text: held });
    held = '';
    leadingWs = 0;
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
      if (state === 'start' && leadingWs === held.length) {
        leadingWs += delta.match(LEADING_WHITESPACE)![0].length;
      }
      held += delta;
      if (state === 'block' || state === 'thinking') inBlock(pieces);
      else atStart(pieces);
      return pieces;
    },
    release() {
      if (state === 'block' || state === 'thinking') {
        state = 'text';
        blockOpening = '';
        const text = held;
        held = '';
        searched = 0;
        return text.length > 0 ? [{ kind: 'reasoning', text }] : [];
      }
      if (state === 'afterTag' && pendingBlock) {
        const pieces: ThinkMarkupPiece[] = [];
        flushPendingAsReasoning(pieces);
        return pieces;
      }
      if (state !== 'start' || held.length === 0) return [];
      // Only pure whitespace leaves the start undecided (a lone closing tag after the call is still markup);
      // non-whitespace text has already opened the answer's text.
      if (leadingWs < held.length) state = 'text';
      const text = held;
      held = '';
      leadingWs = 0;
      return [{ kind: 'text', text }];
    },
    end(turnEnded) {
      if (state === 'afterTag' && pendingBlock) {
        const block = pendingBlock;
        pendingBlock = null;
        if (turnEnded) return [{ kind: 'text', text: block.raw + block.trailingWs }];
        return block.reasoning.length > 0 ? [{ kind: 'reasoning', text: block.reasoning }] : [];
      }
      const open = state === 'block' || state === 'thinking';
      const asText = state === 'block' && turnEnded;
      const rest = asText ? blockOpening + held : held;
      held = '';
      leadingWs = 0;
      blockOpening = '';
      if (rest.length === 0) return [];
      return [{ kind: open && !asText ? 'reasoning' : 'text', text: rest }];
    },
  };
}
