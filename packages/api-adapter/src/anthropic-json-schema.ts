import {
  COMMON_STRICT_STRING_FORMATS,
  declaresShape,
  MAX_SCHEMA_TRAVERSAL_DEPTH,
  normalizeLocalSchemaRef,
  schemaDefinitions,
  schemaTypeNames,
  type Schema,
} from './json-schema.js';
import { isRecord } from './utils.js';

type SchemaCost = { optionalParameters: number; unionParameters: number };

export const ANTHROPIC_STRICT_LIMITS = { strictTools: 20, optionalParameters: 24, unionParameters: 16 } as const;
// Every count above the limits refuses the same way. Saturating keeps a chain of shared
// definitions, each referenced many times, from growing the counts exponentially.
const COST_CAP = Math.max(ANTHROPIC_STRICT_LIMITS.optionalParameters, ANTHROPIC_STRICT_LIMITS.unionParameters) + 1;

const ANTHROPIC_STRICT_STRING_FORMATS: ReadonlySet<string> = new Set([...COMMON_STRICT_STRING_FORMATS, 'uri']);
const annotations = new Set(['title', 'description', 'default']);
const keywords = new Set([
  ...annotations, 'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems',
  'enum', 'const', 'anyOf', 'allOf', '$ref', 'format',
]);

function scalar(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

/** Messages uses the same subset for strict tools and output formats. Check and count
 * schemas in one walk. Never remove unsupported constraints to fit this subset.
 * A definition counts at every reference to it; an unreferenced one is checked but costs nothing. */
export function anthropicStrictSchemaCost(root: Schema): SchemaCost | null {
  const definitions = schemaDefinitions(root);
  if (!definitions) return null;
  const costs = new Map<string, SchemaCost>();
  const active = new Set<string>();

  function definition(pointer: string, depth: number): SchemaCost | null {
    const known = costs.get(pointer);
    if (known) return known;
    const target = definitions?.get(pointer);
    // Local references may share a definition but cannot form cycles.
    if (!target || active.has(pointer)) return null;
    active.add(pointer);
    const cost = visit(target, depth);
    active.delete(pointer);
    if (cost) costs.set(pointer, cost);
    return cost;
  }

  function visit(node: unknown, depth: number): SchemaCost | null {
    if (!isRecord(node) || depth > MAX_SCHEMA_TRAVERSAL_DEPTH || !declaresShape(node)) return null;
    for (const key of Object.keys(node)) {
      if (node === root && (key === '$defs' || key === 'definitions')) continue;
      if (!keywords.has(key)) return null;
      if (node.anyOf !== undefined && key !== 'anyOf' && !annotations.has(key)) return null;
    }
    const cost: SchemaCost = { optionalParameters: 0, unionParameters: 0 };
    const add = (part: SchemaCost | null) => {
      if (!part) return false;
      cost.optionalParameters = Math.min(COST_CAP, cost.optionalParameters + part.optionalParameters);
      cost.unionParameters = Math.min(COST_CAP, cost.unionParameters + part.unionParameters);
      return true;
    };
    if (node.$ref !== undefined) {
      const pointer = normalizeLocalSchemaRef(node.$ref);
      if (!pointer || !add(definition(pointer, depth + 1))) return null;
    }
    const names = schemaTypeNames(node);
    if (!names) return null;
    if (Array.isArray(node.type) || node.anyOf !== undefined) add({ optionalParameters: 0, unionParameters: 1 });
    if (node.format !== undefined && (typeof node.format !== 'string' || !ANTHROPIC_STRICT_STRING_FORMATS.has(node.format))) return null;
    if (node.enum !== undefined && (!Array.isArray(node.enum) || !node.enum.length || !node.enum.every(scalar))) return null;
    if (node.const !== undefined && !scalar(node.const)) return null;
    if (node.minItems !== undefined && node.minItems !== 0 && node.minItems !== 1) return null;
    if (node.items !== undefined && !add(visit(node.items, depth + 1))) return null;
    for (const key of ['anyOf', 'allOf']) {
      const parts = node[key];
      if (parts === undefined) continue;
      if (!Array.isArray(parts) || !parts.length || !parts.every(part => add(visit(part, depth + 1)))) return null;
      if (key === 'allOf') {
        if (parts.length > 1 && parts.some(part => part.$ref || part.anyOf || part.allOf)) return null;
        const declared = [node, ...parts].filter(part => part.type !== undefined).map(part => JSON.stringify(part.type));
        if (new Set(declared).size > 1) return null;
      }
    }
    if (names.includes('object') || node.properties !== undefined || node.required !== undefined || node.additionalProperties !== undefined) {
      if (node.additionalProperties !== false) return null;
    }
    if (node.required !== undefined && (!Array.isArray(node.required) || !node.required.every(key => typeof key === 'string'))) return null;
    if (node.properties !== undefined) {
      if (!isRecord(node.properties)) return null;
      const required = new Set(node.required);
      for (const [key, property] of Object.entries(node.properties)) {
        if (!required.has(key)) add({ optionalParameters: 1, unionParameters: 0 });
        if (!add(visit(property, depth + 1))) return null;
      }
    }
    return cost;
  }

  const cost = visit(root, 0);
  if (!cost) return null;
  for (const ref of definitions.keys()) if (!definition(ref, 1)) return null;
  return cost;
}
