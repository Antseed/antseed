import { isDeepStrictEqual } from 'node:util'
import { sameNameCapabilitiesKey, sameNameServiceKey, type Provider, type ServiceCapabilities } from '@antseed/node'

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
    if (!isDeepStrictEqual(ownCapabilities(capabilities, service), ownCapabilities(before, service))) writeService(capabilities, service, structuredClone(ownCapabilities(before, service)))
  }
}

/** A service's own entry, so a service named `constructor` or `__proto__` never reads the prototype. */
function ownCapabilities(map: CapabilityMap | undefined, service: string): ServiceCapabilities | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined
}

function writeService(capabilities: CapabilityMap, service: string, entry: ServiceCapabilities | undefined): void {
  if (entry === undefined) delete capabilities[service]
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  else Object.defineProperty(capabilities, service, { value: entry, writable: true, enumerable: true, configurable: true })
}

/** The fields the entries disagree on. A field only some of them have is one. */
function differingFields(entries: readonly (ServiceCapabilities | undefined)[]): (keyof ServiceCapabilities)[] {
  const fields = new Set(entries.flatMap((caps) => Object.keys(caps ?? {}) as (keyof ServiceCapabilities)[]))
  return [...fields].filter((field) =>
    new Set(entries.map((caps) => caps && Object.hasOwn(caps, field) ? sameNameCapabilitiesKey({ [field]: caps[field] }) : null)).size > 1)
}

/** `current` with `fields` as they were in `prior`; no entry when nothing is left and there was none before. */
function withPriorFields(
  current: ServiceCapabilities | undefined,
  prior: ServiceCapabilities | undefined,
  fields: readonly (keyof ServiceCapabilities)[],
): ServiceCapabilities | undefined {
  const next: ServiceCapabilities = { ...current }
  for (const field of fields) {
    if (prior && Object.hasOwn(prior, field)) Object.assign(next, { [field]: structuredClone(prior[field]) })
    else delete next[field]
  }
  return prior || Object.keys(next).length > 0 ? next : undefined
}

/**
 * Providers that share a name must announce a service they both offer with the
 * same capabilities, or the node refuses to start. A plugin can fill
 * capabilities from its upstream at start (`fillCapabilities()`), and two upstreams
 * can answer differently (one publishes a list, the other fails or publishes none).
 * For each shared service this puts back, in place, the fields that differ after the fill,
 * and keeps the ones that agree. When one of those fields differed before the fill too, the
 * service is left for the node's own check, which refuses the start. It never throws: an
 * entry that can't be written (a map the plugin froze) is left as filled and named in the
 * warning, and the node refuses the start if they still differ.
 *
 * Returns one warning line per provider name it changed.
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
    const after = members.map(({ provider }) => ownCapabilities(provider.serviceCapabilities, service))
    if (new Set(after.map(sameNameCapabilitiesKey)).size === 1) continue
    const fields = differingFields(after)
    const differedBefore = differingFields(members.map(({ before }) => ownCapabilities(before, service)))
    if (fields.some((field) => differedBefore.includes(field))) continue
    const key = name.toLowerCase()
    const entry = restored.get(key) ?? { name, services: [], failed: [] }
    let changed = false
    for (const member of members) {
      const capabilities = member.provider.serviceCapabilities
      if (!capabilities) continue
      const current = ownCapabilities(capabilities, service)
      const next = withPriorFields(current, ownCapabilities(member.before, service), fields)
      // Only an entry that changes is written, so a member that did not fill is left untouched.
      if (sameNameCapabilitiesKey(next) === sameNameCapabilitiesKey(current)) continue
      changed = true
      try {
        writeService(capabilities, service, next)
      } catch (err) {
        // A map the plugin made read-only stays as filled; the node's start check then refuses the disagreement.
        entry.failed.push(`${service} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    if (!changed) continue
    entry.services.push(service)
    restored.set(key, entry)
  }

  return [...restored.values()].map(({ name, services, failed }) => failed.length === 0
    ? `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}; announcing the configured values of the fields that differ`
    : `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}, and could not put back the configured capabilities for ${failed.join(', ')}`,
  )
}
