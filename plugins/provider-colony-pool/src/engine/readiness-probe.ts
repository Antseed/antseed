/**
 * `--readiness-url`: whether an external (`--base-url`) model server is
 * ready to take work, for the same gating `--tensorfold-binary`'s own
 * `capabilities()` probe already gives that engine. TensorFold reports a
 * structured answer; an arbitrary external server does not, so this asks
 * only whether the URL answers at all, with a 2xx status, within a short
 * timeout — anything else (a non-2xx status, a network error, a timeout)
 * counts as not ready yet, never thrown back to the caller.
 */
export function externalReadinessProbe(url: string, timeoutMs = 5_000): () => Promise<boolean> {
  return async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  };
}
