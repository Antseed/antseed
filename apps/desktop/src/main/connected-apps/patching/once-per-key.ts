/** Loads once for each gateway and key, so a shared key is only asked once however many apps use it. */
export function oncePerGatewayKey<E extends { origin: string; apiKey: string }, T>(
  load: (endpoint: E) => Promise<T>,
  { evictOnSettle = false }: { evictOnSettle?: boolean } = {},
): (endpoint: E) => Promise<T> {
  const loaded = new Map<string, Promise<T>>();
  return (endpoint) => {
    const key = `${endpoint.origin}\n${endpoint.apiKey}`;
    let result = loaded.get(key);
    if (!result) {
      result = load(endpoint);
      // A batch reuses completed reads. Retries share only overlapping reads.
      if (evictOnSettle) result = result.finally(() => loaded.delete(key));
      loaded.set(key, result);
    }
    return result;
  };
}
