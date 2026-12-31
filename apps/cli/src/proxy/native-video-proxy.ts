import { nativeVideoAcceptance, type NativeVideoRoute, type SerializedHttpResponse } from '@antseed/api-adapter'
import { VIDEO_PRICE_HEADER } from '@antseed/node'
import type { ResourceRoute, ResourceRoutes } from './resource-routes.js'

export interface VideoRequestError {
  statusCode: number
  body: { error: { code: string; message: string } }
}

/**
 * Prepares a native video request before seller selection.
 *
 * A create may go to any seller that serves the model. Retrieve
 * requests must go back to the exact seller, provider and service that accepted the job,
 * because only that seller knows the job ID.
 */
export function prepareVideoRequest(
  route: NativeVideoRoute,
  headers: Record<string, string>,
  routes: ResourceRoutes,
): { headers: Record<string, string> } | { error: VideoRequestError } {
  if (route.action === 'create') {
    return { headers }
  }
  const job = route.resourceId ? routes.resolve(route.protocol, route.resourceId) : null
  if (!job) {
    return { error: { statusCode: 404, body: { error: { code: 'video_route_not_found', message: 'Unknown video job' } } } }
  }
  return { headers: { ...headers, ...pinHeaders(job) } }
}

function pinHeaders(route: ResourceRoute): Record<string, string> {
  return {
    'x-antseed-pin-peer': route.sellerPeerId,
    'x-antseed-provider': route.provider,
    'x-antseed-service': route.service,
  }
}

/**
 * Tags a seller's video response for the client and remembers which seller
 * accepted a new job, so later retrieve requests route back to it.
 * Returns true when a new job route was recorded and should be persisted.
 */
export function recordVideoAcceptance(
  route: NativeVideoRoute,
  response: SerializedHttpResponse,
  seller: { peerId: string; provider: string; service: string | null },
  routes: ResourceRoutes,
): boolean {
  response.headers['x-antseed-seller-peer'] = seller.peerId
  if (route.action === 'retrieve') return false
  const resourceId = nativeVideoAcceptance(route.protocol, response)
  if (!resourceId || !seller.service) return false
  const priceUsdc = response.headers[VIDEO_PRICE_HEADER]
  routes.record({
    protocol: route.protocol, resourceId, sellerPeerId: seller.peerId.toLowerCase(), provider: seller.provider, service: seller.service,
    ...(priceUsdc !== undefined ? { priceUsdc } : {}),
  })
  return true
}
