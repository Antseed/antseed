/**
 * Rewriting the JSON payloads of one SSE event, as the agent loop frames them.
 */

export type Json = Record<string, unknown>;

/** Returns the payload to forward, the same object when unchanged, or null to drop it. */
export type PayloadRewrite = (data: Json, eventName: string) => Json | null;

/**
 * SSE line endings. Lines are split by hand: in a regular expression `.`, `^`
 * and `$` also stop at U+2028 and U+2029, which JSON allows unescaped inside a
 * string, and a payload cut short there would pass through unread.
 */
const LINE_ENDING = /(\r\n|\r|\n)/;
const DATA_FIELD = 'data:';
const EVENT_FIELD = 'event:';

function fieldValue(line: string, field: string): string {
  const value = line.slice(field.length);
  return value.startsWith(' ') ? value.slice(1) : value;
}

function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
  } catch {
    return null;
  }
}

/** One JSON payload of an event and the `data:` lines it was read from. */
interface PayloadLines {
  payload: Json | null;
  firstLine: number;
  extraLines: number[];
}

/**
 * Apply `rewrite` to every JSON payload of an event. Returns the event byte
 * for byte when nothing changed, null when no `data:` line is left, and the
 * rewritten event otherwise. Data that is not a JSON object (`[DONE]`,
 * comments, keep-alives) is left as it is.
 */
export function rewriteSseEvent(event: string, rewrite: PayloadRewrite): string | null {
  // [line, ending, line, ending, …]: lines sit at the even positions.
  const parts = event.split(LINE_ENDING);
  const dataAt: number[] = [];
  let eventName = '';
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    if (line.startsWith(DATA_FIELD)) dataAt.push(i);
    else if (line.startsWith(EVENT_FIELD)) eventName = fieldValue(line, EVENT_FIELD).trim();
  }
  if (dataAt.length === 0) return event;

  let records: PayloadLines[] = dataAt.map(i => ({
    payload: parseObject(fieldValue(parts[i]!, DATA_FIELD)),
    firstLine: i,
    extraLines: [],
  }));
  if (dataAt.length > 1 && records.some(record => record.payload === null)) {
    // One payload written across several data lines, which SSE joins with a newline.
    const joined = parseObject(dataAt.map(i => fieldValue(parts[i]!, DATA_FIELD)).join('\n'));
    if (joined) records = [{ payload: joined, firstLine: dataAt[0]!, extraLines: dataAt.slice(1) }];
  }

  let changed = false;
  let dataLinesLeft = dataAt.length;
  for (const { payload, firstLine, extraLines } of records) {
    if (payload === null) continue;
    const next = rewrite(payload, eventName);
    if (next === payload) continue;
    changed = true;
    if (next !== null) parts[firstLine] = `${DATA_FIELD} ${JSON.stringify(next)}`;
    for (const i of next === null ? [firstLine, ...extraLines] : extraLines) {
      // Remove the line together with its ending.
      parts[i] = '';
      if (i + 1 < parts.length) parts[i + 1] = '';
      dataLinesLeft--;
    }
  }

  if (!changed) return event;
  return dataLinesLeft === 0 ? null : parts.join('');
}

/** A whole SSE event for `data`, named `data.type` the way Anthropic and the Responses API name theirs. */
export function sseEvent(data: Json): string {
  const name = typeof data.type === 'string' ? `event: ${data.type}\n` : '';
  return `${name}data: ${JSON.stringify(data)}\n\n`;
}

/** Return `data` with its numeric `key` moved to `index`, or `data` itself when it is already there. */
export function withIndex(data: Json, key: 'index' | 'output_index', index: number): Json {
  return data[key] === index ? data : { ...data, [key]: index };
}

/**
 * Keeps Anthropic content block indices unique across the upstream calls of
 * one buyer-facing message. Every upstream call numbers its blocks from 0, and
 * the loop joins the calls into one message, so a client that assembles blocks
 * by index would overwrite the first call's text with the second's.
 *
 * Call `apply` on every event forwarded to the buyer and `nextCall` when
 * another upstream call follows.
 */
export function createBlockIndexShift(): { apply: (event: string) => string; nextCall: () => void } {
  let offset = 0;
  let next = 0;
  return {
    apply: (event) => {
      if (!event.includes('content_block_')) return event;
      return rewriteSseEvent(event, (data, eventName) => {
        const type = typeof data.type === 'string' ? data.type : eventName;
        if (typeof data.index !== 'number' || !type.startsWith('content_block_')) return data;
        const index = offset + data.index;
        if (type === 'content_block_start') next = Math.max(next, index + 1);
        return withIndex(data, 'index', index);
      }) ?? event;
    },
    nextCall: () => { offset = next; },
  };
}
