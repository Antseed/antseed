import type { ServiceUnitBillingModelsV1 } from './billing.js';
import type { ServiceCapabilities, ServiceHealth, ServicePerformance, ServiceTokenPricing, TokenPricingUsdPerMillion } from './peer-metadata.js';
import type { ServiceApiProtocol } from './service-api.js';

export interface ProviderPricingMatrixEntry {
  defaults: TokenPricingUsdPerMillion;
  services?: Record<string, ServiceTokenPricing>;
}

export interface ProviderServiceCategoryMatrixEntry {
  services: Record<string, string[]>;
}

export interface ProviderServiceApiProtocolMatrixEntry {
  services: Record<string, ServiceApiProtocol[]>;
}

export interface ProviderServiceUnitBillingModelMatrixEntry {
  services: ServiceUnitBillingModelsV1;
}

export interface ProviderServiceCapabilityMatrixEntry {
  services: Record<string, ServiceCapabilities>;
}

export interface ProviderServiceHealthMatrixEntry {
  services: Record<string, ServiceHealth>;
}

export interface ProviderServicePerformanceMatrixEntry {
  services: Record<string, ServicePerformance>;
}
