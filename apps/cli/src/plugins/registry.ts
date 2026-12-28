import { isNativeVideoProtocol, type ServiceApiProtocol } from '@antseed/node'
import { isRunwareModelId } from '@antseed/provider-core'

/** A form of upstream model ID, as the setup wizard names it to the seller. */
export interface UpstreamModelFormat {
  /** What the IDs are, such as "a Runware model ID (AIR)". */
  name: string
  example: string
  matches(id: string): boolean
}

const RUNWARE_MODEL_ID: UpstreamModelFormat = { name: 'a Runware model ID (AIR)', example: 'runware:108@1', matches: isRunwareModelId }

export interface TrustedPlugin {
  name: string
  type: 'provider' | 'router' | 'verifier'
  description: string
  package: string
  /** Exact npm version for trusted verifier packages. */
  version?: string
  /** A provider that refuses to start unless every service has unit pricing for this protocol. */
  unitBillingProtocol?: ServiceApiProtocol
  /** A provider that sells rankings, not tokens (IRP). */
  routingService?: true
  /**
   * The only upstream models a provider serves (its plugin's `KNOWN_UPSTREAM_MODELS`): it refuses to start on another,
   * so the CLI and the seller dashboard refuse to save a service mapped to one.
   */
  knownModels?: readonly string[]
  /**
   * The form of the upstream models a provider serves when it takes any model in that form (a Runware AIR) and refuses to
   * start on another, so the setup wizard refuses to save another.
   */
  upstreamModelFormat?: UpstreamModelFormat
  /**
   * A provider that sends its key and buyer media to its base URL, so it starts only on an https URL (plain http only to
   * this machine) without credentials, query or fragment: the CLI and the seller dashboard refuse to save another.
   */
  httpsOnly?: true
}

export const TRUSTED_PROVIDER_PLUGINS: TrustedPlugin[] = [
  { name: 'venice-video', type: 'provider', description: 'Venice video API', package: '@antseed/provider-venice-video', unitBillingProtocol: 'venice-video' },
  { name: 'fal-video', type: 'provider', description: 'fal.ai video models (queue API)', package: '@antseed/provider-fal-video', unitBillingProtocol: 'fal-video' },
  { name: 'fal-image', type: 'provider', description: 'fal.ai image models (OpenAI Images API)', package: '@antseed/provider-fal-image', unitBillingProtocol: 'openai-images' },
  { name: 'alibaba-video', type: 'provider', description: 'Alibaba Cloud Model Studio video models (Wan, HappyHorse)', package: '@antseed/provider-alibaba-video', unitBillingProtocol: 'fal-video' },
  { name: 'runware-video', type: 'provider', description: 'Runware video models (Seedance, Kling)', package: '@antseed/provider-runware-video', unitBillingProtocol: 'fal-video', httpsOnly: true,
    knownModels: ['bytedance:seedance@2.5', 'bytedance:seedance@2.0', 'bytedance:seedance@2.0-fast', 'klingai:kling-video@3-standard', 'klingai:kling-video@3-pro'] },
  { name: 'runware-image', type: 'provider', description: 'Runware image models through the OpenAI Images API', package: '@antseed/provider-runware-image', unitBillingProtocol: 'openai-images', httpsOnly: true,
    upstreamModelFormat: RUNWARE_MODEL_ID },
  {
    name: 'anthropic',
    type: 'provider',
    description: 'Anthropic API provider (API key)',
    package: '@antseed/provider-anthropic',
  },
  {
    name: 'claude-code',
    type: 'provider',
    description: 'Claude Code keychain provider (testing only)',
    package: '@antseed/provider-claude-code',
  },
  {
    name: 'claude-oauth',
    type: 'provider',
    description: 'Claude OAuth provider (testing only)',
    package: '@antseed/provider-claude-oauth',
  },
  {
    name: 'openai',
    type: 'provider',
    description: 'OpenAI-compatible provider (OpenAI, Together, OpenRouter, API key)',
    package: '@antseed/provider-openai',
  },
  {
    name: 'openai-responses',
    type: 'provider',
    description: 'OpenAI Responses provider via Codex auth (testing only)',
    package: '@antseed/provider-openai-responses',
  },
  {
    name: 'local-llm',
    type: 'provider',
    description: 'Local LLM provider (Ollama, llama.cpp)',
    package: '@antseed/provider-local-llm',
  },
  {
    name: 'colony-pool',
    type: 'provider',
    description: 'Serve buyers from a pool of worker machines (Macs running local models) that connect to this seller',
    package: '@antseed/provider-colony-pool',
  },
  {
    name: 'typesafe',
    type: 'provider',
    description: 'TypeSafe System One decision-model provider (API key)',
    package: '@antseed/provider-typesafe',
  },
  {
    name: 'irp-router',
    type: 'provider',
    description: 'IRP routing service backed by any Inference Routing Protocol router (URL + optional key)',
    package: '@antseed/provider-irp-router',
    routingService: true,
  },
  {
    name: 'free-model-router',
    type: 'provider',
    description: 'IRP routing service that ranks the best free models among a buyer\'s candidates',
    package: '@antseed/provider-free-model-router',
    routingService: true,
  },
]

export const TRUSTED_ROUTER_PLUGINS: TrustedPlugin[] = [
  {
    name: 'local',
    type: 'router',
    description: 'Local router for Claude Code, Codex',
    package: '@antseed/router-local',
  },
]

export const TRUSTED_VERIFIER_PLUGINS: TrustedPlugin[] = [
  {
    name: 'antseed-verifier',
    type: 'verifier',
    description: 'TEE attestation verifier + prover (Intel TDX, DCAP)',
    package: '@antseed/antseed-verifier',
    version: '0.1.16',
  },
]

export const TRUSTED_PLUGINS: TrustedPlugin[] = [
  ...TRUSTED_PROVIDER_PLUGINS,
  ...TRUSTED_ROUTER_PLUGINS,
  ...TRUSTED_VERIFIER_PLUGINS,
]

/** The protocol a trusted provider's services must be unit-priced for, named by alias or npm package. */
export function requiredUnitBillingProtocol(nameOrPackage: string): ServiceApiProtocol | undefined {
  return trustedPlugin(nameOrPackage)?.unitBillingProtocol
}

/** The only upstream models a plugin serves, or undefined when it takes any (see `TrustedPlugin.knownModels`). */
export function knownUpstreamModels(nameOrPackage: string): readonly string[] | undefined {
  return trustedPlugin(nameOrPackage)?.knownModels
}

/** The form a plugin's upstream models must take, or undefined (see `TrustedPlugin.upstreamModelFormat`). */
export function upstreamModelFormat(nameOrPackage: string): UpstreamModelFormat | undefined {
  return trustedPlugin(nameOrPackage)?.upstreamModelFormat
}

/** Whether a plugin starts only on an https base URL (see `TrustedPlugin.httpsOnly`). */
export function requiresHttpsBaseUrl(nameOrPackage: string): boolean {
  return trustedPlugin(nameOrPackage)?.httpsOnly === true
}

/**
 * The name a trusted native-video provider runs under, or undefined for any other plugin. The seller keys a video offer
 * by it and refuses to start on two providers of one name offering the same video service.
 */
export function videoProviderName(nameOrPackage: string): string | undefined {
  const plugin = trustedPlugin(nameOrPackage)
  return plugin && isNativeVideoProtocol(plugin.unitBillingProtocol) ? plugin.name : undefined
}

/** Whether a plugin serves buyers from a pool of workers, which it pays by flat prices. */
export function isColonyPool(nameOrPackage: string): boolean {
  return trustedPlugin(nameOrPackage)?.name === 'colony-pool'
}

/** Whether a trusted plugin is known to have no token prices per service (`ANTSEED_SERVICE_PRICING_JSON`). */
export function lacksServiceTokenPrices(nameOrPackage: string): boolean {
  const plugin = trustedPlugin(nameOrPackage)
  return plugin?.unitBillingProtocol !== undefined || plugin?.routingService === true
}

function trustedPlugin(nameOrPackage: string): TrustedPlugin | undefined {
  return TRUSTED_PLUGINS.find((plugin) => plugin.name === nameOrPackage || plugin.package === nameOrPackage)
}

export function resolvePluginPackage(nameOrPackage: string): string {
  const trusted = TRUSTED_PLUGINS.find((plugin) => plugin.name === nameOrPackage)
  return trusted?.package ?? nameOrPackage
}
