import Combine
import XCTest
@testable import AntseedMacWorker

final class PoolCodeTests: XCTestCase {
    /// keccak-256 of the single byte 0x00.
    private let zeroByteHash = "0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a"

    func testTellsAKnownPoolContractFromALookAlike() {
        XCTAssertEqual(PoolCode.verdict(code: Data([0]), known: zeroByteHash), .verified)
        XCTAssertEqual(PoolCode.verdict(code: Data([0]), known: "0x" + zeroByteHash.dropFirst(2).uppercased()), .verified,
                       "hex case doesn't matter")
        XCTAssertEqual(PoolCode.verdict(code: Data([0]), known: nil), .unverified(zeroByteHash))
        XCTAssertEqual(PoolCode.verdict(code: Data([1]), known: zeroByteHash).isWarning, true, "any other code is unverified")
        XCTAssertNotNil(PoolCode.unverified(zeroByteHash).notice)
    }

    func testAnAddressWithoutCodeIsTheDocumentedNoContractPool() {
        XCTAssertEqual(PoolCode.verdict(code: Data(), known: nil), .noContract)
        XCTAssertEqual(PoolCode.verdict(code: Data(), chainId: 8453), .noContract)
        XCTAssertFalse(PoolCode.noContract.isWarning)
        XCTAssertNotNil(PoolCode.noContract.notice)
        XCTAssertNil(PoolCode.verified.notice)
    }

    func testCountsCreditOnlyFromARecognizedPoolAndNothingUntilItIsKnown() {
        XCTAssertEqual(PoolCode.verified.creditCounts, true)
        XCTAssertEqual(PoolCode.unverified(zeroByteHash).creditCounts, false, "another contract can report credit it never pays")
        XCTAssertEqual(PoolCode.noContract.creditCounts, false)
        XCTAssertNil(PoolCode.checking.creditCounts)
        XCTAssertNil(PoolCode.unreadable.creditCounts)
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

    func testKnowsTheGenuinePoolOfEachDeployedChainOnly() {
        for chainId: UInt64 in [8453, 84532, 31337] {
            let hash = AntseedColonyPoolCode.runtimeHash(chainId: chainId)
            XCTAssertNotNil(hash, "chain \(chainId)")
            if let hash { XCTAssertTrue(hash.hasPrefix("0x") && hash.count == 66 && hash == hash.lowercased(), hash) }
        }
        XCTAssertNil(AntseedColonyPoolCode.runtimeHash(chainId: 1), "no pool contract is recognized on another chain")
        // Each chain's pool is only that chain's: another chain's genuine code reads as unverified.
        XCTAssertNotEqual(AntseedColonyPoolCode.runtimeHash(chainId: 8453), AntseedColonyPoolCode.runtimeHash(chainId: 84532))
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
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubCodeRPC.self]
        let chain = Chain(rpcURLs: [URL(string: "https://rpc.test/")!], session: URLSession(configuration: configuration))
        let code = try await chain.code(at: "0x2000000000000000000000000000000000000002")
        XCTAssertEqual(code, Data([0x60, 0x80]))
        XCTAssertEqual(StubCodeRPC.method, "eth_getCode")
    }
}

private final class StubCodeRPC: URLProtocol {
    nonisolated(unsafe) static var method: String?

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
        client?.urlProtocol(self, didLoad: Data(#"{"jsonrpc":"2.0","id":1,"result":"0x6080"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
