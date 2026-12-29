import { parseJsonObject, extractUsage, UsageTally, type TokenUsage, type UsageReader } from '@antseed/api-adapter';
import type { ServiceTokenPricing } from '@antseed/protocol/peer-metadata';
import { hasExtendedTokenPricing } from '@antseed/protocol/token-pricing';

export { UsageTally, type TokenUsage, type UsageReader };
export type ResponseUsage = TokenUsage;

/**
 * Parse actual token usage from an LLM provider response body.
 * Handles both JSON and SSE (streaming) responses. Returns zeros
 * if usage data is not found. A split Messages stream is counted whole only for
 * cache-write or tier `pricing`: older peers, which read each event alone, never
 * trade at those.
 */
export function parseResponseUsage(body: Uint8Array, pricing?: ServiceTokenPricing | null, read: UsageReader = extractUsage): ResponseUsage {
  const parsed = parseJsonObject(body);
  if (parsed) {
    return read(parsed);
  }
  return streamUsage(readStreamEvents(new TextDecoder().decode(body)), hasExtendedTokenPricing(pricing), read);
}

/**
 * The token usage of a stream's events. The input, its fresh part, its cache hits and its cache
 * writes come together from one report, the one with the most input tokens: an Anthropic `message_start` beats a
 * `message_delta` that repeats less. Output is the largest count any event reports. A report marked
 * `estimated` counts only when the stream reports nothing else.
 */
export function streamUsage(events: Iterable<StreamEvent>, mergeSplit = false, read: UsageReader = extractUsage): ResponseUsage {
  const tally = new UsageTally(mergeSplit, false, read);
  for (const event of events) {
    for (const value of event.values) tally.add(value);
  }
  return tally.usage;
}

/** One event of a server-sent event stream: the names its `event:` lines give and the JSON values its data carries. */
export interface StreamEvent {
  names: string[];
  values: unknown[];
  /** Every data line joined with "\n": the one payload a standard client reads, whether or not it is JSON. */
  data: string;
  /** A blank line closed the event. A standard client drops an event the stream ended inside. */
  closed: boolean;
}

const NOT_JSON = Symbol('not JSON');

function parseJson(payload: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    return NOT_JSON;
  }
}

/**
 * The events of a server-sent event stream, read the same way by the buyer
 * and the seller. The data lines of one event are joined with "\n" into one
 * payload, as the SSE spec says. Lines that do not join into JSON are read one
 * by one: a stream written with no blank lines between its events. Data that
 * is not JSON, such as `[DONE]`, is left out.
 */
export function* readStreamEvents(text: string): Generator<StreamEvent> {
  let names: string[] = [];
  let dataLines: string[] = [];
  let allDataLines: string[] = [];
  const takeEvent = (closed: boolean): StreamEvent | null => {
    const joined = dataLines.length > 1 ? parseJson(dataLines.join('\n')) : NOT_JSON;
    const event = names.length > 0 || dataLines.length > 0
      ? { names, values: joined === NOT_JSON ? dataLines.map(parseJson).filter((value) => value !== NOT_JSON) : [joined], data: allDataLines.join('\n'), closed }
      : null;
    names = [];
    dataLines = [];
    allDataLines = [];
    return event;
  };
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    // What follows the last line break is where the stream ended, not a blank line that closes an event.
    if (trimmed === '' && index === lines.length - 1) break;
    if (trimmed === '') {
      const event = takeEvent(true);
      if (event) yield event;
      continue;
    }
    if (trimmed.startsWith('event:')) names.push(trimmed.slice(6).trim());
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice(5).trim();
    allDataLines.push(payload);
    if (payload && payload !== '[DONE]') dataLines.push(payload);
  }
  const last = takeEvent(false);
  if (last) yield last;
}
