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
    if (!isDeepStrictEqual(ownCapabilities(capabilities, service), ownCapabilities(before, service))) restoreService(capabilities, before, service)
  }
}

/** A service's own entry, so a service named `constructor` or `__proto__` never reads the prototype. */
function ownCapabilities(map: CapabilityMap | undefined, service: string): ServiceCapabilities | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined
}

function restoreService(capabilities: CapabilityMap, before: CapabilityMap | undefined, service: string): void {
  const prior = ownCapabilities(before, service)
  if (prior === undefined) delete capabilities[service]
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  else Object.defineProperty(capabilities, service, { value: structuredClone(prior), writable: true, enumerable: true, configurable: true })
}

function singleFieldCaps(caps: ServiceCapabilities | undefined, field: keyof ServiceCapabilities): ServiceCapabilities | undefined {
  if (!caps || !Object.hasOwn(caps, field) || caps[field] === undefined) return undefined
  return { [field]: caps[field] }
}

function restoreDivergedFields(
  capabilities: CapabilityMap,
  before: CapabilityMap | undefined,
  service: string,
  divergedFields: readonly (keyof ServiceCapabilities)[],
): void {
  const current = ownCapabilities(capabilities, service)
  const prior = ownCapabilities(before, service)
  const next: Record<string, unknown> = current ? structuredClone(current) as Record<string, unknown> : {}
  for (const field of divergedFields) {
    if (prior && Object.hasOwn(prior, field) && prior[field] !== undefined) {
      Object.defineProperty(next, field, { value: structuredClone(prior[field]), writable: true, enumerable: true, configurable: true })
    } else {
      delete next[field]
    }
  }
  const nextEntry = Object.keys(next).length > 0 || prior !== undefined ? next as ServiceCapabilities : undefined
  if (sameNameCapabilitiesKey(nextEntry) === sameNameCapabilitiesKey(current)) return
  if (nextEntry === undefined) delete capabilities[service]
  // Defined, not assigned, so a service named `__proto__` is an entry and not the map's prototype.
  else Object.defineProperty(capabilities, service, { value: nextEntry, writable: true, enumerable: true, configurable: true })
}

/**
 * Providers that share a name must announce a service they both offer with the
 * same capabilities, or the node refuses to start. A plugin can fill
 * capabilities from its upstream at start (`fillCapabilities()`), and two upstreams
 * can answer differently (one publishes a field, the other fails or publishes another).
 * For each shared service whose capabilities agreed before the fill and differ after it,
 * this puts back only the fields that disagree to what each provider had before, in place,
 * keeping any filled fields all upstreams agreed on. It never throws: an entry that can't
 * be written (a map the plugin froze) is left as filled and named in the warning, and the
 * node's own check refuses the start if they still differ.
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
    const allFields = new Set<keyof ServiceCapabilities>()
    for (const member of members) {
      for (const map of [member.before, member.provider.serviceCapabilities]) {
        const caps = ownCapabilities(map, service)
        if (!caps) continue
        for (const field of Object.keys(caps) as (keyof ServiceCapabilities)[]) allFields.add(field)
      }
    }
    const divergedFields = [...allFields].filter((field) => {
      const keys = new Set(members.map((member) => sameNameCapabilitiesKey(singleFieldCaps(ownCapabilities(member.provider.serviceCapabilities, service), field))))
      return keys.size > 1
    })
    const key = name.toLowerCase()
    const entry = restored.get(key) ?? { name, services: [], failed: [] }
    restored.set(key, entry)
    let writeFailed = false
    for (const member of members) {
      const capabilities = member.provider.serviceCapabilities
      if (!capabilities) continue
      try {
        restoreDivergedFields(capabilities, member.before, service, divergedFields)
      } catch (err) {
        // A map the plugin made read-only stays as filled; the node's start check then refuses the disagreement.
        writeFailed = true
        entry.failed.push(`${service} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    // Fallback for exotic differences not captured per field (for example an explicit `{ x: undefined }` key).
    if (!writeFailed) {
      const remaining = new Set(members.map((member) => sameNameCapabilitiesKey(ownCapabilities(member.provider.serviceCapabilities, service))))
      if (remaining.size > 1) {
        for (const member of members) {
          const capabilities = member.provider.serviceCapabilities
          if (!capabilities || sameNameCapabilitiesKey(ownCapabilities(capabilities, service)) === sameNameCapabilitiesKey(ownCapabilities(member.before, service))) continue
          try {
            restoreService(capabilities, member.before, service)
          } catch (err) {
            entry.failed.push(`${service} (${err instanceof Error ? err.message : String(err)})`)
          }
        }
      }
    }
    entry.services.push(service)
  }

  return [...restored.values()].map(({ name, services, failed }) => failed.length === 0
    ? `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}; putting back the disagreeing fields to their configured values`
    : `Providers named "${name}" read different capabilities from their upstreams for ${services.join(', ')}, and could not put back the configured capabilities for ${failed.join(', ')}`,
  )
}
