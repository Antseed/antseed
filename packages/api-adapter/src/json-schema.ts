export type Schema = Record<string, unknown>;

export function isSchemaObject(value: unknown): value is Schema {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

/** A node without any of these accepts every value, which no strict mode can enforce. */
export function declaresShape(node: Schema): boolean {
  return ['type', '$ref', 'anyOf', 'oneOf', 'allOf', 'enum', 'const'].some(key => node[key] !== undefined);
}

/** Declared type names, or null when `type` is malformed. An absent type gives no names. */
export function schemaTypeNames(node: Schema): string[] | null {
  if (node.type === undefined) return [];
  const names: unknown[] = Array.isArray(node.type) ? node.type : [node.type];
  if (!names.length || !names.every(name => typeof name === 'string' && SCHEMA_TYPES.has(name))) return null;
  return names as string[];
}

/** Root definitions keyed by their decoded `#/<pointer>` JSON Pointer, or null when malformed. */
export function schemaDefinitions(root: Schema): Map<string, Schema> | null {
  const definitions = new Map<string, Schema>();
  for (const key of ['$defs', 'definitions']) {
    const entries = root[key];
    if (entries === undefined) continue;
    if (!isSchemaObject(entries)) return null;
    for (const [name, entry] of Object.entries(entries)) {
      if (!isSchemaObject(entry)) return null;
      definitions.set(`#/${key}/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`, entry);
    }
  }
  return definitions;
}

/** Decodes RFC 6901 URI-fragment percent-encoding on a local `$ref` before JSON Pointer lookup; null if invalid. */
export function normalizeLocalSchemaRef(ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return null;
  try {
    return `#${decodeURIComponent(ref.slice(1))}`;
  } catch {
    return null;
  }
}

/** Bounds recursion through deeply nested request bodies and chains of references. */
export const MAX_SCHEMA_TRAVERSAL_DEPTH = 128;

/** String formats accepted by both OpenAI and Anthropic strict JSON Schema subsets. */
export const COMMON_STRICT_STRING_FORMATS: ReadonlySet<string> = new Set([
  'date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid',
]);
