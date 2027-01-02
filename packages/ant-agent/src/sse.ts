/** Reads and rewrites the events of a stream, for everything in this package that looks into one. */

import { readStreamEvents, tryParseJsonObject } from '@antseed/node';

export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A payload with its type, or the name of its event if it has none. `isClosed` if a blank line ends its event: a client never gets to see one without. */
export interface Part { payload: Json; type: unknown; isClosed: boolean }

/** An event, a whole stream or a JSON answer, read with the reader that buyer and seller bill by. In `text` no line ends in a bare CR: that reader does not know it. */
export interface ReadText { text: string; parts: Part[]; isJson: boolean; isDone: boolean; isError: boolean }

/** After a blank line, which ends an event for the billing reader, also one of only spaces. */
export const EVENT_END = /(?<=\n[^\S\n]*\n)/;

export const withoutBareCr = (text: string): string => text.replace(/\r(?!\n)/g, '\n');

export function read(raw: string): ReadText {
  const text = withoutBareCr(raw);
  const events = [...readStreamEvents(text)];
  const json = events.every(({ data }) => data === '') ? tryParseJsonObject(text) : null;
  const parts: Part[] = json
    ? [{ payload: json, type: json.type, isClosed: true }]
    : events.flatMap(({ names, values, closed }) => values.filter(isObject).map((payload) => ({ payload, type: payload.type ?? names.at(-1), isClosed: closed })));
  return {
    text,
    parts,
    isJson: json !== null,
    // The reader leaves out an event that is nothing else.
    isDone: /^[^\S\r\n]*data:[^\S\r\n]*\[DONE\][^\S\r\n]*$/m.test(text),
    isError: events.some(({ names }) => names.includes('error')),
  };
}

/** `event` with its payloads changed, each on one line in place of its data lines. Everything else stays, blank lines and `[DONE]` included. */
export function rewrite(event: ReadText, change: (payload: Json) => Json): ReadText {
  const parts = event.parts.map((part) => ({ ...part, payload: change(part.payload) }));
  if (parts.every(({ payload }, at) => payload === event.parts[at]?.payload)) return event;
  if (event.isJson) return { ...event, parts, text: JSON.stringify(parts[0]?.payload) };
  const events = event.text.split(EVENT_END);
  if (events.length > 1) return { ...event, parts, text: events.map((one) => rewrite(read(one), change).text).join('') };
  let rest = parts.map(({ payload }) => JSON.stringify(payload));
  const text = event.text.split(/(?<=\n)/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:') || trimmed.slice(5).trim() === '[DONE]') return line;
    const lineEnd = line.replace(/[^\r\n]/g, '');
    const written = rest.map((data) => `data: ${data}${lineEnd}`).join('');
    rest = [];
    return written;
  }).join('');
  return { ...event, parts, text };
}
