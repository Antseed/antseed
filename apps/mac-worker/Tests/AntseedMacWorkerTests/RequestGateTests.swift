import XCTest
@testable import AntseedMacWorker

@MainActor
final class RequestGateTests: XCTestCase {
    private let channel = "0x" + String(repeating: "ab", count: 32)
    private let zeroChannel = "0x" + String(repeating: "0", count: 64)
    private let buyer = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"

    func testRunsNoMoreRequestsThanAnnounced() {
        let gate = RequestGate(maxConcurrency: 1)
        XCTAssertNil(gate.reserve("a"))
        XCTAssertNotNil(gate.reserve("b"), "a second request while one runs is refused")
        XCTAssertNotNil(gate.reserve("a"), "a duplicate id is refused")
        gate.release("a")
        XCTAssertNil(gate.reserve("b"))
    }

    func testOwnersOwnRequestsSendThePoolsElsewhere() {
        let gate = RequestGate(maxConcurrency: 1)
        gate.localActive = 1
        XCTAssertEqual(gate.reserve("a"), "Worker busy: its owner is using the model")
        gate.localActive = 0
        XCTAssertNil(gate.reserve("a"))
    }

    func testPendingChannelCheckHoldsItsSlot() async {
        let gate = RequestGate(maxConcurrency: 1)
        XCTAssertNil(gate.reserve("slow"))
        let started = expectation(description: "verification started")
        let release = AsyncGate()
        let admission = Task {
            await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .verify {
                started.fulfill()
                await release.wait()
                return true
            })
        }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertNotNil(gate.reserve("next"), "a request waiting on its channel counts toward the limit")
        await release.open()
        let result = await admission.value
        XCTAssertEqual(result, .full)
    }

    func testCancelledDuringVerificationNeverStarts() async {
        let gate = RequestGate()
        let verdicts = ChannelVerdicts(wait: 5, pollInterval: 0.05) { _, _ in nil } // never on-chain
        let started = Date()
        let admission = Task {
            await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .verify {
                await verdicts.verdict(channel: self.channel, buyer: self.buyer)
            })
        }
        try? await Task.sleep(nanoseconds: 100_000_000)
        admission.cancel()
        let result = await admission.value
        XCTAssertEqual(result, .cancelled)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "cancellation returns without waiting out the lookup")
    }

    func testVerdictsMapToAdmissions() async {
        let gate = RequestGate()
        let refused = await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .verify { false })
        let unknown = await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .verify { nil })
        let untrusted = await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .unavailable("No trusted Channels contract"))
        let noRPC = await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .unavailable("No RPC"))
        XCTAssertEqual(refused, .refused("Request channel does not belong to a buyer of this pool"))
        XCTAssertEqual(unknown, .refused("Request channel is not on-chain yet; retry shortly"))
        XCTAssertEqual(untrusted, .refused("No trusted Channels contract"))
        XCTAssertEqual(noRPC, .refused("No RPC"), "a signed binding without on-chain proof never gets full inference")
    }

    func testPoolChecksAreSmallAndRateLimited() async {
        let gate = RequestGate(checksPerHour: 2)
        let large = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: RequestGate.checkBodyBytes + 1, requestedMaxTokens: 512, check: .unavailable("No RPC"))
        XCTAssertEqual(large, .refused("Check request too large"), "a large unsigned prompt never reaches the model")
        let first = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: 512, check: .unavailable("No RPC"))
        let second = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        let third = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        XCTAssertEqual(first, .check(maxTokens: RequestGate.checkMaxTokens))
        XCTAssertEqual(second, .check(maxTokens: 4))
        XCTAssertEqual(third, .refused("Check rate limit exceeded"))
    }

    func testBuyerRequestsNeverTakeTheCheckAllowance() async {
        let gate = RequestGate(checksPerHour: 1)
        let binding = "Buyer requests must be signed by the buyer and bound to a payment channel"
        // A buyer's request with no binding, or one to the zero channel, is refused, not served as a check.
        let unbound = await gate.admit(buyer: nil, channel: nil, poolCheck: false, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        let zero = await gate.admit(buyer: buyer, channel: zeroChannel, poolCheck: false, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        XCTAssertEqual(unbound, .refused(binding))
        XCTAssertEqual(zero, .refused("The pool prices this model above zero: buyer requests must be bound to a payment channel"))
        // Nor does a pool check that carries a buyer's binding spend the allowance.
        let boundCheck = await gate.admit(buyer: buyer, channel: zeroChannel, poolCheck: true, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        XCTAssertEqual(boundCheck, .refused("A pool check carries no buyer binding"))
        // The pool's own check still has its whole allowance.
        let probe = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: 4, check: .unavailable("No RPC"))
        XCTAssertEqual(probe, .check(maxTokens: 4))
    }

    func testServesAFreePoolsZeroChannelRequestsInFullWithoutAChannelCheck() async {
        let gate = RequestGate(checksPerHour: 0)
        var checked = false
        let free = await gate.admit(buyer: buyer, channel: zeroChannel, poolCheck: false, bodyBytes: 100_000, requestedMaxTokens: 4096,
                                    check: .verify { checked = true; return true }, free: true)
        XCTAssertEqual(free, .free, "served in full: no check allowance, size or token cap")
        XCTAssertFalse(checked, "the zero channel is never looked up on-chain")
        // Free covers only the zero channel: a payment channel is still checked, and a free request needs a buyer's signature.
        let paid = await gate.admit(buyer: buyer, channel: channel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .verify { false }, free: true)
        XCTAssertEqual(paid, .refused("Request channel does not belong to a buyer of this pool"))
        let unsigned = await gate.admit(buyer: nil, channel: zeroChannel, poolCheck: false, bodyBytes: 100, requestedMaxTokens: 512, check: .unavailable("No RPC"), free: true)
        XCTAssertEqual(unsigned, .refused("Buyer requests must be signed by the buyer and bound to a payment channel"))
        // A pool check stays a check on a free pool.
        let probe = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 100, requestedMaxTokens: 4, check: .unavailable("No RPC"), free: true)
        XCTAssertEqual(probe, .refused("Check rate limit exceeded"))
    }

    func testOnlyADeclaredZeroPriceIsFree() {
        XCTAssertTrue(RequestGate.isFree(WorkerPayment.Price(input: 0, output: 0)))
        XCTAssertTrue(RequestGate.isFree(WorkerPayment.Price(input: 0, output: 0, cachedInput: 0)))
        XCTAssertFalse(RequestGate.isFree(nil), "a model the pool declared no price for is not free")
        XCTAssertFalse(RequestGate.isFree(WorkerPayment.Price(input: 0, output: 0.1)))
        XCTAssertFalse(RequestGate.isFree(WorkerPayment.Price(input: 0, output: 0, cachedInput: 0.01)))
    }

    func testPoolCheckBudgetIsAlwaysPositive() async {
        let gate = RequestGate(checksPerHour: 10)
        for requested in [-5, 0, 1] {
            let admission = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: requested, check: .unavailable("No RPC"))
            XCTAssertEqual(admission, .check(maxTokens: 1), "max_tokens \(requested) runs one token, never a negative budget")
        }
        let huge = await gate.admit(buyer: nil, channel: nil, poolCheck: true, bodyBytes: 200, requestedMaxTokens: Int.max, check: .unavailable("No RPC"))
        XCTAssertEqual(huge, .check(maxTokens: RequestGate.checkMaxTokens))
    }

    func testServesABuyerRequestOnceBeforeItExpires() {
        let gate = RequestGate()
        let now = Date(timeIntervalSince1970: 1_000_000)
        let binding = Data(repeating: 0xab, count: 32)
        XCTAssertNil(gate.claimOnce(binding: binding, expires: now.addingTimeInterval(600), now: now))
        XCTAssertEqual(gate.claimOnce(binding: binding, expires: now.addingTimeInterval(600), now: now), "Request was already served")
        XCTAssertEqual(gate.claimOnce(binding: Data(repeating: 1, count: 32), expires: now.addingTimeInterval(-1), now: now), "Request has expired")
        XCTAssertEqual(gate.claimOnce(binding: Data(repeating: 2, count: 32), expires: now.addingTimeInterval(86_400), now: now), "Request expiry is too far ahead")
    }

    func testPoolSilenceTriggersReconnect() {
        let start = Date(timeIntervalSince1970: 1_000)
        var liveness = PoolLiveness(now: start)
        XCTAssertFalse(liveness.isSilent(now: start.addingTimeInterval(44)))
        XCTAssertTrue(liveness.isSilent(now: start.addingTimeInterval(45)), "45 s without a message or pong is a dead connection")
        liveness.heard(at: start.addingTimeInterval(40))
        XCTAssertFalse(liveness.isSilent(now: start.addingTimeInterval(80)), "a pong or message restarts the deadline")
        XCTAssertTrue(liveness.isSilent(now: start.addingTimeInterval(85)))
    }

    func testTrustedChannelsNeverComeFromThePool() {
        XCTAssertEqual(TrustedChannels.address(chainId: 8453, override: nil), "0xBA66d3b4fbCf472F6F11D6F9F96aaCE96516F09d")
        XCTAssertEqual(TrustedChannels.address(chainId: 84532, override: nil), "0x3b0b94AC27C042CAC17103A897Fb5cEb7D8b4cf7")
        XCTAssertNil(TrustedChannels.address(chainId: 31337, override: nil), "a local chain needs --channels")
        XCTAssertEqual(TrustedChannels.address(chainId: 31337, override: "0xa513E6E4b8f2a923D98304ec87F64353C4D5C853"), "0xa513E6E4b8f2a923D98304ec87F64353C4D5C853")
    }

    func testChannelsAreCheckedByDefault() {
        // No --rpc still means a verifying worker: Base mainnet's default RPC, then its fallbacks.
        XCTAssertEqual(try WorkerConfig.fromCommandLine(["app"]).rpcURLs.map(\.absoluteString), [GeneratedContractAddresses.defaultRPC] + GeneratedContractAddresses.fallbackRPCs)
        XCTAssertFalse(GeneratedContractAddresses.fallbackRPCs.isEmpty)
        // An operator's RPC replaces them all.
        XCTAssertEqual(try WorkerConfig.fromCommandLine(["app", "--rpc", "http://127.0.0.1:8545"]).rpcURLs.map(\.absoluteString), ["http://127.0.0.1:8545"])
    }
}

/// Opens once; waiters before and after continue.
actor AsyncGate {
    private var isOpen = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func open() {
        isOpen = true
        waiters.forEach { $0.resume() }
        waiters.removeAll()
    }
}

final class LocalModelParsingTests: XCTestCase {
    func testPullProgressReadsProgressLinesOnly() {
        let gib: UInt64 = 1 << 30
        // TensorFold 1.4's line, as `tensorfold pull` prints it to a pipe.
        let current = LocalModel.pullProgress("  [################----]  81% 0.80/1.60 GiB, 25.9 MiB/s, ETA 2s")
        XCTAssertEqual(current, DownloadProgress(done: gib * 8 / 10, total: gib * 16 / 10))
        XCTAssertEqual(current?.fraction, 0.5)
        XCTAssertEqual(LocalModel.pullProgress("  [--------------------]   0% 0.00/110.00 GiB, 0.0 MiB/s, ETA --"), DownloadProgress(done: 0, total: 110 * gib))
        // Earlier releases.
        XCTAssertEqual(LocalModel.pullProgress("  0.80 of 1.60 GiB, 35.2 MiB/s")?.fraction, 0.5)
        XCTAssertNil(LocalModel.pullProgress("  config.json: 0.00 MiB"))
        XCTAssertNil(LocalModel.pullProgress("  model-00001-of-00004.safetensors: 5.00 GiB in 40 pieces"))
        XCTAssertNil(LocalModel.pullProgress("stored repo at /path"))
        XCTAssertNil(LocalModel.pullProgress("  [--]   0% 0.00/inf GiB"))
    }

    func testDownloadProgressReadsLikeTheWindowShowsIt() {
        let gb: UInt64 = 1_000_000_000
        XCTAssertEqual(DownloadProgress(done: 23_400_000_000, total: 110_200_000_000).label, "Downloading model · 23.4 of 110.2 GB (21%)")
        XCTAssertEqual(DownloadProgress(done: 0, total: nil).label, "Downloading model")
        XCTAssertNil(DownloadProgress(done: 0, total: nil).amount)
        XCTAssertEqual(DownloadProgress(done: 5 * gb, total: 10 * gb).amount, "5.0 of 10.0 GB (50%)")
        XCTAssertEqual(DownloadProgress(done: 3 * gb, total: nil).label, "Downloading model · 3.0 GB")
        // Files beside the weights can take the count past the engine's total: it stops at 100%.
        XCTAssertEqual(DownloadProgress(done: 12 * gb, total: 10 * gb).label, "Downloading model · 10.0 of 10.0 GB (100%)")
        XCTAssertEqual(WorkerStatus.loadingModel(DownloadProgress(done: 5 * gb, total: 10 * gb)).label, "Downloading model · 5.0 of 10.0 GB (50%)")
        XCTAssertEqual(WorkerStatus.loadingModel(nil).label, "Loading model")
        // The disk count runs ahead of the engine's lines (it prints one every few seconds); the engine's total stays.
        XCTAssertEqual(DownloadProgress.combined(reported: DownloadProgress(done: 2 * gb, total: 10 * gb), onDisk: 3 * gb), DownloadProgress(done: 3 * gb, total: 10 * gb))
        XCTAssertEqual(DownloadProgress.combined(reported: DownloadProgress(done: 4 * gb, total: 10 * gb), onDisk: 3 * gb), DownloadProgress(done: 4 * gb, total: 10 * gb))
        XCTAssertEqual(DownloadProgress.combined(reported: nil, onDisk: gb), DownloadProgress(done: gb, total: nil))
        // The checkpoint's size from the Hugging Face API, once read, is the total.
        XCTAssertEqual(DownloadProgress(done: gb, total: 2 * gb).withTotal(4 * gb), DownloadProgress(done: gb, total: 4 * gb))
        XCTAssertEqual(DownloadProgress(done: gb, total: 2 * gb).withTotal(nil), DownloadProgress(done: gb, total: 2 * gb))
    }

    /// The engine sizes a weights file in full before filling it in: only the blocks written count.
    func testDownloadedBytesCountsWhatIsOnDiskNotFileLengths() throws {
        let blobs = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: blobs, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: blobs) }
        XCTAssertEqual(LocalModel.downloadedBytes(in: blobs.appendingPathComponent("missing")), 0)
        let sparse = blobs.appendingPathComponent("weights")
        XCTAssertTrue(FileManager.default.createFile(atPath: sparse.path, contents: nil))
        let handle = try FileHandle(forWritingTo: sparse)
        try handle.truncate(atOffset: 1 << 30)
        try handle.close()
        XCTAssertLessThan(LocalModel.downloadedBytes(in: blobs), 1 << 20, "a preallocated, unwritten file counts as nothing")
        try Data(repeating: 7, count: 4 << 20).write(to: blobs.appendingPathComponent("config"))
        let counted = LocalModel.downloadedBytes(in: blobs)
        XCTAssertGreaterThanOrEqual(counted, 4 << 20)
        XCTAssertLessThan(counted, 5 << 20)
        XCTAssertEqual(LocalModel.blobsDirectory("org/repo@abc", hub: URL(fileURLWithPath: "/hub")).path, "/hub/models--org--repo/blobs")
    }

    func testParseEventReadsContentRateAndUsage() throws {
        let chunk = try XCTUnwrap(EngineChat.parseEvent(#"data: {"choices":[{"index":0,"delta":{"content":"Hi"}}]}"#))
        XCTAssertEqual(chunk.content, "Hi")
        let finish = try XCTUnwrap(EngineChat.parseEvent(#"data: {"choices":[{"delta":{},"finish_reason":"stop"}],"tensorfold":{"tokens_per_second":140.5}}"#))
        XCTAssertEqual(finish.tokensPerSecond, 140.5)
        XCTAssertEqual(finish.finishReason, "stop")
        let usage = try XCTUnwrap(EngineChat.parseEvent(#"data: {"choices":[],"usage":{"prompt_tokens":26,"completion_tokens":10}}"#)?.usage)
        XCTAssertEqual(usage, EngineChat.Usage(prompt: 26, cached: 0, completion: 10))
        // Cache hits the engine reports are kept, and a usage object reporting no tokens is no usage.
        let cached = try XCTUnwrap(EngineChat.parseEvent(#"data: {"choices":[],"usage":{"prompt_tokens":26,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":20}}}"#)?.usage)
        XCTAssertEqual(cached, EngineChat.Usage(prompt: 26, cached: 20, completion: 10))
        XCTAssertNil(EngineChat.parseEvent(#"data: {"choices":[],"usage":{"prompt_tokens":0}}"#)?.usage)
        // Reports of one answer fold as the seller reads them: the input from the largest, the largest output.
        var folded = EngineChat.Usage()
        folded.add(cached)
        folded.add(EngineChat.Usage(prompt: 5, cached: 0, completion: 12))
        XCTAssertEqual(folded, EngineChat.Usage(prompt: 26, cached: 20, completion: 12))
        XCTAssertNil(EngineChat.parseEvent("data: [DONE]"))
        XCTAssertNil(EngineChat.parseEvent(""))
    }
}

final class LocalModelLifecycleTests: XCTestCase {
    /// Quitting mid-download stops the download, not only a started server.
    func testStopEngineStopsAModelDownload() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        // A stand-in engine whose `pull` never finishes: `yes pull MODEL` runs until stopped.
        let engine = directory.appendingPathComponent("engine")
        try FileManager.default.copyItem(at: URL(fileURLWithPath: "/usr/bin/yes"), to: engine)
        let model = LocalModel(modelId: "test/model", engine: engine, directory: directory)
        let loading = Task { try await model.load { _ in } }

        let pidFile = directory.appendingPathComponent("engine.pid")
        var pid: pid_t = 0
        for _ in 0..<100 where pid == 0 {
            pid = (try? String(contentsOf: pidFile, encoding: .utf8)).flatMap { pid_t($0) } ?? 0
            if pid == 0 { try await Task.sleep(nanoseconds: 50_000_000) }
        }
        XCTAssertGreaterThan(pid, 0, "the download's PID is recorded")

        LocalModel.stopEngine(in: directory, engine: engine)
        do {
            _ = try await loading.value
            XCTFail("a stopped download does not finish loading")
        } catch {}
        XCTAssertNotEqual(kill(pid, 0), 0, "the download process is gone")
    }
}
