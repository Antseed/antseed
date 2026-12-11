import Foundation

/// Minimal JSON-RPC reads: checking that a request's channel belongs to a
/// buyer of this pool, the chain id the payout authorization is bound to, and
/// the pool's payout records.
struct Chain {
    /// Tried in order: a call that fails on one (unreachable, timed out, rate
    /// limited, an error answer) is sent to the next, so one endpoint failing
    /// doesn't refuse every request.
    let rpcURLs: [URL]
    /// Deadline for each endpoint's answer; nil keeps URLSession's default.
    var timeout: TimeInterval? = nil
    var session: URLSession = .shared

    enum Failure: Error, LocalizedError, Equatable {
        case rpc(String)
        /// A pool read answered with nothing: the pool address holds no contract (a seller paying from its own address).
        case noContract
        var errorDescription: String? {
            switch self {
            case .rpc(let message): message
            case .noContract: "This pool has no contract: nothing to link or claim"
            }
        }
    }

    static func selector(_ signature: String) -> Data {
        Data(keccak256(Array(signature.utf8)).prefix(4))
    }

    func call(_ method: String, _ params: [Any]) async throws -> Any {
        try await call(method, params) { $0 }
    }

    /// `call`, with `decode` checking each endpoint's answer: one it rejects (malformed data, say)
    /// is asked of the next endpoint like any other failure.
    func call<T>(_ method: String, _ params: [Any], decode: (Any) throws -> T) async throws -> T {
        let body = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": 1, "method": method, "params": params])
        var lastError: Error = Failure.rpc("No RPC endpoint")
        for url in rpcURLs {
            try Task.checkCancellation()
            do {
                return try decode(try await call(url, body))
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func call(_ url: URL, _ body: Data) async throws -> Any {
        guard let object = try await post(url, body) as? [String: Any] else { throw Failure.rpc("Malformed RPC answer") }
        return try Self.result(of: object)
    }

    /// An `eth_call` result: 0x-prefixed hex, possibly empty (a call to an account without code).
    /// Anything else (null, a number, bad hex) is malformed, never empty data that reads as zero.
    static func hexData(_ result: Any) throws -> Data {
        guard let hex = result as? String, hex.hasPrefix("0x"), let data = try? Data(hexString: hex) else {
            throw Failure.rpc("Malformed eth_call answer")
        }
        return data
    }

    /// A quantity answer (`eth_blockNumber`): 0x-prefixed hex digits.
    static func quantity(_ result: Any) throws -> UInt64 {
        guard let hex = result as? String, hex.hasPrefix("0x"), let value = UInt64(hex.dropFirst(2), radix: 16) else {
            throw Failure.rpc("Malformed quantity answer")
        }
        return value
    }

    /// The latest block number.
    func blockNumber() async throws -> UInt64 {
        try await call("eth_blockNumber", [], decode: Self.quantity)
    }

    private func post(_ url: URL, _ body: Data) async throws -> Any {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        if let timeout { request.timeoutInterval = timeout }
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = body
        let (data, response) = try await session.data(for: request)
        if let status = (response as? HTTPURLResponse)?.statusCode, !(200..<300).contains(status) {
            throw Failure.rpc("RPC answered HTTP \(status)")
        }
        return try JSONSerialization.jsonObject(with: data)
    }

    private static func result(of object: [String: Any]) throws -> Any {
        if let error = object["error"] as? [String: Any] { throw Failure.rpc(error["message"] as? String ?? "RPC error") }
        guard let result = object["result"] else { throw Failure.rpc("Malformed RPC answer") }
        return result
    }

    /// `block`: "latest", or a block number as 0x-hex, so several reads see one state.
    func ethCall(to: String, data: Data, block: String = "latest") async throws -> Data {
        try await call("eth_call", [["to": to, "data": data.prefixedHex], block], decode: Self.hexData)
    }

    /// A read `batchEthCall` sends: the contract and its calldata.
    struct Read: Sendable {
        let to: String
        let data: Data
    }

    /// The answers to `reads` at `block` ("latest", or a 0x-hex block number), in order, sent as
    /// JSON-RPC batches of `batchSize`, each tried on the endpoints in order. An endpoint that answers
    /// a batch with anything but a list (batches unsupported) gets the reads one by one, eight at a
    /// time. Any read that fails, or answers malformed data, fails the whole call: a missing value
    /// must never read as zero.
    func batchEthCall(_ reads: [Read], block: String = "latest", batchSize: Int = 50) async throws -> [Data] {
        var answers: [Data] = []
        answers.reserveCapacity(reads.count)
        for start in stride(from: 0, to: reads.count, by: batchSize) {
            answers += try await batch(Array(reads[start..<min(start + batchSize, reads.count)]), block: block)
        }
        return answers
    }

    private func batch(_ reads: [Read], block: String) async throws -> [Data] {
        let requests: [[String: Any]] = reads.enumerated().map { id, read in
            ["jsonrpc": "2.0", "id": id, "method": "eth_call", "params": [["to": read.to, "data": read.data.prefixedHex], block]]
        }
        let body = try JSONSerialization.data(withJSONObject: requests)
        var lastError: Error = Failure.rpc("No RPC endpoint")
        for url in rpcURLs {
            try Task.checkCancellation()
            do {
                guard let answers = try await post(url, body) as? [[String: Any]] else { return try await oneByOne(reads, block: block) }
                var byID: [Int: Data] = [:]
                for answer in answers {
                    guard let id = answer["id"] as? Int, reads.indices.contains(id) else { throw Failure.rpc("Malformed RPC answer") }
                    byID[id] = try Self.hexData(try Self.result(of: answer))
                }
                return try reads.indices.map { id in
                    guard let data = byID[id] else { throw Failure.rpc("The RPC left a read unanswered") }
                    return data
                }
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func oneByOne(_ reads: [Read], block: String) async throws -> [Data] {
        var answers = [Data?](repeating: nil, count: reads.count)
        for start in stride(from: 0, to: reads.count, by: 8) {
            try await withThrowingTaskGroup(of: (Int, Data).self) { group in
                for index in start..<min(start + 8, reads.count) {
                    let read = reads[index]
                    group.addTask { (index, try await self.ethCall(to: read.to, data: read.data, block: block)) }
                }
                for try await (index, data) in group { answers[index] = data }
            }
        }
        return answers.map { $0 ?? Data() }
    }

    /// Whether a contract is deployed at `address`.
    func hasCode(_ address: String) async throws -> Bool {
        !(try await call("eth_getCode", [address, "latest"], decode: Self.hexData)).isEmpty
    }

    func chainId() async throws -> UInt64 {
        try await call("eth_chainId", [], decode: Self.quantity)
    }

    /// Whether `channel`, read from the trusted Channels contract `channels`,
    /// is an Active channel of `buyer` with the pool seller. nil = not visible
    /// yet. A Settled or TimedOut channel keeps its buyer and seller on-chain,
    /// so the status word must be checked too. `channels` never comes from
    /// the pool: a pool could otherwise name a contract of its own that
    /// vouches for any channel.
    func channelBelongs(channel: String, buyer: String, pool: String, channels: String) async throws -> Bool? {
        try await channelState(channel: channel, buyer: buyer, pool: pool, channels: channels).belongs
    }

    /// `channelBelongs`, with the channel's reserve (what the buyer's payments on it can redeem),
    /// whether it was this buyer's channel with the pool but is closed, so it never pays for more,
    /// and whether it has ended (no longer Active), not merely had its timeout close requested:
    /// only then is what the pool credited on it final.
    func channelState(channel: String, buyer: String, pool: String, channels: String) async throws -> (belongs: Bool?, deposit: UInt64, closed: Bool, ended: Bool) {
        let id = try Data(hexString: channel)
        guard id.count == 32 else { throw Failure.rpc("A channel id is 32 bytes") }
        let result = try await ethCall(to: channels, data: Self.selector("channels(bytes32)") + id)
        let deposit = result.count >= 96 ? WorkerPayment.saturating([UInt8](result[64..<96])) : 0
        let verdict = Self.classifyChannel(result, buyer: buyer, pool: pool)
        return (verdict.belongs, deposit, verdict.closed, verdict.ended)
    }

    /// What the pool contract settled on `channel`, how much of the buyer's attribution to `worker`
    /// there it paid (`credited`), the channel units it holds settled but unattributed (`held`, which
    /// a later settlement pays attribution from), and the Channels contract its registry names, all
    /// read at one block (`block`, for reads that must see the same state).
    struct PoolCredit {
        let settled: UInt64
        let credited: UInt64
        let held: UInt64
        /// The Channels contract the pool settles on and keys these figures by; nil when its registry
        /// couldn't be read (a contract that isn't an AntseedColonyPool may have none).
        let channels: String?
        let block: String

        /// Whether the figures are for channels of `channels`: the pool keys credit by the Channels
        /// contract its registry names now, so after the registry replaces it a channel of the old
        /// one reads as never settled.
        func isFor(channels: String) -> Bool { WorkerPayment.creditScope(self.channels, channels: channels) == .same }
    }

    /// `PoolCredit` for `channel` and `worker`. nil when no contract is deployed at `pool`: a seller
    /// paying its workers from its own address, with no credit on-chain to read.
    func poolCredit(channel: String, worker: String, pool: String) async throws -> PoolCredit? {
        let id = try Data(hexString: channel)
        guard id.count == 32 else { throw Failure.rpc("A channel id is 32 bytes") }
        guard let latest = try await call("eth_blockNumber", []) as? String, latest.hasPrefix("0x") else {
            throw Failure.rpc("Malformed eth_blockNumber answer")
        }
        async let creditWords = ethCall(to: pool, data: Self.selector("workerCredit(bytes32,address)") + id + Self.addressWord(worker), block: latest)
        async let heldWords = ethCall(to: pool, data: Self.selector("heldUnattributed(bytes32)") + id, block: latest)
        async let channels = settlementChannels(pool: pool, block: latest)
        let words = [UInt8](try await creditWords)
        if words.isEmpty {
            let deployed = try await hasCode(pool)
            if !deployed { return nil }
        }
        guard words.count == 64 else { throw Failure.rpc("Malformed workerCredit answer") }
        let held = [UInt8](try await heldWords)
        guard held.count == 64 else { throw Failure.rpc("Malformed heldUnattributed answer") }
        return PoolCredit(settled: WorkerPayment.saturating(Array(words[0..<32])), credited: WorkerPayment.saturating(Array(words[32..<64])),
                          held: WorkerPayment.saturating(Array(held[0..<32])), channels: await channels, block: latest)
    }

    /// The Channels contract `pool`'s registry names at `block`; nil when it can't be read.
    private func settlementChannels(pool: String, block: String) async -> String? {
        guard let registry = try? await ethCall(to: pool, data: Self.selector("registry()"), block: block), registry.count == 32,
              let channels = try? await ethCall(to: Data(registry.suffix(20)).prefixedHex, data: Self.selector("channels()"), block: block),
              channels.count == 32 else { return nil }
        return Data(channels.suffix(20)).prefixedHex
    }

    /// From when anyone may release what the pool still holds for `channel` to its remainder
    /// recipient (`heldReleaseAt`, unix seconds), at `block` (a `PoolCredit`'s, so it is for the same
    /// Channels contract). It only makes that releasable: until a release
    /// actually happens the pool's seller can still pay its workers from it (`attributeHeld`). 0 while
    /// no release was scheduled: the channel is open, or it ended without the pool's close and nobody
    /// started its release yet.
    func heldReleaseAt(channel: String, pool: String, block: String = "latest") async throws -> UInt64 {
        let id = try Data(hexString: channel)
        guard id.count == 32 else { throw Failure.rpc("A channel id is 32 bytes") }
        let word = try await ethCall(to: pool, data: Self.selector("heldReleaseAt(bytes32)") + id, block: block)
        guard word.count == 32 else { throw Failure.rpc("Malformed heldReleaseAt answer") }
        return WorkerPayment.saturating([UInt8](word))
    }

    /// The payout wallet the pool records for `worker`; nil when none. Throws on a malformed answer, and
    /// `noContract` on an empty one: a call to an address without code answers with nothing.
    func payoutOf(worker: String, pool: String, block: String = "latest") async throws -> String? {
        let word = try await ethCall(to: pool, data: Self.selector("payoutOf(address)") + Self.addressWord(worker), block: block)
        if word.isEmpty { throw Failure.noContract }
        guard word.count == 32 else { throw Failure.rpc("Malformed payoutOf answer") }
        let address = word.suffix(20)
        return address.allSatisfy { $0 == 0 } ? nil : Data(address).prefixedHex
    }

    /// The nonce the next payout authorization for `worker` must carry.
    func payoutNonce(worker: String, pool: String) async throws -> UInt64 {
        let word = try await ethCall(to: pool, data: Self.selector("payoutNonce(address)") + Self.addressWord(worker))
        guard word.count == 32 else { throw Failure.rpc("Malformed payoutNonce answer") }
        return WorkerPayment.saturating([UInt8](word))
    }

    static func addressWord(_ address: String) throws -> Data {
        Data(repeating: 0, count: 12) + (try Data(hexString: address))
    }

    /// AntseedChannels.ChannelStatus.Active.
    static let activeStatus: UInt8 = 1

    /// Decodes the `channels(bytes32)` getter: buyer, seller, deposit, settled,
    /// metadataHash, deadline, settledAt, closeRequestedAt, status (9 words).
    /// `belongs`: an Active channel of `buyer` with the pool (nil when the record is
    /// short or unset). `closed`: it is that buyer's channel with the pool but pays
    /// for nothing more. `ended`: closed and no longer Active at all, not merely had
    /// its timeout close requested. A channel whose buyer requested a timeout close
    /// stays Active, yet the buyer can withdraw its deposit once the grace period
    /// ends (and a close request is never withdrawn), so it counts as closed too.
    static func classifyChannel(_ result: Data, buyer: String, pool: String) -> (belongs: Bool?, closed: Bool, ended: Bool) {
        let bytes = [UInt8](result)
        guard bytes.count >= 9 * 32 else { return (nil, false, false) }
        let onChainBuyer = Data(bytes[12..<32]).prefixedHex
        let onChainSeller = Data(bytes[44..<64]).prefixedHex
        if onChainBuyer == "0x" + String(repeating: "0", count: 40) { return (nil, false, false) }
        let status = bytes[8 * 32 + 31]
        let statusHigh = bytes[(8 * 32)..<(8 * 32 + 31)]
        let closeRequested = bytes[(7 * 32)..<(8 * 32)].contains { $0 != 0 }
        let parties = onChainBuyer.lowercased() == buyer.lowercased() && onChainSeller.lowercased() == pool.lowercased()
        let active = statusHigh.allSatisfy { $0 == 0 } && status == activeStatus && !closeRequested
        let closed = parties && !active
        return (parties && active, closed, closed && status != activeStatus)
    }
}

/// The AntseedChannels deployments this app trusts, by EVM chain id
/// (GeneratedContractAddresses, from the deployment records). Other chains,
/// such as a local test chain, need `--channels`.
enum TrustedChannels {
    static var deployments: [UInt64: String] { GeneratedContractAddresses.channels }

    /// The Channels contract to check channels on: `--channels` when given, else the chain's deployment.
    static func address(chainId: UInt64, override: String?) -> String? {
        override ?? deployments[chainId]
    }
}
