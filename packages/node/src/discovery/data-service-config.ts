import { DATA_SERVICE_PATH_PREFIX, dataServicePath, dataServiceRoute } from '@antseed/api-adapter';
import { isDataServiceProtocol, type ServiceApiProtocol } from '@antseed/protocol/service-api';
import type { ServiceUnitBillingModelsV1 } from '@antseed/protocol/billing';
import { validateUnitBillingModelForProtocolV1 } from '../billing/unit.js';
import { isUnambiguousDataRequestPath } from '../proxy/request-path.js';

/** A data service in a seller's announcement: the fields its rules read. */
export interface DataServiceAnnouncement {
  serviceApiProtocols?: Record<string, readonly ServiceApiProtocol[] | readonly string[]>;
  serviceUnitBillingModels?: ServiceUnitBillingModelsV1;
}

/** One broken rule of a data service, with the service it is about. */
export interface DataServiceConfigError {
  service: string;
  message: string;
}

/**
 * Whether a service name can be written in a data path: the buyer proxy encodes it into
 * `/v1/data/<service>/`, and the seller must read the same name back from a path it serves.
 */
export function isCallableDataServiceName(service: string): boolean {
  const path = dataServicePath({ remainder: '/' }, service);
  return isUnambiguousDataRequestPath(path) && dataServiceRoute({ path })?.service === service;
}

/**
 * Whether a data service name is printable ASCII, so any HTTP stack carries it in a header
 * (`x-antseed-service`) as it is, and every buyer reads it the same.
 */
export function isHeaderSafeDataServiceName(service: string): boolean {
  return /^[\x20-\x7e]+$/.test(service);
}

/**
 * Whether a data service name reads as a seller pin, `<peerId>@<service>`: a buyer would take
 * its prefix for the seller to call and send the rest as the service, so no call could name it.
 */
export function isPinShapedDataServiceName(service: string): boolean {
  return /^(?:0x)?[0-9a-f]{40}\s*@/i.test(service);
}

/**
 * The rules a service on a data protocol (`http-402`) breaks, empty when it follows them all:
 *
 * - it announces that protocol and no other, since it has one price per service, and a price
 *   listed for that protocol is announced with it;
 * - it lists that price as a unit billing model for the protocol (no components: free);
 * - its name can be written in a `/v1/data/<service>/` path, is printable ASCII, and does not
 *   read as a seller pin (`<peerId>@<service>`).
 *
 * A seller checks its own providers with this before it serves them, and a buyer checks the
 * metadata it reads, so a service that breaks one is never listed under a price it cannot bill.
 */
export function dataServiceConfigErrors(announcement: DataServiceAnnouncement): DataServiceConfigError[] {
  const errors: DataServiceConfigError[] = [];
  // A data price with no data protocol announced for it: the service would be listed and served as
  // something else, at a price nothing bills.
  const declared = announcement.serviceApiProtocols ?? {};
  for (const [service, models] of Object.entries(announcement.serviceUnitBillingModels ?? {})) {
    if (!models || typeof models !== 'object') continue;
    const protocols = Object.hasOwn(declared, service) ? declared[service] : undefined;
    for (const protocol of Object.keys(models).filter(isDataServiceProtocol)) {
      if (!Array.isArray(protocols) || !protocols.includes(protocol)) {
        errors.push({
          service,
          message: `Service "${service}" lists a ${protocol} price but does not announce ${protocol}: announce ${protocol} as its only service API protocol`,
        });
      }
    }
  }
  for (const [service, protocols] of Object.entries(declared)) {
    if (!Array.isArray(protocols)) continue;
    const dataProtocol = protocols.find(isDataServiceProtocol);
    if (!dataProtocol) continue;
    const others = protocols.filter((protocol) => protocol !== dataProtocol);
    if (others.length > 0) {
      errors.push({
        service,
        message: `Service "${service}" announces ${dataProtocol} with ${others.join(', ')}: a data service announces ${dataProtocol} only, so serve the other protocols under another service name`,
      });
    }
    const model = announcement.serviceUnitBillingModels?.[service]?.[dataProtocol];
    if (!model) {
      errors.push({
        service,
        message: `Service "${service}" on ${dataProtocol} lists no per-request price: set its ${dataProtocol} unit billing model (no components for a free service)`,
      });
    } else {
      for (const message of validateUnitBillingModelForProtocolV1(dataProtocol, model)) {
        errors.push({ service, message: `Service "${service}": ${message}` });
      }
    }
    if (!isCallableDataServiceName(service)) {
      errors.push({
        service,
        message: `Service "${service}" cannot be named in a ${DATA_SERVICE_PATH_PREFIX} path: a data service name has no "/", "\\", control character or surrounding space, and is not "." or ".."`,
      });
    }
    if (!isHeaderSafeDataServiceName(service)) {
      errors.push({
        service,
        message: `Service "${service}" is not printable ASCII: a data service name is carried in a header, so it uses printable ASCII only`,
      });
    }
    if (isPinShapedDataServiceName(service)) {
      errors.push({
        service,
        message: `Service "${service}" reads as a seller pin (<peerId>@<service>): a data service name does not start with a peer id and "@"`,
      });
    }
  }
  return errors;
}
