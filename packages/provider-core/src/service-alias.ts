/**
 * Parse a JSON string into a service alias map (announced service → upstream model).
 * Used by all provider plugins via the ANTSEED_SERVICE_ALIAS_MAP_JSON env var.
 */
export function parseServiceAliasMap(raw: string | undefined): Record<string, string> | undefined {
  if (!raw || !raw.trim()) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('ANTSEED_SERVICE_ALIAS_MAP_JSON must be valid JSON');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('ANTSEED_SERVICE_ALIAS_MAP_JSON must be a JSON object');
  }

  return normalizeServiceModelMap(parsed as Record<string, unknown>, 'ANTSEED_SERVICE_ALIAS_MAP_JSON');
}

/**
 * Normalize a parsed service → model JSON object: service keys are trimmed and
 * lowercased (empty keys skipped), and every value must be a non-empty string.
 * `key` names the config entry in error messages.
 */
export function normalizeServiceModelMap(
  parsed: Record<string, unknown>,
  key: string,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [serviceRaw, modelRaw] of Object.entries(parsed)) {
    const service = serviceAliasKey(serviceRaw);
    if (!service) continue;
    if (typeof modelRaw !== 'string' || !modelRaw.trim()) {
      throw new Error(`${key} entry "${serviceRaw}" must map to a non-empty string`);
    }
    setOwnEntry(out, service, modelRaw.trim());
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Set `map[key]` as the map's own entry. Assigning would make a key such as
 * `__proto__` the map's prototype instead, and lose it.
 */
export function setOwnEntry<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
}

/** A service's key in an alias map, as `normalizeServiceModelMap` writes it. */
export function serviceAliasKey(service: string): string {
  return service.trim().toLowerCase();
}

/**
 * The upstream model of each service under an alias map: the map's own string
 * entry for the service's key, else the service id. An inherited property (a
 * service named `constructor`) is not an alias.
 */
export function upstreamModelOf(serviceRewriteMap: Record<string, string> | undefined): (service: string) => string {
  return (service) => {
    const key = serviceAliasKey(service);
    const alias: unknown = serviceRewriteMap && Object.hasOwn(serviceRewriteMap, key) ? serviceRewriteMap[key] : undefined;
    return typeof alias === 'string' ? alias : service;
  };
}

/**
 * The groups of services that share one alias map key, in order: they differ only by case or surrounding spaces, so an
 * alias map gives each group one model.
 */
export function serviceAliasGroups(services: readonly string[]): string[][] {
  const byKey = new Map<string, string[]>();
  for (const service of services) {
    const group = byKey.get(serviceAliasKey(service)) ?? [];
    group.push(service);
    byKey.set(serviceAliasKey(service), group);
  }
  return [...byKey.values()].filter(group => group.length > 1);
}
