/**
 * Whether a JSON schema is one OpenAI's strict mode takes (Structured Outputs, "Supported schemas"; the function
 * calling guide's strict mode):
 *
 * - "the root level object of a schema must be an object, and not use `anyOf`";
 * - "`additionalProperties` must be set to `false` for each object";
 * - "All fields in `properties` must be marked as `required`";
 * - none of the composition keywords it does not support: "`allOf`, `not`, `dependentRequired`,
 *   `dependentSchemas`, `if`, `then`, `else`";
 * - "up to 10 levels of nesting".
 *
 * A schema that meets these is the one a Responses function that leaves `strict` out runs strict with ("If omitted,
 * Responses attempts to use strict validation when the schema is compatible"), and the one an OpenAI target can take
 * strict for a Messages strict tool or output format. The check is conservative: a sub-schema it cannot read (a
 * boolean schema, a tuple of `items`, an `additionalProperties` schema) makes the schema not strict.
 */

type Schema = Record<string, unknown>;

const UNSUPPORTED_KEYWORDS = ['allOf', 'not', 'dependentRequired', 'dependentSchemas', 'if', 'then', 'else'] as const;
const DEFINITION_KEYWORDS = ['$defs', 'definitions'] as const;
const MAX_NESTING = 10;

function isSchema(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectSchema(schema: Schema): boolean {
  const type = schema.type;
  return type === 'object' || (Array.isArray(type) && type.includes('object')) || isSchema(schema.properties);
}

export function isOpenAIStrictSchema(root: Schema): boolean {
  if (!isObjectSchema(root) || root.anyOf !== undefined) return false;
  const seen = new Set<Schema>();
  const visit = (schema: unknown, depth: number): boolean => {
    if (!isSchema(schema)) return false;
    if (seen.has(schema)) return true;
    seen.add(schema);
    if (UNSUPPORTED_KEYWORDS.some((keyword) => schema[keyword] !== undefined)) return false;
    let nested = depth;
    if (isObjectSchema(schema)) {
      nested = depth + 1;
      if (nested > MAX_NESTING || schema.additionalProperties !== false) return false;
      const properties = schema.properties === undefined ? {} : schema.properties;
      if (!isSchema(properties)) return false;
      const required = new Set(Array.isArray(schema.required) ? schema.required : []);
      if (Object.keys(properties).some((name) => !required.has(name))) return false;
      if (!Object.values(properties).every((property) => visit(property, nested))) return false;
    }
    if (schema.items !== undefined && !visit(schema.items, nested)) return false;
    if (schema.anyOf !== undefined && !(Array.isArray(schema.anyOf) && schema.anyOf.every((branch) => visit(branch, nested)))) return false;
    for (const keyword of DEFINITION_KEYWORDS) {
      const defs = schema[keyword];
      if (defs === undefined) continue;
      if (!isSchema(defs) || !Object.values(defs).every((definition) => visit(definition, 0))) return false;
    }
    return true;
  };
  return visit(root, 0);
}
