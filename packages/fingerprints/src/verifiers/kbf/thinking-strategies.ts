/**
 * The thinking settings in OpenAI Chat Completions' own field, `reasoning_effort`: how an audit asks a seller through the
 * buyer proxy (`THINKING_TABLE_RULE`). The proxy passes the field to a seller that speaks Chat Completions and translates
 * it to the seller's own field otherwise (OpenAI Responses `reasoning.effort`).
 */
export const CHAT_THINKING_STRATEGIES = [
  'chat-reasoning-effort-none',
  'chat-reasoning-effort-minimal',
  'chat-reasoning-effort-low',
] as const;
