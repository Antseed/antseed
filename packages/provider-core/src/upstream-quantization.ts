import type { ServiceApiProtocol, ServiceCapabilities } from '@antseed/node';
import { validateServiceCapabilityFields } from '@antseed/node';
import { ownEntry, servicesMatching, setEntry } from './upstream-reasoning.js';

/**
 * Local copy of `CAPABILITY_QUANTIZATION_PATTERN` from `@antseed/protocol` /
 * `@antseed/node`: kept here instead of value-importing the new node export so
 * plugins pinning this `provider-core` still load under an older CLI's
 * `@antseed/node` (parity enforced by `upstream-quantization.test.ts`).
 */
export const QUANTIZATION_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** Placeholder values upstreams emit when weight quantization is not known. */
const UNKNOWN_QUANTIZATION_LABELS = new Set(['unknown', 'not-available', 'na', 'none']);

/**
 * Normalizes a raw upstream quantization string (e.g. Ollama's `"Q4_K_M"` or
 * Venice's `"FP8"`) into the wire label, or returns null when it is missing,
 * a placeholder like `"unknown"`, or fails the capability quantization rule.
 */
export function normalizeQuantizationLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || UNKNOWN_QUANTIZATION_LABELS.has(normalized)) return null;
  return QUANTIZATION_LABEL_PATTERN.test(normalized) ? normalized : null;
}

/**
 * Whether the installed `@antseed/node` knows `quantization`: an older validator ignores the field.
 * It stands for a CLI that puts back only the fields two providers sharing a name disagree on, which
 * came with that field. Beside an older one, upstreams that state different labels or token limits
 * would lose their other fills, or not start, so neither is filled.
 */
export const NODE_KNOWS_QUANTIZATION = validateServiceCapabilityFields({ quantization: '!' }).length > 0;

/**
 * Services whose quantization an upstream listing may fill: a service with no
 * seller-configured `quantization` that offers at least one format in `described`
 * (quantization is a property of the model weights, so a text service that also
 * exposes another format such as `anthropic-messages` still qualifies, while
 * media-only services are skipped). None beside an `@antseed/node` that does not know the field.
 */
export function servicesAwaitingQuantization(
  services: readonly string[],
  serviceApiProtocols: Record<string, ServiceApiProtocol[]> | undefined,
  serviceCapabilities: Record<string, ServiceCapabilities> | undefined,
  described: readonly ServiceApiProtocol[],
): string[] {
  if (!NODE_KNOWS_QUANTIZATION) return [];
  return servicesMatching(services, serviceApiProtocols, serviceCapabilities, (protocols, caps) =>
    protocols.some((protocol) => described.includes(protocol)) && caps.quantization === undefined);
}

/**
 * Fill one service's quantization from its upstream, in place. What the seller
 * configured wins: only filled when unset, and only when the normalized label
 * passes the shared announce validator. Returns whether it was filled.
 */
export function fillQuantizationCapability(
  serviceCapabilities: Record<string, ServiceCapabilities>,
  service: string,
  rawQuantization: unknown,
): boolean {
  const quantization = normalizeQuantizationLabel(rawQuantization);
  if (!quantization) return false;
  const configured = ownEntry(serviceCapabilities, service) ?? {};
  if (configured.quantization !== undefined) return false;
  const next: ServiceCapabilities = { ...configured, quantization };
  if (validateServiceCapabilityFields(next).length > 0) return false;
  setEntry(serviceCapabilities, service, next);
  return true;
}
