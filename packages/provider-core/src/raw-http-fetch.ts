import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

/** Statuses whose answer carries no body, and which a `Response` refuses one for. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);

export interface RawHttpRequestInit {
  method: string;
  headers: Record<string, string>;
  /** Sent as given, whatever the method: a GET's body too. An empty body is not sent on a GET or HEAD. */
  body?: Uint8Array;
  signal: AbortSignal;
}

/**
 * Methods `fetch` refuses, refused here too: CONNECT turns the connection into a tunnel, and a
 * TRACE or TRACK answer echoes the request back, its credential headers included.
 */
const FORBIDDEN_METHODS: ReadonlySet<string> = new Set(['CONNECT', 'TRACE', 'TRACK']);

/** Whether `rawHttpFetch` refuses `method`, as `fetch` does. */
export function isForbiddenHttpMethod(method: string): boolean {
  return FORBIDDEN_METHODS.has(method.toUpperCase());
}

/**
 * One HTTP request over `node:http`/`node:https`, resolved at the answer's headers as a `Response`
 * whose body is the bytes the server sent, as it sent them. Unlike `fetch` it decodes no content
 * coding, so the body matches its `Content-Encoding` and a range (a 206) stays the range the server
 * cut; it adds no header (`Accept-Encoding` among them) and follows no redirect; and it sends a
 * request body with any method. Like `fetch` it refuses CONNECT, TRACE and TRACK, and a protocol
 * switch (a 101), and it rejects when the connection closes before an answer. The `Response`'s
 * `url` is the URL requested.
 */
export function rawHttpFetch(url: string, init: RawHttpRequestInit): Promise<Response> {
  // The executor rejects on what it throws: a malformed URL, or a request Node refuses to build.
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
    if (client === null) throw new TypeError(`Unsupported protocol ${target.protocol}`);
    const method = init.method.toUpperCase();
    if (isForbiddenHttpMethod(method)) throw new TypeError(`Method ${method} is not allowed`);
    const body = init.body !== undefined && (init.body.byteLength > 0 || (method !== 'GET' && method !== 'HEAD'))
      ? init.body
      : undefined;
    const headers: Record<string, string> = { ...init.headers };
    if (body !== undefined) headers['content-length'] = String(body.byteLength);

    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = client.request(target, { method, headers, signal: init.signal }, (incoming) => {
      try {
        const status = incoming.statusCode ?? 0;
        if (status < 200 || status > 599) throw new Error(`Upstream answered with status ${status}`);
        const responseHeaders = new Headers();
        for (let i = 0; i + 1 < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
        }
        const bodyless = method === 'HEAD' || NULL_BODY_STATUSES.has(status);
        if (bodyless) {
          // Nothing reads it, so an abort after the headers must not go unheard.
          incoming.on('error', () => {});
          incoming.resume();
        }
        const response = new Response(
          bodyless ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
          { status, statusText: incoming.statusMessage ?? '', headers: responseHeaders },
        );
        Object.defineProperty(response, 'url', { value: url });
        settled = true;
        resolve(response);
      } catch (error) {
        incoming.destroy();
        fail(error);
      }
    });
    request.on('error', fail);
    // A protocol switch (a 101) calls no response handler and raises no error: with no `upgrade`
    // listener Node closes the connection, and only this settles the call.
    request.on('close', () => fail(new Error('Upstream closed the connection or switched protocols before answering')));
    request.end(body === undefined ? undefined : Buffer.from(body.buffer, body.byteOffset, body.byteLength));
  });
}
