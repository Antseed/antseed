import XCTest
@testable import AntseedMacWorker

@MainActor
final class ChannelVerdictsTests: XCTestCase {
    private let channel = "0x" + String(repeating: "ab", count: 32)
    private let buyer = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
    private let intruder = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc"

    func testChannelNotOnChainIsNeverVerified() async {
        var lookups = 0
        let verdicts = ChannelVerdicts(wait: 0.05, pollInterval: 0.02) { _, _ in lookups += 1; return nil }
        for _ in 0..<3 {
            let verdict = await verdicts.verdict(channel: channel, buyer: buyer)
            XCTAssertNil(verdict)
        }
        // Each request looks again: it may have appeared since.
        XCTAssertGreaterThanOrEqual(lookups, 3)
    }

    func testRefusedFromTheFirstRequestAndCached() async {
        var lookups = 0
        let verdicts = ChannelVerdicts { _, _ in lookups += 1; return false }
        let first = await verdicts.verdict(channel: channel, buyer: buyer)
        let second = await verdicts.verdict(channel: channel, buyer: buyer)
        XCTAssertEqual(first, false)
        XCTAssertEqual(second, false)
        XCTAssertEqual(lookups, 1)
    }

    func testVerifiedChannelServesOnlyItsBuyer() async {
        var lookups: [String] = []
        let verdicts = ChannelVerdicts { _, from in lookups.append(from); return from == self.buyer }
        let first = await verdicts.verdict(channel: channel, buyer: buyer.uppercased().replacingOccurrences(of: "0X", with: "0x"))
        let other = await verdicts.verdict(channel: channel, buyer: intruder)
        XCTAssertEqual(first, true)
        XCTAssertEqual(other, false)
        XCTAssertEqual(lookups, [buyer])
    }

    func testFailingLookupEndsWithinTheWait() async {
        struct Down: Error {}
        let failing = ChannelVerdicts(wait: 0.05, pollInterval: 0.02) { _, _ in throw Down() }
        let verdict = await failing.verdict(channel: channel, buyer: buyer)
        XCTAssertNil(verdict)
    }

    func testFreshReserveIsWaitedForWithOneSharedLookup() async {
        var lookups = 0
        let verdicts = ChannelVerdicts(wait: 2, pollInterval: 0.05) { _, _ in lookups += 1; return lookups < 2 ? nil : true }
        async let a = verdicts.verdict(channel: channel, buyer: buyer)
        async let b = verdicts.verdict(channel: channel, buyer: buyer)
        let results = await [a, b]
        XCTAssertEqual(results, [true, true])
        XCTAssertEqual(lookups, 2)
    }

    func testEveryRequestRereadsAVerifiedChannelAndAClosedOneStopsAtOnce() async {
        var active = true
        var lookups = 0
        let verdicts = ChannelVerdicts { _, _ in lookups += 1; return active }
        let first = await verdicts.verdict(channel: channel, buyer: buyer)
        let second = await verdicts.verdict(channel: channel, buyer: buyer)
        XCTAssertEqual([first, second], [true, true])
        XCTAssertEqual(lookups, 2)
        active = false // the buyer closes the channel
        let closed = await verdicts.verdict(channel: channel, buyer: buyer)
        XCTAssertEqual(closed, false)
        XCTAssertEqual(lookups, 3)
        // Closed for good: refused without another read.
        let later = await verdicts.verdict(channel: channel, buyer: buyer)
        XCTAssertEqual(later, false)
        XCTAssertEqual(lookups, 3)
    }

    func testConcurrentRequestsShareOneRead() async {
        var lookups = 0
        let verdicts = ChannelVerdicts { _, _ in
            lookups += 1
            try await Task.sleep(nanoseconds: 50_000_000)
            return true
        }
        async let a = verdicts.verdict(channel: channel, buyer: buyer)
        async let b = verdicts.verdict(channel: channel, buyer: buyer)
        async let c = verdicts.verdict(channel: channel, buyer: buyer)
        let results = await [a, b, c]
        XCTAssertEqual(results, [true, true, true])
        XCTAssertEqual(lookups, 1)
        // Another buyer is refused without a read.
        let other = await verdicts.verdict(channel: channel, buyer: intruder)
        XCTAssertEqual(other, false)
        XCTAssertEqual(lookups, 1)
    }

    func testVerificationIsReportedOnce() async {
        var reports = 0
        let verdicts = ChannelVerdicts { _, _ in true }
        verdicts.onVerdict = { _, _, _ in reports += 1 }
        for _ in 0..<3 { _ = await verdicts.verdict(channel: channel, buyer: buyer) }
        XCTAssertEqual(reports, 1)
    }
}

/// The `channels(bytes32)` getter as AntseedChannels returns it.
final class ChannelRecordTests: XCTestCase {
    private let buyer = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
    private let pool = "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"

    private func record(buyer: String, seller: String, status: UInt8, closeRequestedAt: UInt64 = 0) -> Data {
        func address(_ hex: String) -> [UInt8] { [UInt8](repeating: 0, count: 12) + [UInt8](try! Data(hexString: hex)) }
        var words = address(buyer) + address(seller)
        words += [UInt8](repeating: 0, count: 5 * 32) // deposit … settledAt
        words += abiWord(closeRequestedAt)
        words += [UInt8](repeating: 0, count: 31) + [status]
        return Data(words)
    }

    private func classify(_ record: Data, buyer: String? = nil) -> (belongs: Bool?, closed: Bool, ended: Bool) {
        Chain.classifyChannel(record, buyer: buyer ?? self.buyer, pool: pool)
    }

    func testOnlyAnActiveChannelOfTheBuyerAndPoolVerifies() {
        XCTAssertTrue(classify(record(buyer: buyer, seller: pool, status: 1), buyer: buyer.uppercased().replacingOccurrences(of: "0X", with: "0x")) == (true, false, false))
        // Another seller's channel: refused, and not this worker's closed channel either.
        XCTAssertTrue(classify(record(buyer: buyer, seller: buyer, status: 1)) == (false, false, false))
        XCTAssertTrue(classify(record(buyer: buyer, seller: pool, status: 1), buyer: "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc") == (false, false, false))
    }

    func testAnEndedChannelIsRefusedOnTheFirstLookupAndItsCreditIsFinal() {
        // Settled (2) and TimedOut (3) keep buyer and seller on-chain: closed, and what the pool credited on it is final.
        XCTAssertTrue(classify(record(buyer: buyer, seller: pool, status: 2)) == (false, true, true))
        XCTAssertTrue(classify(record(buyer: buyer, seller: pool, status: 3)) == (false, true, true))
        XCTAssertTrue(classify(record(buyer: buyer, seller: buyer, status: 2)) == (false, false, false))
    }

    func testAChannelWhoseBuyerRequestedACloseIsRefusedButNotEnded() {
        // Still Active, but the buyer can withdraw the deposit once the grace period ends: closed, yet the pool has yet to close it.
        XCTAssertTrue(classify(record(buyer: buyer, seller: pool, status: 1, closeRequestedAt: 1_700_000_000)) == (false, true, false))
    }

    func testAStatusWordWithHighBitsSetIsNotActive() {
        // Admission checks the whole status word; `ended` reads its low byte, as the contract's uint8 does.
        var words = [UInt8](record(buyer: buyer, seller: pool, status: 1))
        words[8 * 32] = 1
        XCTAssertTrue(classify(Data(words)) == (false, true, false))
    }

    func testMissingChannelIsUnknown() {
        XCTAssertTrue(classify(record(buyer: "0x" + String(repeating: "0", count: 40), seller: "0x" + String(repeating: "0", count: 40), status: 0)) == (nil, false, false))
        XCTAssertTrue(classify(Data(count: 64)) == (nil, false, false))
    }
}

@MainActor
final class ClosingChannelsTests: XCTestCase {
    private let channel = "0x" + String(repeating: "ab", count: 32)
    private let buyer = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8"
    private let pool = "0x00000000000000000000000000000000000000aa"
    private let channels = "0x3000000000000000000000000000000000000003"

    /// A ledger with 9 000 signed to this Mac on `channel`, saved to `file` when one is given.
    private func ledger(_ file: URL?, now: @escaping () -> Date) -> WorkerPaymentLedger {
        let ledger = WorkerPaymentLedger(file: file, now: now)
        XCTAssertNil(ledger.admit(channel: channel, attributed: 0))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, attributed: 9_000, cumulative: 10_000))
        ledger.released(channel: channel)
        return ledger
    }

    func testKeepsTheAccountPastTheWatchLimitUntilTheChannelEndsAndItsFinalCreditWasRead() async {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        var now = Date(timeIntervalSince1970: 1_000_000)
        let ledger = ledger(file, now: { now })
        var reads = 0
        var ended = false
        var creditReadable = false
        var checked: [UInt64] = []
        let watch = ClosingChannels(ledger: ledger, recheck: .seconds(3600), now: { now }, read: { _, _ in
            reads += 1
            return ended
        }, finalCheck: { _, trusted, close in
            XCTAssertEqual(close.pool, self.pool)
            guard creditReadable else { return false }
            checked.append(trusted)
            return true
        })
        watch.watch(channel, buyer: buyer, pool: pool, channels: channels, ended: false)
        defer { watch.stop() }
        XCTAssertEqual(ledger.admit(channel: channel, attributed: 9_000), "This channel's buyer requested its close; it takes no more requests")
        // Still closing after a day: kept, and read once an hour from then on.
        now += 24 * 3600
        await watch.pass()
        await watch.pass()
        XCTAssertEqual(reads, 1)
        XCTAssertEqual(ledger.trusted(channel: channel), 9_000)
        // It ends, but the pool's credit can't be read yet: kept for the next read.
        ended = true
        now += 3600
        await watch.pass()
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(ledger.closingChannels.count, 1)
        // Read an hour later: checked against the signed baseline, and only then forgotten.
        creditReadable = true
        now += 3600
        await watch.pass()
        XCTAssertEqual(checked, [9_000])
        XCTAssertTrue(ledger.closingChannels.isEmpty)
        XCTAssertTrue(WorkerPaymentLedger(file: file).closingChannels.isEmpty)
        let more = await watch.pass()
        XCTAssertFalse(more)
    }

    func testResumesAChannelWhoseClosePendedAcrossARestart() async {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        ledger(file, now: Date.init).closing(channel: channel, buyer: buyer, pool: pool, channels: channels)
        let restarted = WorkerPaymentLedger(file: file)
        var checked: [UInt64] = []
        let watch = ClosingChannels(ledger: restarted, recheck: .milliseconds(20), read: { _, close in
            XCTAssertEqual(close.buyer, self.buyer)
            return true
        }, finalCheck: { _, trusted, close in
            // The final check reads credit on the Channels contract saved with the close, not on one a
            // buyer request since the restart would set up.
            XCTAssertEqual(close.channels, self.channels)
            XCTAssertEqual(close.pool, self.pool)
            checked.append(trusted)
            return true
        })
        watch.start()
        defer { watch.stop() }
        for _ in 0..<100 where !restarted.closingChannels.isEmpty { try? await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(checked, [9_000])
        XCTAssertTrue(restarted.closingChannels.isEmpty)
    }

    /// Credit figures count only for the Channels contract saved with the close; when the pool's contract
    /// can't be read the account stays for a later check, and for another contract they never will.
    func testTheFinalCreditCountsOnlyForTheSavedChannelsContract() {
        XCTAssertEqual(WorkerPayment.creditScope("0xABCDEF0000000000000000000000000000000001", channels: "0xabcdef0000000000000000000000000000000001"), .same)
        XCTAssertEqual(WorkerPayment.creditScope("0x" + String(repeating: "9", count: 40), channels: channels), .other)
        XCTAssertEqual(WorkerPayment.creditScope(nil, channels: channels), .unknown)
    }

    /// A final check that couldn't tell which Channels contract the credit is for keeps the account.
    func testAnUnconfirmedFinalCheckKeepsTheAccount() async {
        let ledger = ledger(nil, now: Date.init)
        var confirmed = false
        var checks = 0
        let watch = ClosingChannels(ledger: ledger, read: { _, _ in true }, finalCheck: { _, _, close in
            checks += 1
            return WorkerPayment.creditScope(confirmed ? close.channels : nil, channels: close.channels) != .unknown
        })
        defer { watch.stop() }
        watch.watch(channel, buyer: buyer, pool: pool, channels: channels, ended: false)
        await watch.pass()
        XCTAssertEqual(checks, 1)
        XCTAssertEqual(ledger.closingChannels.count, 1, "kept for the next pass")
        confirmed = true
        await watch.pass()
        XCTAssertTrue(ledger.closingChannels.isEmpty)
    }

    /// More closing channels than one pass reads: the older ones still active, a newer one already ended.
    /// Each pass reads those read least recently first, so the newer one gets its final check too.
    func testRotatesTheBoundedCloseReadsSoANewerClosingChannelIsReadToo() async {
        var now = Date(timeIntervalSince1970: 1_000_000)
        let ledger = WorkerPaymentLedger(now: { now })
        let ids = (1...5).map { "0x" + String(format: "%064x", $0) }
        for id in ids {
            XCTAssertNil(ledger.admit(channel: id, attributed: 0))
            ledger.served(channel: id, cost: 9_000)
            XCTAssertNil(ledger.admit(channel: id, attributed: 9_000, cumulative: 10_000))
            ledger.released(channel: id)
            ledger.closing(channel: id, buyer: buyer, pool: pool, channels: channels)
            now += 1
        }
        let newest = ids.last!
        var read: [String] = []
        let watch = ClosingChannels(ledger: ledger, recheck: .seconds(3600), maxReads: 2, now: { now }, read: { channel, _ in
            read.append(channel)
            return channel == newest
        }, finalCheck: { _, _, _ in true })
        defer { watch.stop() }
        for _ in 0..<3 { await watch.pass() }
        XCTAssertEqual(Set(read), Set(ids))
        XCTAssertEqual(ledger.closingChannels.count, 4)
        XCTAssertFalse(ledger.closingChannels.contains { $0.channel == newest })
    }

    func testAnEndedChannelIsCheckedAtOnceAndOneWithoutAnAccountIsNotKept() async {
        let ledger = ledger(nil, now: Date.init)
        var checked: [UInt64] = []
        let watch = ClosingChannels(ledger: ledger, read: { _, _ in XCTFail("an ended channel needs no read"); return true },
                                    finalCheck: { _, trusted, _ in checked.append(trusted); return true })
        defer { watch.stop() }
        watch.watch("0x" + String(repeating: "cd", count: 32), buyer: buyer, pool: pool, channels: channels, ended: true)
        XCTAssertTrue(ledger.closingChannels.isEmpty)
        watch.watch(channel, buyer: buyer, pool: pool, channels: channels, ended: true)
        for _ in 0..<100 where !ledger.closingChannels.isEmpty { try? await Task.sleep(nanoseconds: 10_000_000) }
        XCTAssertEqual(checked, [9_000])
        XCTAssertTrue(ledger.closingChannels.isEmpty)
    }
}
