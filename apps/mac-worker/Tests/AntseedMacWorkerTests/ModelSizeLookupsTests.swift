import XCTest
@testable import AntseedMacWorker

@MainActor
final class ModelSizeLookupsTests: XCTestCase {
    private func model(_ name: String) -> String { "org/\(name)@\(String(repeating: "a", count: 40))" }

    /// What a lookup asked for, how it ended and what it found, with lookups that wait to be released.
    @MainActor private final class Lookups {
        var asked: [String] = []
        var askedAt: [Date] = []
        var cancelled: [String] = []
        var found: [String: UInt64] = [:]
        var held: Set<String> = []

        func fetch(_ model: String) async -> UInt64? {
            asked.append(model)
            askedAt.append(Date())
            while held.contains(model) {
                if Task.isCancelled { cancelled.append(model); return nil }
                try? await Task.sleep(nanoseconds: 5_000_000)
            }
            return Task.isCancelled ? nil : 7
        }

        func make(spacing: TimeInterval = 0) -> ModelSizeLookups {
            ModelSizeLookups(spacing: spacing, fetch: { await self.fetch($0) }, found: { self.found[$0] = $1 })
        }
    }

    private func settle(until done: @escaping @MainActor () -> Bool) async {
        for _ in 0..<400 where !done() { try? await Task.sleep(nanoseconds: 5_000_000) }
    }

    func testAWelcomeKeepsAtMostMaxOffersPins() {
        var pins: [String: String] = [:]
        for index in 0..<500 { pins[String(format: "svc-%03d", index)] = model("m\(index)") }
        let offers = ModelChoice.offers(from: pins)
        XCTAssertEqual(offers.count, ModelChoice.maxOffers)
        XCTAssertEqual(offers.first?.service, "svc-000")
    }

    func testManyServicesSharingOneModelLookItUpOnce() async {
        let lookups = Lookups()
        let sizes = lookups.make()
        var pins: [String: String] = [:]
        for index in 0..<ModelChoice.maxOffers { pins["svc-\(index)"] = model("shared") }
        sizes.update(ModelChoice.offers(from: pins).map(\.model), known: [])
        await settle { lookups.found[self.model("shared")] != nil }
        XCTAssertEqual(lookups.asked, [model("shared")])
        XCTAssertEqual(lookups.found, [model("shared"): 7])
    }

    func testAWelcomeThatReplacesTheListCancelsTheLookupsItNoLongerNeeds() async {
        let lookups = Lookups()
        lookups.held = [model("a")]
        let sizes = lookups.make()
        sizes.update([model("a"), model("b")], known: [])
        await settle { lookups.asked == [self.model("a")] }
        XCTAssertEqual(lookups.asked, [model("a")], "one at a time")

        sizes.update([model("c")], known: [])
        await settle { lookups.found[self.model("c")] != nil }
        XCTAssertEqual(lookups.cancelled, [model("a")])
        XCTAssertEqual(lookups.asked, [model("a"), model("c")], "b was dropped with the old list")
        XCTAssertEqual(lookups.found, [model("c"): 7])
    }

    func testALookupStillListedRunsOnAndIsNotAskedAgain() async {
        let lookups = Lookups()
        lookups.held = [model("a")]
        let sizes = lookups.make()
        sizes.update([model("a")], known: [])
        await settle { !lookups.asked.isEmpty }
        sizes.update([model("a"), model("b")], known: [])
        lookups.held = []
        await settle { lookups.found.count == 2 }
        XCTAssertEqual(lookups.asked, [model("a"), model("b")])
        XCTAssertEqual(lookups.cancelled, [])
    }

    func testAListThatKeepsChangingLooksEachModelUpOncePerRetryWindow() async {
        let lookups = Lookups()
        lookups.held = [model("a"), model("b")]
        let sizes = lookups.make()
        for _ in 0..<20 {
            sizes.update([model("a")], known: [])
            try? await Task.sleep(nanoseconds: 10_000_000)
            sizes.update([model("b")], known: [])
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(lookups.asked, [model("a"), model("b")])
        XCTAssertEqual(lookups.cancelled, [model("a"), model("b")], "each change cancelled the other list's lookup, which is not asked again")
    }

    func testLookupsStartAtMostOncePerSpacing() async {
        let lookups = Lookups()
        let sizes = lookups.make(spacing: 0.2)
        sizes.update([model("a"), model("b"), model("c")], known: [])
        await settle { lookups.found.count == 3 }
        XCTAssertEqual(lookups.asked.count, 3)
        for (earlier, later) in zip(lookups.askedAt, lookups.askedAt.dropFirst()) {
            XCTAssertGreaterThanOrEqual(later.timeIntervalSince(earlier), 0.19)
        }
    }

    func testSkipsModelsWhoseSizeIsKnown() async {
        let lookups = Lookups()
        let sizes = lookups.make()
        sizes.update([model("a"), model("b")], known: [model("a")])
        await settle { lookups.found.count == 1 }
        XCTAssertEqual(lookups.asked, [model("b")])
    }
}
