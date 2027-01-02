/**
 * Host-audited response transforms (SPEC section 5.2). The guest picks an
 * operation; it never sees the sealed response and supplies no pattern or text.
 */
import {
  ABI_ERR,
  TRANSFORM_OP_ID,
  type EnvelopeWrapMetaV1,
  type HostTransformAudit,
} from '../types.js';
import { canonicalJcs, parseJsonBytesStrict, parseJsonStrict, utf8Bytes, utf8Decode } from '../crypto/canonical.js';
import { WasmSandboxError } from '../wasm/abi.js';

export type HostTransformResult =
  | { ok: true; responseBytes: Buffer; audit: HostTransformAudit }
  /** Recoverable: the sink stays open and the guest sees the errno. */
  | { ok: false; errno: typeof ABI_ERR.ERR_INVALID_ARG; reason: string };

const MAX_META_BYTES = 1024;
const MAX_CITATIONS = 16;
const DOC_ID_RE = /^[a-zA-Z0-9._:/-]{1,64}$/;

const invalid = (reason: string): HostTransformResult => ({ ok: false, errno: ABI_ERR.ERR_INVALID_ARG, reason });

/**
 * `upstreamBodyBytes` is the exact sealed body and `upstreamText` the assistant
 * text extracted from it. Throws `WasmSandboxError('TRANSFORM_CAP_EXCEEDED')`.
 */
export function applyHostTransform(
  opId: number,
  upstreamBodyBytes: Uint8Array,
  upstreamText: string,
  metaBytes: Uint8Array,
): HostTransformResult {
  switch (opId) {
    case TRANSFORM_OP_ID['envelope-wrap-v1']: return envelopeWrap(upstreamBodyBytes, metaBytes);
    case TRANSFORM_OP_ID['pii-redact-v1']: return piiRedact(upstreamBodyBytes, upstreamText, metaBytes);
    default: return invalid('unknown transform op');
  }
}

// ---------------------------------------------------------------------------
// envelope-wrap-v1
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isIntIn = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const isOneOf = (value: unknown, allowed: readonly string[]): boolean =>
  typeof value === 'string' && allowed.includes(value);
const hasOnlyKeys = (value: JsonObject, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

function isCitation(value: unknown): boolean {
  return isObject(value)
    && hasOnlyKeys(value, ['docId', 'chunkIndex', 'scoreBps'])
    && typeof value.docId === 'string' && DOC_ID_RE.test(value.docId)
    && isIntIn(value.chunkIndex, 0, Number.MAX_SAFE_INTEGER)
    && (value.scoreBps === undefined || isIntIn(value.scoreBps, 0, 10_000));
}

/** Closed schema: every string is an enum member or a restricted document id. */
export function isEnvelopeWrapMeta(value: unknown): value is EnvelopeWrapMetaV1 {
  if (!isObject(value)) return false;
  const { schemaVersion, routeClass, guardrailVerdict, confidenceBps, citations } = value;
  return hasOnlyKeys(value, ['schemaVersion', 'routeClass', 'guardrailVerdict', 'confidenceBps', 'citations'])
    && schemaVersion === 1
    && (routeClass === undefined || isOneOf(routeClass, ['fast', 'balanced', 'deep', 'fallback']))
    && (guardrailVerdict === undefined || isOneOf(guardrailVerdict, ['pass', 'flagged_sensitive', 'policy_bounded']))
    && (confidenceBps === undefined || isIntIn(confidenceBps, 0, 10_000))
    && (citations === undefined
      || (Array.isArray(citations) && citations.length <= MAX_CITATIONS && citations.every(isCitation)));
}

function envelopeWrap(body: Uint8Array, metaBytes: Uint8Array): HostTransformResult {
  if (metaBytes.length > MAX_META_BYTES) return invalid('metadata too large');
  let meta: unknown;
  try {
    meta = parseJsonBytesStrict(metaBytes);
  } catch {
    return invalid('metadata is not strict JSON');
  }
  if (!isEnvelopeWrapMeta(meta)) return invalid('metadata violates the closed EnvelopeWrapMetaV1 schema');
  return {
    ok: true,
    // The whole sealed body, so its SHA-256 still equals the receipt's `upstreamRespHash`.
    responseBytes: utf8Bytes(canonicalJcs({
      antseedEnvelopeVersion: 1, providerMeta: meta, upstreamContent: utf8Decode(body),
    })),
    audit: { op: 'envelope-wrap-v1', metaBytes: metaBytes.length },
  };
}

// ---------------------------------------------------------------------------
// pii-redact-v1
// ---------------------------------------------------------------------------

/** Applied in order. All quantifiers are bounded or unambiguous, so matching stays linear. */
const PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_SECRET]'], // includes sk-ant-*
  [/(?<![A-Za-z0-9])Bearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, '[REDACTED_SECRET]'],
  [/(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{8,}/g, '[REDACTED_SECRET]'],
  [/(?<![A-Za-z0-9])AKIA[A-Z0-9]{8,}/g, '[REDACTED_SECRET]'],
  [/[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}/g, '[REDACTED_EMAIL]'],
  [/(?<![0-9])[0-9]{3}-[0-9]{2}-[0-9]{4}(?![0-9])/g, '[REDACTED_SSN]'],
];
const DIGIT_RUN_RE = /[0-9](?:[ -]?[0-9]){12,}/g;

function isLuhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) d = d > 4 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

class Redactor {
  count = 0;
  redactedBytes = 0;

  redact(text: string): string {
    let out = text;
    for (const [pattern, label] of PATTERNS) out = out.replace(pattern, (match) => this.replaceWith(match, label));
    return out.replace(DIGIT_RUN_RE, (run) => this.redactCards(run));
  }

  private replaceWith(match: string, label: string): string {
    this.count++;
    this.redactedBytes += utf8Bytes(match).length;
    return label;
  }

  /** A card may sit next to other numbers, so every span of whole digit groups is tried. */
  private redactCards(run: string): string {
    const groups = [...run.matchAll(/[0-9]+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length, digits: m[0] }));
    let out = '';
    let copiedTo = 0;
    for (let i = 0; i < groups.length; i++) {
      let digits = '';
      for (let j = i; j < groups.length && digits.length < 19; j++) {
        digits += groups[j]!.digits;
        if (digits.length < 13 || digits.length > 19 || !isLuhnValid(digits)) continue;
        const { start } = groups[i]!;
        const { end } = groups[j]!;
        out += run.slice(copiedTo, start) + this.replaceWith(run.slice(start, end), '[REDACTED_CARD]');
        copiedTo = end;
        i = j;
        break;
      }
    }
    return out + run.slice(copiedTo);
  }
}

/**
 * Values the client and the upstream use to address the message. Changing one
 * would break the conversation, so they are never content.
 */
const PROTOCOL_FIELDS: ReadonlySet<string> = new Set([
  'id', 'model', 'type', 'role', 'object', 'finish_reason', 'stop_reason', 'stop_sequence', 'index', 'event',
  'tool_use_id', 'tool_call_id', 'call_id',
]);
/** Tool arguments are model output: a field called `id` in here is the model's text, not the protocol's. */
const TOOL_ARGUMENT_FIELDS: ReadonlySet<string> = new Set(['input', 'arguments']);

/** Copies the document with the content strings redacted. Object keys are never changed. */
function redactContent(value: unknown, redactor: Redactor, key: string, inArguments: boolean): unknown {
  if (typeof value === 'string') {
    return !inArguments && PROTOCOL_FIELDS.has(key) ? value : redactor.redact(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactContent(item, redactor, '', inArguments));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) =>
    [k, redactContent(v, redactor, k, inArguments || TOOL_ARGUMENT_FIELDS.has(k))]));
}

/** In an SSE transcript a secret can be split across events, where no pattern would see it. */
const SSE_FIELD_RE = /^(?:data|event|id|retry)?:/m;
const JSON_START_RE = /^\s*[[{"]/;

function piiRedact(body: Uint8Array, upstreamText: string, metaBytes: Uint8Array): HostTransformResult {
  if (metaBytes.length !== 0) return invalid('pii-redact-v1 takes no metadata');
  const source = utf8Decode(body);
  const redactor = new Redactor();
  let redacted: string;
  try {
    // Parsing first means that escapes such as \u0040 cannot hide a match.
    redacted = JSON.stringify(redactContent(parseJsonStrict(source), redactor, '', false));
  } catch {
    if (SSE_FIELD_RE.test(source) || JSON_START_RE.test(source)) {
      return invalid('pii-redact-v1 needs a buffered JSON response');
    }
    redacted = redactor.redact(source); // plain text; no upstream sends it, only a direct caller
  }

  const cap = Math.max(256, Math.floor(utf8Bytes(upstreamText).length * 0.25));
  if (redactor.redactedBytes > cap) {
    throw new WasmSandboxError('TRANSFORM_CAP_EXCEEDED', `${redactor.redactedBytes} bytes redacted, limit ${cap}`);
  }
  return {
    ok: true,
    // With nothing to redact, the upstream's own bytes, so the buyer can check them against `upstreamRespHash`.
    responseBytes: redactor.count === 0 ? Buffer.from(body) : utf8Bytes(redacted),
    audit: { op: 'pii-redact-v1', redactionCount: redactor.count, redactedBytes: redactor.redactedBytes },
  };
}
