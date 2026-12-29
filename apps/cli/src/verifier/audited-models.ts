import { canonicalModelKey } from '@antseed/node/model-identity'

/**
 * The models the Antseed network audits. Auditors never list models themselves: `verifier run
 * --auditor` assigns models from this list (see `audit-assignment.ts`), and a verifier's config only
 * says where reference answers come from (`verifier.referenceEndpoint`, `verifier.upstreams`) plus
 * optional per-model settings in `verifier.models`.
 *
 * By default, only the newest version of each model line is audited (GLM 5.3 remains an audit
 * target alongside GLM 5.4): older versions that a newer audited model replaces (Claude Fable 5.1,
 * Sonnet 5, Opus 4.6 and Opus 5, GPT-5.6 Sol, GPT-6.1 Sol, GPT-6 Astra, Grok 4.5) are left out,
 * and so are Gemini 3 Flash Preview, DeepSeek V4 Pro 0813, and, for now, Gemini 3.1 Pro Preview
 * and MiniMax M3. A model's line is its name without the version: Gemini 4 Neon and Gemini 4 Argon
 * are two lines, and both are audited.
 *
 * The key is the service name sellers advertise and the probe-bank directory name
 * (`<dataDir>/verifier/banks/<key>`), so renaming a key orphans its bank.
 */
export interface AuditedModel {
  /** Model id on the reference endpoint (OpenRouter id); an upstream can use another id via `upstream.model`. */
  upstreamModel: string
  /** Other service names sellers use for the same model. */
  serviceAliases?: readonly string[]
  /**
   * OpenRouter endpoint the reference is pinned to (`provider.order`, no fallbacks), as the KBF
   * reference code pins one provider per model: an unpinned reference is answered by whichever
   * host OpenRouter picks (often fp4/mxfp4 quantizations), which inflates the self-test error and
   * makes honest sellers look like a different model. Prefer the model maker's own endpoint.
   * `verifier.models.<model>.referenceProvider` overrides it. Each epoch's bank keeps the pin its first
   * build used; a pinned provider OpenRouter no longer lists is replaced then (`listedProviderOrder`).
   */
  referenceProvider?: readonly string[]
  /**
   * Look-alike OpenRouter models a new bank must tell this model apart from, so every verifier's new
   * banks use the same reviewed set. Each is cheaper than this model (what a substituting seller would
   * serve) and one the audits' banks already use. Never a `:free` model (daily limits make builds
   * time out). `verifier.models.<model>.contrastModels` overrides it; a bank keeps the contrasts it
   * was built with.
   */
  contrastModels: readonly string[]
}

const ANTHROPIC = ['anthropic'] as const
const GOOGLE = ['google-ai-studio'] as const
const OPENAI = ['openai'] as const

export const AUDITED_MODELS: Readonly<Record<string, AuditedModel>> = Object.freeze({
  // Fable 5.1 is not one of Fable 5.2's contrast models: it costs more than Fable 5.2, so no seller gains by serving it.
  'claude-fable-5.2': {
    upstreamModel: 'anthropic/claude-fable-5.2',
    referenceProvider: ANTHROPIC,
    serviceAliases: ['claude-fable-5-2', 'fable-5.2', 'fable-5-2', 'anthropic/claude-fable-5.2'],
    contrastModels: ['anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-sol', 'openai/gpt-6.1-terra'],
  },
  'claude-opus-5.5': {
    upstreamModel: 'anthropic/claude-opus-5.5',
    referenceProvider: ANTHROPIC,
    serviceAliases: ['claude-opus-5-5', 'opus-5.5', 'opus-5-5', 'anthropic/claude-opus-5.5'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'meta/muse-spark-1.3', 'openai/gpt-6.1-terra'],
  },
  'claude-sonnet-5.5': {
    upstreamModel: 'anthropic/claude-sonnet-5.5',
    referenceProvider: ANTHROPIC,
    serviceAliases: ['claude-sonnet-5-5', 'sonnet-5.5', 'sonnet-5-5', 'anthropic/claude-sonnet-5.5'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  'gemini-4-argon': {
    upstreamModel: 'google/gemini-4-argon',
    referenceProvider: GOOGLE,
    serviceAliases: ['google/gemini-4-argon'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  // Gemini 4 Argon is the cheaper sibling a seller would serve as Gemini 4 Neon. It takes the place of GLM 5.3, one of
  // Argon's contrasts, which costs about six times MiMo v2.6 Pro per question set. Gemini 4 Carbon, at Argon's price,
  // is used by no audit's bank yet, so it is left out.
  'gemini-4-neon': {
    upstreamModel: 'google/gemini-4-neon',
    referenceProvider: GOOGLE,
    serviceAliases: ['google/gemini-4-neon'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'google/gemini-4-argon'],
  },
  // GPT-6 Astra is not one of GPT-6.2 Astra's contrast models: it costs more, so no seller gains by serving it. Nor is
  // GPT-6.2 Sol: the questions could not tell GPT-6.1 Sol from GPT-6 Astra, so it would cost much and catch nothing.
  'gpt-6.2-astra': {
    upstreamModel: 'openai/gpt-6.2-astra',
    referenceProvider: OPENAI,
    serviceAliases: ['openai/gpt-6.2-astra', 'openai-gpt-62-astra'],
    contrastModels: ['anthropic/claude-sonnet-5.5', 'openai/gpt-6.1-terra'],
  },
  // GPT-6.1 Terra and GPT-6 Luna are the cheaper siblings a seller would serve as GPT-6.2 Sol. Luna takes the place
  // of GLM 5.3, which costs about twenty times Luna per question set. GPT-6.1 Sol is not a contrast: it costs the
  // same, so no seller gains by serving it.
  'gpt-6.2-sol': {
    upstreamModel: 'openai/gpt-6.2-sol',
    referenceProvider: OPENAI,
    serviceAliases: ['openai-gpt-62-sol', 'gpt-62-sol', 'openai/gpt-6.2-sol'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna', 'openai/gpt-6.1-terra'],
  },
  'grok-4.7': {
    upstreamModel: 'x-ai/grok-4.7',
    referenceProvider: ['xai'],
    serviceAliases: ['grok-4-7', 'x-ai/grok-4.7'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  // OpenRouter has no DeepSeek endpoint for this model. Nebius (fp8) answers with thinking off, at
  // 3.9% self-test error and 4.7% on real batches; Baidu no longer reproduced its own bank.
  'deepseek-v4-pro': {
    upstreamModel: 'deepseek/deepseek-v4-pro',
    referenceProvider: ['nebius/fp8'],
    serviceAliases: ['deepseek/deepseek-v4-pro'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  // Pin OpenRouter to the first-party DeepSeek provider. Include the 1017 checkpoint
  // as a contrast so the audit can distinguish it from 1214.
  'deepseek-v4.1-flash-1214': {
    upstreamModel: 'deepseek/deepseek-v4.1-flash-1214',
    referenceProvider: ['deepseek'],
    serviceAliases: ['deepseek-v4-1-flash-1214', 'deepseek/deepseek-v4.1-flash-1214'],
    contrastModels: ['deepseek/deepseek-v4.1-flash-1017', 'z-ai/glm-5.3-flash', 'openai/gpt-6-luna'],
  },
  'kimi-k3': {
    upstreamModel: 'moonshotai/kimi-k3',
    referenceProvider: ['moonshotai'],
    serviceAliases: ['moonshotai/kimi-k3', 'moonshot/kimi-k3', 'kimi-k3:fast', 'kimi-k3-fast', 'kimi-k3-fast-api'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  'kimi-k3.1-pro': {
    upstreamModel: 'moonshotai/kimi-k3.1-pro',
    referenceProvider: ['moonshotai/mxfp4'],
    serviceAliases: [
      'kimi-k3-1-pro',
      'moonshotai/kimi-k3.1-pro',
      'kimi-k3.1-pro-highspeed',
      'kimi-k3-1-pro-highspeed',
    ],
    contrastModels: ['anthropic/claude-haiku-5.5', 'xiaomi/mimo-v2.6-pro', 'z-ai/glm-5.3'],
  },
  'glm-5.3': {
    upstreamModel: 'z-ai/glm-5.3',
    referenceProvider: ['z-ai/fp8'],
    serviceAliases: ['glm-5-3', 'z-ai/glm-5.3', 'zai/glm-5.3', 'z-ai-glm-5-3'],
    contrastModels: ['z-ai/glm-5.3-flash', 'deepseek/deepseek-v4.1-flash-1017', 'openai/gpt-6-luna'],
  },
  // GLM 5.3 is the cheaper sibling used as a contrast for GLM 5.4.
  'glm-5.4': {
    upstreamModel: 'z-ai/glm-5.4',
    referenceProvider: ['z-ai/fp8'],
    serviceAliases: ['glm-5-4', 'z-ai/glm-5.4', 'zai/glm-5.4', 'z-ai-glm-5-4'],
    contrastModels: ['z-ai/glm-5.3', 'z-ai/glm-5.3-flash', 'openai/gpt-6-luna'],
  },
  'minimax-m3.1-flash': {
    upstreamModel: 'minimax/minimax-m3.1-flash',
    referenceProvider: ['minimax'],
    serviceAliases: ['minimax-m3-1-flash', 'minimax/minimax-m3.1-flash'],
    contrastModels: ['z-ai/glm-5.3-flash', 'deepseek/deepseek-v4.1-flash-1017', 'openai/gpt-6-luna'],
  },
  'mistral-5-nano': {
    upstreamModel: 'mistralai/mistral-5-nano',
    referenceProvider: ['mistral/zdr'],
    serviceAliases: ['mistral-5-0-nano', 'mistralai/mistral-5-nano'],
    contrastModels: ['meta-llama/llama-3.1-8b-instruct', 'mistralai/mistral-nemo', 'openai/gpt-oss-20b'],
  },
  // OpenRouter has no first-party Meta endpoint for Muse Glimmer 1.5; DeepInfra (fp4) serves the reference.
  'muse-glimmer-1.5': {
    upstreamModel: 'meta/muse-glimmer-1.5',
    referenceProvider: ['deepinfra/fp4'],
    serviceAliases: [
      'muse-glimmer-1-5',
      'muse-glimmer-1.5-30b',
      'meta/muse-glimmer-1.5',
      'meta-models/muse-glimmer-1.5-30b',
    ],
    contrastModels: ['z-ai/glm-5.3-flash', 'deepseek/deepseek-v4.1-flash-1017', 'openai/gpt-6-luna'],
  },
  'qwen3.8-27b': {
    upstreamModel: 'qwen/qwen3.8-27b',
    referenceProvider: ['alibaba'],
    serviceAliases: ['qwen-3-8-27b', 'qwen-3.8-27b', 'qwen3-8-27b', 'qwen/qwen3.8-27b'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash-1017', 'openai/gpt-6-luna'],
  },
  'qwen4-35b-a3b': {
    upstreamModel: 'qwen/qwen4-35b-a3b',
    referenceProvider: ['alibaba'],
    serviceAliases: ['qwen-4-35b-a3b', 'qwen/qwen4-35b-a3b'],
    contrastModels: ['meta-llama/llama-3.1-8b-instruct', 'mistralai/mistral-nemo', 'deepseek/deepseek-v4.1-flash-1017'],
  },
  'mimo-v2.6-pro': {
    upstreamModel: 'xiaomi/mimo-v2.6-pro',
    referenceProvider: ['xiaomi/fp8'],
    serviceAliases: ['xiaomi/mimo-v2.6-pro', 'mimo-v2-6-pro'],
    contrastModels: ['anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash-1017', 'openai/gpt-6-luna'],
  },
})

let override: Readonly<Record<string, AuditedModel>> | null = null

/** The audited model list currently in effect. */
export function auditedModels(): Readonly<Record<string, AuditedModel>> {
  return override ?? AUDITED_MODELS
}

/** Replaces the built-in list for tests; pass `null` to restore it. */
export function setAuditedModelsForTesting(models: Readonly<Record<string, AuditedModel>> | null): void {
  override = models
}

/**
 * The built-in key for a service name or alias, or undefined when the model is not audited. An
 * exact name (any case) wins; otherwise the name is matched by canonical model key the way buyers
 * route, so `anthropic/claude-opus-5.5` or `claude-opus-5-5-latest` finds `claude-opus-5.5`.
 */
/** The names an audited model is sold under: its key and its aliases; empty for a model not in the list. */
export function auditedServiceNames(model: string): string[] {
  const key = findAuditedModelKey(model)
  return key ? [key, ...(auditedModels()[key]!.serviceAliases ?? [])] : []
}

export function findAuditedModelKey(service: string): string | undefined {
  const wanted = service.trim().toLowerCase()
  const entries = Object.entries(auditedModels())
  const names = ([key, model]: [string, AuditedModel]) => [key, ...(model.serviceAliases ?? [])]
  const exact = entries.find((entry) => names(entry).some((name) => name.trim().toLowerCase() === wanted))
  if (exact) return exact[0]
  const canonical = canonicalModelKey(wanted)
  if (!canonical) return undefined
  return entries.find((entry) => names(entry).some((name) => canonicalModelKey(name) === canonical))?.[0]
}
