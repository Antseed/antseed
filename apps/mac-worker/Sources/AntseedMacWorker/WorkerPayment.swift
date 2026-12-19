import Foundation

/// Payment for this worker's earlier answers on a channel, checked before it
/// serves the next one there (docs/protocol/colony-pool.md, "Paid before
/// served"); the same rules as `worker-payment.ts` in @antseed/node.
///
/// A buyer's request carries its latest SpendingAuth on the channel (`pay`).
/// The worker checks that the channel's buyer signed it for the trusted
/// Channels contract, that the on-chain reserve covers it, and that what it
/// attributes to this worker pays for the worker's earlier answers there at the
/// prices the pool declared. Amounts are USDC base units; past UInt64 they
/// saturate, which no real reserve reaches.
enum WorkerPayment {
    /// Answers on one channel served before they are paid, the one being admitted included.
    static let maxUnpaidAnswers = 2
    /// Answers on one channel that may be cut off after some of it was sent within `interruptedWindow`
    /// seconds (the node worker's MAX_INTERRUPTED_ANSWERS and INTERRUPTED_WINDOW_MS).
    static let maxInterruptedAnswers = 2
    static let interruptedWindow: TimeInterval = 30 * 60

    struct Proof {
        /// uint256, big-endian.
        let cumulativeAmount: [UInt8]
        let metadata: Data
        let signature: Data
    }

    /// A service's token prices, USD per million, as the pool's welcome declares them.
    struct Price: Equatable {
        let input: Double
        let output: Double
        let cachedInput: Double?

        /// Some token costs something: at all-zero prices no payment could ever be owed.
        var isChargeable: Bool { input > 0 || output > 0 || (cachedInput ?? 0) > 0 }

        init(input: Double, output: Double, cachedInput: Double? = nil) {
            self.input = input
            self.output = output
            self.cachedInput = cachedInput
        }

        init?(_ value: Any?) {
            guard let fields = value as? [String: Any],
                  let input = (fields["inputUsdPerMillion"] as? NSNumber)?.doubleValue,
                  let output = (fields["outputUsdPerMillion"] as? NSNumber)?.doubleValue,
                  input.isFinite, output.isFinite, input >= 0, output >= 0 else { return nil }
            let cached = (fields["cachedInputUsdPerMillion"] as? NSNumber)?.doubleValue
            if let cached, !cached.isFinite || cached < 0 { return nil }
            self.init(input: input, output: output, cachedInput: cached)
        }
    }

    enum Failure: Error, LocalizedError {
        case notTheBuyer, beyondReserve, overAttributed, signatureForm
        var errorDescription: String? {
            switch self {
            case .signatureForm: "The payment's signature is not in the form the Channels contract accepts"
            case .notTheBuyer: "The payment is not signed by the channel's buyer"
            case .beyondReserve: "The payment exceeds the channel's reserve"
            case .overAttributed: "The payment attributes more to workers than it authorizes"
            }
        }
    }

    /// The envelope's `pay`, or nil when it is absent or malformed.
    static func parse(_ value: Any?) -> Proof? {
        guard let fields = value as? [String: Any],
              let amount = fields["cumulativeAmount"] as? String, let cumulative = uint256(decimal: amount),
              let metadataHex = fields["metadata"] as? String, metadataHex.hasPrefix("0x"), let metadata = try? Data(hexString: metadataHex),
              let signatureHex = fields["signature"] as? String, let signature = try? Data(hexString: signatureHex), signature.count == 65
        else { return nil }
        return Proof(cumulativeAmount: cumulative, metadata: metadata, signature: signature)
    }

    /// What `proof` attributes to `worker` on `channel`, once it is `buyer`'s
    /// SpendingAuth for that channel on the Channels contract `channels` of
    /// chain `chainId`, and within `deposit` (the channel's on-chain reserve).
    static func attributed(_ proof: Proof, channel: String, buyer: String, worker: String, deposit: UInt64, chainId: UInt64, channels: String) throws -> UInt64 {
        guard isContractSignature(proof.signature) else { throw Failure.signatureForm }
        let digest = try spendingAuthDigest(channel: Data(hexString: channel), cumulativeAmount: proof.cumulativeAmount,
                                            metadata: proof.metadata, chainId: chainId, channels: Data(hexString: channels))
        guard let signer = try? recoverAddress(digest: digest, signature: proof.signature),
              signer.lowercased() == buyer.lowercased() else { throw Failure.notTheBuyer }
        let authorized = abiUInt64(proof.cumulativeAmount)
        guard authorized <= deposit else { throw Failure.beyondReserve }
        guard let tail = attribution(metadata: proof.metadata) else { return 0 }
        // The contract pays workers out of the settled amount: attribution beyond it is credit nothing funds.
        var total: UInt64 = 0
        for entry in tail {
            let (sum, overflow) = total.addingReportingOverflow(entry.amount)
            guard !overflow, sum <= authorized else { throw Failure.overAttributed }
            total = sum
        }
        let wanted = worker.lowercased()
        return tail.first { $0.worker == wanted }?.amount ?? 0
    }

    /// secp256k1's group order halved: OpenZeppelin's ECDSA, which AntseedChannels recovers with, refuses a larger `s`.
    private static let secp256k1HalfOrder: [UInt8] = Array(try! Data(hexString: "7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0"))

    /// Whether AntseedChannels would accept `signature` (r ‖ s ‖ v) as it is: OpenZeppelin's
    /// ECDSA.recover takes only `v` 27 or 28 and a low `s`. A payment it would revert on can
    /// never settle, so it pays for nothing (the node worker's isContractSignature).
    static func isContractSignature(_ signature: Data) -> Bool {
        let bytes = [UInt8](signature)
        guard bytes.count == 65, bytes[64] == 27 || bytes[64] == 28 else { return false }
        let s = Array(bytes[32..<64])
        return !secp256k1HalfOrder.lexicographicallyPrecedes(s)
    }

    /// Which Channels contract a pool's credit figures are for, against `channels` (the one a payment was
    /// checked on, or the one saved with a channel's close): the pool keys credit by the contract its
    /// registry names (`settles`, nil when that couldn't be read), so only figures for the same one say
    /// what the channel was credited.
    enum CreditScope: Equatable { case same, other, unknown }

    static func creditScope(_ settles: String?, channels: String) -> CreditScope {
        guard let settles else { return .unknown }
        return settles.lowercased() == channels.lowercased() ? .same : .other
    }

    /// What to log once a channel this worker served ended and the pool credited it `credited` of the
    /// `trusted` its buyer's payments attributed to it; nil when nothing is short. From what the
    /// channel still holds unattributed (`held`) the pool's seller can still pay this worker
    /// (AntseedColonyPool.attributeHeld, which only the pool's operators may submit) until someone
    /// releases it to the pool's remainder recipient. `releaseAt` (unix seconds; 0 while no release was
    /// started) is when anyone may: it makes the rest releasable, and moves nothing by itself.
    static func closedChannelNote(channel: String, trusted: UInt64, credited: UInt64, held: UInt64, releaseAt: UInt64, now: Date = Date()) -> String? {
        guard credited < trusted else { return nil }
        let unpaid = "channel \(channel.prefix(18))… closed with \(trusted - credited) of the \(trusted) USDC units the buyer signed to this Mac unpaid"
        guard held > 0 else { return unpaid + ": the pool settled an older payment, and holds nothing more on the channel to pay it from" }
        let release = releaseAt == 0
            ? "which a first release call allows after a 7-day wait"
            : TimeInterval(releaseAt) <= now.timeIntervalSince1970
                ? "which anyone may do now"
                : "which anyone may do from \(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(releaseAt))))"
        return unpaid + ": the pool still holds unattributed proceeds on it, from which the pool's seller can still pay this Mac until someone releases them to the pool's remainder recipient, \(release) (a worker cannot claim them itself)"
    }

    /// What of `attributed` (signed to this worker at the channel's cumulative amount `cumulative`)
    /// the pool contract can still pay it, given what it settled on the channel, credited the worker
    /// there, and holds for the channel settled but unattributed: AntseedColonyPool pays a worker's
    /// attribution from a settlement's new delta first, then from that held value, so attribution
    /// beyond what it already credited plus both is credit nothing funds. The held value is shared by
    /// the channel's workers: one may draw it first, and then `WorkerPaymentLedger.reconcile` owes the
    /// rest again. This is the worker's admission rule, and a cautious one: a payment at or below the
    /// settled amount can't advance settlement, so it counts only the held value (at it) or nothing
    /// beyond what was credited (below it). The pool's operator can still pay either one's tail from
    /// the held value with `attributeHeld`, whatever its amount; the worker counts that once the
    /// contract credits it. The node worker's redeemableAttribution.
    static func redeemable(attributed: UInt64, cumulative: UInt64, settled: UInt64, credited: UInt64, held: UInt64) -> UInt64 {
        // At or below the settled amount it can't advance settlement: only the held value (a close,
        // top-up or attributeHeld at it) or what was credited (below it) counts.
        guard cumulative >= settled else { return min(attributed, credited) }
        let (partial, overflow) = credited.addingReportingOverflow(cumulative - settled)
        let (cap, overflow2) = partial.addingReportingOverflow(held)
        return overflow || overflow2 ? attributed : min(attributed, cap)
    }

    private static let domainTypeHash = keccak256(Array("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)".utf8))
    private static let domainNameHash = keccak256(Array("AntseedChannels".utf8))
    private static let domainVersionHash = keccak256(Array("1".utf8))
    private static let spendingAuthTypeHash = keccak256(Array("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)".utf8))
    private static let workerTailMagic = keccak256(Array("antseed:worker-attribution:v1".utf8))

    /// The EIP-712 digest AntseedChannels verifies a SpendingAuth against.
    static func spendingAuthDigest(channel: Data, cumulativeAmount: [UInt8], metadata: Data, chainId: UInt64, channels: Data) -> [UInt8] {
        let domain = keccak256(domainTypeHash + domainNameHash + domainVersionHash
            + abiWord(chainId) + [UInt8](repeating: 0, count: 12) + Array(channels))
        let auth = keccak256(spendingAuthTypeHash + Array(channel) + cumulativeAmount + keccak256(metadata))
        return keccak256([0x19, 0x01] + domain + auth)
    }

    /// The metadata's worker-attribution tail, read by the rules
    /// AntseedColonyPool applies: nil when there is none or it is malformed.
    /// Workers are lowercase 0x-hex.
    static func attribution(metadata: Data) -> [(worker: String, amount: UInt64)]? {
        let bytes = [UInt8](metadata)
        let headBytes = 256, trailerBytes = 33, entryBytes = 36
        guard bytes.count >= headBytes + trailerBytes,
              Array(bytes.suffix(32)) == workerTailMagic else { return nil }
        let count = Int(bytes[bytes.count - trailerBytes])
        guard (1...8).contains(count), bytes.count >= headBytes + trailerBytes + count * entryBytes else { return nil }
        let start = bytes.count - trailerBytes - count * entryBytes
        var previous = [UInt8](repeating: 0, count: 20)
        var entries: [(worker: String, amount: UInt64)] = []
        for i in 0..<count {
            let offset = start + i * entryBytes
            let address = Array(bytes[offset..<(offset + 20)])
            // Strictly ascending, never zero: anything else is not a tail at all.
            guard previous.lexicographicallyPrecedes(address) else { return nil }
            previous = address
            entries.append((Data(address).prefixedHex.lowercased(), abiUInt64(bytes[(offset + 20)..<(offset + entryBytes)])))
        }
        return entries
    }

    /// `worker`'s cumulative amount in the metadata's attribution tail; nil when the tail is malformed or doesn't name it.
    static func attributedAmount(metadata: Data, worker: String) -> UInt64? {
        let wanted = worker.lowercased()
        return attribution(metadata: metadata)?.first { $0.worker == wanted }?.amount
    }

    /// USDC base units an answer costs at `price`: the buyer's own formula (computeCostUsdc).
    static func cost(promptTokens: Int, cachedTokens: Int = 0, completionTokens: Int, price: Price) -> UInt64 {
        let fresh = Double(max(0, promptTokens - cachedTokens))
        let usd = (fresh * price.input + Double(cachedTokens) * (price.cachedInput ?? price.input) + Double(completionTokens) * price.output) / 1_000_000
        let units = (usd * 1_000_000).rounded(.toNearestOrAwayFromZero)
        return units > 0 ? (units >= Double(UInt64.max) ? .max : UInt64(units)) : 0
    }

    /// A decimal string as a big-endian uint256; nil when it isn't one.
    static func uint256(decimal: String) -> [UInt8]? {
        guard !decimal.isEmpty, decimal.count <= 78, decimal.allSatisfy(\.isASCII), decimal.allSatisfy(\.isNumber) else { return nil }
        var value = [UInt8](repeating: 0, count: 32)
        for digit in decimal.utf8 {
            var carry = Int(digit - 48)
            for i in stride(from: 31, through: 0, by: -1) {
                let next = Int(value[i]) * 10 + carry
                value[i] = UInt8(next & 0xff)
                carry = next >> 8
            }
            if carry != 0 { return nil }
        }
        return value
    }
}

/// What each channel owes this worker for its answers, and has paid. `admit`
/// before serving, then `served` with the answer's cost once the pool says its
/// buyer took the whole answer, `interrupted` when it was cut off after some of
/// it was sent (the pool cancelling it before the buyer took its end included),
/// or `released` when no answer reached the buyer. With a file, every change is
/// saved there, so a restarted app resumes each channel where it was.
///
/// Signed attribution is trusted until settlement shows otherwise: the pool
/// contract credits workers from the auth the pool settles, which may not be
/// the one the buyer showed this Mac (an older one at the same amount, or one
/// whose attribution the settlement could not yet cover). `reconcile` compares
/// the two once the channel settled past a payment; what it left unpaid is owed
/// again, for the buyer's later payments and the pool's later settlements to cover.
@MainActor
final class WorkerPaymentLedger {
    /// A signed payment not yet seen settled: the channel's cumulative amount and what it attributed to this worker.
    struct Checkpoint: Codable, Equatable {
        var cumulative: UInt64
        var attributed: UInt64
    }

    /// What a channel is read on-chain with: its buyer and pool seller, and the Channels contract it was
    /// verified on (all lowercase). The node worker's ChannelParties.
    struct Parties: Codable, Equatable {
        var buyer: String
        var pool: String
        var channels: String

        init(buyer: String, pool: String, channels: String) {
            self.buyer = buyer.lowercased()
            self.pool = pool.lowercased()
            self.channels = channels.lowercased()
        }
    }

    /// A channel whose buyer requested a timeout close (or that ended), kept until its final credit was
    /// checked: the buyer, pool and Channels contract to read it with, and when the close was first seen
    /// (unix seconds). The node worker's ClosingChannel.
    struct Closing: Codable, Equatable {
        var buyer: String
        var pool: String
        var channels: String
        var since: Double

        var parties: Parties { Parties(buyer: buyer, pool: pool, channels: channels) }
    }

    struct Account: Codable {
        /// What counts as paid to this worker: the most a buyer-signed payment attributed to it (a lower,
        /// older one never lowers it), never less than `credited`.
        var paid: UInt64 = 0
        /// The most the pool contract credited this worker on the channel: paid for good, whatever payment a
        /// request carries.
        var credited: UInt64 = 0
        /// The cost of each answer served and not yet covered by `paid`, oldest first.
        var owed: [UInt64] = []
        /// Cost of every answer served before `owed`.
        var settledCost: UInt64 = 0
        /// The cost of each answer at the end of `settledCost` that a signed payment covers but the pool
        /// contract has yet to credit, oldest first.
        var provisional: [UInt64] = []
        /// Signed payments not yet seen settled, each attributing more than the last.
        var checkpoints: [Checkpoint] = []
        /// When each recent answer was cut off after some of it was sent (unix seconds), oldest first.
        var interrupted: [Double] = []
        /// Requests admitted and still running, an answer waiting on the pool's word that its buyer took it
        /// included (never saved: none survive a restart).
        var running = 0
        /// Its buyer requested a timeout close: it takes no more requests, and is kept (saved too) until the
        /// channel ended and its final credit was checked.
        var closing: Closing?
        /// Who to read the channel with, to see it end even when no later request comes (`openChannels`).
        var parties: Parties

        enum CodingKeys: String, CodingKey { case paid, credited, owed, settledCost, provisional, checkpoints, interrupted, closing, parties }
    }

    private struct Snapshot: Codable {
        var channels: [String: Account]
        var order: [String]
    }

    private static let maxChannels = 10_000
    private static let maxCheckpoints = 16
    /// Answers per channel a payment covers before the pool contract credits them, kept one by one so a
    /// settlement crediting less owes each again on its own; past this many the oldest count as covered
    /// in one sum, as answers served before the worker remembered the channel do (MAX_PROVISIONAL_ANSWERS).
    private static let maxProvisional = 64
    private let file: URL?
    private let now: () -> Date
    private var accounts: [String: Account] = [:]
    /// Least recently used first.
    private var order: [String] = []

    init(file: URL? = nil, now: @escaping () -> Date = Date.init) {
        self.file = file
        self.now = now
        guard let file, let data = try? Data(contentsOf: file),
              let snapshot = try? JSONDecoder().decode(Snapshot.self, from: data) else { return }
        accounts = snapshot.channels
        order = snapshot.order.filter { snapshot.channels[$0] != nil }
    }

    /// nil when a request on `channel`, whose payment at the channel's cumulative amount `cumulative`
    /// attributes `attributed` to this worker, where the pool contract has credited this worker `credited`,
    /// may be served; else why not. What the contract credited counts however old the request's payment
    /// is: the buyer signs before the pool picks a worker, so a request can carry an older payment than
    /// the one the pool has since settled. `parties` are kept to read the channel with (`openChannels`).
    func admit(channel: String, parties: Parties, attributed: UInt64, cumulative: UInt64 = 0, credited: UInt64 = 0) -> String? {
        let key = channel.lowercased()
        var account: Account
        if let existing = accounts[key] {
            account = existing
            order.removeAll { $0 == key }
        } else {
            if accounts.count >= Self.maxChannels, !evictOne() {
                return "This worker is serving too many channels at once to take another"
            }
            // A channel this worker no longer remembers: what its payment already attributes, or the
            // contract credited, paid for answers served before, never for new ones.
            let covered = max(attributed, credited)
            account = Account(paid: covered, credited: credited, settledCost: covered, parties: parties)
        }
        account.parties = parties
        order.append(key)
        defer { save() }
        guard account.closing == nil else {
            accounts[key] = account
            return "This channel's buyer requested its close; it takes no more requests"
        }
        if attributed > account.paid {
            account.paid = attributed
            account.checkpoints.append(Checkpoint(cumulative: cumulative, attributed: attributed))
            if account.checkpoints.count > Self.maxCheckpoints { account.checkpoints.removeFirst() }
        }
        Self.apply(credited: credited, to: &account)
        guard account.owed.count + account.running + 1 <= WorkerPayment.maxUnpaidAnswers else {
            accounts[key] = account
            return "Payment for this worker's earlier answers on this channel has not arrived (\(account.owed.count) unpaid); retry once it is signed"
        }
        let since = now().timeIntervalSince1970 - WorkerPayment.interruptedWindow
        account.interrupted.removeAll { $0 <= since }
        if account.interrupted.count >= WorkerPayment.maxInterruptedAnswers {
            accounts[key] = account
            let retryIn = Int((account.interrupted[0] - since).rounded(.up))
            return "\(account.interrupted.count) of this worker's answers on this channel were cut off recently; retry in \(retryIn)s"
        }
        account.running += 1
        accounts[key] = account
        return nil
    }

    /// The admitted request on `channel` delivered an answer costing `cost`. One costing nothing is owed nothing.
    func served(channel: String, cost: UInt64) {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return }
        account.running = max(0, account.running - 1)
        if cost > 0 { account.owed.append(cost) }
        accounts[key] = account
        save()
    }

    /// The admitted request on `channel` was cut off after some of its answer was sent: not owed (the
    /// buyer can't verify, so never pays for, an answer without its end), but counted, so cancelling
    /// each answer before it completes gets only `WorkerPayment.maxInterruptedAnswers` per window.
    func interrupted(channel: String) {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return }
        account.running = max(0, account.running - 1)
        account.interrupted.append(now().timeIntervalSince1970)
        if account.interrupted.count > WorkerPayment.maxInterruptedAnswers { account.interrupted.removeFirst() }
        accounts[key] = account
        save()
    }

    /// `channel`'s buyer (read with `parties`) requested a timeout close, or the channel ended: it takes
    /// no more requests, but its account stays (never evicted, and saved) until `forget`, once the channel
    /// ended and its final credit was checked against what was signed. Returns whether this worker has an
    /// account there.
    @discardableResult
    func closing(channel: String, parties: Parties) -> Bool {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return false }
        if account.closing == nil {
            account.closing = Closing(buyer: parties.buyer, pool: parties.pool, channels: parties.channels,
                                      since: now().timeIntervalSince1970)
            accounts[key] = account
            save()
        }
        return true
    }

    /// The channels kept until their close finishes (`closing`), oldest first.
    var closingChannels: [(channel: String, close: Closing)] {
        accounts.compactMap { key, account in account.closing.map { (key, $0) } }.sorted { $0.close.since < $1.close.since }
    }

    /// The channels not (yet) seen closing whose buyers signed this worker more than the pool contract was
    /// seen crediting it, with their parties, least recently used first: a channel can end after its last
    /// request, so a worker reads these too, to check their final credit (see `closing`) when no further
    /// request comes. The node worker's openChannels.
    var openChannels: [(channel: String, parties: Parties)] {
        order.compactMap { key in
            guard let account = accounts[key], account.closing == nil, account.paid > account.credited else { return nil }
            return (key, account.parties)
        }
    }

    /// The most a buyer-signed payment on `channel` attributed to this worker (0 when none).
    func trusted(channel: String) -> UInt64 {
        accounts[channel.lowercased()]?.paid ?? 0
    }

    /// Forget `channel`: it ended on-chain, so it never gets another request to replay a payment on.
    /// Returns the most a buyer-signed payment there attributed to this worker (0 when none).
    @discardableResult
    func forget(channel: String) -> UInt64 {
        let key = channel.lowercased()
        guard let account = accounts.removeValue(forKey: key) else { return 0 }
        order.removeAll { $0 == key }
        save()
        return account.paid
    }

    /// The admitted request on `channel` ended without an answer to pay for.
    func released(channel: String) {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return }
        account.running = max(0, account.running - 1)
        accounts[key] = account
    }

    /// Compare what the buyer signed to this worker on `channel` with what the pool
    /// contract can still pay it there, now that the channel settled up to `settled`,
    /// credited this worker `credited` and holds `held` of it unattributed. Each payment
    /// counts only as far as the contract can still pay it (WorkerPayment.redeemable):
    /// what it credited, plus what the payment adds beyond the settlement and the held
    /// value. That holds for payments the channel has yet to settle too: the held value
    /// is shared, so another worker's tail can draw it first. Answers no payment covers
    /// any more are owed again, so the buyer gets no further work until a later payment,
    /// or a later settlement, pays for them. That is no misconduct: the pool may have
    /// settled an older auth at the same amount, and the contract pays what a settlement
    /// could not cover from the next one. Returns whether any was short.
    @discardableResult
    func reconcile(channel: String, settled: UInt64, credited: UInt64, held: UInt64 = 0) -> Bool {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return false }
        account.credited = max(account.credited, credited)
        let credited = account.credited
        func counted(_ checkpoint: Checkpoint) -> UInt64 {
            WorkerPayment.redeemable(attributed: checkpoint.attributed, cumulative: checkpoint.cumulative,
                                     settled: settled, credited: credited, held: held)
        }
        let short = account.checkpoints.contains { counted($0) < $0.attributed }
        // A payment at exactly the settled amount (a tail at the reserve ceiling, where the buyer
        // can't advance) is paid from the held value at the channel's close or top-up, or by the
        // operator's attributeHeld, so it is kept until a settlement moves past it.
        account.checkpoints.removeAll { $0.cumulative < settled }
        if short {
            let redeemable = account.checkpoints.map(counted).reduce(credited, max)
            if redeemable < account.paid {
                account.paid = redeemable
                // Answers counted paid beyond it are owed again, each on its own, ahead of the rest,
                // so they take as many unpaid slots as they did before a payment covered them.
                while account.settledCost > redeemable, let cost = account.provisional.popLast() {
                    account.settledCost -= cost
                    account.owed.insert(cost, at: 0)
                }
                // Covered answers whose boundaries it no longer has (served before it remembered the channel).
                if account.settledCost > redeemable {
                    account.owed.insert(account.settledCost - redeemable, at: 0)
                    account.settledCost = redeemable
                }
            }
        }
        Self.apply(credited: credited, to: &account)
        accounts[key] = account
        save()
        return short
    }

    /// Count what the pool contract credited this worker on a channel (`credited`, the most it ever
    /// reported): it is paid for good, so it covers answers still owed even when no payment a request
    /// carried covers them, and the answers it covers are never owed again. The node worker's applyCredit.
    private static func apply(credited: UInt64, to account: inout Account) {
        account.credited = max(account.credited, credited)
        account.paid = max(account.paid, account.credited)
        // Answers paid for leave `owed`, oldest first, and stay provisional until the pool credits them.
        while let first = account.owed.first {
            let (settled, overflow) = account.settledCost.addingReportingOverflow(first)
            guard !overflow, settled <= account.paid else { break }
            account.settledCost = settled
            account.owed.removeFirst()
            account.provisional.append(first)
            if account.provisional.count > maxProvisional { account.provisional.removeFirst() }
        }
        // Each is part of `settledCost`, so their sum never exceeds it.
        let pending = account.provisional.reduce(UInt64(0)) { sum, cost in
            let (total, overflow) = sum.addingReportingOverflow(cost)
            return overflow ? .max : total
        }
        var final = account.settledCost - min(account.settledCost, pending)
        while let first = account.provisional.first {
            let (covered, overflow) = final.addingReportingOverflow(first)
            guard !overflow, covered <= account.credited else { break }
            final = covered
            account.provisional.removeFirst()
        }
    }

    /// Drop the least recently used account with nothing running and no close pending. A buyer's last
    /// answer on a channel stays owed until a payment the worker never sees, so an
    /// idle account may still list it; dropping it forgives at most the answers a
    /// channel may run ahead, as a fresh channel would get anyway, and a forgotten
    /// channel's payment never pays for new answers (see admit).
    private func evictOne() -> Bool {
        guard let index = order.firstIndex(where: { key in
            accounts[key].map { $0.running == 0 && $0.closing == nil } ?? true
        }) else { return false }
        accounts.removeValue(forKey: order.remove(at: index))
        return true
    }

    private func save() {
        guard let file else { return }
        let snapshot = Snapshot(channels: accounts, order: order)
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}

/// Answers this Mac sent whole, waiting on the pool's word that the buyer's connection took them
/// (`delivered`) or not (`cancel`, or the pool connection ending): only on `delivered` is one owed, and
/// one cancelled first counts as cut off (docs/protocol/colony-pool.md, "Paid before served"). Until
/// then its request still counts as running in the ledger. The node worker's `undelivered`.
@MainActor
final class AnswerDeliveries {
    private let ledger: WorkerPaymentLedger
    /// Request id → the channel its answer is owed on, and its cost.
    private var pending: [String: (channel: String, cost: UInt64)] = [:]
    /// `delivered` for requests still finishing, settled as soon as their answer is registered.
    private var early = Set<String>()

    init(ledger: WorkerPaymentLedger) {
        self.ledger = ledger
    }

    /// Whether request `id`'s answer still waits on the pool's word: its ID stays taken until then, so a
    /// request reusing it can't take over that word.
    func awaiting(_ id: String) -> Bool {
        pending[id] != nil
    }

    /// Request `id`'s answer on `channel`, costing `cost`, went to the pool whole.
    func sent(_ id: String, channel: String, cost: UInt64) {
        if early.remove(id) != nil {
            ledger.served(channel: channel, cost: cost)
        } else {
            pending[id] = (channel, cost)
        }
    }

    /// The pool says request `id`'s buyer took its whole answer. `running`: the request is still finishing,
    /// so its answer may be registered just after.
    func delivered(_ id: String, running: Bool) {
        if let answer = pending.removeValue(forKey: id) {
            ledger.served(channel: answer.channel, cost: answer.cost)
        } else if running {
            early.insert(id)
        }
    }

    /// The pool cancelled request `id`: an answer still waiting never reached its buyer whole.
    func cancelled(_ id: String) {
        early.remove(id)
        if let answer = pending.removeValue(forKey: id) { ledger.interrupted(channel: answer.channel) }
    }

    /// Request `id` finished without an answer to register.
    func finished(_ id: String) {
        early.remove(id)
    }

    /// The pool connection ended: no answer still waiting can be confirmed any more.
    func connectionEnded() {
        for answer in pending.values { ledger.interrupted(channel: answer.channel) }
        pending.removeAll()
        early.removeAll()
    }
}
