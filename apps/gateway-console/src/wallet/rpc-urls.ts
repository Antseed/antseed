import { BASE_PUBLIC_RPC_URLS } from '@antseed/wallet-config'

/**
 * Base RPC endpoints for the browser, in try order.
 *
 * The gateway sends at most one public default URL ({@link ChainInfo.rpcUrl} is
 * never the operator's own endpoint). One endpoint is a single point of failure:
 * a LAN resolver that filters the host — Pi-hole, AdGuard, corporate DNS — leaves
 * the browser unable to submit a transaction, and the console can only report
 * "HTTP request failed". `BASE_PUBLIC_RPC_URLS` is the reviewed fallback order
 * `apps/payments/web` already uses, so keep it behind the gateway's URL instead
 * of replacing it.
 */
export function baseRpcUrls(rpcUrl: string | null): string[] {
  const urls = rpcUrl ? [rpcUrl, ...BASE_PUBLIC_RPC_URLS] : [...BASE_PUBLIC_RPC_URLS]
  return [...new Set(urls)]
}
