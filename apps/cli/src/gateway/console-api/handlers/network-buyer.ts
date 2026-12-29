/** The buyer-daemon client the wallet and network handlers share. */
import { buyerJson, type BuyerClient, type BuyerRequestInit } from '../../buyer-control.js'

export { buyerJson, defaultBuyerClient, withIdentity, type BuyerClient } from '../../buyer-control.js'

/** Like `buyerJson`, but null when the buyer cannot answer (optional enrichment). */
export async function optionalBuyerJson(client: BuyerClient, path: string, init?: BuyerRequestInit): Promise<Record<string, unknown> | null> {
  return buyerJson(client, path, init).catch(() => null)
}
