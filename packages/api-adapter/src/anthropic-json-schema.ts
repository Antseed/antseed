/**
 * Whether Anthropic's structured outputs accept a JSON schema as `output_config.format.schema`.
 *
 * Anthropic answers 400 to a schema that uses a feature outside its supported subset, while OpenAI takes
 * schemas Anthropic refuses (numeric, string and array constraints in strict mode; any schema when `strict`
 * is not true). A schema translated from an OpenAI request is therefore sent to a Messages seller only when
 * every keyword in it is one Anthropic documents as supported, with the values it supports:
 *
 * - basic types (a name or a list of names), `enum` and `const` of strings, numbers, booleans or nulls;
 * - `properties` and `required`, and `additionalProperties: false` on every object (Anthropic requires it);
 * - `items` as one schema, and `minItems` of 0 or 1;
 * - `anyOf`, never beside other keywords than annotations, and `allOf` without conflicting types, and
 *   never of two or more schemas when one directly holds `$ref`, `anyOf` or `allOf`;
 * - `$ref` to a root `$defs` or `definitions` entry, never recursive;
 * - `default`, `title`, `description`, and the string `format`s Anthropic lists.
 *
 * Anything else, including keywords Anthropic supports only in part (such as `pattern`, whose complex
 * expressions it refuses), makes the schema unsupported, so it is dropped as before rather than turned
 * into a 400. The check is conservative: it may drop a schema Anthropic would take, never send one it refuses
 * for these reasons.
 */

type Schema = Record<string, unknown>;

const BASIC_TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);
const STRING_FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid']);
const ANNOTATIONS = new Set(['title', 'description', 'default']);
const KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'enum', 'const',
  'anyOf', 'allOf', '$ref', 'format', ...ANNOTATIONS,
]);
const DEFINITION_KEYWORDS = ['$defs', 'definitions'] as const;

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function typeNames(type: unknown): string[] | null {
  if (typeof type === 'string') return BASIC_TYPES.has(type) ? [type] : null;
  if (!Array.isArray(type) || type.length === 0) return null;
  return type.every((name) => typeof name === 'string' && BASIC_TYPES.has(name)) ? type as string[] : null;
}

export function isAnthropicSupportedJsonSchema(root: Schema): boolean {
  const definitions = new Map<string, Schema>();
  for (const keyword of DEFINITION_KEYWORDS) {
    const defs = root[keyword];
    if (defs === undefined) continue;
    if (!isSchema(defs)) return false;
    for (const [name, schema] of Object.entries(defs)) {
      if (!isSchema(schema)) return false;
      definitions.set(`#/${keyword}/${name}`, schema);
    }
  }
  // Each definition is checked once; one referenced while it is being checked makes the schema recursive.
  const checked = new Set<string>();
  const inProgress = new Set<string>();

  const definitionSupported = (ref: string): boolean => {
    const target = definitions.get(ref);
    if (!target || inProgress.has(ref)) return false;
    if (checked.has(ref)) return true;
    inProgress.add(ref);
    const ok = supported(target);
    inProgress.delete(ref);
    if (ok) checked.add(ref);
    return ok;
  };

  const supported = (schema: unknown, isRoot = false): boolean => {
    if (!isSchema(schema)) return false;
    for (const key of Object.keys(schema)) {
      if (KEYWORDS.has(key)) continue;
      if (isRoot && (DEFINITION_KEYWORDS as readonly string[]).includes(key)) continue;
      return false;
    }

    const ref = schema.$ref;
    if (ref !== undefined && (typeof ref !== 'string' || !definitionSupported(ref))) return false;

    const anyOf = schema.anyOf;
    if (anyOf !== undefined) {
      if (!Array.isArray(anyOf) || anyOf.length === 0) return false;
      if (Object.keys(schema).some((key) => key !== 'anyOf' && !ANNOTATIONS.has(key)
        && !(isRoot && (DEFINITION_KEYWORDS as readonly string[]).includes(key)))) return false;
      if (!anyOf.every((branch) => supported(branch))) return false;
    }

    const allOf = schema.allOf;
    if (allOf !== undefined) {
      if (!Array.isArray(allOf) || allOf.length === 0) return false;
      if (!allOf.every((branch) => supported(branch))) return false;
      if (allOf.length >= 2 && allOf.some((branch) => isSchema(branch)
        && (branch.$ref !== undefined || branch.anyOf !== undefined || branch.allOf !== undefined))) return false;
      const types = new Set(
        [schema, ...allOf]
          .filter((part): part is Schema => isSchema(part) && part.type !== undefined)
          .map((part) => JSON.stringify(part.type)),
      );
      if (types.size > 1) return false;
    }

    let types: string[] | null = null;
    if (schema.type !== undefined) {
      types = typeNames(schema.type);
      if (!types) return false;
    }

    if (schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every(isScalar))) return false;
    if (schema.const !== undefined && !isScalar(schema.const)) return false;
    if (schema.format !== undefined && !(typeof schema.format === 'string' && STRING_FORMATS.has(schema.format))) return false;
    if (schema.minItems !== undefined && schema.minItems !== 0 && schema.minItems !== 1) return false;
    if (schema.items !== undefined && !supported(schema.items)) return false;

    const properties = schema.properties;
    if (properties !== undefined) {
      if (!isSchema(properties)) return false;
      if (!Object.values(properties).every((property) => supported(property))) return false;
    }
    const required = schema.required;
    if (required !== undefined && !(Array.isArray(required) && required.every((name) => typeof name === 'string'))) return false;

    // Every object must set `additionalProperties: false`, and no other value is accepted.
    const isObject = types?.includes('object') === true || properties !== undefined || required !== undefined;
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) return false;
    if (isObject && schema.additionalProperties !== false) return false;
    return true;
  };

  // Definitions nothing references are sent too, so they must be supported as well.
  return supported(root, true) && [...definitions.keys()].every(definitionSupported);
}

/**
 * Anthropic's explicit limits on every request with `output_config.format` or `strict: true` (structured outputs,
 * schema complexity limits): at most 20 strict tools, 24 optional parameters ("each parameter not listed in
 * `required`") and 16 parameters with union types ("`anyOf` or type arrays"), counted across all strict schemas.
 */
export const ANTHROPIC_STRICT_LIMITS = { strictTools: 20, optionalParameters: 24, unionParameters: 16 } as const;

/** What a strict schema counts toward Anthropic's limits on optional and union-typed parameters. */
export interface AnthropicStrictSchemaCost {
  optionalParameters: number;
  unionParameters: number;
}

/**
 * The optional and union-typed parameters of a schema, counted at every depth (nested objects, array items,
 * `anyOf` and `allOf` branches and definitions), so the count is never below the one Anthropic makes.
 */
export function anthropicStrictSchemaCost(root: Schema): AnthropicStrictSchemaCost {
  const cost = { optionalParameters: 0, unionParameters: 0 };
  const seen = new Set<Schema>();
  const visit = (schema: unknown): void => {
    if (!isSchema(schema) || seen.has(schema)) return;
    seen.add(schema);
    if (Array.isArray(schema.anyOf) || Array.isArray(schema.type)) cost.unionParameters += 1;
    const properties = isSchema(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const [name, property] of Object.entries(properties)) {
      if (!required.has(name)) cost.optionalParameters += 1;
      visit(property);
    }
    visit(schema.items);
    for (const keyword of ['anyOf', 'allOf'] as const) {
      const branches = schema[keyword];
      if (Array.isArray(branches)) branches.forEach(visit);
    }
    for (const keyword of DEFINITION_KEYWORDS) {
      const defs = schema[keyword];
      if (isSchema(defs)) Object.values(defs).forEach(visit);
    }
  };
  visit(root);
  return cost;
}

/**
 * Whether a schema makes every property of each of its objects required, as OpenAI's strict mode demands ("All
 * fields in `properties` must be marked as `required`"; the function calling guide). Anthropic's strict tools
 * allow optional parameters, so a Messages strict tool may have some.
 */
export function requiresEveryProperty(root: Schema): boolean {
  const seen = new Set<Schema>();
  const visit = (schema: unknown): boolean => {
    if (!isSchema(schema) || seen.has(schema)) return true;
    seen.add(schema);
    const properties = isSchema(schema.properties) ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    if (Object.keys(properties).some((name) => !required.has(name))) return false;
    if (!Object.values(properties).every(visit) || !visit(schema.items)) return false;
    for (const keyword of ['anyOf', 'allOf'] as const) {
      const branches = schema[keyword];
      if (Array.isArray(branches) && !branches.every(visit)) return false;
    }
    for (const keyword of DEFINITION_KEYWORDS) {
      const defs = schema[keyword];
      if (isSchema(defs) && !Object.values(defs).every(visit)) return false;
    }
    return true;
  };
  return visit(root);
}
