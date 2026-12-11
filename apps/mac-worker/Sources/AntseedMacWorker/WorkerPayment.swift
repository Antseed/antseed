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
        let authorized = saturating(proof.cumulativeAmount)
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

    /// What to log once a channel this worker served ended and the pool credited it `credited` of the
    /// `trusted` its buyer's payments attributed to it; nil when nothing is short. What the channel
    /// still holds unattributed (`held`) stays claimable with the buyer's signed payment
    /// (AntseedColonyPool.attributeHeld, which anyone may submit) until `releaseAt` (unix seconds; 0
    /// while no release was started); after that the pool's remainder recipient takes it.
    static func closedChannelNote(channel: String, trusted: UInt64, credited: UInt64, held: UInt64, releaseAt: UInt64, now: Date = Date()) -> String? {
        guard credited < trusted else { return nil }
        let unpaid = "channel \(channel.prefix(18))… closed with \(trusted - credited) of the \(trusted) USDC units the buyer signed to this Mac unpaid"
        guard held > 0, releaseAt == 0 || TimeInterval(releaseAt) > now.timeIntervalSince1970 else {
            return unpaid + ": the pool settled an older payment, and its remainder recipient took the rest"
        }
        let until = releaseAt == 0
            ? "until its release is started and the claim window after it ends"
            : "until \(ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(releaseAt))))"
        return unpaid + ": the pool still holds unattributed proceeds on it, which the buyer's signed payment can claim for this Mac \(until)"
    }

    /// What of `attributed` (signed to this worker at the channel's cumulative amount `cumulative`)
    /// the pool contract can still pay it, given what it settled on the channel, credited the worker
    /// there, and holds for the channel settled but unattributed: AntseedColonyPool pays a worker's
    /// attribution from a settlement's new delta first, then from that held value, so attribution
    /// beyond what it already credited plus both is credit nothing funds. The held value is shared by
    /// the channel's workers: one may draw it first, and then `WorkerPaymentLedger.reconcile` owes the
    /// rest again. A payment below the settled amount can no longer be submitted at all. The node
    /// worker's redeemableAttribution.
    static func redeemable(attributed: UInt64, cumulative: UInt64, settled: UInt64, credited: UInt64, held: UInt64) -> UInt64 {
        // At the settled amount only a close or top-up can submit it, paying it from the held value alone.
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
            entries.append((Data(address).prefixedHex.lowercased(), saturating(Array(bytes[(offset + 20)..<(offset + entryBytes)]))))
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

    /// A big-endian unsigned integer as UInt64, saturating.
    static func saturating(_ bigEndian: [UInt8]) -> UInt64 {
        let significant = bigEndian.drop { $0 == 0 }
        guard significant.count <= 8 else { return .max }
        return significant.reduce(0) { ($0 << 8) | UInt64($1) }
    }
}

/// What each channel owes this worker for its answers, and has paid. `admit`
/// before serving, then `served` with the answer's cost, or `released` when no
/// answer reached the buyer. With a file, every change is saved there, so a
/// restarted app resumes each channel where it was.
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

    struct Account: Codable {
        /// The most a buyer-signed payment attributed to this worker (a lower, older one never lowers it).
        var paid: UInt64 = 0
        /// The cost of each answer served and not yet covered by `paid`, oldest first.
        var owed: [UInt64] = []
        /// Cost of every answer served before `owed`.
        var settledCost: UInt64 = 0
        /// Signed payments not yet seen settled, each attributing more than the last.
        var checkpoints: [Checkpoint] = []
        /// When each recent answer was cut off after some of it was sent (unix seconds), oldest first.
        var interrupted: [Double]? = nil
        /// Requests admitted and still running (never saved: none survive a restart).
        var running = 0

        enum CodingKeys: String, CodingKey { case paid, owed, settledCost, checkpoints, interrupted }
    }

    private struct Snapshot: Codable {
        var channels: [String: Account]
        var order: [String]
    }

    private static let maxChannels = 10_000
    private static let maxCheckpoints = 16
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

    /// nil when a request on `channel`, whose payment at the channel's cumulative
    /// amount `cumulative` attributes `attributed` to this worker, may be served; else why not.
    func admit(channel: String, attributed: UInt64, cumulative: UInt64 = 0) -> String? {
        let key = channel.lowercased()
        var account: Account
        if let existing = accounts[key] {
            account = existing
            order.removeAll { $0 == key }
        } else {
            if accounts.count >= Self.maxChannels, !evictOne() {
                return "This worker is serving too many channels at once to take another"
            }
            // A channel this worker no longer remembers: what its payment already
            // attributes paid for answers served before, never for new ones.
            account = Account(paid: attributed, settledCost: attributed)
        }
        order.append(key)
        defer { save() }
        if attributed > account.paid {
            account.paid = attributed
            account.checkpoints.append(Checkpoint(cumulative: cumulative, attributed: attributed))
            if account.checkpoints.count > Self.maxCheckpoints { account.checkpoints.removeFirst() }
        }
        // Answers paid for leave `owed`, oldest first.
        while let first = account.owed.first {
            let (settled, overflow) = account.settledCost.addingReportingOverflow(first)
            guard !overflow, settled <= account.paid else { break }
            account.settledCost = settled
            account.owed.removeFirst()
        }
        guard account.owed.count + account.running + 1 <= WorkerPayment.maxUnpaidAnswers else {
            accounts[key] = account
            return "Payment for this worker's earlier answers on this channel has not arrived (\(account.owed.count) unpaid); retry once it is signed"
        }
        let since = now().timeIntervalSince1970 - WorkerPayment.interruptedWindow
        let interrupted = (account.interrupted ?? []).filter { $0 > since }
        account.interrupted = interrupted
        if interrupted.count >= WorkerPayment.maxInterruptedAnswers {
            accounts[key] = account
            let retryIn = Int((interrupted[0] - since).rounded(.up))
            return "\(interrupted.count) of this worker's answers on this channel were cut off recently; retry in \(retryIn)s"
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
        var interrupted = account.interrupted ?? []
        interrupted.append(now().timeIntervalSince1970)
        if interrupted.count > WorkerPayment.maxInterruptedAnswers { interrupted.removeFirst() }
        account.interrupted = interrupted
        accounts[key] = account
        save()
    }

    /// Forget `channel`: it closed on-chain, so it never gets another request to replay a payment on.
    /// Returns the most a buyer-signed payment there attributed to this worker (0 when none), to
    /// compare with what the pool finally credited it.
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
    /// contract credited it there, now that the channel settled up to `settled` and
    /// holds `held` of it unattributed. A payment settled past but credited short
    /// counts only as far as the contract can still pay it (WorkerPayment.redeemable):
    /// what it credited, plus what each newer payment adds beyond the settlement and
    /// the held value. Answers it no longer covers are owed again, so the buyer gets
    /// no further work until a later payment, or a later settlement, pays for them.
    /// That is no misconduct: the pool may have settled an older auth at the same
    /// amount, and the contract pays what a settlement could not cover from the next
    /// one. Returns whether any was short.
    @discardableResult
    func reconcile(channel: String, settled: UInt64, credited: UInt64, held: UInt64 = 0) -> Bool {
        let key = channel.lowercased()
        guard var account = accounts[key] else { return false }
        // A payment at exactly the settled amount (a tail at the reserve ceiling, where the buyer
        // can't advance) is paid from the held value at the channel's close or top-up: it is short
        // only past that, and is kept until a settlement moves past it.
        let (withHeld, overflow) = credited.addingReportingOverflow(held)
        let short = account.checkpoints.contains {
            $0.cumulative < settled ? $0.attributed > credited : $0.cumulative == settled && !overflow && $0.attributed > withHeld
        }
        account.checkpoints.removeAll { $0.cumulative < settled }
        if short {
            var redeemable = credited
            for checkpoint in account.checkpoints {
                redeemable = max(redeemable, WorkerPayment.redeemable(attributed: checkpoint.attributed, cumulative: checkpoint.cumulative,
                                                                      settled: settled, credited: credited, held: held))
            }
            if redeemable < account.paid {
                account.paid = redeemable
                // Answers counted paid beyond it are owed again, ahead of the rest.
                if account.settledCost > redeemable {
                    account.owed.insert(account.settledCost - redeemable, at: 0)
                    account.settledCost = redeemable
                }
            }
        }
        accounts[key] = account
        save()
        return short
    }

    /// Drop the least recently used account with nothing running. A buyer's last
    /// answer on a channel stays owed until a payment the worker never sees, so an
    /// idle account may still list it; dropping it forgives at most the answers a
    /// channel may run ahead, as a fresh channel would get anyway, and a forgotten
    /// channel's payment never pays for new answers (see admit).
    private func evictOne() -> Bool {
        guard let index = order.firstIndex(where: { key in
            accounts[key].map { $0.running == 0 } ?? true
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
