import { parseJsonObject, extractUsage, type TokenUsage } from '@antseed/api-adapter';

export type { TokenUsage };
export type ResponseUsage = TokenUsage;

/** Reads one usage object: `extractUsage`, or an older release's reading of it. */
export type UsageReader = (parsed: Record<string, unknown>) => TokenUsage;

/**
 * Parse actual token usage from an LLM provider response body.
 * Handles both JSON and SSE (streaming) responses. Returns zeros
 * if usage data is not found.
 */
export function parseResponseUsage(body: Uint8Array, read: UsageReader = extractUsage): ResponseUsage {
  const parsed = parseJsonObject(body);
  if (parsed) {
    return read(parsed);
  }
  return streamUsage(readStreamEvents(new TextDecoder().decode(body)), read);
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether an event's usage is marked as the upstream's own early estimate (`estimated: true`), read
 * from the usage object `extractUsage` counts: `usage`, else `response.usage`, else `message.usage`.
 */
function isEstimatedUsage(value: Record<string, unknown>): boolean {
  const envelope = isObject(value.usage) ? value : isObject(value.response) ? value.response : isObject(value.message) ? value.message : undefined;
  return isObject(envelope?.usage) && envelope.usage.estimated === true;
}

/**
 * The token usage of a stream's events. The input, its fresh part and its cache hits come together
 * from one report, the one with the most input tokens: an Anthropic `message_start` beats a
 * `message_delta` that repeats less. Output is the largest count any event reports. A report marked
 * `estimated` counts only when the stream reports nothing else.
 */
export function streamUsage(events: Iterable<StreamEvent>, read: UsageReader = extractUsage): ResponseUsage {
  const tally = new UsageTally(read);
  for (const event of events) {
    for (const value of event.values) tally.add(value);
  }
  return tally.usage;
}

const emptyUsage = (): ResponseUsage => ({ inputTokens: 0, outputTokens: 0, freshInputTokens: 0, cachedInputTokens: 0 });

/**
 * Folds an answer's usage reports, one at a time, into the usage `streamUsage` reads from them: how a
 * seller bills a response. A colony worker's sealed answer, the clear copy its seller meters and the
 * buyer's check of the two are all read through this, so each counts the same tokens.
 */
export class UsageTally {
  private readonly final = emptyUsage();
  private readonly estimated = emptyUsage();
  private finalReported = false;
  private reportedAny = false;

  constructor(private readonly read: UsageReader = extractUsage) {}

  /** Count one parsed event (or a buffered body): its usage, if it reports any tokens. */
  add(value: unknown): void {
    if (!isObject(value)) return;
    const usage = this.read(value);
    if (usage.inputTokens <= 0 && usage.outputTokens <= 0) return;
    const estimated = isEstimatedUsage(value);
    const total = estimated ? this.estimated : this.final;
    this.reportedAny = true;
    if (!estimated) this.finalReported = true;
    if (usage.inputTokens > 0 && usage.inputTokens >= total.inputTokens) {
      total.inputTokens = usage.inputTokens;
      total.freshInputTokens = usage.freshInputTokens;
      total.cachedInputTokens = usage.cachedInputTokens;
    }
    total.outputTokens = Math.max(total.outputTokens, usage.outputTokens);
  }

  /** Whether any report counted tokens. */
  get reported(): boolean {
    return this.reportedAny;
  }

  get usage(): ResponseUsage {
    return { ...(this.finalReported ? this.final : this.estimated) };
  }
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

/** What ends a line of an event stream, by the SSE spec. */
export const SSE_LINE_END = /\r\n|\r|\n/;

/** The value of a stream's `data:` line; undefined for any other line. */
export function sseDataOf(line: string): string | undefined {
  const trimmed = line.trim();
  return trimmed.startsWith('data:') ? trimmed.slice(5).trim() : undefined;
}

/** How much deeper in brackets a line ends than it starts. A JSON string never spans lines: one that is cut off ends with its line. */
function depthAdded(line: string): number {
  let depth = 0;
  let inString = false;
  // One pass over the characters: a pattern can look for the end of a cut-off string again from each of its quotes.
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') inString = !inString;
    else if (inString) index += char === '\\' ? 1 : 0;
    else if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth -= 1;
  }
  return depth;
}

/** For each line, the line where the brackets it opens are closed, or -1. */
function closingLines(lines: readonly string[]): number[] {
  const closing = lines.map(() => -1);
  const open: { line: number; depth: number }[] = [];
  let depth = 0;
  for (const [index, line] of lines.entries()) {
    const before = depth;
    depth += depthAdded(line);
    while (open.length > 0 && depth <= open[open.length - 1]!.depth) closing[open.pop()!.line] = index;
    if (depth > before) open.push({ line: index, depth: before });
  }
  return closing;
}

/**
 * The JSON values in the data lines of one event, `[DONE]` left out, each with the indexes of the lines it
 * is written in. The lines are joined with "\n" into one payload, as the SSE spec says. If they do not join
 * into JSON, each value among them is read, from one line or from several: a stream written with no blank
 * lines between its events, or JSON next to other text. Lines that are not JSON either are left out.
 */
export function readEventData(dataLines: readonly string[]): { value: unknown; lines: number[] }[] {
  const joined = dataLines.length > 1 ? parseJson(dataLines.join('\n')) : NOT_JSON;
  if (joined !== NOT_JSON) return [{ value: joined, lines: [...dataLines.keys()] }];
  const found: { value: unknown; lines: number[] }[] = [];
  let closing: number[] | undefined;
  // Brackets that hold no JSON are joined for nothing: only so many characters of them, or a long event could take minutes.
  let triesLeft = 8 * dataLines.reduce((length, line) => length + line.length + 1, 0);
  for (let start = 0; start < dataLines.length; start += 1) {
    const line = dataLines[start]!;
    let end = start;
    let value = parseJson(line);
    if (value === NOT_JSON && /^[{[]/.test(line) && triesLeft > 0) {
      closing ??= closingLines(dataLines);
      if (closing[start]! > start) {
        end = closing[start]!;
        const lines = dataLines.slice(start, end + 1).join('\n');
        value = parseJson(lines);
        if (value === NOT_JSON) triesLeft -= lines.length;
      }
    }
    if (value === NOT_JSON) continue;
    found.push({ value, lines: Array.from({ length: end - start + 1 }, (_, index) => start + index) });
    start = end;
  }
  return found;
}

/**
 * The events of a server-sent event stream, read the same way by the buyer
 * and the seller: `readEventData` reads the data of each. Data that is not
 * JSON, such as `[DONE]`, is left out.
 */
export function* readStreamEvents(text: string): Generator<StreamEvent> {
  let names: string[] = [];
  let dataLines: string[] = [];
  let allDataLines: string[] = [];
  const takeEvent = (closed: boolean): StreamEvent | null => {
    const event = names.length > 0 || dataLines.length > 0
      ? { names, values: readEventData(dataLines).map(({ value }) => value), data: allDataLines.join('\n'), closed }
      : null;
    names = [];
    dataLines = [];
    allDataLines = [];
    return event;
  };
  const lines = text.split(SSE_LINE_END);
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
    const payload = sseDataOf(line);
    if (payload === undefined) continue;
    allDataLines.push(payload);
    if (payload && payload !== '[DONE]') dataLines.push(payload);
  }
  const last = takeEvent(false);
  if (last) yield last;
}
