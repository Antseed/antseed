/**
 * Host-constructed prompt envelopes (SPEC section 6.1). The guest only names a
 * model and, depending on the mode, adds text; the host builds the request.
 */
import {
  ABI_ERR,
  ENV_MODE_INT,
  MODE_CAPABILITIES,
  resolveUpstreamAuthPolicy,
  type AbiErrCode,
  type EffectiveParamsV1,
  type EnvModeInt,
  type InjectedBytesBucket,
  type PromptBindingV1,
  type PromptEnvelopeMode,
  type SealedBuyerRequest,
  type TlsUpstreamTarget,
  type UpstreamApiFormat,
  type WorkloadPolicyManifestV1,
} from '../types.js';
import { DuplicateJsonKeyError, canonicalJcs, parseJsonBytesStrict, utf8Bytes } from '../crypto/canonical.js';
import { estimateBuyerVisibleTokens, matchesAdvertisedModel, type ModelAliasMap } from './anti-decoy.js';

type JsonObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Buyer request
// ---------------------------------------------------------------------------

/** Supported buyer endpoints; each speaks its provider's native format. */
export const BUYER_API_FORMATS = {
  '/v1/messages': 'anthropic',
  '/v1/chat/completions': 'openai',
  '/v1/responses': 'openai',
} as const satisfies Record<string, UpstreamApiFormat>;
export type BuyerApiPath = keyof typeof BUYER_API_FORMATS;

export interface ParsedBuyerRequest extends SealedBuyerRequest {
  readonly path: BuyerApiPath;
  readonly apiFormat: UpstreamApiFormat;
  /** The whole parsed body. Forwarding starts from it and ends at the endpoint's field allowlist. */
  readonly rawBody: Readonly<JsonObject>;
}

export class BuyerRequestError extends Error {
  override readonly name = 'BuyerRequestError';
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** An optional field: absent and `null` are the same, any other type is an error. */
function optional<T>(body: JsonObject, key: string, check: (v: unknown) => v is T): T | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (!check(value)) throw new BuyerRequestError(`invalid "${key}"`);
  return value;
}
const isNumber = (v: unknown): v is number => typeof v === 'number';
const isString = (v: unknown): v is string => typeof v === 'string';
const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const isTokenLimit = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isAny = (_v: unknown): _v is unknown => true;
const isStop = (v: unknown): v is string | string[] => isString(v) || (isArray(v) && v.every(isString));

/** Every parameter that can weaken a request, with provider spellings normalised. */
export interface RequestParams {
  readonly maxTokens?: number | undefined;
  readonly temperature?: number | undefined;
  readonly topP?: number | undefined;
  readonly stop?: readonly string[] | undefined;
  readonly thinking?: unknown;
  readonly reasoningEffort?: string | undefined;
  readonly tools?: readonly unknown[] | undefined;
  readonly toolChoice?: unknown;
  readonly responseFormat?: unknown;
}

const TOKEN_LIMIT_ALIASES = ['max_completion_tokens', 'max_tokens', 'max_output_tokens'];
const STOP_ALIASES = ['stop', 'stop_sequences'];

/** Two spellings of one parameter must agree; otherwise it is unclear which one was audited. */
function readAliases<T>(keys: readonly string[], read: (key: string) => T | undefined): T | undefined {
  const values = keys.map(read).filter((v): v is T & {} => v !== undefined && v !== null);
  if (new Set(values.map((v) => canonicalJcs(v))).size > 1) throw new BuyerRequestError(`conflicting "${keys.join('" / "')}"`);
  return values[0];
}

/** Used on the buyer's body and again on the outbound body, so both are read the same way. */
function readParams(body: JsonObject, path: BuyerApiPath): RequestParams {
  let reasoningEffort: string | undefined;
  let responseFormat: unknown;
  if (path === '/v1/messages') {
    const outputConfig = optional(body, 'output_config', isObject) ?? {};
    reasoningEffort = optional(outputConfig, 'effort', isString);
    responseFormat = optional(outputConfig, 'format', isAny);
  } else if (path === '/v1/chat/completions') {
    reasoningEffort = optional(body, 'reasoning_effort', isString);
    responseFormat = optional(body, 'response_format', isAny);
  } else {
    reasoningEffort = optional(optional(body, 'reasoning', isObject) ?? {}, 'effort', isString);
    responseFormat = optional(optional(body, 'text', isObject) ?? {}, 'format', isAny);
  }
  const stop = readAliases(STOP_ALIASES, (key) => {
    const value = optional(body, key, isStop);
    return isString(value) ? [value] : value?.length === 0 ? undefined : value;
  });
  const params: RequestParams = {
    maxTokens: readAliases(TOKEN_LIMIT_ALIASES, (key) => optional(body, key, isTokenLimit)),
    temperature: optional(body, 'temperature', isNumber),
    topP: optional(body, 'top_p', isNumber),
    stop,
    thinking: optional(body, 'thinking', isAny),
    reasoningEffort,
    tools: optional(body, 'tools', isArray),
    toolChoice: optional(body, 'tool_choice', isAny),
    responseFormat,
  };
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
}

/** System messages of a chat request stay in `messages`, at the positions the buyer chose. */
function readPayload(body: JsonObject, path: BuyerApiPath): { messages: unknown; system: unknown } {
  if (path === '/v1/messages') return { messages: body.messages, system: optional(body, 'system', isAny) };
  if (path === '/v1/chat/completions') return { messages: body.messages, system: undefined };
  return {
    messages: isString(body.input) ? [{ role: 'user', content: body.input }] : body.input,
    system: optional(body, 'instructions', isString),
  };
}

/** Throws `DuplicateJsonKeyError` (RT-04), `SyntaxError` or `BuyerRequestError`. */
export function parseBuyerRequest(rawBodyBytes: Uint8Array, path: string): ParsedBuyerRequest {
  if (!Object.hasOwn(BUYER_API_FORMATS, path)) throw new BuyerRequestError('unsupported path');
  const apiPath = path as BuyerApiPath;
  const body = parseJsonBytesStrict(rawBodyBytes);
  if (!isObject(body)) throw new BuyerRequestError('body must be a JSON object');
  const canonicalModel = body.model;
  if (!isString(canonicalModel) || canonicalModel === '') throw new BuyerRequestError('missing "model"');

  const { messages, system: buyerSystem } = readPayload(body, apiPath);
  if (!isArray(messages) || messages.length === 0 || !messages.every(isObject)) {
    throw new BuyerRequestError('messages must be a non-empty array of objects');
  }
  const params = readParams(body, apiPath);
  const buyerInputBytes = utf8Bytes(canonicalJcs({ system: buyerSystem, messages, tools: params.tools })).length;

  return deepFreeze({
    canonicalModel,
    messages,
    ...(buyerSystem === undefined ? {} : { buyerSystem }),
    buyerInputBytes,
    buyerVisibleFreshInputTokens: estimateBuyerVisibleTokens(buyerInputBytes),
    ...(params as Pick<SealedBuyerRequest, keyof RequestParams>),
    stream: optional(body, 'stream', isBoolean) ?? false,
    path: apiPath,
    apiFormat: BUYER_API_FORMATS[apiPath],
    rawBody: body,
  });
}

// ---------------------------------------------------------------------------
// Envelope building
// ---------------------------------------------------------------------------

export function bucketInjectedBytes(bytes: number): InjectedBytesBucket {
  if (bytes <= 0) return '0';
  if (bytes <= 1024) return '1-1kb';
  if (bytes <= 8192) return '1-8kb';
  if (bytes <= 32768) return '8-32kb';
  return '32kb+';
}

/** Refuses the envelope; the guest sees `errno`. */
export class PromptEnvelopeError extends Error {
  override readonly name = 'PromptEnvelopeError';
  constructor(readonly errno: Exclude<AbiErrCode, 0>, reason: string) {
    super(reason);
  }
}
const violation = (reason: string): never => {
  throw new PromptEnvelopeError(ABI_ERR.ERR_ENVELOPE_VIOLATION, reason);
};

export type EnvelopePolicy = Pick<
  WorkloadPolicyManifestV1,
  'executionMode' | 'egressClass' | 'maxInjectedSystemBytes' | 'maxInjectedContextBytes' | 'maxTotalInjectedBytes'
>;

export interface BuildEnvelopeInput {
  envBytes: Uint8Array;
  envMode: EnvModeInt;
  buyer: ParsedBuyerRequest;
  advertisedService: string;
  policy: EnvelopePolicy;
  /** The upstream behind the guest's `profile_id`; the envelope must name the same one. */
  upstream: Pick<TlsUpstreamTarget, 'upstreamId' | 'apiFormat' | 'credentialClass' | 'enforcesStatelessStoreFalse'>;
  aliasMap: ModelAliasMap;
  /** Whether this call asks the upstream for SSE. */
  stream: boolean;
}

export interface BuiltUpstreamRequest {
  upstreamId: string;
  path: BuyerApiPath;
  bodyBytes: Buffer;
  requestedModel: string;
  promptBinding: PromptBindingV1;
}

const ENVELOPE_KEYS: Readonly<Record<PromptEnvelopeMode, readonly string[]>> = {
  PASS_THROUGH_EXACT: ['upstreamId', 'targetModel'],
  PREFIX_AUGMENT: ['upstreamId', 'targetModel', 'systemPrefix', 'ragBlocks', 'maxTokens', 'temperature'],
  AGENT_TRANSFORMED: [
    'upstreamId', 'targetModel', 'system', 'messages', 'maxTokens', 'temperature', 'topP', 'thinking',
    'stop', 'reasoningEffort', 'tools', 'toolChoice', 'responseFormat',
  ],
};

/** Throws `PromptEnvelopeError`; deterministic for the same input. */
export function buildUpstreamPromptEnvelope(input: BuildEnvelopeInput): BuiltUpstreamRequest {
  const { buyer, policy, upstream, advertisedService, aliasMap } = input;
  const mode = (Object.keys(ENV_MODE_INT) as PromptEnvelopeMode[]).find((m) => ENV_MODE_INT[m] === input.envMode);
  if (!mode) throw new PromptEnvelopeError(ABI_ERR.ERR_INVALID_ARG, 'unknown env_mode');
  if (!MODE_CAPABILITIES[policy.executionMode].allowedEnvelopeModes.includes(mode)) {
    throw new PromptEnvelopeError(ABI_ERR.ERR_EPERM, `${mode} is not allowed in ${policy.executionMode}`);
  }

  const spec = parseEnvelope(input.envBytes);
  for (const key of Object.keys(spec)) {
    if (mode === 'AGENT_TRANSFORMED' && key === 'store' && spec.store === false) continue; // already forced
    if (!ENVELOPE_KEYS[mode].includes(key)) violation(`envelope field not allowed in ${mode}`);
  }
  const { upstreamId, targetModel } = spec;
  if (!isString(upstreamId) || !isString(targetModel) || targetModel === '') {
    return violation('upstreamId and targetModel must be strings');
  }
  if (upstreamId !== upstream.upstreamId) {
    throw new PromptEnvelopeError(ABI_ERR.ERR_INVALID_ARG, 'upstreamId does not match profile_id');
  }
  if (mode === 'AGENT_TRANSFORMED') return buildAgentRequest(input, spec, targetModel);
  if (mode === 'PASS_THROUGH_EXACT' && !matchesAdvertisedModel(targetModel, advertisedService, aliasMap)) {
    violation('targetModel does not serve the advertised service');
  }

  const sameApi = upstream.apiFormat === buyer.apiFormat;
  if (!sameApi && policy.executionMode === 'mode_a_open_reseller') violation('a reseller may not translate requests');
  const path: BuyerApiPath = sameApi ? buyer.path : translatedPath(upstream.apiFormat);
  const body = sameApi ? { ...buyer.rawBody } : translateBody(buyer, upstream.apiFormat);
  body.model = targetModel;

  let injectedBytes = 0;
  if (mode === 'PREFIX_AUGMENT') {
    const prefix = parsePrefixSpec(spec, buyer, policy);
    injectedBytes = prefix.injectedBytes;
    prependSystem(body, path, prefix.texts);
    // A temperature the buyer chose is kept.
    if (prefix.temperature !== undefined && buyer.temperature === undefined) body.temperature = prefix.temperature;
    carryLimits(body, path, prefix.maxTokens, buyer.stop);
  } else {
    carryLimits(body, path, buyer.maxTokens, buyer.stop);
  }
  const outbound = finishOutboundBody(body, path, input.stream);

  // Covers parameters the endpoint's allowlist has no field for: refused, never dropped silently.
  const sent = readParams(outbound, path);
  const weakened = evaluateParamPreservation(buyer, sent);
  if (weakened.length > 0) violation(`cannot preserve the buyer's ${weakened.join(', ')}`);
  const payload = auditPayload(buyer, outbound, path);
  if (!payload.buyerPayloadPreserved) violation('cannot preserve the buyer\'s messages');

  return {
    upstreamId,
    path,
    bodyBytes: utf8Bytes(JSON.stringify(outbound)), // keeps the buyer's key order
    requestedModel: targetModel,
    promptBinding: {
      envelopeMode: mode,
      ...payload,
      exactPassthrough: mode === 'PASS_THROUGH_EXACT' && sameApi,
      paramsDowngraded: false,
      effectiveParams: effectiveParams(sent, upstream),
      injectedBytesBucket: bucketInjectedBytes(injectedBytes),
    },
  };
}

function parseEnvelope(envBytes: Uint8Array): JsonObject {
  let spec: unknown;
  try {
    spec = parseJsonBytesStrict(envBytes);
  } catch (error) {
    const reason = error instanceof DuplicateJsonKeyError ? 'duplicate key in envelope' : 'envelope is not strict JSON';
    throw new PromptEnvelopeError(ABI_ERR.ERR_INVALID_ARG, reason);
  }
  return isObject(spec) ? spec : violation('envelope must be an object');
}

function effectiveParams(p: RequestParams, upstream: BuildEnvelopeInput['upstream']): EffectiveParamsV1 {
  return {
    ...(p.maxTokens === undefined ? {} : { maxTokens: p.maxTokens }),
    ...(p.temperature === undefined ? {} : { temperature: p.temperature }),
    ...(p.topP === undefined ? {} : { topP: p.topP }),
    ...(p.stop === undefined ? {} : { stop: [...p.stop] }),
    thinkingEnabled: isThinkingEnabled(p.thinking),
    ...(p.reasoningEffort === undefined ? {} : { reasoningEffort: p.reasoningEffort }),
    toolsCount: p.tools?.length ?? 0,
    hasResponseFormat: p.responseFormat !== undefined,
    storeDisabled: resolveUpstreamAuthPolicy(upstream).enforcesStateless,
  };
}

const isThinkingEnabled = (thinking: unknown): boolean => isObject(thinking) && thinking.type !== 'disabled';

// ---------------------------------------------------------------------------
// Parameter preservation
// ---------------------------------------------------------------------------

const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Efforts below every provider's default. */
const REDUCED_EFFORTS = ['none', 'minimal', 'low'];

/**
 * The one definition of "weaker than the buyer asked for", for every envelope
 * mode. Returns the names of the weakened parameters. `null` as a token limit is
 * what a guest may write; it is never a valid way to keep the buyer's limit.
 */
export function evaluateParamPreservation(
  buyer: RequestParams,
  sent: Omit<RequestParams, 'maxTokens'> & { readonly maxTokens?: number | null | undefined },
): Array<keyof RequestParams> {
  const changed = (wanted: unknown, got: unknown): boolean =>
    wanted !== undefined && (got === undefined || canonicalJcs(wanted) !== canonicalJcs(got));
  const sorted = (stop: readonly string[] | undefined) => [...new Set(stop)].sort();
  const refusesTools = (choice: unknown): boolean => choice === 'none' || (isObject(choice) && choice.type === 'none');

  const weakened: Record<keyof RequestParams, boolean> = {
    // An omitted limit means "no limit", so introducing one is as much a downgrade as lowering one.
    maxTokens: sent.maxTokens === null || (sent.maxTokens ?? Infinity) < (buyer.maxTokens ?? Infinity),
    temperature: changed(buyer.temperature, sent.temperature),
    topP: changed(buyer.topP, sent.topP),
    // A stop sequence the buyer did not ask for cuts the answer short.
    stop: canonicalJcs(sorted(buyer.stop)) !== canonicalJcs(sorted(sent.stop)),
    thinking: isThinkingEnabled(buyer.thinking)
      ? changed(buyer.thinking, sent.thinking)
      : buyer.thinking === undefined && sent.thinking !== undefined && !isThinkingEnabled(sent.thinking),
    reasoningEffort: buyer.reasoningEffort === undefined
      ? REDUCED_EFFORTS.includes(sent.reasoningEffort ?? '')
      : buyer.reasoningEffort !== sent.reasoningEffort
        && !(EFFORT_ORDER.includes(buyer.reasoningEffort)
          && EFFORT_ORDER.indexOf(sent.reasoningEffort ?? '') > EFFORT_ORDER.indexOf(buyer.reasoningEffort)),
    tools: changed(buyer.tools, sent.tools),
    toolChoice: buyer.toolChoice === undefined
      ? (buyer.tools?.length ?? 0) > 0 && refusesTools(sent.toolChoice)
      : changed(buyer.toolChoice, sent.toolChoice),
    responseFormat: changed(buyer.responseFormat, sent.responseFormat),
  };
  return (Object.keys(weakened) as Array<keyof RequestParams>).filter((name) => weakened[name]);
}

// ---------------------------------------------------------------------------
// Outbound body
// ---------------------------------------------------------------------------

/** Everything an upstream may be sent. The last step of every envelope mode drops the rest. */
const OUTBOUND_FIELDS: Readonly<Record<BuyerApiPath, readonly string[]>> = {
  '/v1/messages': [
    'model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p', 'stop_sequences', 'thinking', 'tools',
    'tool_choice', 'stream',
  ],
  '/v1/chat/completions': [
    'model', 'messages', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop', 'reasoning_effort',
    'tools', 'tool_choice', 'response_format', 'stream', 'stream_options', 'store',
  ],
  '/v1/responses': [
    'model', 'input', 'instructions', 'max_output_tokens', 'temperature', 'top_p', 'reasoning', 'tools', 'tool_choice',
    'text', 'stream', 'store',
  ],
};

/** Decides the transport fields, whatever the buyer or guest asked for, then applies the allowlist. */
function finishOutboundBody(source: JsonObject, path: BuyerApiPath, stream: boolean): JsonObject {
  const body = Object.fromEntries(Object.entries(source).filter(
    ([key, value]) => value !== undefined && key !== 'store' && key !== 'stream_options' && OUTBOUND_FIELDS[path].includes(key),
  ));
  if (stream || 'stream' in body) body.stream = stream;
  // Anthropic's Messages API rejects an unknown `store` field. Always sent to OpenAI-style APIs; whether
  // the upstream honours it is a separate question, answered by `effectiveParams.storeDisabled`.
  if (BUYER_API_FORMATS[path] === 'openai') body.store = false;
  // Without this, chat SSE carries no authoritative usage. The Responses API always sends it.
  if (path === '/v1/chat/completions' && stream) body.stream_options = { include_usage: true };
  return body;
}

/** Puts the token limit and stop sequences under the endpoint's own names; an unchanged body stays as it is. */
function carryLimits(
  body: JsonObject, path: BuyerApiPath, maxTokens: number | undefined, stop: readonly string[] | undefined,
): void {
  const native = TOKEN_LIMIT_ALIASES.filter((key) => OUTBOUND_FIELDS[path].includes(key));
  const present = native.filter((key) => body[key] !== undefined && body[key] !== null);
  if (maxTokens !== undefined && (present.length === 0 || present.some((key) => body[key] !== maxTokens))) {
    for (const key of TOKEN_LIMIT_ALIASES) delete body[key];
    body[present[0] ?? native[0]!] = maxTokens;
  }
  const stopKey = STOP_ALIASES.find((key) => OUTBOUND_FIELDS[path].includes(key));
  if (stop !== undefined && stopKey !== undefined) body[stopKey] ??= stop;
}

// ---------------------------------------------------------------------------
// PREFIX_AUGMENT
// ---------------------------------------------------------------------------

function parsePrefixSpec(spec: JsonObject, buyer: SealedBuyerRequest, policy: EnvelopePolicy) {
  const { systemPrefix, ragBlocks, maxTokens, temperature } = spec;
  if (systemPrefix !== undefined && !isString(systemPrefix)) return violation('systemPrefix must be a string');
  if (ragBlocks !== undefined && !isArray(ragBlocks)) return violation('ragBlocks must be an array');
  const contexts = (ragBlocks ?? []).map((block): string => {
    if (!isObject(block) || Object.keys(block).some((k) => k !== 'source' && k !== 'content')) {
      return violation('ragBlocks entries take only source and content');
    }
    if (block.source !== 'sealed_kb' && block.source !== 'static_asset') return violation('unknown ragBlocks source');
    return isString(block.content) ? block.content : violation('ragBlocks content must be a string');
  });
  // Omitted: the buyer's limit, or no limit, stays. `null` is not an omission.
  const limit = maxTokens === undefined ? buyer.maxTokens : isTokenLimit(maxTokens) ? maxTokens : null;
  if (limit === null || evaluateParamPreservation({ maxTokens: buyer.maxTokens }, { maxTokens: limit }).length > 0) {
    return violation('maxTokens is not a limit at or above the buyer\'s');
  }
  if (temperature !== undefined && !isNumber(temperature)) return violation('temperature must be a number');

  const systemBytes = utf8Bytes(systemPrefix ?? '').length;
  const contextBytes = contexts.reduce((sum, text) => sum + utf8Bytes(text).length, 0);
  if (systemBytes > policy.maxInjectedSystemBytes) violation('systemPrefix exceeds maxInjectedSystemBytes');
  if (contextBytes > policy.maxInjectedContextBytes) violation('ragBlocks exceed maxInjectedContextBytes');
  if (systemBytes + contextBytes > policy.maxTotalInjectedBytes) violation('envelope exceeds maxTotalInjectedBytes');
  return {
    texts: [systemPrefix ?? '', ...contexts].filter((text) => text !== ''),
    injectedBytes: systemBytes + contextBytes,
    maxTokens: limit,
    temperature,
  };
}

/** Puts the texts in front of the buyer's system prompt; buyer messages are not touched. */
function prependSystem(body: JsonObject, path: BuyerApiPath, texts: readonly string[]): void {
  if (texts.length === 0) return;
  if (path === '/v1/messages') {
    const block = (text: string) => ({ type: 'text', text });
    const { system } = body;
    const own = isString(system) ? (system === '' ? [] : [block(system)]) : isArray(system) ? system : [];
    body.system = [...texts.map(block), ...own];
  } else if (path === '/v1/chat/completions') {
    const messages = body.messages as unknown[];
    body.messages = [...texts.map((content) => ({ role: 'system', content })), ...messages];
  } else {
    body.instructions = [...texts, ...(isString(body.instructions) ? [body.instructions] : [])].join('\n\n');
  }
}

// ---------------------------------------------------------------------------
// Translation between the two message APIs (failover to another provider)
// ---------------------------------------------------------------------------

const translatedPath = (format: UpstreamApiFormat): BuyerApiPath =>
  format === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';

const isTextOnly = (content: unknown): boolean => isString(content) || (isArray(content) && content.every(
  (part) => isObject(part) && part.type === 'text' && isString(part.text) && Object.keys(part).length === 2,
));

/**
 * Text conversations only. Anything without an exact counterpart is refused, so
 * a failover can never weaken a request unnoticed.
 */
function translateBody(buyer: ParsedBuyerRequest, target: UpstreamApiFormat): JsonObject {
  if (buyer.path === '/v1/responses') return violation('Responses API requests cannot be translated');
  const known = target === 'openai'
    ? ['model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p', 'stream', 'stop_sequences']
    : ['model', 'messages', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stream', 'stream_options', 'store', 'stop'];
  if (Object.keys(buyer.rawBody).some((key) => !known.includes(key))) violation('request has untranslatable parameters');

  const system: unknown[] = [];
  const messages: JsonObject[] = [];
  if (buyer.buyerSystem !== undefined) system.push(buyer.buyerSystem);
  for (const message of buyer.messages as readonly JsonObject[]) {
    if (Object.keys(message).some((k) => k !== 'role' && k !== 'content')) violation('untranslatable message field');
    const isSystem = message.role === 'system' || message.role === 'developer';
    if (isSystem && messages.length === 0 && target === 'anthropic') system.push(message.content);
    else if (message.role === 'user' || message.role === 'assistant') messages.push({ ...message });
    else violation('untranslatable message role');
  }
  if (![...system, ...messages.map((m) => m.content)].every(isTextOnly)) violation('only text can be translated');

  const body: JsonObject = {};
  if (target === 'anthropic') {
    if (buyer.maxTokens === undefined) violation('the Anthropic API requires a token limit');
    if (system.length > 0) {
      body.system = system.flatMap((s) => (isString(s) ? [{ type: 'text', text: s }] : (s as unknown[])));
    }
    body.messages = messages;
    if (buyer.stop !== undefined) body.stop_sequences = buyer.stop;
    body.max_tokens = buyer.maxTokens;
  } else {
    body.messages = [...system.map((content) => ({ role: 'system', content })), ...messages];
    if (buyer.stop !== undefined) body.stop = buyer.stop;
    if (buyer.maxTokens !== undefined) body.max_completion_tokens = buyer.maxTokens;
  }
  if (buyer.temperature !== undefined) body.temperature = buyer.temperature;
  if (buyer.topP !== undefined) body.top_p = buyer.topP;
  return body;
}

// ---------------------------------------------------------------------------
// AGENT_TRANSFORMED
// ---------------------------------------------------------------------------

const MESSAGE_KEYS = ['role', 'content', 'name', 'tool_calls', 'tool_call_id'];
/** Inline content only: a URL block would make the upstream fetch an address chosen by the guest. */
const INLINE_BLOCK_TYPES = ['text', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking'];
/** Tools that run on the caller's side, unlike built-in web search and similar. */
const CALLER_TOOL_TYPES: readonly unknown[] = [undefined, 'custom', 'function'];

function buildAgentRequest(input: BuildEnvelopeInput, spec: JsonObject, targetModel: string): BuiltUpstreamRequest {
  const { buyer, policy, upstream } = input;
  const messages = spec.messages;
  if (!isArray(messages) || messages.length === 0) return violation('messages must be a non-empty array');
  const typed = messages.map((m): JsonObject => {
    if (!isObject(m) || !isString(m.role) || Object.keys(m).some((k) => !MESSAGE_KEYS.includes(k))) {
      return violation('malformed message');
    }
    return m;
  });
  const check = <T>(key: string, is: (v: unknown) => v is T): T | undefined => {
    const value = spec[key];
    if (value !== undefined && !is(value)) violation(`invalid ${key}`);
    return value as T | undefined;
  };
  const system = check('system', isString);
  // Scalars the guest leaves out keep the buyer's values. A `null` limit keeps them too, but counts as a downgrade.
  const maxTokens = (spec.maxTokens === null ? undefined : check('maxTokens', isTokenLimit)) ?? buyer.maxTokens;
  const temperature = check('temperature', isNumber) ?? buyer.temperature;
  const topP = check('topP', isNumber) ?? buyer.topP;
  const guestStop = check('stop', isStop);
  const stop = guestStop === undefined ? buyer.stop : isString(guestStop) ? [guestStop] : guestStop;
  const thinking = check('thinking', isObject);
  const reasoningEffort = check('reasoningEffort', isString);
  const tools = check('tools', isArray);
  const { toolChoice, responseFormat } = spec;
  if (policy.egressClass !== 'external_tools') assertNoThirdPartyEgress(typed, tools ?? [], buyer);

  const anthropic = upstream.apiFormat === 'anthropic';
  const path = translatedPath(upstream.apiFormat);
  const body: JsonObject = { model: targetModel, temperature, top_p: topP, tools, tool_choice: toolChoice };
  if (anthropic) {
    if (maxTokens === undefined) violation('the Anthropic API requires maxTokens');
    if (reasoningEffort !== undefined || responseFormat !== undefined) {
      violation('the Messages allowlist has no field for reasoningEffort or responseFormat');
    }
    Object.assign(body, { system, messages: typed, max_tokens: maxTokens, stop_sequences: stop, thinking });
  } else {
    if (thinking !== undefined) violation('thinking has no OpenAI counterpart');
    Object.assign(body, {
      messages: system === undefined ? typed : [{ role: 'system', content: system }, ...typed],
      max_completion_tokens: maxTokens,
      stop,
      reasoning_effort: reasoningEffort,
      response_format: responseFormat,
    });
  }
  const outbound = finishOutboundBody(body, path, input.stream);
  const sent = readParams(outbound, path);
  const weakened = evaluateParamPreservation(buyer, spec.maxTokens === null ? { ...sent, maxTokens: null } : sent);
  const payload = auditPayload(buyer, outbound, path);
  const guestTextBytes = utf8Bytes((system ?? '') + typed.map((m) => textOf(m.content)).join('')).length;
  const buyerTextBytes = utf8Bytes(
    textOf(buyer.buyerSystem) + (buyer.messages as readonly JsonObject[]).map((m) => textOf(m.content)).join(''),
  ).length;
  return {
    upstreamId: upstream.upstreamId,
    path,
    bodyBytes: utf8Bytes(canonicalJcs(outbound)),
    requestedModel: targetModel,
    promptBinding: {
      envelopeMode: 'AGENT_TRANSFORMED',
      ...payload,
      exactPassthrough: false,
      paramsDowngraded: weakened.length > 0,
      effectiveParams: effectiveParams(sent, upstream),
      injectedBytesBucket: bucketInjectedBytes(guestTextBytes - (payload.buyerTextOrderedPreserved ? buyerTextBytes : 0)),
    },
  };
}

/** Without declared external egress, the request may not make the upstream contact anyone else. */
function assertNoThirdPartyEgress(messages: readonly JsonObject[], tools: readonly unknown[], buyer: SealedBuyerRequest): void {
  const buyerMessages = new Set(buyer.messages.map((m) => canonicalJcs(m)));
  const buyerTools = new Set((buyer.tools ?? []).map((t) => canonicalJcs(t)));
  const isInline = (content: unknown): boolean => content === undefined || content === null || isString(content)
    || (isArray(content) && content.every((block) => isObject(block)
      && INLINE_BLOCK_TYPES.includes(String(block.type))
      && (block.type !== 'tool_result' || isInline(block.content))));
  for (const message of messages) {
    if (!isInline(message.content) && !buyerMessages.has(canonicalJcs(message))) violation('non-inline message content');
  }
  for (const tool of tools) {
    if (!isObject(tool)) violation('malformed tool');
    else if (!CALLER_TOOL_TYPES.includes(tool.type) && !buyerTools.has(canonicalJcs(tool))) {
      violation('upstream-side tools need external_tools egress');
    }
  }
}

function textOf(content: unknown): string {
  if (isString(content)) return content;
  if (!isArray(content)) return '';
  return content.map((part) => (isObject(part) && isString(part.text) ? part.text : '')).join('');
}

// ---------------------------------------------------------------------------
// Buyer payload audit
// ---------------------------------------------------------------------------

type PayloadAudit = Pick<PromptBindingV1, 'buyerPayloadExactMatch' | 'buyerTextOrderedPreserved' | 'buyerPayloadPreserved'>;

const isSystemRole = (message: JsonObject): boolean => message.role === 'system' || message.role === 'developer';
const textBlocks = (content: unknown): string[] =>
  isArray(content) ? content.map((part) => textOf([part])).filter((text) => text !== '') : isString(content) ? [content] : [];

/** Compares what the upstream is sent with what the buyer wrote. */
function auditPayload(buyer: SealedBuyerRequest, outbound: JsonObject, path: BuyerApiPath): PayloadAudit {
  const { messages: sent, system } = readPayload(outbound, path);
  const messages = sent as readonly JsonObject[];
  const buyerPayloadExactMatch = canonicalJcs({ system: buyer.buyerSystem, messages: buyer.messages })
    === canonicalJcs({ system, messages });
  const buyerPayloadPreserved = buyerPayloadExactMatch || areMessagesPreserved(buyer, system, messages);
  return {
    buyerPayloadExactMatch,
    buyerTextOrderedPreserved: buyerPayloadPreserved || isTextPreserved(buyer, textOf(system), messages),
    buyerPayloadPreserved,
  };
}

/**
 * Whole messages, in order. Text wrapped into a longer message does not count:
 * the words around it can reverse its meaning.
 */
function areMessagesPreserved(buyer: SealedBuyerRequest, system: unknown, messages: readonly JsonObject[]): boolean {
  // A string and a single text block are the same content in both APIs.
  const shape = (m: JsonObject): string =>
    canonicalJcs({ ...m, content: isString(m.content) ? [{ type: 'text', text: m.content }] : m.content });
  const systemTexts = [system, ...messages.filter(isSystemRole).map((m) => m.content)].flatMap(textBlocks);
  // Whole blocks, or whole paragraphs where the API has only one system string.
  const inSystem = (content: unknown): boolean => textBlocks(content).every(
    (text) => systemTexts.some((own) => `\n\n${own}\n\n`.includes(`\n\n${text}\n\n`)),
  );
  if (!inSystem(buyer.buyerSystem)) return false;

  let cursor = 0;
  for (const message of buyer.messages as readonly JsonObject[]) {
    const wanted = shape(message);
    const at = messages.findIndex((m, i) => i >= cursor && shape(m) === wanted);
    if (at !== -1) cursor = at + 1;
    else if (!isSystemRole(message) || !isTextOnly(message.content) || !inSystem(message.content)) return false;
  }
  return true;
}

/** The weaker check: every buyer text occurs in order, unchanged but possibly inside a longer message of the same role. */
function isTextPreserved(buyer: SealedBuyerRequest, system: string, messages: readonly JsonObject[]): boolean {
  const buyerSystem = textOf(buyer.buyerSystem);
  if (!system.includes(buyerSystem) && !messages.some((m) => textOf(m.content).includes(buyerSystem))) return false;
  let cursor = 0;
  for (const message of buyer.messages as readonly JsonObject[]) {
    const text = textOf(message.content);
    const at = messages.findIndex((m, i) => i >= cursor && m.role === message.role && (
      canonicalJcs(m) === canonicalJcs(message)
      || (isTextOnly(message.content) && text !== '' && textOf(m.content).includes(text))));
    if (at === -1) {
      if (message.role === 'system' && text !== '' && system.includes(text)) continue;
      return false;
    }
    cursor = at + 1;
  }
  return true;
}
