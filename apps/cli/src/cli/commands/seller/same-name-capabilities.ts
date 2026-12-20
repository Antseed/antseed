import { isDeepStrictEqual } from 'node:util'
import { sameNameCapabilitiesKey, sameNameServiceKey, type InferredTokenLimits, type Provider, type ServiceCapabilities } from '@antseed/node'
import { setOwnEntry } from '@antseed/provider-core'

type CapabilityMap = Record<string, ServiceCapabilities>

export interface InitializedProvider {
  provider: Provider
  /**
   * The provider's capabilities after `init()`, before `fillCapabilities()`: a copy,
   * or the live map of a provider that does not fill.
   */
  before: CapabilityMap | undefined
}

/** Puts back, in place, every entry of the provider's capabilities that differs from `before`. */
export function restoreCapabilities({ provider, before }: InitializedProvider): void {
  const capabilities = provider.serviceCapabilities
  if (!capabilities) return
  for (const service of new Set([...Object.keys(capabilities), ...Object.keys(before ?? {})])) {
    if (!isDeepStrictEqual(ownCapabilities(capabilities, service), ownCapabilities(before, service))) restoreService(capabilities, before, service)
  }
}

/** A service's own entry, so a service named `constructor` or `__proto__` never reads the prototype. */
function ownCapabilities(map: CapabilityMap | undefined, service: string): ServiceCapabilities | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined
}

function restoreService(capabilities: CapabilityMap, before: CapabilityMap | undefined, service: string): void {
  writeService(capabilities, service, ownCapabilities(before, service))
}

function writeService(capabilities: CapabilityMap, service: string, value: ServiceCapabilities | undefined): void {
  if (value === undefined) delete capabilities[service]
  // An own entry, so a service named `__proto__` is an entry and not the map's prototype.
  else setOwnEntry(capabilities, service, structuredClone(value))
}

/**
 * The fields a fill writes, in groups an upstream reads together: one group can differ between
 * upstreams sharing a name while the other agrees, and only the group that differs goes back.
 */
const FILLED_GROUPS = [
  ['reasoning', 'reasoningEfforts'],
  ['contextWindow', 'maxOutputTokens'],
] as const satisfies ReadonlyArray<ReadonlyArray<keyof ServiceCapabilities>>
const FILLED_FIELDS: ReadonlySet<string> = new Set(FILLED_GROUPS.flat())

/** The entry's defined fields among `fields`, or the fields outside every group when `fields` is null. */
function project(capabilities: ServiceCapabilities | undefined, fields: readonly string[] | null): ServiceCapabilities {
  const out: Record<string, unknown> = {}
  for (const [field, value] of Object.entries(capabilities ?? {})) {
    if (value !== undefined && (fields ? fields.includes(field) : !FILLED_FIELDS.has(field))) out[field] = value
  }
  return out as ServiceCapabilities
}

const projectionKey = (capabilities: ServiceCapabilities | undefined, fields: readonly string[] | null): string =>
  sameNameCapabilitiesKey(project(capabilities, fields))

/**
 * What a member announces once the groups in `restore` are back to `before`: those fields come from `before`,
 * the rest stay as filled, and an entry left empty where `before` had none is no entry at all.
 */
function withGroupsRestored(
  current: ServiceCapabilities | undefined,
  prior: ServiceCapabilities | undefined,
  restore: ReadonlyArray<readonly string[]>,
): ServiceCapabilities | undefined {
  const next: Record<string, unknown> = { ...(current ?? {}) }
  for (const fields of restore) {
    for (const field of fields) {
      const value = (prior as Record<string, unknown> | undefined)?.[field]
      if (prior && Object.hasOwn(prior, field) && value !== undefined) next[field] = structuredClone(value)
      else delete next[field]
    }
  }
  // A field left `undefined` (by a fill that wrote one) is announced as absent, so it is dropped here too.
  for (const field of Object.keys(next)) if (next[field] === undefined) delete next[field]
  if (prior === undefined && Object.keys(next).length === 0) return undefined
  return next as ServiceCapabilities
}

/**
 * Providers that share a name must announce a service they both offer with the
 * same capabilities, or the node refuses to start. A plugin can fill
 * capabilities from its upstream at start (`fillCapabilities()`), and two upstreams
 * can answer differently (one publishes a list, the other fails or publishes none).
 * For each shared service whose capabilities agreed before the fill and differ after it,
 * this puts back, in place, what every provider involved had before for the group of
 * fields that differs (reasoning, or token limits), keeping a group they all filled
 * alike; when a field outside those groups differs, the whole entry goes back. A field
 * set to `undefined` counts as absent, as the announcement leaves it out. It never
 * throws: an entry that can't be written (a map the plugin froze) is left as filled
 * and named in the warning, and the node's own check refuses the start if they
 * still differ.
 *
 * Returns one warning line per provider name it changed, saying the configured values
 * are announced where the upstreams differ.
 */
export function restoreDivergedCapabilities(entries: readonly InitializedProvider[]): string[] {
  const shared = new Map<string, { name: string; service: string; members: InitializedProvider[] }>()
  for (const entry of entries) {
    for (const service of entry.provider.services) {
      const key = sameNameServiceKey(entry.provider.name, service)
      const group = shared.get(key) ?? { name: entry.provider.name, service, members: [] }
      group.members.push(entry)
      shared.set(key, group)
    }
  }

  const restored = new Map<string, { name: string; services: string[]; failed: string[] }>()
  for (const { name, service, members } of shared.values()) {
    if (members.length < 2) continue
    const before = new Set(members.map((member) => sameNameCapabilitiesKey(ownCapabilities(member.before, service))))
    const after = new Set(members.map((member) => sameNameCapabilitiesKey(ownCapabilities(member.provider.serviceCapabilities, service))))
    if (before.size !== 1 || after.size === 1) continue
    const key = name.toLowerCase()
    const entry = restored.get(key) ?? { name, services: [], failed: [] }
    restored.set(key, entry)
    const filled = (member: InitializedProvider) => ownCapabilities(member.provider.serviceCapabilities, service)
    const agreeOn = (fields: readonly string[] | null) => new Set(members.map((member) => projectionKey(filled(member), fields))).size === 1
    // Fields outside the groups differ: the whole entry goes back. Otherwise only the groups that differ do.
    const restoreGroups: ReadonlyArray<readonly string[]> | null = agreeOn(null)
      ? FILLED_GROUPS.filter((fields) => !agreeOn(fields))
      : null
    for (const member of members) {
      const capabilities = member.provider.serviceCapabilities
      const prior = ownCapabilities(member.before, service)
      const current = ownCapabilities(capabilities, service)
      const next = restoreGroups ? withGroupsRestored(current, prior, restoreGroups) : prior
      // Only a member whose entry changes is written, so one that did not fill is left untouched.
      if (!capabilities || sameNameCapabilitiesKey(current) === sameNameCapabilitiesKey(next)) continue
      try {
        writeService(capabilities, service, next)
      } catch (err) {
        // A map the plugin made read-only stays as filled; the node's start check then refuses the disagreement.
        entry.failed.push(`${service} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    entry.services.push(service)
  }

  return [...restored.values()].map(({ name, services, failed }) => failed.length === 0
    ? `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}; announcing the configured values where they differ`
    : `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}, and could not put back the configured values for ${failed.join(', ')}`,
  )
}

const TOKEN_LIMIT_FIELDS = ['contextWindow', 'maxOutputTokens'] as const

/**
 * The token limits the provider's fill read from its upstream: the `contextWindow` and `maxOutputTokens`
 * each service announces now and did not before the fill. Called after {@link restoreDivergedCapabilities},
 * so a limit put back to the configured value is not counted. The node drops these first when a metadata
 * version would not fit its limits with them. Undefined when the fill read none.
 */
export function inferredTokenLimits({ provider, before }: InitializedProvider): InferredTokenLimits | undefined {
  const capabilities = provider.serviceCapabilities
  // A provider that did not fill keeps its live map as `before`: nothing was read.
  if (!capabilities || capabilities === before) return undefined
  const inferred: Record<string, Array<(typeof TOKEN_LIMIT_FIELDS)[number]>> = {}
  for (const service of Object.keys(capabilities)) {
    const current = ownCapabilities(capabilities, service)
    const prior = ownCapabilities(before, service)
    const fields = TOKEN_LIMIT_FIELDS.filter((field) => current?.[field] !== undefined && prior?.[field] === undefined)
    if (fields.length > 0) setOwnEntry(inferred, service, fields)
  }
  return Object.keys(inferred).length > 0 ? inferred : undefined
}
