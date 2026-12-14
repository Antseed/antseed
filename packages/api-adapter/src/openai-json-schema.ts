type Schema = Record<string, unknown>;

export function isSchemaObject(value: unknown): value is Schema {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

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

/** Root definitions keyed by the local reference that points at them, or null when malformed. */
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

/** Bounds recursion through deeply nested request bodies and chains of references. */
export const MAX_SCHEMA_TRAVERSAL_DEPTH = 128;
const MAX_OBJECT_DEPTH = 10;
// JSON Schema keywords OpenAI strict mode rejects. Unfamiliar extension keywords stay allowed.
const unsupported = new Set([
  'allOf', 'oneOf', 'not', 'if', 'then', 'else', 'default',
  'patternProperties', 'propertyNames', 'minProperties', 'maxProperties', 'unevaluatedProperties',
  'dependentRequired', 'dependentSchemas', 'dependencies',
  'prefixItems', 'additionalItems', 'unevaluatedItems', 'contains', 'minContains', 'maxContains', 'uniqueItems',
  'minLength', 'maxLength', 'contentEncoding', 'contentMediaType', 'contentSchema',
  '$dynamicRef', '$dynamicAnchor',
]);

/** Responses tries strict validation by default for compatible function definitions. The
 * same constraints apply when carrying a Messages guarantee to either OpenAI endpoint. */
export function isOpenAIStrictSchema(root: Schema): boolean {
  if (root.type !== 'object' || root.anyOf !== undefined) return false;
  const definitions = schemaDefinitions(root);
  if (!definitions) return false;
  // Object nesting below each definition, so shared definitions are walked once.
  const heights = new Map<string, number>();
  const active = new Set<string>();

  function definition(ref: unknown, frames: number): number | null {
    // Strict mode accepts recursion. A recursive step adds no static nesting.
    if (ref === '#') return 0;
    if (typeof ref !== 'string') return null;
    const target = definitions?.get(ref);
    if (!target) return null;
    const known = heights.get(ref);
    if (known !== undefined) return known;
    if (active.has(ref)) return 0;
    active.add(ref);
    const height = visit(target, frames + 1);
    active.delete(ref);
    if (height !== null) heights.set(ref, height);
    return height;
  }

  /** Object nesting at and below the node, or null when strict mode cannot enforce it. */
  function visit(node: unknown, frames: number): number | null {
    if (!isSchemaObject(node) || frames > MAX_SCHEMA_TRAVERSAL_DEPTH || !declaresShape(node)) return null;
    for (const key of Object.keys(node)) {
      if (unsupported.has(key) || (node !== root && (key === '$defs' || key === 'definitions'))) return null;
    }
    const names = schemaTypeNames(node);
    if (!names) return null;
    if (node.additionalProperties !== undefined && node.additionalProperties !== false) return null;
    if (node.enum !== undefined && (!Array.isArray(node.enum) || !node.enum.length)) return null;
    let below = 0;
    const include = (height: number | null) => {
      if (height !== null) below = Math.max(below, height);
      return height !== null;
    };
    if (node.$ref !== undefined && !include(definition(node.$ref, frames))) return null;
    const object = names.includes('object') || node.properties !== undefined || node.required !== undefined;
    if (object) {
      if (node.additionalProperties !== false) return null;
      const properties = node.properties === undefined ? {} : node.properties;
      const required = node.required === undefined ? [] : node.required;
      if (!isSchemaObject(properties) || !Array.isArray(required)) return null;
      if (!required.every(name => typeof name === 'string' && Object.hasOwn(properties, name))) return null;
      const requiredNames = new Set(required);
      for (const [name, property] of Object.entries(properties)) {
        if (!requiredNames.has(name) || !include(visit(property, frames + 1))) return null;
      }
    }
    if (names.includes('array') && node.items === undefined) return null;
    if (node.items !== undefined && !include(visit(node.items, frames + 1))) return null;
    if (node.anyOf !== undefined) {
      if (!Array.isArray(node.anyOf) || !node.anyOf.length) return null;
      for (const part of node.anyOf) if (!include(visit(part, frames + 1))) return null;
    }
    return object ? below + 1 : below;
  }

  const height = visit(root, 0);
  if (height === null || height > MAX_OBJECT_DEPTH) return false;
  for (const ref of definitions.keys()) {
    const unused = definition(ref, 0);
    if (unused === null || unused > MAX_OBJECT_DEPTH) return false;
  }
  return true;
}
