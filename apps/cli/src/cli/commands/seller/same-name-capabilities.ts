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
    if (!isDeepStrictEqual(ownCapabilities(capabilities, service), ownCapabilities(before, service))) writeService(capabilities, service, ownCapabilities(before, service))
  }
}

/** A service's own entry, so a service named `constructor` or `__proto__` never reads the prototype. */
function ownCapabilities(map: CapabilityMap | undefined, service: string): ServiceCapabilities | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined
}

function writeService(capabilities: CapabilityMap, service: string, value: ServiceCapabilities | undefined): void {
  if (value === undefined) delete capabilities[service]
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  else Object.defineProperty(capabilities, service, { value: structuredClone(value), writable: true, enumerable: true, configurable: true })
}

/** An entry's token limits (`limits` true), or everything else in it (`limits` false). */
function partOf(capabilities: ServiceCapabilities | undefined, limits: boolean): ServiceCapabilities {
  return Object.fromEntries(Object.entries(capabilities ?? {})
    .filter(([field]) => (field === 'contextWindow' || field === 'maxOutputTokens') === limits)) as ServiceCapabilities
}

/**
 * Providers that share a name must announce a service they both offer with the
 * same capabilities, or the node refuses to start. A plugin can fill
 * capabilities from its upstream at start (`fillCapabilities()`), and two upstreams
 * can answer differently (one publishes a list, the other fails or publishes none).
 * For each shared service whose capabilities agreed before the fill and differ after it,
 * this puts back what every provider involved had before, in place: the token limits
 * when those differ, the rest of the entry when that differs, so upstreams that state
 * different windows still announce the reasoning efforts they agree on. It never
 * throws: an entry that can't be written (a map the plugin froze) is left as filled
 * and named in the warning, and the node's own check refuses the start if they
 * still differ.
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
    const before = new Set(members.map((member) => sameNameCapabilitiesKey(ownCapabilities(member.before, service))))
    const after = new Set(members.map((member) => sameNameCapabilitiesKey(ownCapabilities(member.provider.serviceCapabilities, service))))
    if (before.size !== 1 || after.size === 1) continue
    const key = name.toLowerCase()
    const entry = restored.get(key) ?? { name, services: [], failed: [] }
    restored.set(key, entry)
    const agree = (limits: boolean) => new Set(members.map((member) => sameNameCapabilitiesKey(partOf(ownCapabilities(member.provider.serviceCapabilities, service), limits)))).size === 1
    const [limitsAgree, restAgrees] = [agree(true), agree(false)]
    for (const member of members) {
      const capabilities = member.provider.serviceCapabilities
      // Only a member whose fill changed the entry is written, so one that did not fill is left untouched.
      if (!capabilities || sameNameCapabilitiesKey(ownCapabilities(capabilities, service)) === sameNameCapabilitiesKey(ownCapabilities(member.before, service))) continue
      try {
        const current = ownCapabilities(capabilities, service)
        const prior = ownCapabilities(member.before, service)
        const next = { ...partOf(restAgrees ? current : prior, false), ...partOf(limitsAgree ? current : prior, true) }
        writeService(capabilities, service, prior === undefined && Object.keys(next).length === 0 ? undefined : next)
      } catch (err) {
        // A map the plugin made read-only stays as filled; the node's start check then refuses the disagreement.
        entry.failed.push(`${service} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    entry.services.push(service)
  }

  return [...restored.values()].map(({ name, services, failed }) => failed.length === 0
    ? `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}; announcing the configured values where they differ`
    : `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}, and could not put back the configured capabilities for ${failed.join(', ')}`,
  )
}
