/** One seller's service through one of its providers. With no service: any of that provider's. */
export type SellerRoute = { peerId: string; provider: string; serviceId: string | null }

export function isOnRoute(route: SellerRoute, peerId: string, provider: string, serviceId: string): boolean {
  return peerId.toLowerCase() === route.peerId.toLowerCase()
    && provider.toLowerCase() === route.provider.toLowerCase()
    && (route.serviceId === null || serviceId === route.serviceId)
}
