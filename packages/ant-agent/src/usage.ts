import type { SerializedHttpResponse } from '@antseed/node';

type Usage = Record<string, unknown>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const count = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/**
 * All input tokens of a usage report. OpenAI counts cache hits inside its input
 * figure, Anthropic beside it (`extractUsage` in @antseed/api-adapter).
 */
function inputTokens(usage: Usage): number {
  const input = count(usage.prompt_tokens ?? usage.input_tokens);
  const includesCached = usage.prompt_tokens != null || (isObject(usage.input_tokens_details) && usage.input_tokens_details.cached_tokens !== undefined);
  return includesCached ? input : input + count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens ?? usage.prompt_cache_hit_tokens);
}

/** Whether a report counts any tokens. The meter ignores one that doesn't. */
const reportsTokens = (usage: Usage): boolean => inputTokens(usage) + count(usage.completion_tokens ?? usage.output_tokens) > 0;

/**
 * Usage of one call from two of its reports, by the rule the seller bills a
 * stream with (`UsageTally` in @antseed/buyer-core): the input fields come
 * together from the report with the most input, every other count is the
 * largest reported, and an early `estimated` report gives way to a final one.
 */
function mergeReports(a: Usage | undefined, b: Usage): Usage {
  if (!a || !reportsTokens(a)) return b;
  if (!reportsTokens(b)) return a;
  if ((a.estimated === true) !== (b.estimated === true)) return a.estimated === true ? b : a;
  const merged = { ...(inputTokens(b) >= inputTokens(a) ? b : a) };
  for (const [key, value] of [...Object.entries(a), ...Object.entries(b)]) {
    if (/input|prompt|cache/.test(key) || value == null) continue;
    const other = merged[key];
    merged[key] = typeof value === 'number' && typeof other === 'number' ? Math.max(value, other) : value;
  }
  return merged;
}

/** Usage of two calls: numbers are added at every depth, anything else keeps the later value. */
function addCalls(a: Usage, b: Usage): Usage {
  const sum = { ...a };
  for (const [key, value] of Object.entries(b)) {
    const earlier = sum[key];
    if (typeof value === 'number' && typeof earlier === 'number') sum[key] = earlier + value;
    else if (isObject(value) && isObject(earlier)) sum[key] = addCalls(earlier, value);
    else if (value != null) sum[key] = value;
  }
  return sum;
}

/**
 * Replaces each usage report in a JSON body or in the `data:` lines of SSE
 * text: the payload's own `usage`, its `response`'s (Responses API) or its
 * `message`'s (Anthropic `message_start`). Everything else keeps its bytes.
 */
function mapReports(text: string, replace: (usage: Usage) => Usage): string {
  if (!text.includes('"usage"')) return text;
  const mapJson = (json: string): string | undefined => {
    let payload: unknown;
    try {
      payload = JSON.parse(json);
    } catch {
      return undefined;
    }
    if (!isObject(payload)) return undefined;
    const holder = [payload, payload.response, payload.message].find((value) => isObject(value) && isObject(value.usage)) as { usage: Usage } | undefined;
    if (!holder) return undefined;
    holder.usage = replace(holder.usage);
    return JSON.stringify(payload);
  };
  if (text.trimStart().startsWith('{')) return mapJson(text) ?? text;
  return text.replace(/^data:([^\r\n]*)/gm, (line, json: string) => {
    const mapped = mapJson(json);
    return mapped === undefined ? line : `data: ${mapped}`;
  });
}

/**
 * Token usage of a whole agent loop. One buyer request takes one upstream call
 * per tool round plus the answer, and is priced from the response alone, so
 * the usage in the response must cover every call. The first call's response
 * passes unchanged.
 */
export class LoopUsage {
  /** Sum over the finished calls. */
  private _earlier: Usage | undefined;
  /** What the current call has reported so far. */
  private _current: Usage | undefined;

  /** Count a finished call whose response the buyer doesn't get as the answer. `body` is the whole of it. */
  finishCall(body: Uint8Array): void {
    let usage: Usage | undefined;
    mapReports(decoder.decode(body), (report) => (usage = mergeReports(usage, report)));
    this._current = undefined;
    if (!usage) return;
    // The sum is as final as the report it is added to.
    const { estimated: _, ...counts } = usage;
    this._earlier = this._earlier ? addCalls(this._earlier, counts) : counts;
  }

  /**
   * An event of the current call, with the finished calls added to its usage.
   * Pass every event, also one the buyer won't get: an Anthropic stream reports
   * its input in `message_start`, which only the first call forwards.
   */
  addTo(event: string): string {
    const earlier = this._earlier;
    if (!earlier) return event;
    return mapReports(event, (report) => {
      this._current = mergeReports(this._current, report);
      return addCalls(earlier, this._current);
    });
  }

  /** The loop's answer, with the finished calls added to its usage. */
  total(response: SerializedHttpResponse): SerializedHttpResponse {
    if (!this._earlier) return response;
    this._current = undefined;
    return { ...response, body: encoder.encode(this.addTo(decoder.decode(response.body))) };
  }
}
