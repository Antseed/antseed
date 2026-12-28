import { getAddress, SigningKey, Transaction, type Provider } from 'ethers'

/** Most transactions looked at for one auditor: a contract wallet sends none itself, however many name it. */
const MAX_TRANSACTIONS = 20

/**
 * An auditor's compressed public key, from the signature of the newest transaction it sent itself, or null without one.
 * `events` are contract events that name it, oldest first, such as its `ModelAudited` events. Outsiders cannot get in
 * the way here, as they can on the relays.
 */
export async function publicKeyFromTransactions(
  provider: Pick<Provider, 'getTransaction'>,
  auditor: string,
  events: readonly { transactionHash: string }[],
): Promise<string | null> {
  const hashes = [...new Set(events.map(({ transactionHash }) => transactionHash).reverse())]
  for (const hash of hashes.slice(0, MAX_TRANSACTIONS)) {
    const transaction = await provider.getTransaction(hash)
    // Another auditor may have sent this one's signed audit.
    if (!transaction || getAddress(transaction.from) !== getAddress(auditor)) continue
    // Throws unless the signature is the sender's.
    const { fromPublicKey } = Transaction.from(transaction)
    if (fromPublicKey) return SigningKey.computePublicKey(fromPublicKey, true)
  }
  return null
}
