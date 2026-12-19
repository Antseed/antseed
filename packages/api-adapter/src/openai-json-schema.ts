import {
  declaresShape,
  isSchemaObject,
  MAX_SCHEMA_TRAVERSAL_DEPTH,
  schemaDefinitions,
  schemaTypeNames,
  type Schema,
} from './json-schema.js';

const MAX_OBJECT_DEPTH = 10;
// OpenAI strict mode's size limits, counted across the schema and its definitions.
const LIMITS = { enumValues: 1_000, properties: 5_000, characters: 120_000, largeEnumValues: 250, largeEnumCharacters: 15_000 };
// The string formats OpenAI strict mode supports. Messages also takes `uri`, which is not one of them.
const formats = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);
// JSON Schema keywords OpenAI strict mode rejects. Unfamiliar extension keywords stay allowed.
const unsupported = new Set([
  'allOf', 'oneOf', 'not', 'if', 'then', 'else', 'default',
  'patternProperties', 'propertyNames', 'minProperties', 'maxProperties', 'unevaluatedProperties',
  'dependentRequired', 'dependentSchemas', 'dependencies',
  'prefixItems', 'additionalItems', 'unevaluatedItems', 'contains', 'minContains', 'maxContains', 'uniqueItems',
  'minLength', 'maxLength', 'contentEncoding', 'contentMediaType', 'contentSchema',
  '$dynamicRef', '$dynamicAnchor',
]);

/** Whether strict mode treats the node as an object, which must then be closed. */
function isOpenAIObjectNode(node: Schema, names: readonly string[]): boolean {
  return names.includes('object') || node.properties !== undefined || node.required !== undefined;
}

/** What OpenAI strict mode can enforce. Responses makes a function strict unless it sets `strict: false`
 * and never falls back to best effort; carrying a Messages guarantee to either OpenAI endpoint needs the same. */
export function isOpenAIStrictSchema(root: Schema): boolean {
  if (root.type !== 'object' || root.anyOf !== undefined) return false;
  const definitions = schemaDefinitions(root);
  if (!definitions) return false;
  // Object nesting below each definition, so shared definitions are walked once.
  const heights = new Map<string, number>();
  const active = new Set<string>();
  // Each definition is visited once, so a shared definition counts once however often it is referenced.
  const used = { enumValues: 0, properties: 0, characters: 0 };
  for (const key of ['$defs', 'definitions']) {
    const entries = root[key];
    if (isSchemaObject(entries)) for (const name of Object.keys(entries)) used.characters += name.length;
  }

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
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || !node.enum.length) return null;
      const characters = node.enum.reduce((sum: number, value) => sum + (typeof value === 'string' ? value.length : 0), 0);
      if (node.enum.length > LIMITS.largeEnumValues && characters > LIMITS.largeEnumCharacters) return null;
      used.enumValues += node.enum.length;
      used.characters += characters;
    }
    if (typeof node.const === 'string') used.characters += node.const.length;
    if (node.format !== undefined && (typeof node.format !== 'string' || !formats.has(node.format))) return null;
    let below = 0;
    const include = (height: number | null) => {
      if (height !== null) below = Math.max(below, height);
      return height !== null;
    };
    if (node.$ref !== undefined && !include(definition(node.$ref, frames))) return null;
    const object = isOpenAIObjectNode(node, names);
    if (object) {
      if (node.additionalProperties !== false) return null;
      const properties = node.properties === undefined ? {} : node.properties;
      const requiredNames = isSchemaObject(properties) ? requiredPropertyNames(node.required, properties) : null;
      if (!isSchemaObject(properties) || requiredNames === null) return null;
      for (const [name, property] of Object.entries(properties)) {
        if (!requiredNames.has(name) || !include(visit(property, frames + 1))) return null;
        used.properties++;
        used.characters += name.length;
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
  return used.enumValues <= LIMITS.enumValues && used.properties <= LIMITS.properties
    && used.characters <= LIMITS.characters;
}

/** The names a `required` list gives, or null for one that is not a list of distinct names of `properties`.
 * Only an absent list counts as empty. */
function requiredPropertyNames(required: unknown, properties: Record<string, unknown>): Set<string> | null {
  const list = required === undefined ? [] : required;
  if (!Array.isArray(list) || !list.every((name): name is string => typeof name === 'string' && Object.hasOwn(properties, name))) return null;
  const names = new Set(list);
  return names.size === list.length ? names : null;
}

/** Responses defaults an omitted function `strict` to true and fills in what strict mode needs:
 * `additionalProperties: false` and every property required. Anything else stays as written, so a
 * schema strict mode still cannot enforce gives null. The input is never mutated. */
export function normalizeResponsesStrictSchema(root: Schema): Schema | null {
  function normalize(node: unknown, depth: number): unknown {
    if (!isSchemaObject(node) || depth > MAX_SCHEMA_TRAVERSAL_DEPTH) return node;
    const out: Schema = { ...node };
    for (const key of ['$defs', 'definitions', 'properties']) {
      const entries = node[key];
      if (!isSchemaObject(entries)) continue;
      out[key] = Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, normalize(entry, depth + 1)]));
    }
    if (node.items !== undefined) out.items = normalize(node.items, depth + 1);
    if (Array.isArray(node.anyOf)) out.anyOf = node.anyOf.map(part => normalize(part, depth + 1));
    if (!isOpenAIObjectNode(node, schemaTypeNames(node) ?? [])) return out;
    if (node.additionalProperties === undefined) out.additionalProperties = false;
    const { properties, required } = node;
    // A malformed list (an unknown or repeated name) stays as written, for the check below to refuse.
    if (isSchemaObject(properties) && requiredPropertyNames(required, properties) !== null) out.required = Object.keys(properties);
    return out;
  }
  const normalized = normalize(root, 0);
  return isSchemaObject(normalized) && isOpenAIStrictSchema(normalized) ? normalized : null;
}
