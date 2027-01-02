import XCTest
@testable import AntseedMacWorker

/// Answers every `eth_call` (single or batched) by its function: `answers` maps a selector's hex
/// to the result for the call's arguments (hex, no prefix); a function not listed reads as zero.
private final class StubPoolRPC: URLProtocol {
    nonisolated(unsafe) static var answers: [String: (String) -> String] = [:]
    /// Every call is answered with an error, as an RPC that is down does.
    nonisolated(unsafe) static var failing = false
    /// Calls to these functions (selector hex) are answered with an error.
    nonisolated(unsafe) static var failingSelectors: Set<String> = []
    /// The chain's latest block (`eth_blockNumber`).
    nonisolated(unsafe) static var block: UInt64 = 0
    /// The block tag of every `eth_call`, in order.
    nonisolated(unsafe) static var blockTags: [String] = []
    /// Requests whose body this holds of are answered `delay` seconds late, as a slow read is.
    nonisolated(unsafe) static var slow: (String) -> Bool = { _ in false }
    nonisolated(unsafe) static var delay: TimeInterval = 0.3

    static func failing(_ signature: String) { failingSelectors.insert(Chain.selector(signature).hex) }

    static func on(_ signature: String, _ answer: @escaping (String) -> String) {
        answers[Chain.selector(signature).hex] = answer
    }

    /// `on` for calls to `contract` only (an earlier emissions contract, say); it wins over `on`.
    static func on(_ contract: String, _ signature: String, _ answer: @escaping (String) -> String) {
        answers[contract.lowercased() + ":" + Chain.selector(signature).hex] = answer
    }

    static func word(_ value: UInt64) -> String { Data(abiWord(value)).hex }
    static func word(address: String) -> String { String(repeating: "0", count: 24) + String(address.dropFirst(2)) }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = Self.body(of: request)
        let json = try? JSONSerialization.jsonObject(with: body)
        var answer: Any = ["jsonrpc": "2.0", "id": 1, "error": ["code": -32600, "message": "bad request"]]
        if let batch = json as? [[String: Any]] {
            answer = batch.map(Self.answer)
        } else if let call = json as? [String: Any] {
            answer = Self.answer(call)
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["content-type": "application/json"])!
        let data = (try? JSONSerialization.data(withJSONObject: answer)) ?? Data()
        let finish = { [self] in
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        }
        if Self.slow(String(decoding: body, as: UTF8.self).lowercased()) {
            DispatchQueue.global().asyncAfter(deadline: .now() + Self.delay, execute: finish)
        } else {
            finish()
        }
    }

    override func stopLoading() {}

    private static func answer(_ call: [String: Any]) -> [String: Any] {
        if failing { return ["jsonrpc": "2.0", "id": call["id"] ?? 1, "error": ["code": -32000, "message": "down"]] }
        if call["method"] as? String == "eth_blockNumber" {
            return ["jsonrpc": "2.0", "id": call["id"] ?? 1, "result": "0x" + String(block, radix: 16)]
        }
        if call["method"] as? String == "eth_chainId" {
            return ["jsonrpc": "2.0", "id": call["id"] ?? 1, "result": "0x7a69"]
        }
        let params = (call["params"] as? [Any])?.first as? [String: Any]
        let data = params?["data"] as? String ?? "0x"
        let target = (params?["to"] as? String ?? "").lowercased()
        if let tag = (call["params"] as? [Any])?.dropFirst().first as? String { blockTags.append(tag) }
        let calldata = String(data.dropFirst(2))
        let selector = String(calldata.prefix(8))
        if failingSelectors.contains(selector) { return ["jsonrpc": "2.0", "id": call["id"] ?? 1, "error": ["code": 3, "message": "execution reverted"]] }
        let result = (answers[target + ":" + selector] ?? answers[selector])?(String(calldata.dropFirst(8))) ?? word(0)
        return ["jsonrpc": "2.0", "id": call["id"] ?? 1, "result": "0x" + result]
    }

    private static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: buffer.count)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

final class RewardsTests: XCTestCase {
    private let pool = "0x2000000000000000000000000000000000000002"
    private let wallet = "0x3000000000000000000000000000000000000003"
    private let worker = "0x4000000000000000000000000000000000000004"
    private let other = "0x5000000000000000000000000000000000000005"

    private let rpc = URL(string: "https://pool.test/")!

    private func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubPoolRPC.self]
        return URLSession(configuration: configuration)
    }

    private func chain() -> Chain { Chain(rpcURLs: [rpc], timeout: 2, session: session()) }

    /// The epoch a call names in its last argument word.
    private static func epoch(_ arguments: String) -> UInt64 { UInt64(arguments.suffix(16), radix: 16) ?? .max }

    /// A call's argument word `index` (0-based) as a number, or as a lowercase 0x address.
    private static func argument(_ arguments: String, _ index: Int) -> UInt64 {
        epoch(String(arguments.dropFirst(64 * index).prefix(64)))
    }
    private static func address(_ arguments: String, _ index: Int) -> String {
        "0x" + String(arguments.dropFirst(64 * index + 24).prefix(40)).lowercased()
    }

    /// The pool's ANTS views by their (emissions contract, epoch) signatures, the only ones it has: `weight`
    /// answers epochWeight(source, epoch, account), `owed` pendingAnts(account, source, [epoch]).
    private func ledger(weight: @escaping (String, UInt64, String) -> UInt64, owed: @escaping (String, String, UInt64) -> UInt64 = { _, _, _ in 0 }) {
        StubPoolRPC.on("epochWeight(address,uint256,address)") { arguments in
            StubPoolRPC.word(weight(RewardsTests.address(arguments, 0), RewardsTests.argument(arguments, 1), RewardsTests.address(arguments, 2)))
        }
        StubPoolRPC.on("pendingAnts(address,address,uint256[])") { arguments in
            // The account, the source, the array's offset (three head words) and length, then the epoch.
            XCTAssertEqual(RewardsTests.argument(arguments, 2), 0x60)
            XCTAssertEqual(RewardsTests.argument(arguments, 3), 1)
            return StubPoolRPC.word(owed(RewardsTests.address(arguments, 0), RewardsTests.address(arguments, 1), RewardsTests.argument(arguments, 4)))
        }
    }

    /// A pool three epochs in that can send ANTS, where nobody has weight or USDC, and `other` takes
    /// the 10% operator fee and the remainder.
    override func setUp() {
        let other = other
        StubPoolRPC.answers = [:]
        StubPoolRPC.failing = false
        StubPoolRPC.failingSelectors = []
        StubPoolRPC.block = 0
        StubPoolRPC.blockTags = []
        StubPoolRPC.slow = { _ in false }
        StubPoolRPC.on("currentEpoch()") { _ in StubPoolRPC.word(3) }
        StubPoolRPC.on("antsTransferable()") { _ in StubPoolRPC.word(1) }
        StubPoolRPC.on("epochOperatorFeeBps(address,uint256)") { _ in StubPoolRPC.word(1_000) }
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: other) }
        StubPoolRPC.on("remainderRecipient()") { _ in StubPoolRPC.word(address: other) }
    }

    /// The emissions contract holds a seller reward (and no buyer reward) for the pool in `epochs`.
    private func rewarded(_ epochs: Set<UInt64>) {
        StubPoolRPC.on("pendingEmissions(address,uint256[])") { arguments in
            StubPoolRPC.word(epochs.contains(RewardsTests.epoch(arguments)) ? 7 : 0) + StubPoolRPC.word(0)
        }
    }

    func testReadsWhenWhatAChannelHoldsMayBeReleased() async throws {
        let channel = "0x" + String(repeating: "ab", count: 32)
        StubPoolRPC.on("heldReleaseAt(bytes32)") { arguments in
            StubPoolRPC.word(arguments == String(channel.dropFirst(2)) ? 1_800_000_000 : 0)
        }
        let releaseAt = try await chain().heldReleaseAt(channel: channel, pool: pool)
        XCTAssertEqual(releaseAt, 1_800_000_000)
    }

    /// The pool keys credit by the Channels contract its registry names now, so its figures come with
    /// that contract, read at the same block: after the registry replaces Channels, a channel of the
    /// one a payment was signed for reads as never settled, and the figures are not for it.
    func testReadsPoolCreditWithTheChannelsContractItIsFor() async throws {
        let channel = "0x" + String(repeating: "ab", count: 32)
        let registry = "0x6000000000000000000000000000000000000006"
        let signedFor = "0x7000000000000000000000000000000000000007"
        let replacement = "0x8000000000000000000000000000000000000008"
        var current = signedFor
        StubPoolRPC.block = 0x2a
        StubPoolRPC.on(pool, "workerCredit(bytes32,address)") { _ in StubPoolRPC.word(10) + StubPoolRPC.word(4) }
        StubPoolRPC.on(pool, "heldUnattributed(bytes32)") { _ in StubPoolRPC.word(3) + StubPoolRPC.word(2) }
        StubPoolRPC.on(pool, "registry()") { _ in StubPoolRPC.word(address: registry) }
        StubPoolRPC.on(registry, "channels()") { _ in StubPoolRPC.word(address: current) }
        StubPoolRPC.on(pool, "heldReleaseAt(bytes32)") { _ in StubPoolRPC.word(1_800_000_000) }

        let creditRead = try await chain().poolCredit(channel: channel, worker: worker, pool: pool)
        let credit = try XCTUnwrap(creditRead)
        XCTAssertEqual([credit.settled, credit.credited, credit.held], [10, 4, 3])
        XCTAssertTrue(credit.isFor(channels: signedFor.uppercased().replacingOccurrences(of: "0X", with: "0x")))
        XCTAssertFalse(credit.isFor(channels: replacement))
        XCTAssertEqual(credit.block, "0x2a")
        XCTAssertEqual(Set(StubPoolRPC.blockTags), ["0x2a"], "one block for the figures and the Channels contract they are for")
        let releaseAt = try await chain().heldReleaseAt(channel: channel, pool: pool, block: credit.block)
        XCTAssertEqual(releaseAt, 1_800_000_000)
        XCTAssertEqual(StubPoolRPC.blockTags.last, "0x2a")

        current = replacement
        let rotatedRead = try await chain().poolCredit(channel: channel, worker: worker, pool: pool)
        let rotated = try XCTUnwrap(rotatedRead)
        XCTAssertFalse(rotated.isFor(channels: signedFor), "the registry moved on: these figures are the replacement's")

        StubPoolRPC.failing("registry()")
        let unknownRead = try await chain().poolCredit(channel: channel, worker: worker, pool: pool)
        let unknown = try XCTUnwrap(unknownRead)
        XCTAssertNil(unknown.channels)
        XCTAssertFalse(unknown.isFor(channels: signedFor), "figures not known to be for that contract never count")
    }

    func testAPoolWithNoContractHasNothingToLinkOrClaim() async throws {
        // A call to an address without code answers with nothing, as a free pool's seller address does.
        StubPoolRPC.on("payoutOf(address)") { _ in "" }
        do {
            _ = try await chain().payoutOf(worker: worker, pool: pool)
            XCTFail("an empty answer read as a payout record")
        } catch {
            XCTAssertEqual(error as? Chain.Failure, .noContract)
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let payouts = await WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        let read = await payouts.refreshNow(pool: pool)
        XCTAssertNil(read, "nothing to claim from")
        let (noContract, error, rewards) = await (payouts.noContract, payouts.rewardsError, payouts.rewards)
        XCTAssertTrue(noContract)
        XCTAssertNil(error, "not shown as a failed read")
        XCTAssertNil(rewards)
        // The same pool address holding a contract again (a pool deployed there) is read as usual.
        StubPoolRPC.on("payoutOf(address)") { _ in StubPoolRPC.word(0) }
        _ = await payouts.refreshNow(pool: pool)
        let cleared = await payouts.noContract
        XCTAssertFalse(cleared)
    }

    func testReadsThePayoutNonceAndRefusesAMalformedAnswer() async throws {
        let worker = worker
        StubPoolRPC.on("payoutNonce(address)") { arguments in StubPoolRPC.word(arguments.hasSuffix(String(worker.dropFirst(2))) ? 3 : 0) }
        let nonce = try await chain().payoutNonce(worker: worker, pool: pool)
        XCTAssertEqual(nonce, 3)
        // An empty or short answer is no nonce: it never reads as 0.
        for answer in ["", "03", String(repeating: "0", count: 62) + "03" + "00"] {
            StubPoolRPC.on("payoutNonce(address)") { _ in answer }
            do {
                _ = try await chain().payoutNonce(worker: worker, pool: pool)
                XCTFail("read \(answer.count / 2) bytes as a nonce")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains("Malformed payoutNonce"), error.localizedDescription)
            }
        }
    }

    func testCountsAndPullsWhatThePoolOwesAnOperatorFeeWalletWithNoWeight() async throws {
        let wallet = wallet
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        // The wallet's fee of pulls so far; the worker key is owed its own, which only it can claim.
        StubPoolRPC.on("antsOwed(address)") { arguments in StubPoolRPC.word(arguments.hasSuffix(String(wallet.dropFirst(2))) ? 5 : 9) }
        rewarded([1])

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.usdc, 0)
        XCTAssertEqual(rewards.outrightAnts, 5)
        XCTAssertEqual(rewards.ants, 5, "the outright balance is claimable ANTS")
        XCTAssertEqual(rewards.antsEpochs, [])
        XCTAssertEqual(rewards.unpulled.map(\.epoch), [1], "a pull of the rewarded epoch pays the fee")
        XCTAssertFalse(rewards.isEmpty)

        let key = try await chain().colonyRewards(pool: pool, account: worker)
        XCTAssertEqual(key.outrightAnts, 9)
        XCTAssertEqual(key.unpulled, [], "a pull credits the key nothing")
        let merged = rewards.adding(worker: key)
        XCTAssertEqual(merged.ants, 5)
        XCTAssertEqual(merged.outrightAnts, 5)
    }

    func testTheRemainderRecipientPullsOnlyTheEpochsNobodyEarnedIn() async throws {
        let wallet = wallet
        StubPoolRPC.on("remainderRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        rewarded([0, 2])
        StubPoolRPC.on("epochTotalWeight(address,uint256)") { arguments in StubPoolRPC.word(RewardsTests.epoch(arguments) == 0 ? 10 : 0) }

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.unpulled.map(\.epoch), [2])
        XCTAssertEqual(rewards.ants, 0)
    }

    /// The rewards page pulls the pool's ANTS and reads the claim again: a read that failed must
    /// say so, or the page takes the earlier claim for what is left and reports the claim done.
    @MainActor
    func testTheRewardsPageIsToldWhenTheClaimCouldNotBeReadAgain() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let pool = pool
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        let api = ColonyPayAPI(config: config, payouts: payouts, workerAddress: keys.ethereum.address, pool: { pool }, chainId: { 31337 }, channels: { nil }, poolCode: { _ in .verified })
        let read = HTTPRequest(method: "GET", path: "/api/colony", headers: [:], body: Data())
        func state() async throws -> [String: Any] {
            let body = await api.handle(read).body
            return try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        }
        rewarded([1])
        StubPoolRPC.on("antsOwed(address)") { _ in StubPoolRPC.word(5) }

        let first = try await state()
        XCTAssertEqual(first["claimFresh"] as? Bool, true)
        XCTAssertEqual((first["claim"] as? [String: Any])?["outrightAnts"] as? String, "5")

        StubPoolRPC.failing = true
        let second = try await state()
        XCTAssertEqual(second["claimFresh"] as? Bool, false)
        XCTAssertEqual((second["claim"] as? [String: Any])?["outrightAnts"] as? String, "5", "the last read is still shown")

        StubPoolRPC.failing = false
        let third = try await state()
        XCTAssertEqual(third["claimFresh"] as? Bool, true)
    }

    /// The pool lists `pulls` as weighted and not pulled (`unpulledEpochAt`), in that order.
    private func listed(_ pulls: [(String, UInt64)]) {
        StubPoolRPC.on("unpulledEpochCount()") { _ in StubPoolRPC.word(UInt64(pulls.count)) }
        StubPoolRPC.on("unpulledEpochAt(uint256)") { arguments in
            let (source, epoch) = pulls[Int(RewardsTests.epoch(arguments))]
            return StubPoolRPC.word(address: source) + StubPoolRPC.word(epoch)
        }
    }

    /// After an emissions cutover, an epoch the wallet earned under the earlier emissions contract is
    /// still pulled, from that contract; one the current contract already paid is not.
    func testPullsAnEpochOwedOnlyByAnEarlierEmissionsContract() async throws {
        let wallet = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let earlier = "0x7000000000000000000000000000000000000007"
        StubPoolRPC.on("operatorFeeBps()") { _ in StubPoolRPC.word(0) }
        StubPoolRPC.on("registry()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("emissions()") { _ in StubPoolRPC.word(address: current) }
        // Both contracts are in epoch 3: epoch 1 under the earlier one has ended, epochs 3 and 5 have not.
        listed([(earlier, 1), (current, 3), (earlier, 5)])
        StubPoolRPC.on("currentEpoch()") { _ in StubPoolRPC.word(3) }
        // The wallet earned in epoch 1 of the earlier contract only, and in epochs 3 and 5 of both.
        ledger(weight: { source, epoch, _ in source == earlier && epoch == 1 || [3, 5].contains(epoch) ? 4 : 0 })
        rewarded([1, 3, 5])

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.emissions, current)
        XCTAssertEqual(rewards.unpulled, [SourceEpoch(source: earlier, epoch: 1)], "only what has ended on its own contract")
        XCTAssertFalse(rewards.isEmpty)
        let json = try XCTUnwrap(SourceEpoch.json(rewards.unpulled).first)
        XCTAssertEqual(json["source"] as? String, earlier)
        XCTAssertEqual(json["epoch"] as? Int, 1)
    }

    /// An earlier emissions contract whose clock runs past the current one's funded an epoch the current
    /// one hasn't reached: once its pull unlists the epoch, the claim still finds it through the pool's
    /// list of the emissions contracts it settled under.
    func testKeepsClaimingAPulledEpochAnEarlierEmissionsContractFundedPastTheCurrentClock() async throws {
        let wallet = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let earlier = "0x7000000000000000000000000000000000000007"
        StubPoolRPC.on("registry()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("emissions()") { _ in StubPoolRPC.word(address: current) }
        StubPoolRPC.on(current, "currentEpoch()") { _ in StubPoolRPC.word(3) }
        StubPoolRPC.on(earlier, "currentEpoch()") { _ in StubPoolRPC.word(9) }
        let sources = [earlier, current]
        StubPoolRPC.on("emissionsSourceCount()") { _ in StubPoolRPC.word(UInt64(sources.count)) }
        StubPoolRPC.on("emissionsSourceAt(uint256)") { arguments in StubPoolRPC.word(address: sources[Int(RewardsTests.epoch(arguments))]) }
        // The wallet earned in epoch 7 under the earlier contract; its pull unlisted it and funded the pool.
        listed([])
        ledger(
            weight: { source, epoch, _ in source == earlier && epoch == 7 ? 4 : 0 },
            owed: { _, source, epoch in source == earlier && epoch == 7 ? 11 : 0 }
        )

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.antsEpochs, [SourceEpoch(source: earlier, epoch: 7)])
        XCTAssertEqual(rewards.ants, 11)
        XCTAssertEqual(rewards.unpulled, [])
        // Nor is an epoch past every contract's clock asked about.
        StubPoolRPC.on(earlier, "currentEpoch()") { _ in StubPoolRPC.word(7) }
        let early = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(early.antsEpochs, [])
    }

    /// Clocks each within bounds whose total is not: the ANTS read is refused before any epoch list is
    /// built or any per-epoch view is read, and the page keeps the USDC claimable with the ANTS error.
    @MainActor
    func testRefusesALedgerWhoseCombinedEpochsAreTooManyAndKeepsTheUSDC() async throws {
        let wallet = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let sources = (1...3).map { "0x" + String(repeating: "0", count: 39) + String($0 + 6) }
        StubPoolRPC.on("registry()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("emissions()") { _ in StubPoolRPC.word(address: current) }
        StubPoolRPC.on("emissionsSourceCount()") { _ in StubPoolRPC.word(UInt64(sources.count)) }
        StubPoolRPC.on("emissionsSourceAt(uint256)") { arguments in StubPoolRPC.word(address: sources[Int(RewardsTests.epoch(arguments))]) }
        StubPoolRPC.on("currentEpoch()") { _ in StubPoolRPC.word(UInt64(Chain.maxRewardEpochs / 2)) }
        StubPoolRPC.on("usdcBalance(address)") { _ in StubPoolRPC.word(1_500_000) }
        listed([])
        var weightReads = 0
        StubPoolRPC.on("epochWeight(address,uint256,address)") { _ in weightReads += 1; return StubPoolRPC.word(0) }

        do {
            _ = try await chain().colonyRewards(pool: pool, account: wallet)
            XCTFail("a ledger past the combined budget must be refused")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("more than \(Chain.maxLedgerPairs) epochs"), error.localizedDescription)
        }
        XCTAssertEqual(weightReads, 0, "no per-epoch read was made")

        let api = try colonyAPI(in: try temporaryDirectory())
        let read = try await state(api)
        let claim = try XCTUnwrap(read["claim"] as? [String: Any])
        XCTAssertEqual(claim["usdc"] as? String, "1500000")
        XCTAssertTrue((claim["antsError"] as? String)?.contains("more than \(Chain.maxLedgerPairs) epochs") == true)
        XCTAssertEqual(weightReads, 0)

        // The same clocks on fewer contracts fit.
        StubPoolRPC.on("emissionsSourceCount()") { _ in StubPoolRPC.word(0) }
        XCTAssertNoThrow(try Chain.ledgerBudget(sources: 1, pairs: Chain.maxRewardEpochs / 2))
        _ = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(weightReads, Chain.maxRewardEpochs / 2)
    }

    /// The payments page gets every epoch with the emissions contract it is pulled from.
    func testThePaymentsPageGetsEachEpochWithItsSource() {
        let current = "0x6000000000000000000000000000000000000006"
        let earlier = "0x7000000000000000000000000000000000000007"
        let json = SourceEpoch.json([SourceEpoch(source: current, epoch: 2), SourceEpoch(source: earlier, epoch: 2)])
        XCTAssertEqual(json.count, 2)
        XCTAssertEqual(json.map { $0["source"] as? String }, [current, earlier])
        XCTAssertEqual(json.map { $0["epoch"] as? Int }, [2, 2])
    }

    /// The same epoch of two emissions contracts is two ledger entries: each weighs, owes and is claimed
    /// on its own, and the payments page gets every list (`antsEpochs`, `workerAntsEpochs`,
    /// `unpulledEpochs`) as `{source, epoch}` pairs.
    @MainActor
    func testKeepsTheSameEpochOfTwoEmissionsContractsApart() async throws {
        let api = try colonyAPI(in: try temporaryDirectory())
        let registry = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let earlier = "0x7000000000000000000000000000000000000007"
        StubPoolRPC.on("registry()") { _ in StubPoolRPC.word(address: registry) }
        StubPoolRPC.on("emissions()") { _ in StubPoolRPC.word(address: current) }
        let sources = [earlier, current]
        StubPoolRPC.on("emissionsSourceCount()") { _ in StubPoolRPC.word(UInt64(sources.count)) }
        StubPoolRPC.on("emissionsSourceAt(uint256)") { arguments in StubPoolRPC.word(address: sources[Int(RewardsTests.epoch(arguments))]) }
        listed([])
        // Epoch 1 of both contracts owes the Mac: 2 ANTS from the earlier one, 3 from the current one.
        ledger(weight: { _, epoch, _ in epoch == 1 ? 4 : 0 }, owed: { _, source, epoch in epoch == 1 ? (source == earlier ? 2 : 3) : 0 })

        let read = try await state(api)
        let claim = try XCTUnwrap(read["claim"] as? [String: Any])
        XCTAssertEqual(claim["ants"] as? String, "5")
        let epochs = try XCTUnwrap(claim["antsEpochs"] as? [[String: Any]])
        XCTAssertEqual(epochs.map { $0["source"] as? String }, [current, earlier])
        XCTAssertEqual(epochs.map { $0["epoch"] as? Int }, [1, 1])
        XCTAssertEqual((claim["workerAntsEpochs"] as? [[String: Any]])?.count, 0)
        XCTAssertEqual((claim["unpulledEpochs"] as? [[String: Any]])?.count, 0)
    }

    /// The selectors these reads use are the pool's own (`forge inspect AntseedColonyPool
    /// methodIdentifiers`): a signature that drifted from the contract would read nothing.
    func testUsesThePoolsANTSViewSelectors() {
        XCTAssertEqual(Chain.selector("epochWeight(address,uint256,address)").hex, "8e965e02")
        XCTAssertEqual(Chain.selector("pendingAnts(address,address,uint256[])").hex, "05752a66")
        XCTAssertEqual(Chain.selector("epochTotalWeight(address,uint256)").hex, "f5b145e5")
    }

    func testAFeeRecipientOfAPoolWithNoFeePullsNothing() async throws {
        let wallet = wallet
        StubPoolRPC.on("epochOperatorFeeBps(address,uint256)") { _ in StubPoolRPC.word(0) }
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        rewarded([1])

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.unpulled, [])
        XCTAssertTrue(rewards.isEmpty)
    }

    /// The fee is fixed per epoch, so a current fee of zero says nothing about what earlier epochs owe.
    func testFindsTheEpochsThatTookAFeeThoughTheCurrentFeeIsZero() async throws {
        let wallet = wallet
        StubPoolRPC.on("operatorFeeBps()") { _ in StubPoolRPC.word(0) }
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("epochOperatorFeeBps(address,uint256)") { arguments in
            StubPoolRPC.word(RewardsTests.epoch(arguments) == 1 ? 1_000 : 0)
        }
        rewarded([0, 1, 2])

        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.unpulled.map(\.epoch), [1])
    }

    /// The link is a signature over the pool, so the Mac signs one only for a pool its chain's factory
    /// created, whatever code the address holds.
    @MainActor
    func testSignsAPayoutLinkOnlyForAPoolTheFactoryCreated() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        StubPoolRPC.on("isPool(address)") { _ in StubPoolRPC.word(0) }

        let signed = await payouts.link(to: wallet, pool: pool, copy: false)
        XCTAssertFalse(signed)
        XCTAssertNil(payouts.pendingLink)
        XCTAssertTrue(payouts.linkError?.contains("isn't a known Antseed Colony pool") == true, payouts.linkError ?? "no error")

        StubPoolRPC.on("isPool(address)") { _ in StubPoolRPC.word(1) }
        let genuine = await payouts.link(to: wallet, pool: pool, copy: false)
        XCTAssertTrue(genuine, payouts.linkError ?? "no error")
    }

    /// A link that can't be saved is lost on restart, so it is never reported as signed; signing again
    /// retries the save.
    @MainActor
    func testAPayoutLinkThatCannotBeSavedFailsAndSigningAgainSavesIt() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        // A directory where the link file goes: the save fails.
        let file = directory.appendingPathComponent("payout-link.json")
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        try Data().write(to: file.appendingPathComponent("blocker"))
        StubPoolRPC.on("isPool(address)") { _ in StubPoolRPC.word(1) }

        let failed = await payouts.link(to: wallet, pool: pool, copy: false)
        XCTAssertFalse(failed)
        XCTAssertNil(payouts.pendingLink)
        XCTAssertTrue(payouts.linkError?.contains("Could not save the link") == true, payouts.linkError ?? "no error")

        try FileManager.default.removeItem(at: file)
        let retried = await payouts.link(to: wallet, pool: pool, copy: false)
        XCTAssertTrue(retried)
        XCTAssertNil(payouts.linkError)
        let saved = try JSONDecoder().decode(PayoutAuthorization.self, from: Data(contentsOf: file))
        XCTAssertEqual(saved.payout, wallet)
        XCTAssertEqual(payouts.pendingLink?.payout, wallet)
    }

    /// A colony API for a fresh Mac key on `pool`, read through the stub RPC, whose pool code check answers `code`.
    @MainActor
    private func colonyAPI(in directory: URL, code: PoolCode? = .verified) throws -> ColonyPayAPI {
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let pool = pool
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        return ColonyPayAPI(config: config, payouts: payouts, workerAddress: keys.ethereum.address, pool: { pool }, chainId: { 31337 }, channels: { nil }, poolCode: { _ in code })
    }

    @MainActor
    private func state(_ api: ColonyPayAPI, minBlock: UInt64? = nil, account: String? = nil) async throws -> [String: Any] {
        var fields: [String: Any] = [:]
        fields["minBlock"] = minBlock
        fields["account"] = account
        let request = fields.isEmpty
            ? HTTPRequest(method: "GET", path: "/api/colony", headers: [:], body: Data())
            : HTTPRequest(method: "POST", path: "/api/colony", headers: [:], body: try JSONSerialization.data(withJSONObject: fields))
        let body = await api.handle(request).body
        return try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    @MainActor
    private func requestLink(_ api: ColonyPayAPI, to wallet: String) async -> (status: Int, body: [String: Any]) {
        let request = HTTPRequest(method: "POST", path: "/api/colony/link", headers: [:], body: try! JSONSerialization.data(withJSONObject: ["payout": wallet]))
        let response = await api.handle(request)
        return (response.status, (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any] ?? [:])
    }

    /// The payments page is told what the pool address holds, and the app signs a link only for a
    /// recognized pool contract: a look-alike contract (or one not checked yet) gets no link to send.
    @MainActor
    func testThePaymentsPageIsToldThePoolCodeAndNoLinkIsSignedForAnUnverifiedPool() async throws {
        let cases: [(PoolCode?, String)] = [(.unverified, "unverified"), (.noContract, "noContract"), (nil, "unknown"), (.unreadable, "unknown")]
        for (code, name) in cases {
            let api = try colonyAPI(in: try temporaryDirectory(), code: code)
            let read = try await state(api)
            XCTAssertEqual(read["poolCode"] as? String, name)
            let (status, body) = await requestLink(api, to: wallet)
            XCTAssertEqual(status, 400, "\(name): no link signed")
            XCTAssertEqual(body["error"] as? String, PoolCode.payPageProblem(code))
            XCTAssertNil(body["signature"])
        }
        // The app asks the factory again before it signs.
        StubPoolRPC.on("isPool(address)") { _ in StubPoolRPC.word(1) }
        let api = try colonyAPI(in: try temporaryDirectory())
        let read = try await state(api)
        XCTAssertEqual(read["poolCode"] as? String, "verified")
        let (status, body) = await requestLink(api, to: wallet)
        XCTAssertEqual(status, 200)
        XCTAssertEqual((body["payout"] as? String)?.lowercased(), wallet)
    }

    /// After a relink the earlier payout wallet still has what the pool credited it, which only it can
    /// claim (the pool pays the sender): asked about it, the API answers with that wallet's own balances,
    /// without this Mac's ANTS (claimAntsFor pays the current payout), and publishes none of it.
    @MainActor
    func testAnEarlierPayoutWalletIsToldWhatThePoolStillOwesIt() async throws {
        let directory = try temporaryDirectory()
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let pool = pool
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        let api = ColonyPayAPI(config: config, payouts: payouts, workerAddress: keys.ethereum.address, pool: { pool }, chainId: { 31337 }, channels: { nil }, poolCode: { _ in .verified })
        let earlier = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let workerKey = keys.ethereum.address.lowercased()
        StubPoolRPC.on("payoutOf(address)") { _ in StubPoolRPC.word(address: current) }
        StubPoolRPC.on("usdcBalance(address)") { arguments in StubPoolRPC.word(RewardsTests.address(arguments, 0) == earlier ? 100 : 200) }
        rewarded([])
        // The earlier wallet earned in epoch 1, this Mac's key still holds epoch 0.
        ledger(weight: { _, epoch, account in
            (account == earlier && epoch == 1) || (account == workerKey && epoch == 0) ? 1 : 0
        }, owed: { account, _, epoch in
            (account == earlier && epoch == 1) || (account == workerKey && epoch == 0) ? 9 : 0
        })

        let mine = try await state(api)
        XCTAssertEqual((mine["account"] as? String)?.lowercased(), current)
        XCTAssertEqual((mine["claim"] as? [String: Any])?["usdc"] as? String, "200")
        XCTAssertEqual(((mine["claim"] as? [String: Any])?["workerAntsEpochs"] as? [[String: Any]])?.count, 1)

        let theirs = try await state(api, account: earlier)
        XCTAssertEqual(theirs["claimFresh"] as? Bool, true)
        XCTAssertEqual((theirs["account"] as? String)?.lowercased(), earlier)
        XCTAssertEqual((theirs["payout"] as? String)?.lowercased(), current, "the payout it no longer is")
        let claim = try XCTUnwrap(theirs["claim"] as? [String: Any])
        XCTAssertEqual(claim["usdc"] as? String, "100")
        XCTAssertEqual(claim["ants"] as? String, "9")
        XCTAssertEqual((claim["antsEpochs"] as? [[String: Any]])?.compactMap { $0["epoch"] as? Int }, [1])
        XCTAssertEqual((claim["workerAntsEpochs"] as? [[String: Any]])?.count, 0, "this Mac's ANTS go to the current payout")
        XCTAssertEqual(payouts.payout?.lowercased(), current)
        XCTAssertEqual(payouts.rewards?.usdc, 200, "another wallet's balances are never published")

        // Its read failing shows no other wallet's claim in its place.
        StubPoolRPC.failing = true
        let failed = try await state(api, account: earlier)
        XCTAssertEqual(failed["claimFresh"] as? Bool, false)
        XCTAssertEqual((failed["account"] as? String)?.lowercased(), earlier)
        XCTAssertTrue(failed["claim"] is NSNull)

        let malformed = await api.handle(HTTPRequest(method: "POST", path: "/api/colony", headers: [:], body: try JSONSerialization.data(withJSONObject: ["account": "0x1234"])))
        XCTAssertEqual(malformed.status, 400)
    }

    private func temporaryDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return directory
    }

    /// The USDC is read on its own: an ANTS read that fails leaves it fresh and claimable, with the
    /// ANTS failure beside it rather than a stale read that blocks the USDC too.
    @MainActor
    func testKeepsTheUSDCClaimableWhenOnlyTheANTSReadsFail() async throws {
        let api = try colonyAPI(in: try temporaryDirectory())
        StubPoolRPC.on("usdcBalance(address)") { _ in StubPoolRPC.word(2_500) }
        StubPoolRPC.failing("registry()")
        let read = try await state(api)
        XCTAssertEqual(read["claimFresh"] as? Bool, true)
        let claim = try XCTUnwrap(read["claim"] as? [String: Any])
        XCTAssertEqual(claim["usdc"] as? String, "2500")
        XCTAssertEqual(claim["ants"] as? String, "0")
        XCTAssertEqual((claim["unpulledEpochs"] as? [[String: Any]])?.count, 0)
        XCTAssertNotNil(claim["antsError"] as? String)

        // Once the ANTS read again, the error goes.
        StubPoolRPC.failingSelectors = []
        let again = try await state(api)
        let next = try XCTUnwrap(again["claim"] as? [String: Any])
        XCTAssertTrue(next["antsError"] is NSNull)
    }

    /// A read the page asks for after confirming a pull is made at that pull's block or later, every
    /// call pinned to one block; an RPC that hasn't reached it yet gives no fresh read.
    @MainActor
    func testReadsTheClaimAtOrAfterTheBlockThePageAsksFor() async throws {
        let api = try colonyAPI(in: try temporaryDirectory())
        WorkerPayoutController.blockReadRetry = .milliseconds(1)
        addTeardownBlock { WorkerPayoutController.blockReadRetry = .seconds(1) }
        StubPoolRPC.block = 10
        let behind = try await state(api, minBlock: 12)
        XCTAssertEqual(behind["claimFresh"] as? Bool, false)

        StubPoolRPC.block = 12
        StubPoolRPC.blockTags = []
        let caughtUp = try await state(api, minBlock: 12)
        XCTAssertEqual(caughtUp["claimFresh"] as? Bool, true)
        XCTAssertEqual((caughtUp["claim"] as? [String: Any])?["block"] as? Int, 12)
        XCTAssertFalse(StubPoolRPC.blockTags.isEmpty)
        XCTAssertEqual(Set(StubPoolRPC.blockTags), ["0xc"], "every read at the one block")
    }

    /// A malformed balance (an empty answer here) fails the read: it never shows as a fresh zero.
    @MainActor
    func testAMalformedBalanceIsNoFreshZero() async throws {
        let api = try colonyAPI(in: try temporaryDirectory())
        StubPoolRPC.on("usdcBalance(address)") { _ in "" }
        let read = try await state(api)
        XCTAssertEqual(read["claimFresh"] as? Bool, false)
        XCTAssertTrue(read["claim"] is NSNull, "no read was ever good enough to show")
        do {
            _ = try await chain().colonyRewards(pool: pool, account: wallet)
            XCTFail("an empty balance read as zero")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("Malformed usdcBalance"), error.localizedDescription)
        }
    }

    /// A pull credits the operator fee wallet whichever emissions contract pays it: the finished epochs
    /// of an earlier contract the pool settled under are scanned too, though the pool lists none.
    func testScansAnEarlierEmissionsContractsEpochsForTheFeeWallet() async throws {
        let wallet = wallet
        let current = "0x6000000000000000000000000000000000000006"
        let earlier = "0x7000000000000000000000000000000000000007"
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("registry()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("emissions()") { _ in StubPoolRPC.word(address: current) }
        let sources = [earlier, current]
        StubPoolRPC.on("emissionsSourceCount()") { _ in StubPoolRPC.word(UInt64(sources.count)) }
        StubPoolRPC.on("emissionsSourceAt(uint256)") { arguments in StubPoolRPC.word(address: sources[Int(RewardsTests.epoch(arguments))]) }
        listed([])
        StubPoolRPC.on("pendingEmissions(address,uint256[])") { _ in StubPoolRPC.word(0) + StubPoolRPC.word(0) }
        StubPoolRPC.on(earlier, "pendingEmissions(address,uint256[])") { arguments in
            StubPoolRPC.word(RewardsTests.epoch(arguments) == 2 ? 7 : 0) + StubPoolRPC.word(0)
        }
        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.unpulled, [SourceEpoch(source: earlier, epoch: 2)])
    }

    /// A pull whose reward can't be read (a short answer) is kept, listed or scanned, so the claim
    /// pulls it and the pool says why rather than the wallet's ANTS silently go missing.
    func testKeepsAPullWhoseRewardCannotBeRead() async throws {
        let wallet = wallet
        StubPoolRPC.on("operatorFeeRecipient()") { _ in StubPoolRPC.word(address: wallet) }
        StubPoolRPC.on("pendingEmissions(address,uint256[])") { _ in "" }
        let rewards = try await chain().colonyRewards(pool: pool, account: wallet)
        XCTAssertEqual(rewards.unpulled.map(\.epoch), [0, 1, 2])
    }

    /// A refresh still reading the wallet from before a relink finishes after the refresh that read the
    /// new one: its answer is its own reads (the old wallet with the old wallet's USDC), and it never
    /// publishes the old wallet's rewards beside the new wallet.
    @MainActor
    func testARefreshOverlappingARelinkKeepsEachWalletWithItsOwnRewards() async throws {
        let directory = try temporaryDirectory()
        var config = WorkerConfig()
        config.rpcURLs = [rpc]
        config.dataDirectory = directory
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false)
        let pool = pool
        let payouts = WorkerPayoutController(config: config, keys: keys, log: { _ in }, session: session())
        let api = ColonyPayAPI(config: config, payouts: payouts, workerAddress: keys.ethereum.address, pool: { pool }, chainId: { 31337 }, channels: { nil }, poolCode: { _ in .verified })
        let before = wallet
        let after = "0x6000000000000000000000000000000000000006"
        nonisolated(unsafe) var linked = before
        nonisolated(unsafe) var payoutReads = 0
        StubPoolRPC.on("payoutOf(address)") { _ in payoutReads += 1; return StubPoolRPC.word(address: linked) }
        StubPoolRPC.on("usdcBalance(address)") { arguments in StubPoolRPC.word(RewardsTests.address(arguments, 0) == before ? 100 : 200) }
        // Every read for the earlier wallet is slow: it finishes after the relinked wallet's refresh.
        StubPoolRPC.slow = { body in body.contains(String(before.dropFirst(2))) }

        let earlier = Task { @MainActor in try await self.state(api) }
        while payoutReads == 0 { try await Task.sleep(for: .milliseconds(5)) }
        linked = after
        let latest = await payouts.refreshNow(pool: pool)
        XCTAssertEqual(latest?.payout?.lowercased(), after)
        XCTAssertEqual(latest?.rewards?.usdc, 200)

        let answer = try await earlier.value
        XCTAssertEqual((answer["payout"] as? String)?.lowercased(), before, "the answer is its own refresh's reads")
        XCTAssertEqual((answer["claim"] as? [String: Any])?["usdc"] as? String, "100")
        XCTAssertEqual(answer["claimFresh"] as? Bool, true)
        XCTAssertEqual(payouts.payout?.lowercased(), after, "the older refresh is not published over the newer one")
        XCTAssertEqual(payouts.rewards?.usdc, 200)
    }
}
