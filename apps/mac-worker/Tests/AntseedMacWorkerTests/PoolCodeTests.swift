import Combine
import XCTest
@testable import AntseedMacWorker

final class PoolCodeTests: XCTestCase {
    func testAContractIsVerifiedOnlyWhenTheChainsFactoryCreatedIt() async throws {
        let chain = stubChain()
        for (created, verdict) in [(true, PoolCode.verified), (false, .unverified)] {
            StubCodeRPC.created = created
            let read = try await chain.poolCode(at: "0x2000000000000000000000000000000000000002", chainId: 31337)
            XCTAssertEqual(read, verdict)
        }
        XCTAssertTrue(PoolCode.unverified.isWarning)
        XCTAssertNotNil(PoolCode.unverified.notice)
        // No factory on that chain: no pool contract is recognized there.
        StubCodeRPC.created = true
        let elsewhere = try await chain.poolCode(at: "0x2000000000000000000000000000000000000002", chainId: 1)
        XCTAssertEqual(elsewhere, .unverified)
    }

    func testAnAddressWithoutCodeIsTheDocumentedNoContractPool() async throws {
        StubCodeRPC.code = "0x"
        let read = try await stubChain().poolCode(at: "0x2000000000000000000000000000000000000002", chainId: 8453)
        XCTAssertEqual(read, .noContract)
        XCTAssertFalse(PoolCode.noContract.isWarning)
        XCTAssertNotNil(PoolCode.noContract.notice)
        XCTAssertNil(PoolCode.verified.notice)
    }

    private func stubChain() -> Chain {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubCodeRPC.self]
        return Chain(rpcURLs: [URL(string: "https://rpc.test/")!], session: URLSession(configuration: configuration))
    }

    override func setUp() {
        StubCodeRPC.code = "0x6080"
        StubCodeRPC.created = false
    }

    func testCountsCreditOnlyFromARecognizedPoolAndNothingUntilItIsKnown() {
        XCTAssertEqual(PoolCode.verified.creditCounts, true)
        XCTAssertEqual(PoolCode.unverified.creditCounts, false, "another contract can report credit it never pays")
        XCTAssertEqual(PoolCode.noContract.creditCounts, false)
        XCTAssertNil(PoolCode.checking.creditCounts)
        XCTAssertNil(PoolCode.unreadable.creditCounts)
    }

    /// The payments page links and claims only against a recognized pool: every other verdict, and one
    /// not known yet, comes with the reason it refuses.
    func testThePaymentsPageMayLinkAndClaimOnlyAgainstARecognizedPool() {
        XCTAssertEqual(PoolCode.pageName(.verified), "verified")
        XCTAssertNil(PoolCode.payPageProblem(.verified))
        XCTAssertEqual(PoolCode.pageName(.unverified), "unverified")
        XCTAssertNotNil(PoolCode.payPageProblem(.unverified))
        XCTAssertEqual(PoolCode.pageName(.noContract), "noContract")
        XCTAssertEqual(PoolCode.payPageProblem(.noContract), Chain.Failure.noContract.localizedDescription)
        for unknown in [PoolCode.checking, .unreadable, nil] {
            XCTAssertEqual(PoolCode.pageName(unknown), "unknown")
            XCTAssertNotNil(PoolCode.payPageProblem(unknown))
        }
    }

    @MainActor
    func testWaitsForACheckStillRunningAndAnswersOnlyForThePoolChecked() async {
        let pool = PassthroughSubject<String?, Never>()
        var release: CheckedContinuation<Void, Never>?
        let check = PoolCodeCheck(pool: pool) { _ in
            await withCheckedContinuation { release = $0 }
            return .verified
        }
        pool.send("0xaa")
        await Task.yield()
        let early = await check.verdict(for: "0xaa", within: .milliseconds(200))
        XCTAssertNil(early, "still checking")
        release?.resume()
        let verdict = await check.verdict(for: "0xAA", within: .seconds(2))
        XCTAssertEqual(verdict, .verified)
        let other = await check.verdict(for: "0xbb", within: .milliseconds(50))
        XCTAssertNil(other, "another pool's verdict says nothing about this one")
    }

    /// A request cancelled while the check is still running stops waiting at once, rather than
    /// spinning on the main actor until the deadline.
    @MainActor
    func testACancelledWaitStopsAtOnceWhileTheCheckRuns() async {
        let pool = PassthroughSubject<String?, Never>()
        var release: CheckedContinuation<Void, Never>?
        let check = PoolCodeCheck(pool: pool) { _ in
            await withCheckedContinuation { release = $0 }
            return .verified
        }
        pool.send("0xaa")
        await Task.yield()
        let started = ContinuousClock.now
        let waiting = Task { @MainActor in await check.verdict(for: "0xaa", within: .seconds(5)) }
        try? await Task.sleep(for: .milliseconds(150))
        waiting.cancel()
        let verdict = await waiting.value
        XCTAssertNil(verdict)
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(2), "stopped when cancelled, not at the deadline")
        XCTAssertEqual(check.state, .checking, "the check itself goes on")
        release?.resume()
    }

    func testKnowsTheFactoryOfEachDeployedChainOnly() {
        let factories = GeneratedContractAddresses.colonyPoolFactories
        for chainId: UInt64 in [8453, 84532, 31337] {
            let factory = factories[chainId]
            XCTAssertNotNil(factory, "chain \(chainId)")
            if let factory { XCTAssertTrue(factory.hasPrefix("0x") && factory.count == 42, factory) }
        }
        XCTAssertNil(factories[1], "no pool contract is recognized on another chain")
        XCTAssertNotEqual(factories[8453], factories[84532])
    }

    @MainActor
    func testChecksEachJoinedPoolAndRetriesAFailedRead() async throws {
        let pool = PassthroughSubject<String?, Never>()
        var reads: [String] = []
        var failNext = true
        let check = PoolCodeCheck(pool: pool, retryAfter: .milliseconds(10)) { address in
            reads.append(address)
            if failNext { failNext = false; throw Chain.Failure.rpc("down") }
            return .noContract
        }
        XCTAssertNil(check.state, "not joined")
        pool.send("0x2000000000000000000000000000000000000002")
        XCTAssertEqual(check.state, .checking)
        try await waitFor { check.state == .noContract }
        XCTAssertEqual(reads.count, 2, "read again after the RPC failed")

        pool.send("0x2000000000000000000000000000000000000002")
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(reads.count, 2, "one check per pool")

        pool.send(nil)
        XCTAssertNil(check.state)
    }

    @MainActor
    private func waitFor(_ condition: () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition())
    }

    func testReadsTheCodeOverRPC() async throws {
        let code = try await stubChain().code(at: "0x2000000000000000000000000000000000000002")
        XCTAssertEqual(code, Data([0x60, 0x80]))
        XCTAssertEqual(StubCodeRPC.method, "eth_getCode")
    }
}

private final class StubCodeRPC: URLProtocol {
    nonisolated(unsafe) static var method: String?
    /// What `eth_getCode` answers, and whether an `eth_call` (the factory's `isPool`) answers true.
    nonisolated(unsafe) static var code = "0x6080"
    nonisolated(unsafe) static var created = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        if let stream = request.httpBodyStream {
            stream.open()
            var body = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                body.append(buffer, count: count)
            }
            stream.close()
            Self.method = (try? JSONSerialization.jsonObject(with: body) as? [String: Any])?["method"] as? String
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["content-type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        let word = "0x" + String(repeating: "0", count: 63) + (Self.created ? "1" : "0")
        let result = Self.method == "eth_call" ? word : Self.code
        client?.urlProtocol(self, didLoad: Data(#"{"jsonrpc":"2.0","id":1,"result":"\#(result)"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

/// The worker classifies the pool's code before it reads any credit figure (WorkerController.redeemable).
@MainActor
final class PoolCreditOrderTests: XCTestCase {
    private let channel = "0x" + String(repeating: "ab", count: 32)
    private let channels = "0x3000000000000000000000000000000000000003"
    private struct MissingGetter: Error {}

    private func counted(code: PoolCode?, credit: Result<Chain.PoolCredit?, Error> = .failure(MissingGetter()))
        async -> (result: Result<WorkerController.Counted, WorkerController.Refusal>, reads: Int, reconciled: Int) {
        var reads = 0
        var reconciled = 0
        let result = await WorkerController.redeemable(channel: channel, paid: (9_000, 10_000), code: code, trustedChannels: channels, read: {
            reads += 1
            return try credit.get()
        }, reconcile: { _ in reconciled += 1 }, log: { _ in })
        return (result, reads, reconciled)
    }

    /// A deployed contract without the pool's getters: classified unverified, never read, so its payment
    /// pays for nothing and the request gets the unpaid allowance instead of a retryable refusal.
    func testAnUnverifiedPoolGetsTheUnpaidAllowanceWithoutACreditRead() async {
        let (result, reads, reconciled) = await counted(code: .unverified)
        guard case .success(let paid) = result else { return XCTFail("refused: \(result)") }
        XCTAssertEqual(paid.attributed, 0)
        XCTAssertEqual(paid.credited, 0)
        XCTAssertEqual(reads, 0)
        XCTAssertEqual(reconciled, 0)
    }

    func testAPoolWithNoContractKeepsTheSignedPaymentWithoutACreditRead() async {
        let (result, reads, _) = await counted(code: .noContract)
        guard case .success(let paid) = result else { return XCTFail("refused: \(result)") }
        XCTAssertEqual(paid.attributed, 9_000)
        XCTAssertEqual(reads, 0)
    }

    func testAPoolWhoseCodeIsNotKnownYetIsRefusedRetryablyWithoutACreditRead() async {
        for code in [nil, PoolCode.checking, .unreadable] {
            let (result, reads, _) = await counted(code: code)
            guard case .failure(let refusal) = result else { return XCTFail("served under \(String(describing: code))") }
            XCTAssertTrue(refusal.message.contains("Could not check the pool's contract"))
            XCTAssertEqual(reads, 0)
        }
    }

    func testAVerifiedPoolsFailedCreditReadIsRefusedRetryably() async {
        let (result, reads, _) = await counted(code: .verified)
        guard case .failure(let refusal) = result else { return XCTFail("served") }
        XCTAssertTrue(refusal.message.contains("Could not read the pool's settlement"))
        XCTAssertEqual(reads, 1)
    }

    func testAVerifiedPoolsCreditIsReconciledAndCounted() async {
        let credit = Chain.PoolCredit(settled: 100_000, credited: 18_000, held: 0, channels: channels, block: "0x1")
        let (result, reads, reconciled) = await counted(code: .verified, credit: .success(credit))
        guard case .success(let paid) = result else { return XCTFail("refused: \(result)") }
        // The older payment, settled past, counts only as far as the pool credited; the credit counts in full.
        XCTAssertEqual(paid.attributed, 9_000)
        XCTAssertEqual(paid.credited, 18_000)
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(reconciled, 1)
    }
}
