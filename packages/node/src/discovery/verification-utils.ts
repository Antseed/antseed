// Shared internals for external-claim verifiers (domain-verification.ts,
// github-verification.ts). Not exported from the package index.

export const DEFAULT_VERIFICATION_TIMEOUT_MS = 3_000;
// Proofs are tiny JSON documents; cap reads so a hostile host can't stream
// an unbounded body into the verifying client.
export const MAX_VERIFICATION_PROOF_BYTES = 4_096;

export function normalizePeerId(peerId: string): string {
  return peerId.trim().toLowerCase().replace(/^0x/, "");
}

export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err); },
    );
  });
}

export function withTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("verification request timed out")), timeoutMs);
  if (!signal) {
    return {
      signal: controller.signal,
      cleanup: () => clearTimeout(timer),
    };
  }
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    },
  };
}

export interface CollectBoundedTextOptions {
  createLimitError?: () => Error;
  race?: <T>(promise: Promise<T>) => Promise<T>;
  cancelBody?: (target: { cancel: () => Promise<unknown> } | null | undefined) => void;
}

function cancelBodyQuietly(target: { cancel: () => Promise<unknown> } | null | undefined): void {
  if (!target) return;
  try {
    void Promise.resolve(target.cancel()).catch(() => {});
  } catch {
    // Best-effort stream cancellation only.
  }
}

export async function collectBoundedText(
  response: Response,
  maxBytes: number,
  options?: CollectBoundedTextOptions,
): Promise<string> {
  const createLimitError = options?.createLimitError ?? (() => new Error(`Proof body exceeds ${maxBytes} bytes`));
  const race = options?.race ?? (<T>(promise: Promise<T>) => promise);
  const cancelBody = options?.cancelBody ?? cancelBodyQuietly;

  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    cancelBody(response.body);
    throw createLimitError();
  }
  if (!response.body) {
    const text = await race(response.text());
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw createLimitError();
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await race(reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw createLimitError();
      }
      chunks.push(value);
    }
  } catch (err) {
    cancelBody(reader);
    throw err;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  return collectBoundedText(response, maxBytes);
}
