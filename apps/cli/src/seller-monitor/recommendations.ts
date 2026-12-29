import { isAudioSpeechProtocol, isNativeVideoProtocol, isRoutingProtocol, MAX_CAPABILITY_SUPPORTED_PARAMETERS, type Provider, type ServiceCapabilities } from '@antseed/node'
import { modelTagsFor } from '@antseed/node/model-metadata'
import type { SellerModelHealth, SellerRecommendation } from '../gateway/console-api/types.js'
import { shellArg } from './shell-arg.js'

/** The announced capabilities the checks read; voices, video options and the rest stay out of the state file. */
const CHECKED_CAPABILITIES = [
  'contextWindow', 'maxOutputTokens', 'quantization', 'inputs', 'outputs', 'reasoning', 'reasoningEfforts', 'toolUse', 'structuredOutput', 'supportedParameters',
] as const satisfies ReadonlyArray<keyof ServiceCapabilities>

/** One service as the seller announces it to buyers. */
export interface AnnouncedService {
  /** The provider's name in the seller's config. */
  provider: string
  service: string
  /** Wire APIs it is announced on; empty when the provider names none. */
  protocols: string[]
  capabilities: Pick<ServiceCapabilities, (typeof CHECKED_CAPABILITIES)[number]>
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])

function checkedCapabilities(value: unknown): AnnouncedService['capabilities'] {
  const source = isRecord(value) ? value : {}
  return Object.fromEntries(CHECKED_CAPABILITIES.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]))
}

/** What the running seller announces per service, for daemon.state.json; `names[i]` is the config name of `providers[i]`. */
export function announcedServices(providers: ReadonlyArray<Pick<Provider, 'name' | 'services' | 'serviceApiProtocols' | 'serviceCapabilities'>>, names: readonly string[]): AnnouncedService[] {
  return providers.flatMap((provider, index) => provider.services.map((service) => ({
    provider: names[index] ?? provider.name,
    service,
    protocols: [...(provider.serviceApiProtocols?.[service] ?? [])],
    capabilities: checkedCapabilities(provider.serviceCapabilities?.[service]),
  })))
}

/** `announcedServices` from daemon.state.json; null when a seller from before the field wrote it. */
export function parseAnnouncedServices(raw: unknown): AnnouncedService[] | null {
  if (!Array.isArray(raw)) return null
  return raw.filter(isRecord).map((entry) => ({
    provider: String(entry['provider'] ?? ''),
    service: String(entry['service'] ?? ''),
    protocols: strings(entry['protocols']),
    capabilities: checkedCapabilities(entry['capabilities']),
  }))
}

type Kind = 'text' | 'image' | 'other'

function kindOf({ protocols, capabilities }: AnnouncedService): Kind {
  if (protocols.includes('openai-images')) return 'image'
  if (protocols.some((id) => isNativeVideoProtocol(id) || isAudioSpeechProtocol(id) || isRoutingProtocol(id) || id === 'typesafe-systemone')) return 'other'
  const outputs = capabilities.outputs
  if (!outputs || outputs.length === 0 || outputs.includes('text')) return 'text'
  return outputs.includes('image') ? 'image' : 'other'
}

type Offer = { provider: string; service: string }

/**
 * Model names once each: a seller can offer one model under two providers. When only some of a model's providers
 * in `all` are concerned, the name says which: "glm-5.3 (upstream-a)".
 */
function namesOf(offers: readonly Offer[], all: readonly Offer[] = offers): string[] {
  const providersOf = (list: readonly Offer[], service: string) => [...new Set(list.filter((entry) => entry.service === service).map((entry) => entry.provider))]
  return [...new Set(offers.map((entry) => entry.service))].map((service) => {
    const concerned = providersOf(offers, service)
    return concerned.length < providersOf(all, service).length ? `${service} (${concerned.join(', ')})` : service
  })
}
/** The model's name when there is one, else "4 models". */
const subject = (models: readonly string[]) => (models.length === 1 ? models[0]! : `${models.length} models`)
const listed = (parts: readonly string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`)

/** What usually fixes a failed check: by its reason, which account and model checks give without a status, else by the upstream's status. */
function upstreamHint({ reason, lastStatusCode: status }: SellerModelHealth): string {
  if (reason === 'out_of_credit' || status === 402) return 'Top up your upstream account.'
  if (reason === 'auth' || status === 401 || status === 403) return 'Check the upstream API key and what it may use.'
  if (reason === 'model_unavailable' || status === 404) return 'Check the upstream model id in your settings.'
  if (reason === 'rate_limited' || status === 429) return 'Your upstream is rate limiting you: raise its limit or lower your maximum buyers.'
  return 'Check that the upstream is up and still offers it.'
}

function healthCheck(health: readonly SellerModelHealth[], dataDir: string | null): SellerRecommendation | null {
  // The name in the seller's config, which is also the one services are announced under.
  const models = health.map((model) => ({ ...model, provider: model.providerId }))
  const failing = models.filter((model) => model.status === 'failing')
  if (failing.length > 0) {
    const names = namesOf(failing, models)
    const one = names.length === 1
    const first = failing[0]!
    const hints = [...new Set(failing.map(upstreamHint))]
    // Only buyer requests are in the log, not the seller's own probes.
    const logged = failing.find((model) => model.source === 'traffic')
    return {
      id: 'health', group: 'fix', models: names,
      title: one ? `${names[0]} is failing its health check` : `${names.length} models are failing their health checks`,
      summary: one && first.lastDetail ? first.lastDetail : `Buyers skip ${one ? 'it' : 'them'}`,
      detail: `Buyers skip ${one ? 'it' : 'them'} until a check or a request succeeds. ${hints.length === 1 ? hints[0] : 'The Models table shows the last result of each.'}`,
      snippet: logged ? `antseed ${dataDir === null ? '' : `--data-dir ${shellArg(dataDir)} `}seller logs --errors --model ${shellArg(logged.service)}` : null,
    }
  }
  const healthy = namesOf(models.filter((model) => model.status === 'healthy'), models)
  if (healthy.length === 0) return null
  return passed('health', healthy, `${subject(healthy)} ${healthy.length === 1 ? 'passes its' : 'pass their'} health checks`, 'Buyers can use everything that was checked')
}

const passed = (id: string, models: string[], title: string, summary: string): SellerRecommendation => ({ id, group: 'ok', models, title, summary, detail: null, snippet: null })

function imageEditCheck(services: readonly AnnouncedService[]): SellerRecommendation | null {
  const editable = services.filter((entry) => kindOf(entry) === 'image' && entry.capabilities.inputs?.includes('image'))
  if (editable.length === 0) return null
  const missing = editable.filter((entry) => !entry.capabilities.supportedParameters?.some((name) => name.trim().toLowerCase() === 'image'))
  if (missing.length === 0) return passed('image-edits', namesOf(editable), `${subject(namesOf(editable))} can get image edits`, 'Image input is listed as a parameter')
  const names = namesOf(missing, editable)
  // One line fits every model only when they list the same parameters.
  const lists = new Set(missing.map((entry) => JSON.stringify(entry.capabilities.supportedParameters ?? [])))
  const parameters = ['image', ...(missing[0]!.capabilities.supportedParameters ?? [])]
  const full = missing.some((entry) => (entry.capabilities.supportedParameters?.length ?? 0) >= MAX_CAPABILITY_SUPPORTED_PARAMETERS)
  return {
    id: 'image-edits', group: 'fix', models: names,
    title: `Buyers skip ${subject(names)} for image edits`,
    summary: 'Image input isn’t listed as a parameter',
    detail: `Automatic routing only sends edits to sellers that list image as a supported parameter. If edits work, add image to supportedParameters in the model’s capabilities in config.json, ${full ? `drop one where the list already has ${MAX_CAPABILITY_SUPPORTED_PARAMETERS}, the most it can hold` : 'keep the parameters you already list'}, then restart. If they don’t, remove image from its inputs.`,
    snippet: lists.size === 1 && !full ? `"supportedParameters": [${parameters.map((name) => JSON.stringify(name)).join(', ')}]` : null,
  }
}

/** A model the seller says reasons, or lists levels for, or says nothing about while the model registry knows it reasons. */
function reasons({ service, capabilities }: AnnouncedService): boolean {
  return capabilities.reasoning ?? (capabilities.reasoningEfforts !== undefined || modelTagsFor(service).includes('Reasoning'))
}

function reasoningCheck(text: readonly AnnouncedService[]): SellerRecommendation | null {
  const reasoning = text.filter(reasons)
  if (reasoning.length === 0) return null
  const unlisted = reasoning.filter((entry) => entry.capabilities.reasoningEfforts === undefined)
  const missing = namesOf(unlisted, text)
  const unstated = unlisted.some((entry) => entry.capabilities.reasoning === undefined)
  if (missing.length === 0) return passed('reasoning-levels', namesOf(reasoning), 'Reasoning levels are listed', 'Buyers see which levels each reasoning model accepts')
  return {
    id: 'reasoning-levels', group: 'new', models: missing,
    title: `List the reasoning levels of ${subject(missing)}`,
    summary: `Buyers can’t tell which levels ${missing.length === 1 ? 'it accepts' : 'they accept'}`,
    detail: `Antseed couldn’t get these from your upstream. Set them from its documentation: reasoningEfforts${unstated ? ', and reasoning to true,' : ''} in each model’s capabilities in config.json, then restart. ${unstated ? 'If a model doesn’t reason at your upstream, set reasoning to false instead.' : 'Leave the list empty for a model that has none.'}`,
    snippet: null,
  }
}

function jsonCheck(text: readonly AnnouncedService[]): SellerRecommendation | null {
  if (text.length === 0) return null
  const missing = namesOf(text.filter((entry) => entry.capabilities.structuredOutput === undefined), text)
  if (missing.length === 0) return passed('json-output', namesOf(text), 'JSON output is stated for every model', 'Buyers know where a JSON schema works')
  return {
    id: 'json-output', group: 'new', models: missing,
    title: `Say whether ${subject(missing)} ${missing.length === 1 ? 'supports' : 'support'} JSON output`,
    summary: 'Some requests lose their JSON format without it',
    detail: 'When a request is translated for your API, the buyer keeps its JSON format only if you announce support. Look each model up in your upstream’s documentation, then set structuredOutput in its capabilities in config.json: true if it supports JSON schemas, false if it doesn’t. Then restart.',
    snippet: null,
  }
}

/** Only for models known to have open weights: a closed model's precision is not the seller's to know. */
function precisionCheck(text: readonly AnnouncedService[]): SellerRecommendation | null {
  const missing = namesOf(text.filter((entry) => entry.capabilities.quantization === undefined && modelTagsFor(entry.service).includes('Open weights')), text)
  if (missing.length === 0) return null
  return {
    id: 'precision', group: 'new', models: missing,
    title: `Say which precision ${subject(missing)} ${missing.length === 1 ? 'runs' : 'run'} at`,
    summary: 'Optional. Only if you know it',
    detail: 'Only state a precision if you run the weights or your upstream documents it. Set quantization in the model’s capabilities in config.json to that exact label, in lowercase, then restart. If you don’t know it, hide this.',
    snippet: null,
  }
}

const LISTING_FIELDS = [
  { key: 'contextWindow', label: 'context window' },
  { key: 'maxOutputTokens', label: 'maximum output' },
  { key: 'toolUse', label: 'tool use' },
] as const

function listingCheck(text: readonly AnnouncedService[]): SellerRecommendation | null {
  if (text.length === 0) return null
  const absent = LISTING_FIELDS.filter(({ key }) => text.some((entry) => entry.capabilities[key] === undefined))
  if (absent.length === 0) return passed('listing', namesOf(text), 'Model listings are complete', 'Context window, maximum output and tool use are stated')
  const missing = namesOf(text.filter((entry) => absent.some(({ key }) => entry.capabilities[key] === undefined)), text)
  return {
    id: 'listing', group: 'improve', models: missing,
    title: `Complete the listing of ${subject(missing)}`,
    summary: `Not stated: ${listed(absent.map(({ label }) => label))}`,
    detail: `Buyers treat what you don’t state as unknown. Set ${listed(absent.map(({ key }) => key))} in each model’s capabilities in config.json to the values in your upstream’s documentation, then restart. Leave out what it doesn’t say.`,
    snippet: null,
  }
}

/** The groups with their labels, most urgent first. */
export const RECOMMENDATION_GROUPS: ReadonlyArray<readonly [SellerRecommendation['group'], string]> = [['fix', 'Fix now'], ['new', 'New features'], ['improve', 'Improve'], ['ok', 'Working well']]
const groupOrder = (item: SellerRecommendation) => RECOMMENDATION_GROUPS.findIndex(([group]) => group === item.group)

/**
 * What a seller could fix, add or improve, and what already works, most urgent
 * first. Reads only what the seller itself reports: its health checks and the
 * services it announces (`announced` null: a seller from before it recorded
 * them, so only health is checked). `dataDir` is the seller's data directory when the CLI would not
 * find it by itself, for the commands to copy.
 */
export function sellerRecommendations(input: { models: readonly SellerModelHealth[]; announced: readonly AnnouncedService[] | null; dataDir?: string | null }): SellerRecommendation[] {
  const announced = input.announced ?? []
  const text = announced.filter((entry) => kindOf(entry) === 'text')
  return [healthCheck(input.models, input.dataDir ?? null), imageEditCheck(announced), reasoningCheck(text), jsonCheck(text), precisionCheck(text), listingCheck(text)]
    .filter((entry): entry is SellerRecommendation => entry !== null)
    .sort((a, b) => groupOrder(a) - groupOrder(b))
}
