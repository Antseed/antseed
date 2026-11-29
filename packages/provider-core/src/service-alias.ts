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
    out[service] = modelRaw.trim();
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** A service's key in an alias map, as `normalizeServiceModelMap` writes it. */
export function serviceAliasKey(service: string): string {
  return service.trim().toLowerCase();
}

/**
 * The pairs of services (an earlier one, then a later one) that share one alias map key: they differ only by case or
 * surrounding spaces, so an alias map gives both one model.
 */
export function serviceAliasCollisions(services: readonly string[]): Array<[string, string]> {
  const byKey = new Map<string, string>();
  const collisions: Array<[string, string]> = [];
  for (const service of services) {
    const earlier = byKey.get(serviceAliasKey(service));
    if (earlier !== undefined) collisions.push([earlier, service]);
    byKey.set(serviceAliasKey(service), service);
  }
  return collisions;
}
