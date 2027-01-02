import http from 'node:http';

/**
 * The ports fetch refuses to contact (https://fetch.spec.whatwg.org/#port-blocking): they belong to other protocols.
 * And 0, for which http.request would use 80.
 */
const REFUSED_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111,
  113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548,
  554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/**
 * GET over plain http for addresses that keep changing. The global fetch keeps a connection pool per address, which
 * Node 22 and older never free, so a long-running process grows with every address it asked. Here the connection
 * closes with the answer and nothing is kept. Redirects are never followed and no proxy is used. `signal` also ends
 * an answer that is still being read.
 */
export function fetchUnpooled(url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    init.signal.throwIfAborted();
    const { port } = new URL(url); // Empty for the default port.
    if (port !== '' && REFUSED_PORTS.has(Number(port))) throw new Error('refused port');
    const req = http.request(url, {
      // A new agent for this request: no kept connection, and none of the global agent's proxy settings.
      agent: false,
      headers: { 'accept-encoding': 'identity', ...init.headers },
      signal: init.signal,
    }, (res) => {
      try {
        const chunks = res[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await chunks.next();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          cancel() {
            res.destroy();
          },
        });
        // Throws for a status no Response can have, such as 999.
        resolve(new Response(body, { status: res.statusCode, headers: res.headers as Record<string, string> }));
      } catch (err) {
        req.destroy();
        reject(err);
      }
    });
    req.on('error', reject);
    // A protocol switch (101) ends in neither a response nor an error. After either of those this does nothing.
    req.on('close', () => reject(new Error('connection closed without an answer')));
    req.end();
  });
}
