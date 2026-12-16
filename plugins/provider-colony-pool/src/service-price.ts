/**
 * A service's own entry in a per-service map, never a property every object
 * inherits: a service named `constructor` the map leaves out has no entry.
 */
export function ownServiceEntry<T>(map: Readonly<Record<string, T>> | undefined, service: string): T | undefined {
  return map && Object.hasOwn(map, service) ? map[service] : undefined;
}

/**
 * The price the node bills `service` at: its own entry, else the provider defaults.
 * The node's `servicePricingOf` applies the same rule; this copy keeps the plugin
 * loadable on a node release that does not export it yet.
 */
export function servicePriceOf<T>(pricing: { defaults: T; services?: Readonly<Record<string, T>> }, service: string): T {
  return ownServiceEntry(pricing.services, service) ?? pricing.defaults;
}
