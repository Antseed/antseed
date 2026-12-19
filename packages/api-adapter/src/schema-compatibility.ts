import { ANTHROPIC_STRICT_LIMITS, anthropicStrictSchemaCost } from './anthropic-json-schema.js';
import {
  endsWithMessagesAssistant,
  messagesOutputFormats,
  messagesToolSchema,
  openAIResponseFormat,
  REQUEST_NORMALIZERS,
  type CanonicalLlmRequest,
} from './canonical.js';
import { isOpenAIStrictSchema } from './openai-json-schema.js';
import type { ServiceApiProtocol } from './types.js';

export type SchemaProblem = { param: string; message: string };

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

/** A null result means no schema problem was reported. That includes native requests, which are the upstream's to
 * validate, and protocol pairs the adapter cannot translate: choose a supported pair first. */
export function assessSchemaCompatibility(
  body: Record<string, unknown>,
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
): SchemaProblem | null {
  return createSchemaCompatibilityChecker(body, from)?.(to) ?? null;
}

/** `assessSchemaCompatibility` for one request against several targets, normalizing it at most once.
 * Null when the request has no schema fields to check, so no target can report a problem. */
export function createSchemaCompatibilityChecker(
  body: Record<string, unknown>,
  from: ServiceApiProtocol,
): ((to: ServiceApiProtocol) => SchemaProblem | null) | null {
  const normalize = REQUEST_NORMALIZERS[from];
  if (!normalize) return null;
  // The same presence rules the full check applies, so no field it would reject is skipped here.
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const hasFormat = from === MESSAGES ? messagesOutputFormats(body).length > 0 : openAIResponseFormat(body, from) !== undefined;
  if (!hasTools && !hasFormat) return null;
  let normalized: CanonicalLlmRequest | undefined;
  return (to) => {
    if (from === to || (to !== CHAT && to !== RESPONSES && to !== MESSAGES)) return null;
    normalized ??= normalize(body);
    return assessCanonicalSchemas(body, normalized, from, to);
  };
}

/** Shared by routing and transformRequest, which has already normalized the request. */
export function assessCanonicalSchemas(
  body: Record<string, unknown>,
  request: CanonicalLlmRequest,
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
): SchemaProblem | null {
  // Normalization skips malformed formats. An explicit strict request must never
  // become a plain text request just because its schema is missing or unreadable.
  // Every Messages output format is strict, including the legacy beta field.
  const messagesFormats = from === MESSAGES ? messagesOutputFormats(body) : [];
  if (messagesFormats.length > 1) {
    return { param: 'output_format', message: 'Set either output_config.format or the legacy output_format, not both.' };
  }
  const [messagesFormat] = messagesFormats;
  if (!request.responseFormat && messagesFormat) {
    return { param: messagesFormat.param, message: 'A Messages output format requires a json_schema type and a schema object.' };
  }
  if (!request.responseFormat && from !== MESSAGES) {
    const format = openAIResponseFormat(body, from);
    if (format?.type === 'json_schema' && format.fields?.strict === true) {
      return { param: from === CHAT ? 'response_format' : 'text.format', message: 'Strict JSON output requires a schema object.' };
    }
  }
  const toolField = from === CHAT ? 'function.parameters' : from === RESPONSES ? 'parameters' : 'input_schema';
  // A strict tool is never sent with an empty schema in place of one strict mode cannot read or enforce.
  for (const tool of request.tools ?? []) {
    if (tool.strictIncompatible) {
      return {
        param: `tools[${tool.sourceIndex}].${toolField}`,
        message: tool.strictIncompatible === 'default'
          ? 'Responses makes this tool strict by default, and strict mode cannot enforce its schema.'
          : 'A strict tool requires a schema object.',
      };
    }
  }
  // Both OpenAI endpoints use the same schema dialect. Keep even unfamiliar keywords intact.
  if (from !== MESSAGES && to !== MESSAGES) return null;
  const used = { strictTools: 0, optionalParameters: 0, unionParameters: 0 };
  function check(schema: Record<string, unknown>, param: string): SchemaProblem | null {
    if (to !== MESSAGES) {
      return isOpenAIStrictSchema(schema) ? null : { param, message: 'OpenAI strict mode cannot enforce this schema.' };
    }
    if (schema.type !== 'object') return { param, message: 'Anthropic Messages requires an object schema at the root.' };
    const cost = anthropicStrictSchemaCost(schema);
    if (!cost) return { param, message: 'Anthropic Messages cannot enforce this schema.' };
    used.optionalParameters += cost.optionalParameters;
    used.unionParameters += cost.unionParameters;
    if (used.strictTools > ANTHROPIC_STRICT_LIMITS.strictTools
      || used.optionalParameters > ANTHROPIC_STRICT_LIMITS.optionalParameters
      || used.unionParameters > ANTHROPIC_STRICT_LIMITS.unionParameters) {
      return { param, message: 'The combined schemas exceed the Anthropic Messages structured output limits.' };
    }
    return null;
  }

  const format = request.responseFormat;
  if (format) {
    const param = from === CHAT ? 'response_format' : from === RESPONSES ? 'text.format' : messagesFormat?.param ?? 'output_config.format';
    if (format.type === 'json_object') return { param, message: 'Anthropic Messages requires a schema for JSON output.' };
    if (to === MESSAGES && endsWithMessagesAssistant(request.input)) {
      return { param, message: 'Anthropic Messages cannot combine a structured output format with a final assistant turn.' };
    }
    const problem = check(format.schema, param);
    if (problem) return problem;
  }
  for (const tool of request.tools ?? []) {
    const schema = to === MESSAGES ? messagesToolSchema(tool.parameters) : tool.parameters;
    const param = `tools[${tool.sourceIndex}].${toolField}`;
    if (to === MESSAGES && schema.type !== 'object') {
      return { param, message: 'Anthropic Messages requires an object schema for tool inputs.' };
    }
    if (!tool.strict) continue;
    used.strictTools++;
    const problem = check(schema, param);
    if (problem) return problem;
  }
  // OpenAI turns strict mode off for some models' tool calls while parallel calls are enabled.
  if (used.strictTools > 0 && from === MESSAGES && to !== MESSAGES && request.parallelToolCalls !== false && request.toolChoice !== 'none') {
    return { param: 'tool_choice', message: 'Strict Anthropic Messages tools require parallel tool calls to be disabled when translated to OpenAI.' };
  }
  return null;
}
