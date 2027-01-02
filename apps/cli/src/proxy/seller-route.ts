/** One seller's service through one of its providers. With no service: any of that provider's. */
export type SellerRoute = { peerId: string; provider: string; serviceId: string | null }

export function isSameProvider(a: SellerRoute, b: SellerRoute): boolean {
  return a.peerId.toLowerCase() === b.peerId.toLowerCase() && a.provider.toLowerCase() === b.provider.toLowerCase()
}

export function isSameRoute(a: SellerRoute, b: SellerRoute): boolean {
  return isSameProvider(a, b) && a.serviceId === b.serviceId
}

export function isOnRoute(route: SellerRoute, peerId: string, provider: string, serviceId: string): boolean {
  return isSameProvider(route, { peerId, provider, serviceId })
    && (route.serviceId === null || serviceId === route.serviceId)
}
