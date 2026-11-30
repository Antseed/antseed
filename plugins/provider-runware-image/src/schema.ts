/* What a Runware image model takes, read from the OpenAPI schema Runware publishes for it. */

/** Runware's list of public models, each with its AIR, status and schema URL. */
export const RUNWARE_MODEL_INDEX_URL = 'https://runware.ai/docs/models/index.json';
const SCHEMA_URL_PREFIX = 'https://runware.ai/docs/models/';

export interface RunwareModelEntry {
  status: string;
  schemaUrl?: string;
}

/** The index entries for `airs`, by AIR. A schema URL outside Runware's docs is left out. */
export function runwareModelEntries(index: unknown, airs: readonly string[]): Map<string, RunwareModelEntry> {
  const wanted = new Set(airs);
  const entries = new Map<string, RunwareModelEntry>();
  for (const row of Array.isArray(index) ? index : []) {
    if (typeof row !== 'object' || row === null) continue;
    const { air, status, schema } = row as Record<string, unknown>;
    if (typeof air !== 'string' || !wanted.has(air) || typeof status !== 'string') continue;
    entries.set(air, { status, ...(typeof schema === 'string' && schema.startsWith(SCHEMA_URL_PREFIX) ? { schemaUrl: schema } : {}) });
  }
  return entries;
}

/** Whether Runware still serves a model with this index status. */
export function isServedStatus(status: string): boolean {
  return status === 'live' || status === 'deprecated';
}

/** What a schema allows for a number: its bounds, a step it must be a multiple of, or the only values it takes. */
export interface Range {
  min?: number;
  max?: number;
  multipleOf?: number;
  values?: number[];
}

export interface RunwareImageSchema {
  /** The task's own fields (`width`, `resolution`, `seed`, ...). */
  fields: Set<string>;
  /** Fields inside `settings` (`quality`, `background`, `moderation`, ...). */
  settings: Set<string>;
  /** Fields inside `inputs` (`referenceImages`, `maskImage`). */
  inputs: Set<string>;
  qualities?: string[];
  resolutions?: string[];
  backgrounds?: string[];
  outputFormats?: string[];
  width: Range;
  height: Range;
  /** Whether the model needs `width` and `height` (Qwen-Image, FLUX.2): it has no size of its own. */
  sizeRequired: boolean;
  maxResults?: number;
  maxReferenceImages?: number;
}

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && !Array.isArray(value);

/** How deep `$ref`s and `allOf` parts nest before a schema is read as having nothing more. */
const MAX_DEPTH = 20;

/** Follows local `$ref`s (`#/components/schemas/...`), and merges `allOf` parts' properties. */
function resolver(document: Node) {
  const resolve = (value: unknown, depth = 0): Node | undefined => {
    if (!isNode(value) || depth > MAX_DEPTH) return undefined;
    const ref = value.$ref;
    if (typeof ref !== 'string') return value;
    if (!ref.startsWith('#/')) return undefined;
    let target: unknown = document;
    for (const part of ref.slice(2).split('/')) target = isNode(target) ? target[part.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined;
    return resolve(target, depth + 1);
  };
  /**
   * A node and its `allOf` parts, parts first, each node once: a part already read (a cycle, or one shared by two
   * parts) or nested deeper than `MAX_DEPTH` adds nothing, so a remote schema can't make the read endless.
   */
  const composed = (value: unknown): Node[] => {
    const nodes: Node[] = [];
    const seen = new Set<Node>();
    const visit = (part: unknown, depth: number) => {
      const node = resolve(part);
      if (!node || seen.has(node) || depth > MAX_DEPTH) return;
      seen.add(node);
      for (const child of Array.isArray(node.allOf) ? node.allOf : []) visit(child, depth + 1);
      nodes.push(node);
    };
    visit(value, 0);
    return nodes;
  };
  const properties = (value: unknown): Record<string, Node> => {
    const merged: Record<string, Node> = {};
    for (const node of composed(value)) {
      for (const [name, property] of Object.entries(isNode(node.properties) ? node.properties : {})) {
        const resolved = resolve(property);
        if (resolved) merged[name] = resolved;
      }
    }
    return merged;
  };
  /** The fields a node requires, with its `allOf` parts'. */
  const required = (value: unknown): Set<string> => new Set(composed(value).flatMap(node => strings(node.required) ?? []));
  return { resolve, properties, required };
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string') ? value as string[] : undefined;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
/** `{ [key]: value }`, or nothing when `value` is undefined. */
const present = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : { [key]: value } as Record<K, V>;
/** The numbers of a non-empty list, or undefined when anything in it is not one. */
const numbers = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed: number[] = [];
  for (const item of value) {
    const parsedItem = number(item);
    if (parsedItem === undefined) return undefined;
    parsed.push(parsedItem);
  }
  return parsed;
};
const positive = (value: unknown): number | undefined => {
  const parsed = number(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
};
/** A dimension's limits: bounds, a step, and the only values it takes (an `enum`, or a `const`). */
const range = (node: Node | undefined): Range => {
  const fixed = number(node?.const);
  return {
    ...present('min', number(node?.minimum)),
    ...present('max', number(node?.maximum)),
    ...present('multipleOf', positive(node?.multipleOf)),
    ...present('values', fixed !== undefined ? [fixed] : numbers(node?.enum)),
  };
};

/** An image model's request fields from its Runware schema, or null when it has no image task. */
export function runwareImageSchema(document: unknown): RunwareImageSchema | null {
  if (!isNode(document)) return null;
  const { resolve, properties, required } = resolver(document);
  const components = isNode(document.components) && isNode(document.components.schemas) ? document.components.schemas : undefined;
  const body = resolve(components?.RequestBody);
  const taskNode = body?.type === 'array' ? body.items : body;
  const task = properties(taskNode);
  const requiredFields = required(taskNode);
  if (resolve(task.taskType)?.const !== undefined && resolve(task.taskType)?.const !== 'imageInference') return null;
  if (!task.positivePrompt && !task.inputs) return null;
  const settings = properties(task.settings);
  const inputs = properties(task.inputs);
  const referenceImages = resolve(inputs.referenceImages);
  return {
    fields: new Set(Object.keys(task)),
    settings: new Set(Object.keys(settings)),
    inputs: new Set(Object.keys(inputs)),
    ...present('qualities', strings(settings.quality?.enum)),
    ...present('resolutions', strings(task.resolution?.enum)),
    ...present('backgrounds', strings(settings.background?.enum)),
    ...present('outputFormats', strings(task.outputFormat?.enum)),
    width: range(task.width),
    height: range(task.height),
    sizeRequired: requiredFields.has('width') || requiredFields.has('height'),
    ...present('maxResults', number(task.numberResults?.maximum)),
    ...present('maxReferenceImages', number(referenceImages?.maxItems)),
  };
}
