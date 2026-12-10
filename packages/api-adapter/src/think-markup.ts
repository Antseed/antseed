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
 * Matches inline prose right after a closing think tag (e.g. `<think> is a tag name.</think> describes markup`,
 * `<think>example</think>.`, `</think> closes a thinking block.`) so literal explanations of the tags stay
 * visible answer text rather than being stripped as leaked reasoning.
 */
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
  // A closed leading block or lone closing tag held while waiting to see whether inline prose follows.
  // When the turn ends with nothing after it, a closed block (`keepAtEnd: true`) stays literal text,
  // while a lone closing tag (`keepAtEnd: false`) is stripped.
  let pendingTag: { raw: string; reasoning: string; trailingWs: string; keepAtEnd: boolean } | null = null;

  const flushPendingAsReasoning = (pieces: ThinkMarkupPiece[]): void => {
    if (!pendingTag) return;
    if (pendingTag.reasoning.length > 0) pieces.push({ kind: 'reasoning', text: pendingTag.reasoning });
    pendingTag = null;
  };

  const afterTag = (rest: string, pieces: ThinkMarkupPiece[]): void => {
    state = 'afterTag';
    const leading = rest.match(LEADING_WHITESPACE)![0];
    const text = rest.slice(leading.length);
    if (pendingTag) {
      const wsLen = pendingTag.trailingWs.length + leading.length;
      if (wsLen > MAX_LEADING_WHITESPACE_CHARS) {
        const out = pendingTag.trailingWs + rest;
        flushPendingAsReasoning(pieces);
        state = 'text';
        if (out.length > 0) pieces.push({ kind: 'text', text: out });
        return;
      }
      if (text.length === 0) {
        pendingTag.trailingWs += rest;
        return;
      }
      if (INLINE_CLOSE_PROSE.test(pendingTag.trailingWs + rest)) {
        const literal = pendingTag.raw + pendingTag.trailingWs + rest;
        pendingTag = null;
        state = 'text';
        pieces.push({ kind: 'text', text: literal });
        return;
      }
      flushPendingAsReasoning(pieces);
    } else if (text.length === 0) {
      return;
    }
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
        pendingTag = { raw, reasoning, trailingWs: '', keepAtEnd: true };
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
          pendingTag = { raw: held.slice(0, leadingWs + tag.length + 3), reasoning: '', trailingWs: '', keepAtEnd: false };
          const rest = start.slice(tag.length + 3);
          held = '';
          leadingWs = 0;
          afterTag(rest, pieces);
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
      if (state === 'afterTag' && pendingTag) {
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
      if (state === 'afterTag' && pendingTag) {
        const tag = pendingTag;
        pendingTag = null;
        if (turnEnded && tag.keepAtEnd) return [{ kind: 'text', text: tag.raw + tag.trailingWs }];
        return tag.reasoning.length > 0 ? [{ kind: 'reasoning', text: tag.reasoning }] : [];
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
