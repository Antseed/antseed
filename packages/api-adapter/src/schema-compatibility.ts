import { ANTHROPIC_STRICT_LIMITS, anthropicStrictSchemaCost } from './anthropic-json-schema.js';
import {
  endsWithMessagesAssistant,
  messagesOutputFormats,
  messagesToolSchema,
  normalizeAnthropicMessagesRequestBody,
  normalizeOpenAIChatRequestBody,
  normalizeOpenAIResponsesRequestBody,
  type CanonicalLlmRequest,
} from './canonical.js';
import { isOpenAIStrictSchema, isSchemaObject } from './openai-json-schema.js';
import type { ServiceApiProtocol } from './types.js';

export type SchemaProblem = { param: string; message: string };

const CHAT = 'openai-chat-completions';
const RESPONSES = 'openai-responses';
const MESSAGES = 'anthropic-messages';

/** A null result means this protocol pair can carry the request's schema guarantees.
 * Native requests are the upstream's to validate. Other routing decisions belong to the caller. */
export function assessSchemaCompatibility(
  body: Record<string, unknown>,
  from: ServiceApiProtocol,
  to: ServiceApiProtocol,
): SchemaProblem | null {
  if (from === to || (to !== CHAT && to !== RESPONSES && to !== MESSAGES)) return null;
  if (!body.tools && !body.response_format && !body.text && !body.output_config && !body.output_format) return null;
  const normalize = from === CHAT ? normalizeOpenAIChatRequestBody
    : from === RESPONSES ? normalizeOpenAIResponsesRequestBody
    : from === MESSAGES ? normalizeAnthropicMessagesRequestBody : null;
  return normalize ? assessCanonicalSchemas(body, normalize(body), from, to) : null;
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
    const format = from === CHAT ? body.response_format : isSchemaObject(body.text) ? body.text.format : undefined;
    if (isSchemaObject(format) && format.type === 'json_schema') {
      const fields = from === CHAT ? format.json_schema : format;
      if (isSchemaObject(fields) && fields.strict === true) {
        return { param: from === CHAT ? 'response_format' : 'text.format', message: 'Strict JSON output requires a schema object.' };
      }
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
  for (const [index, tool] of (request.tools ?? []).entries()) {
    const field = from === CHAT ? 'function.parameters' : from === RESPONSES ? 'parameters' : 'input_schema';
    const schema = to === MESSAGES ? messagesToolSchema(tool.parameters) : tool.parameters;
    const param = `tools[${tool.sourceIndex ?? index}].${field}`;
    if (to === MESSAGES && schema.type !== 'object') {
      return { param, message: 'Anthropic Messages requires an object schema for tool inputs.' };
    }
    if (!tool.strict) continue;
    used.strictTools++;
    const problem = check(schema, param);
    if (problem) return problem;
  }
  return null;
}
