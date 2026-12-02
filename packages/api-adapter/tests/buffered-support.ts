import { expect } from 'vitest';
import { transformResponse } from '../src/response-transform.js';
import type { SerializedHttpResponse, ServiceApiProtocol } from '../src/types.js';

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

/** A seller's whole answer, `body` as JSON (or as the text given), translated for a `to` client. */
export function translate(
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
  statusCode: number,
  body: unknown,
  options: { streamRequested?: boolean; contentType?: string } = {},
): SerializedHttpResponse {
  const result = transformResponse(
    {
      requestId: 'r',
      statusCode,
      headers: { 'content-type': options.contentType ?? 'application/json' },
      body: encoder.encode(typeof body === 'string' ? body : JSON.stringify(body)),
    },
    { from, to, streamRequested: options.streamRequested ?? false, fallbackModel: 'example-model' },
  );
  expect(result).not.toBeNull();
  return result!;
}

export function json(response: SerializedHttpResponse): Record<string, any> {
  expect(response.headers['content-type']).toBe('application/json');
  return JSON.parse(decoder.decode(response.body)) as Record<string, any>;
}

/** A Responses seller's stream: one SSE event per `[name, data]`. */
export function responsesSse(events: Array<[string, Record<string, unknown>]>): string {
  return events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`).join('');
}
