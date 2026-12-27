/**
 * Write a whole OpenAI Responses answer as the events a stream would have sent.
 *
 * The buyer of a tool loop reads one event stream. An upstream may still answer
 * a later round with a whole body, such as a JSON error, which a client of that
 * stream would not read.
 */

import { isSseLine, startsWholeBody } from './buyer-request.js';
import { SSE_LINE_END } from './sse-parser.js';

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether text is events already, not a JSON body, a page of markup or plain words. */
export function isEventText(text: string): boolean {
  return startsWholeBody(text) !== true && text.split(SSE_LINE_END).some(isSseLine);
}

/** Whether a response start opens an event stream to the buyer. Only JSON says it does not. */
export function opensEventStream(headers: Record<string, string>): boolean {
  return !Object.entries(headers).some(([name, value]) => name.toLowerCase() === 'content-type' && value.toLowerCase().includes('json'));
}

/** The part of a message as it starts, and the events that fill it. */
function partEvents(part: JsonObject): { started: JsonObject; events: [string, JsonObject][] } {
  if (part.type === 'output_text' && typeof part.text === 'string') {
    return {
      started: { ...part, text: '' },
      events: [
        ['response.output_text.delta', { delta: part.text, logprobs: [] }],
        ['response.output_text.done', { text: part.text, logprobs: [] }],
      ],
    };
  }
  if (part.type === 'refusal' && typeof part.refusal === 'string') {
    return {
      started: { ...part, refusal: '' },
      events: [
        ['response.refusal.delta', { delta: part.refusal }],
        ['response.refusal.done', { refusal: part.refusal }],
      ],
    };
  }
  return { started: part, events: [] };
}

/** An output item as it starts, and the events that fill it. */
function itemEvents(item: JsonObject): { started: JsonObject; events: [string, JsonObject][] } {
  if (item.type === 'message' && Array.isArray(item.content)) {
    const parts = item.content.filter(isJsonObject);
    return {
      started: { ...item, status: 'in_progress', content: [] },
      events: parts.flatMap((part, content_index) => {
        const { started, events } = partEvents(part);
        return [
          ['response.content_part.added', { part: started }],
          ...events,
          ['response.content_part.done', { part }],
        ].map(([type, data]): [string, JsonObject] => [type as string, { content_index, ...data as JsonObject }]);
      }),
    };
  }
  if (item.type === 'function_call' && typeof item.arguments === 'string') {
    return {
      started: { ...item, status: 'in_progress', arguments: '' },
      events: [
        ['response.function_call_arguments.delta', { delta: item.arguments }],
        ['response.function_call_arguments.done', { name: item.name, arguments: item.arguments }],
      ],
    };
  }
  return { started: item, events: [] };
}

/** The statuses of an answer that has ended. */
const ENDINGS = ['completed', 'incomplete', 'failed', 'cancelled'];

/** What went wrong, from whichever field the upstream put it in. */
function failureOf(payload: unknown, text: string, statusCode: number): { code: string; message: string } {
  const body = isJsonObject(payload) ? payload : {};
  const error = isJsonObject(body.error) ? body.error : {};
  const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  // A stream is over once it is written, so an answer still being made never arrives.
  const isUnfinished = Array.isArray(body.output) && isText(body.status) && !ENDINGS.includes(body.status);
  const details = [body.detail, body.details, body.errors].find(value => typeof value === 'object' && value !== null);
  const words = payload === undefined && startsWholeBody(text) !== true ? text.trim() : undefined;
  return {
    code: [error.code, error.type, body.code].find(isText) ?? (statusCode === 429 ? 'rate_limit_exceeded' : 'server_error'),
    message: [error.message, body.message, body.error, body.detail, words].find(isText)
      ?? (details ? JSON.stringify(details) : undefined)
      ?? (statusCode >= 400 ? `The upstream answered with status ${statusCode}` : `The upstream sent ${isUnfinished ? 'an unfinished' : 'no readable'} answer`),
  };
}

/**
 * The events of a whole answer. An answer that is an error, has not ended, or is
 * no Responses object at all becomes one `response.failed`. The text has to be restored
 * already (`restoreJson`, `createEventRestorer`).
 */
export function answerEvents(text: string, statusCode: number, requestId: string): string[] {
  const events: string[] = [];
  const push = (type: string, data: JsonObject): void => {
    events.push(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: events.length, ...data })}\n\n`);
  };
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch { /* Not JSON. */ }

  const isAnswer = isJsonObject(payload) && Array.isArray(payload.output);
  const status = isAnswer ? (payload as JsonObject).status ?? 'completed' : undefined;
  const hasFailed = statusCode >= 400 || (status !== 'completed' && status !== 'incomplete') || isJsonObject((payload as JsonObject).error);
  if (hasFailed) {
    const answer = isAnswer ? payload as JsonObject : { id: `resp_${requestId}`, object: 'response', output: [] };
    push('response.failed', { response: { ...answer, status: 'failed', error: failureOf(payload, text, statusCode) } });
    return events;
  }

  const answer = payload as JsonObject;
  // How it ended and what it used are for the last event to tell.
  const { incomplete_details: _ending, usage: _usage, ...started } = answer;
  push('response.created', { response: { ...started, status: 'in_progress', output: [] } });
  (answer.output as unknown[]).filter(isJsonObject).forEach((item, output_index) => {
    const { started: startedItem, events: filling } = itemEvents(item);
    push('response.output_item.added', { output_index, item: startedItem });
    for (const [type, data] of filling) push(type, { output_index, item_id: item.id, ...data });
    push('response.output_item.done', { output_index, item });
  });
  push(`response.${status as string}`, { response: answer });
  return events;
}
