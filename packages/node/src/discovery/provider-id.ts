import { createHmac } from "node:crypto";
import { inferProviderDefaultServiceApiProtocols } from "@antseed/api-adapter";
import type { ServiceApiProtocol } from "../types/service-api.js";
import type { ServiceUnitBillingModelsV1 } from "../types/billing.js";
import { isUnitBilledProtocol } from "../billing/unit.js";

/**
 * The provider ID a seller announces for one of its providers: 12 lowercase
 * hex characters keyed by the seller's private key, so buyers can route to the
 * provider without learning which plugin (and so which upstream) serves it.
 * Providers with the same name get the same ID, as several upstreams of one
 * provider share a name. Stable for a seller identity.
 */
export function announcedProviderId(privateKey: Uint8Array, providerName: string): string {
  return createHmac("sha256", privateKey)
    .update(`antseed-provider-id:${providerName.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 12);
}

/** The name buyers see for a provider: its ID when `useIds`, else its own name. */
export function announcedProviderName(privateKey: Uint8Array, providerName: string, useIds: boolean): string {
  return useIds ? announcedProviderId(privateKey, providerName) : providerName;
}

/** What a provider says about the protocols of its services. */
export interface ServiceProtocolSource {
  readonly name: string;
  readonly serviceApiProtocols?: Readonly<Record<string, readonly ServiceApiProtocol[]>>;
  readonly serviceUnitBillingModels?: ServiceUnitBillingModelsV1;
}

/**
 * The protocols a provider offers `service` through: the ones it declares for it, else the ones
 * it prices it in (its unit billing models), else the ones its name implies, which may be none.
 * The seller announces these and forwards only their endpoints, so both read this one rule.
 * `nameDefaults` lets a caller that asks for many services infer from the name once.
 */
export function serviceProtocolsOf(
  provider: ServiceProtocolSource,
  service: string,
  nameDefaults: readonly ServiceApiProtocol[] = inferProviderDefaultServiceApiProtocols(provider.name),
): readonly ServiceApiProtocol[] {
  const declared = provider.serviceApiProtocols?.[service];
  if (declared?.length) return declared;
  const billed = Object.keys(provider.serviceUnitBillingModels?.[service] ?? {}) as ServiceApiProtocol[];
  return billed.length > 0 ? billed : nameDefaults;
}

/** Whether a provider sells `service` through a protocol billed per unit, such as an image or a video. A provider's name implies none. */
export function isBilledPerUnit(provider: Omit<ServiceProtocolSource, 'name'>, service: string): boolean {
  return [...provider.serviceApiProtocols?.[service] ?? [], ...Object.keys(provider.serviceUnitBillingModels?.[service] ?? {})].some(isUnitBilledProtocol);
}

/**
 * A provider's service protocols with the rest filled in by `serviceProtocolsOf`, for services that
 * declare none: with the name replaced by an ID, buyers can no longer infer them. A service it can
 * say nothing about is left out.
 */
export function withDefaultServiceApiProtocols(
  provider: ServiceProtocolSource & { readonly services: readonly string[] },
): Record<string, ServiceApiProtocol[]> | undefined {
  const nameDefaults = inferProviderDefaultServiceApiProtocols(provider.name);
  let filled: Record<string, ServiceApiProtocol[]> | undefined;
  for (const service of provider.services) {
    if (provider.serviceApiProtocols?.[service]?.length) continue;
    const protocols = serviceProtocolsOf(provider, service, nameDefaults);
    if (protocols.length === 0) continue;
    filled ??= { ...provider.serviceApiProtocols } as Record<string, ServiceApiProtocol[]>;
    filled[service] = [...protocols];
  }
  return filled ?? (provider.serviceApiProtocols as Record<string, ServiceApiProtocol[]> | undefined);
}
