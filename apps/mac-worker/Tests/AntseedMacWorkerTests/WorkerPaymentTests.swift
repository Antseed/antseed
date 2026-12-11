import XCTest
@testable import AntseedMacWorker

/// Vectors from @antseed/node (`signTestWorkerPayment`, `computeCostUsdc`): the Mac
/// app must verify and price buyers' payments exactly as the TypeScript worker does.
final class WorkerPaymentTests: XCTestCase {
    private let buyer = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A"
    private let worker = "0x1000000000000000000000000000000000000001"
    private let channel = "0x" + String(repeating: "ab", count: 32)
    private let channels = "0x3000000000000000000000000000000000000003"
    private var parties: WorkerPaymentLedger.Parties { .init(buyer: buyer, pool: worker, channels: channels) }
    private let metadata = "0x" + String(repeating: "00", count: 256)
        + "10000000000000000000000000000000000000010000000000000000000000000001e24001"
        + "8648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0"
    private let signature = "0x8f5b609de6b15d394f895052309c18398c3e293d887924f8bbaa6bb5925e086463b2cd802ea891c54389449b5fbc6ffcb68369de289e67324f5a3419f8f8195e1c"

    private var proof: WorkerPayment.Proof {
        WorkerPayment.parse(["cumulativeAmount": "123456", "metadata": metadata, "signature": signature])!
    }

    func testVerifiesABuyersSpendingAuthAndReadsThisWorkersAmount() throws {
        let digest = WorkerPayment.spendingAuthDigest(channel: try Data(hexString: channel), cumulativeAmount: proof.cumulativeAmount,
                                                      metadata: proof.metadata, chainId: 8453, channels: try Data(hexString: channels))
        XCTAssertEqual(Data(digest).prefixedHex, "0x3d775e335cb7f3207eea466721d0e5ac73da0b383768ead8119b71de2bbeaa65")
        XCTAssertEqual(try WorkerPayment.attributed(proof, channel: channel, buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 8453, channels: channels), 123_456)
        // Attributed only to another worker: nothing for this one.
        XCTAssertEqual(try WorkerPayment.attributed(proof, channel: channel, buyer: buyer, worker: "0x2000000000000000000000000000000000000002", deposit: 1_000_000, chainId: 8453, channels: channels), 0)
    }

    func testRefusesAPaymentFromAnotherSignerContractOrChainAndOneBeyondTheReserve() {
        let other = "0x2000000000000000000000000000000000000002"
        XCTAssertThrowsError(try WorkerPayment.attributed(proof, channel: channel, buyer: other, worker: worker, deposit: 1_000_000, chainId: 8453, channels: channels))
        XCTAssertThrowsError(try WorkerPayment.attributed(proof, channel: channel, buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 8453, channels: other))
        XCTAssertThrowsError(try WorkerPayment.attributed(proof, channel: channel, buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 1, channels: channels))
        XCTAssertThrowsError(try WorkerPayment.attributed(proof, channel: "0x" + String(repeating: "cd", count: 32), buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 8453, channels: channels))
        XCTAssertThrowsError(try WorkerPayment.attributed(proof, channel: channel, buyer: buyer, worker: worker, deposit: 123_455, chainId: 8453, channels: channels))
    }

    func testRefusesASignatureTheChannelsContractWouldRevertOn() throws {
        let r = "0x8f5b609de6b15d394f895052309c18398c3e293d887924f8bbaa6bb5925e0864"
        // The same signature with v as 1: the recovery helper takes it, OpenZeppelin's ECDSA does not.
        let raw = WorkerPayment.parse(["cumulativeAmount": "123456", "metadata": metadata,
                                       "signature": r + "63b2cd802ea891c54389449b5fbc6ffcb68369de289e67324f5a3419f8f8195e01"])!
        // Its malleated twin (n - s, the other v): it recovers the same buyer, yet OpenZeppelin refuses a high s.
        let high = WorkerPayment.parse(["cumulativeAmount": "123456", "metadata": metadata,
                                        "signature": r + "9c4d327fd1576e3abc76bb64a0439002042b730886aa390970782a72d73e27e31b"])!
        XCTAssertTrue(WorkerPayment.isContractSignature(proof.signature))
        for bad in [raw, high] {
            XCTAssertFalse(WorkerPayment.isContractSignature(bad.signature))
            XCTAssertThrowsError(try WorkerPayment.attributed(bad, channel: channel, buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 8453, channels: channels)) {
                XCTAssertEqual($0 as? WorkerPayment.Failure, .signatureForm)
            }
        }
    }

    func testRefusesASignatureNoKeyRecoversFrom() throws {
        let digest = [UInt8](repeating: 0x42, count: 32)
        // r = 5 is no x coordinate on the curve: it parses, but recovery fails. It must throw, never trap.
        let offCurve = try Data(hexString: String(repeating: "00", count: 31) + "05" + String(repeating: "00", count: 31) + "01" + "1b")
        let zero = Data(repeating: 0, count: 64) + Data([0x1c])
        for signature in [offCurve, zero] {
            XCTAssertThrowsError(try recoverAddress(digest: digest, signature: signature))
        }
        XCTAssertThrowsError(try recoverAddress(digest: [UInt8](repeating: 0x42, count: 31), signature: offCurve))
        // The same through a forwarded payment: refused as not the buyer's.
        let bad = WorkerPayment.parse(["cumulativeAmount": "123456", "metadata": metadata, "signature": offCurve.prefixedHex])!
        XCTAssertTrue(WorkerPayment.isContractSignature(bad.signature))
        XCTAssertThrowsError(try WorkerPayment.attributed(bad, channel: channel, buyer: buyer, worker: worker, deposit: 1_000_000, chainId: 8453, channels: channels)) {
            XCTAssertEqual($0 as? WorkerPayment.Failure, .notTheBuyer)
        }
        // A genuine one still recovers its signer.
        let key = try EthereumKey(privateKey: Data(repeating: 0x11, count: 32))
        XCTAssertEqual(try recoverAddress(digest: digest, signature: key.sign(digest: digest)), key.address)
    }

    func testCountsAttributionOnlyAsFarAsThePoolCanStillPayIt() {
        // Prepaid headroom settled unattributed (1000 held): a one-unit advance redeems the worker's 18 from it.
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18, cumulative: 1_001, settled: 1_000, credited: 0, held: 1_000), 18)
        // Nothing held: only the advance. The node worker's vectors (redeemableAttribution).
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18, cumulative: 1_001, settled: 1_000, credited: 0, held: 0), 1)
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18, cumulative: 1_000, settled: 1_000, credited: 18, held: 0), 18)
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18, cumulative: 40, settled: 0, credited: 0, held: 0), 18)
    }

    @MainActor
    func testCountsWhatThePoolHoldsForTheChannelWhenItReconciles() {
        func ledger() -> WorkerPaymentLedger {
            let ledger = WorkerPaymentLedger()
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 9_000)
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 10_000))
            ledger.served(channel: channel, cost: 9_000)
            // A newer auth, one unit past the next settlement, attributes both answers.
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000, cumulative: 10_001))
            ledger.served(channel: channel, cost: 9_000)
            return ledger
        }
        // The worker admits each request at what its payment can still redeem, read with the settlement.
        func admitRedeemable(_ ledger: WorkerPaymentLedger, held: UInt64) -> String? {
            ledger.admit(channel: channel, parties: parties, attributed: WorkerPayment.redeemable(attributed: 18_000, cumulative: 10_001, settled: 10_000, credited: 0, held: held),
                         cumulative: 10_001)
        }
        // The pool settled the first auth crediting nothing but holds its 20,000 unattributed: the newer auth still pays both.
        let held = ledger()
        XCTAssertFalse(held.reconcile(channel: channel, settled: 10_000, credited: 0, held: 20_000))
        XCTAssertNil(admitRedeemable(held, held: 20_000))
        // Holding nothing, the newer auth redeems only its one-unit advance: the answers are owed again.
        let none = ledger()
        XCTAssertTrue(none.reconcile(channel: channel, settled: 10_000, credited: 0, held: 0))
        XCTAssertNotNil(admitRedeemable(none, held: 0))
    }

    /// A signed vector: `tail` after the 256-byte zero head, authorizing `cumulative`.
    private func signed(_ cumulative: String, tail: String, signature: String) -> WorkerPayment.Proof {
        WorkerPayment.parse(["cumulativeAmount": cumulative, "metadata": "0x" + String(repeating: "00", count: 256) + tail, "signature": signature])!
    }

    func testRefusesAttributionThePaymentDoesNotFund() throws {
        let check = { (proof: WorkerPayment.Proof) in
            try WorkerPayment.attributed(proof, channel: self.channel, buyer: self.buyer, worker: self.worker, deposit: 1_000_000, chainId: 8453, channels: self.channels)
        }
        // 1,000,000 attributed on an authorization of 1.
        XCTAssertThrowsError(try check(signed("1",
            tail: "1000000000000000000000000000000000000001000000000000000000000000000f4240018648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0",
            signature: "0x795d065f963f99bf55e2a24e2911b8fb5df1418d41e636ed8efd6505f395e64a26660e679225f216273c0aa44e8a7dc05a5705bef6e0b0262ab1d8bceb4613f81c")))
        // 30,000 to each of two workers on an authorization of 50,000.
        XCTAssertThrowsError(try check(signed("50000",
            tail: "100000000000000000000000000000000000000100000000000000000000000000007530200000000000000000000000000000000000000200000000000000000000000000007530028648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0",
            signature: "0x4be5c9ae3e22afd585ee71a3a78a77ba8b27dd407d14f4ec1dfd7dd1d758af39536d407243917d0f1bfd7dad378aecf19979cdda30dd8c576f09f08d5741e8cd1b")))
        // 30,000 and 20,000: exactly what it authorizes.
        XCTAssertEqual(try check(signed("50000",
            tail: "100000000000000000000000000000000000000100000000000000000000000000007530200000000000000000000000000000000000000200000000000000000000000000004e20028648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0",
            signature: "0xb3cf4dc88cf5c77e22f9aa533bab06637c99b10112fbfc130e64f3282b619adb3ba34027f6572ca3535336bb4aa84e6e7f760249696e4867c34a9082c2c945a41b")), 30_000)
    }

    func testServesOnlyPricesThatChargeSomething() {
        XCTAssertFalse(WorkerPayment.Price(input: 0, output: 0, cachedInput: 0).isChargeable)
        XCTAssertTrue(WorkerPayment.Price(input: 0, output: 0.6).isChargeable)
    }

    @MainActor
    func testAnswersWhosePriceRoundsToZeroAreOwedNothing() {
        let ledger = WorkerPaymentLedger()
        // Many such answers, and the buyer's payment never grows: none is owed.
        for _ in 0..<(WorkerPayment.maxUnpaidAnswers * 3) {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 0)
        }
        // Priced answers after them are owed as usual.
        for _ in 0..<WorkerPayment.maxUnpaidAnswers {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 9_000)
        }
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
    }

    /// An envelope addressed to `worker`, its binding to `channel` signed by `buyer`.
    private func envelope(channel: [UInt8], buyer: EthereumKey, worker: String) throws -> Data {
        let ct = Data(repeating: 7, count: 32)
        let exp = UInt64(Date().timeIntervalSince1970) + 600
        let expBytes = (0..<8).reversed().map { UInt8(truncatingIfNeeded: exp >> ($0 * 8)) }
        let binding = keccak256(Array(WorkerE2E.info.utf8) + [UInt8](try Data(hexString: worker)) + channel + expBytes + keccak256(ct))
        let signature = try buyer.sign(digest: personalMessageDigest(binding))
        return try JSONSerialization.data(withJSONObject: ["model": "m", "antseed_e2e": [
            "v": WorkerE2E.version, "ct": ct.base64EncodedString(),
            "recipients": [["worker": worker, "epk": Data(repeating: 4, count: 65).base64EncodedString(), "wk": Data(repeating: 1, count: 48).base64EncodedString()]],
            "buyer": buyer.address, "channel": Data(channel).prefixedHex.uppercased().replacingOccurrences(of: "0X", with: "0x"),
            "exp": Int(exp), "sig": signature.prefixedHex,
        ] as [String: Any]])
    }

    func testBindsOnlyA32ByteChannelSoOneChannelNeverHasTwoAccounts() throws {
        let (buyer, _) = try EthereumKey.generate()
        let id = [UInt8](repeating: 0xab, count: 32)
        let bound = try WorkerE2E.inspectRequest(try envelope(channel: id, buyer: buyer, worker: worker), workerAddress: worker)
        // Upper-case hex names the same channel: one canonical, lower-case key.
        XCTAssertEqual(bound.channel, channel)
        XCTAssertNotNil(bound.binding)
        // The same channel with a byte appended, signed by the buyer: the chain would read the first 32 bytes.
        let longer = try WorkerE2E.inspectRequest(try envelope(channel: id + [0], buyer: buyer, worker: worker), workerAddress: worker)
        XCTAssertNil(longer.channel)
        XCTAssertNil(longer.binding)
    }

    func testIgnoresMalformedPayments() {
        XCTAssertNil(WorkerPayment.parse(nil))
        XCTAssertNil(WorkerPayment.parse(["cumulativeAmount": "-1", "metadata": metadata, "signature": signature]))
        XCTAssertNil(WorkerPayment.parse(["cumulativeAmount": "1", "metadata": metadata, "signature": "0x12"]))
        // A tail that isn't strictly ascending is no tail.
        let swapped = "0x" + String(repeating: "00", count: 256)
            + "2000000000000000000000000000000000000002" + "00000000000000000000000000000001"
            + "1000000000000000000000000000000000000001" + "00000000000000000000000000000001" + "02"
            + "8648a71dd010296ef21e85b13e8b14728f74bae957239f6c65e28db02dfe64e0"
        XCTAssertNil(WorkerPayment.attributedAmount(metadata: try! Data(hexString: swapped), worker: worker))
    }

    func testPricesAnAnswerExactlyAsTheBuyerDoes() {
        XCTAssertEqual(WorkerPayment.cost(promptTokens: 1234, cachedTokens: 200, completionTokens: 567,
                                          price: .init(input: 0.15, output: 0.6, cachedInput: 0.075)), 510)
        XCTAssertEqual(WorkerPayment.cost(promptTokens: 5, completionTokens: 1, price: .init(input: 20, output: 80)), 180)
        XCTAssertEqual(WorkerPayment.cost(promptTokens: 8000, completionTokens: 190, price: .init(input: 0.3, output: 1.2)), 2628)
        XCTAssertEqual(WorkerPayment.Price(["inputUsdPerMillion": 20, "outputUsdPerMillion": 80]), .init(input: 20, output: 80))
        XCTAssertNil(WorkerPayment.Price(["inputUsdPerMillion": -1, "outputUsdPerMillion": 80]))
    }

    @MainActor
    func testABuyerThatNeverPaysGetsOnlyTwoAnswersOnAChannelUntilItPays() {
        let ledger = WorkerPaymentLedger()
        for _ in 0..<WorkerPayment.maxUnpaidAnswers {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 9_000)
        }
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 0), "fresh bindings without payment get no more work")
        // Paying for the first answer frees one slot, not more.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000))
        // An older, lower payment replayed later never undoes one already seen.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 27_000))
        ledger.released(channel: channel)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        // Running requests count too: two at once, not a third.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 27_000))
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 27_000))
        // Other channels are accounted apart.
        XCTAssertNil(ledger.admit(channel: "0x" + String(repeating: "cd", count: 32), parties: parties, attributed: 0))
    }

    @MainActor
    func testResumesFromItsFileSoARestartNeverLetsAnOldPaymentPayForNewAnswers() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let ledger = WorkerPaymentLedger(file: file)
        // Paid 900,000 for 100 answers of 9,000.
        for i in 0..<100 {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: UInt64(i) * 9_000, cumulative: UInt64(i) * 9_000))
            ledger.served(channel: channel, cost: 9_000)
        }
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 900_000, cumulative: 900_000))
        ledger.served(channel: channel, cost: 9_000)
        let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
        XCTAssertEqual((attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let restarted = WorkerPaymentLedger(file: file)
        // The same proof again: the answer just served is still owed, so one more and no further.
        XCTAssertNil(restarted.admit(channel: channel, parties: parties, attributed: 900_000, cumulative: 900_000))
        restarted.served(channel: channel, cost: 9_000)
        XCTAssertNotNil(restarted.admit(channel: channel, parties: parties, attributed: 900_000, cumulative: 900_000))
    }

    @MainActor
    func testWhatAForgottenChannelsPaymentAlreadyAttributesPaysOnlyForEarlierAnswers() {
        let ledger = WorkerPaymentLedger()
        for _ in 0..<WorkerPayment.maxUnpaidAnswers {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 900_000, cumulative: 900_000))
            ledger.served(channel: channel, cost: 9_000)
        }
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 900_000, cumulative: 900_000))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 918_000, cumulative: 918_000))
    }

    @MainActor
    func testOwesAgainWhatASettlementLeftUncreditedUntilALaterPaymentCoversIt() {
        let ledger = WorkerPaymentLedger()
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 10_000))
        // Not settled that far yet, and what did settle is held for its tail: it can still pay in full.
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 5_000, credited: 0, held: 5_000))
        // Settled past it and credited in full: done with that payment.
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 10_000, credited: 9_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000, cumulative: 20_000))
        ledger.served(channel: channel, cost: 9_000)
        // Settled past it with an auth that credits this worker nothing more: those 9,000 are owed again.
        XCTAssertTrue(ledger.reconcile(channel: channel, settled: 20_000, credited: 9_000))
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 20_000))
        // The buyer is not refused: a payment that covers both answers is served.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 27_000, cumulative: 40_000))
    }

    @MainActor
    func testAPaymentAtTheReserveCeilingIsPaidFromWhatThePoolHoldsUntilClose() {
        let ledger = WorkerPaymentLedger()
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 1_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 1_000))
        ledger.served(channel: channel, cost: 9_000)
        // Settled at its ceiling, unattributed: the buyer attributes both answers at the same amount.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000, cumulative: 1_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 1_000, credited: 0, held: 20_000))
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18_000, cumulative: 1_000, settled: 1_000, credited: 0, held: 20_000), 18_000)
        // Holding less than it names: short, and the rest is owed again.
        XCTAssertTrue(ledger.reconcile(channel: channel, settled: 1_000, credited: 0, held: 9_000))
        let redeemable = WorkerPayment.redeemable(attributed: 18_000, cumulative: 1_000, settled: 1_000, credited: 0, held: 9_000)
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: redeemable, cumulative: 1_000))
    }

    @MainActor
    func testOwesAgainWhatAPaymentAheadOfTheSettlementCanNoLongerRedeemOnceAnotherWorkerDrawsTheHeldValue() {
        // worker-payment.test.ts runs the same sequence.
        let ledger = WorkerPaymentLedger()
        // The pool settled 100,000 and holds all of it unattributed; this worker was credited nothing.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 100_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 100_000))
        ledger.served(channel: channel, cost: 9_000)
        // A payment 10 ahead attributes 18,000 to this worker: the held value funds it, so both answers are paid.
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 100_000, credited: 0, held: 100_000))
        let funded = WorkerPayment.redeemable(attributed: 18_000, cumulative: 100_010, settled: 100_000, credited: 0, held: 100_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: funded, cumulative: 100_010))
        ledger.served(channel: channel, cost: 9_000)
        // The pool settles 1 more for another worker's tail, which draws all the held value: that payment
        // can now redeem only 9, though it is still ahead of the settlement.
        XCTAssertTrue(ledger.reconcile(channel: channel, settled: 100_001, credited: 0, held: 0))
        // Both earlier answers are owed again, each on its own: with the third, three are unpaid and no fourth runs.
        let drawn = WorkerPayment.redeemable(attributed: 18_000, cumulative: 100_010, settled: 100_001, credited: 0, held: 0)
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: drawn, cumulative: 100_010),
                       "Payment for this worker's earlier answers on this channel has not arrived (3 unpaid); retry once it is signed")
        // A payment that covers all three serves again.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 27_000, cumulative: 127_001))
    }

    @MainActor
    func testOwesAgainEachAnswerWhoseProvisionalCreditASettlementReversesFromTheSameVectorsAsTheNodeWorker() {
        // (answer costs, each paid by the next request's auth; what the settlement past them credited; answers
        // owed again): worker-payment.test.ts has the same table.
        let vectors: [([UInt64], UInt64, Int)] = [
            ([9_000, 9_000], 0, 2),
            ([9_000, 9_000], 8_999, 2),
            ([9_000, 9_000], 9_000, 1),
            ([9_000, 9_000], 9_001, 1),
            ([9_000, 9_000], 18_000, 0),
            ([5_000, 7_000, 9_000], 0, 3),
            ([5_000, 7_000, 9_000], 5_000, 2),
            ([5_000, 7_000, 9_000], 12_000, 1),
        ]
        for (costs, credited, reopened) in vectors {
            let ledger = WorkerPaymentLedger()
            var paid: UInt64 = 0
            for cost in costs {
                XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: paid, cumulative: 1_000 + paid))
                ledger.served(channel: channel, cost: cost)
                paid += cost
            }
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: paid, cumulative: 1_000 + paid))
            ledger.released(channel: channel)
            // Settled past every payment, crediting this worker `credited`.
            XCTAssertEqual(ledger.reconcile(channel: channel, settled: 2_000 + paid, credited: credited), credited < paid)
            var admitted = 0
            while admitted <= WorkerPayment.maxUnpaidAnswers, ledger.admit(channel: channel, parties: parties, attributed: credited, cumulative: 2_000 + paid) == nil {
                admitted += 1
            }
            XCTAssertEqual(admitted, max(0, WorkerPayment.maxUnpaidAnswers - reopened), "\(costs) credited \(credited)")
        }
    }

    @MainActor
    func testCountsWhatThePoolContractCreditedEvenWhenTheRequestCarriesAnOlderPaymentOrNoneFromTheSameVectorsAsTheNodeWorker() {
        // (answer costs, each served unpaid; what the pool credited from a newer auth; what the request's older
        // payment, which the channel settled past, attributes (0: none; it counts only as far as the pool
        // credited); requests admitted after): worker-payment.test.ts has the same table.
        let vectors: [([UInt64], UInt64, UInt64, Int)] = [
            ([9_000, 9_000], 0, 0, 0),
            ([9_000, 9_000], 0, 9_000, 0),
            ([9_000, 9_000], 8_999, 0, 0),
            ([9_000, 9_000], 9_000, 0, 1),
            ([9_000, 9_000], 17_999, 9_000, 1),
            ([9_000, 9_000], 18_000, 0, 2),
            ([9_000, 9_000], 18_000, 9_000, 2),
            ([5_000, 7_000], 11_999, 5_000, 1),
            ([5_000, 7_000], 12_000, 5_000, 2),
        ]
        for viaAdmit in [false, true] {
            for (costs, credited, stale, admittedAfter) in vectors {
                let ledger = WorkerPaymentLedger()
                for cost in costs {
                    XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
                    ledger.served(channel: channel, cost: cost)
                }
                let settled: UInt64 = 100_000
                let cumulative: UInt64 = stale == 0 ? 0 : 1_000
                // The worker reads the pool's credit before admitting (reconcile), and admission counts it too.
                if !viaAdmit { ledger.reconcile(channel: channel, settled: settled, credited: credited) }
                let counted = WorkerPayment.redeemable(attributed: stale, cumulative: cumulative, settled: settled, credited: credited, held: 0)
                var admitted = 0
                while admitted <= WorkerPayment.maxUnpaidAnswers,
                      ledger.admit(channel: channel, parties: parties, attributed: counted, cumulative: cumulative, credited: credited) == nil {
                    admitted += 1
                }
                XCTAssertEqual(admitted, admittedAfter, "\(costs) credited \(credited) stale \(stale)")
            }
        }
    }

    @MainActor
    func testNeverLetsWhatTheContractCreditedAForgottenChannelPayForNewAnswers() {
        let ledger = WorkerPaymentLedger()
        for _ in 0..<2 {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, credited: 18_000))
            ledger.served(channel: channel, cost: 9_000)
        }
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 0, credited: 18_000))
        ledger.reconcile(channel: channel, settled: 100_000, credited: 36_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, credited: 36_000))
    }

    @MainActor
    func testKeepsWhatTheContractCreditedAsAFloorAcrossALowerReadAndARestart() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let ledger = WorkerPaymentLedger(file: file)
        for _ in 0..<2 {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 9_000)
        }
        ledger.reconcile(channel: channel, settled: 100_000, credited: 18_000)
        // A stale read (another RPC behind) never undoes it.
        let restarted = WorkerPaymentLedger(file: file)
        restarted.reconcile(channel: channel, settled: 100_000, credited: 0)
        for _ in 0..<2 {
            XCTAssertNil(restarted.admit(channel: channel, parties: parties, attributed: 0))
            restarted.served(channel: channel, cost: 9_000)
        }
        XCTAssertNotNil(restarted.admit(channel: channel, parties: parties, attributed: 0))
        XCTAssertEqual(restarted.trusted(channel: channel), 18_000)
    }

    @MainActor
    func testReversesProvisionalCreditForTwoAnswersPaidByOneAuthIntoTwoUnpaidAnswersLeavingNoSlot() {
        let ledger = WorkerPaymentLedger()
        for _ in 0..<2 {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 1_000))
            ledger.served(channel: channel, cost: 9_000)
        }
        // One auth pays both; the request it came with delivers nothing.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000, cumulative: 19_000))
        ledger.released(channel: channel)
        // The pool settles past it without crediting this worker: both answers are owed again, not one.
        XCTAssertTrue(ledger.reconcile(channel: channel, settled: 19_000, credited: 0))
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 19_000),
                       "Payment for this worker's earlier answers on this channel has not arrived (2 unpaid); retry once it is signed")
    }

    @MainActor
    func testNeverReopensAnswersThePoolContractAlreadyCredited() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let ledger = WorkerPaymentLedger(file: file)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 1_000))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 10_000))
        ledger.served(channel: channel, cost: 9_000)
        // The first answer is credited on-chain: final.
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 10_000, credited: 9_000))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000, cumulative: 19_000))
        ledger.released(channel: channel)
        // A later settlement credits nothing more: only the second answer is owed again, so one slot is left.
        let restarted = WorkerPaymentLedger(file: file)
        XCTAssertTrue(restarted.reconcile(channel: channel, settled: 19_000, credited: 9_000))
        XCTAssertNil(restarted.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 19_000))
        XCTAssertNotNil(restarted.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 19_000))
    }

    @MainActor
    func testKeepsAClosingChannelsAccountRefusingItUntilItIsForgotten() {
        let ledger = WorkerPaymentLedger()
        let channelAt = { (i: Int) in "0x" + String(repeating: "0", count: 64 - String(i, radix: 16).count) + String(i, radix: 16) }
        XCTAssertNil(ledger.admit(channel: channelAt(0), parties: parties, attributed: 9_000))
        ledger.served(channel: channelAt(0), cost: 9_000)
        XCTAssertTrue(ledger.closing(channel: channelAt(0), parties: parties))
        XCTAssertEqual(ledger.admit(channel: channelAt(0), parties: parties, attributed: 9_000), "This channel's buyer requested its close; it takes no more requests")
        // Never evicted for room while its close is pending.
        for i in 1...10_000 {
            XCTAssertNil(ledger.admit(channel: channelAt(i), parties: parties, attributed: 0))
            ledger.released(channel: channelAt(i))
        }
        XCTAssertEqual(ledger.trusted(channel: channelAt(0)), 9_000)
        XCTAssertEqual(ledger.forget(channel: channelAt(0)), 9_000)
        // A channel it has no account on has nothing to keep.
        XCTAssertFalse(ledger.closing(channel: channelAt(10_001), parties: parties))
    }

    @MainActor
    func testKeepsAClosingChannelsAccountAndSignedBaselineAcrossARestart() {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("payments-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        var now = Date(timeIntervalSince1970: 5_000)
        let ledger = WorkerPaymentLedger(file: file, now: { now })
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000, cumulative: 10_000))
        ledger.released(channel: channel)
        ledger.closing(channel: channel, parties: parties)
        now = Date(timeIntervalSince1970: 9_000)
        // Seen again later: still the first time it was seen.
        ledger.closing(channel: channel, parties: parties)
        let restarted = WorkerPaymentLedger(file: file, now: { now })
        XCTAssertEqual(restarted.closingChannels.map(\.channel), [channel])
        XCTAssertEqual(restarted.closingChannels.first?.close,
                       WorkerPaymentLedger.Closing(buyer: buyer.lowercased(), pool: worker, channels: channels, since: 5_000))
        XCTAssertEqual(restarted.admit(channel: channel, parties: parties, attributed: 9_000), "This channel's buyer requested its close; it takes no more requests")
        XCTAssertEqual(restarted.trusted(channel: channel), 9_000)
        restarted.forget(channel: channel)
        XCTAssertTrue(WorkerPaymentLedger(file: file).closingChannels.isEmpty)
    }

    @MainActor
    func testOwesAnAnswerOnlyOnceThePoolSaysItsBuyerTookItCountingItAsRunningUntilThen() {
        let ledger = WorkerPaymentLedger()
        let deliveries = AnswerDeliveries(ledger: ledger)
        for id in ["w1", "w2"] {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            deliveries.sent(id, channel: channel, cost: 9_000)
        }
        // Both are still on their way to the buyer: no third runs meanwhile.
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: 0),
                       "Payment for this worker's earlier answers on this channel has not arrived (0 unpaid); retry once it is signed")
        deliveries.delivered("w1", running: false)
        deliveries.delivered("w2", running: false)
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: 0),
                       "Payment for this worker's earlier answers on this channel has not arrived (2 unpaid); retry once it is signed")
        // Word that arrives while the request is still finishing settles it once it is registered.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000))
        deliveries.delivered("w3", running: true)
        deliveries.sent("w3", channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000))
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 18_000))
    }

    @MainActor
    func testKeepsARequestIDTakenUntilItsAnswersDeliveryIsDecided() {
        let ledger = WorkerPaymentLedger()
        let deliveries = AnswerDeliveries(ledger: ledger)
        XCTAssertFalse(deliveries.awaiting("d1"))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        deliveries.sent("d1", channel: channel, cost: 9_000)
        // Still waiting on the pool's word: a request reusing the ID is refused (WorkerController), so that word settles this one.
        XCTAssertTrue(deliveries.awaiting("d1"))
        deliveries.delivered("d1", running: false)
        XCTAssertFalse(deliveries.awaiting("d1"))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        deliveries.sent("d2", channel: channel, cost: 9_000)
        deliveries.cancelled("d2")
        XCTAssertFalse(deliveries.awaiting("d2"))
    }

    @MainActor
    func testNeverOwesAnAnswerThePoolCancelsBeforeTheBuyerTookItsEnd() {
        var now = Date(timeIntervalSince1970: 1_000_000)
        let ledger = WorkerPaymentLedger(now: { now })
        let deliveries = AnswerDeliveries(ledger: ledger)
        // The Mac sends its whole answer, the buyer's write is still pending, and the buyer disconnects: the pool cancels it.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        deliveries.sent("m1", channel: channel, cost: 9_000)
        deliveries.cancelled("m1")
        // Or the pool connection ends before the pool could say.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        deliveries.sent("m2", channel: channel, cost: 9_000)
        deliveries.connectionEnded()
        // Counted as cut off (the buyer may hold most of it), never as unpaid answers the buyer would have to pay for.
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: 0)?.contains("cut off recently"), true)
        // A late word changes nothing.
        deliveries.delivered("m1", running: false)
        now = now.addingTimeInterval(WorkerPayment.interruptedWindow)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
    }

    func testComputesRedeemableCreditFromTheSameVectorsAsTheNodeWorker() {
        // (attributed, cumulative, settled, credited, held, redeemable): worker-payment.test.ts has the same table.
        let vectors: [(UInt64, UInt64, UInt64, UInt64, UInt64, UInt64)] = [
            (18000, 10001, 10000, 0, 20000, 18000),
            (18000, 10001, 10000, 0, 0, 1),
            (18000, 1000, 1000, 0, 9000, 9000),
            (18000, 900, 1000, 5000, 20000, 5000),
            (18000, 1100, 1000, 5000, 2000, 7100),
            (3000, 2000, 1000, 1000, 0, 2000),
            (18000, 100010, 100001, 0, 0, 9),
        ]
        for (attributed, cumulative, settled, credited, held, redeemable) in vectors {
            XCTAssertEqual(WorkerPayment.redeemable(attributed: attributed, cumulative: cumulative, settled: settled, credited: credited, held: held), redeemable)
        }
    }

    func testCountsAPaymentTheChannelSettledPastOnlyAsFarAsThePoolCreditedIt() {
        // Nothing can submit it any more, so neither the held value nor its amount pays more.
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18_000, cumulative: 900, settled: 1_000, credited: 5_000, held: 20_000), 5_000)
        // Ahead of the settlement: its advance and the held value both pay it.
        XCTAssertEqual(WorkerPayment.redeemable(attributed: 18_000, cumulative: 1_100, settled: 1_000, credited: 5_000, held: 2_000), 7_100)
    }

    @MainActor
    func testAnOlderSameAmountSettlementNeverRefusesABuyerWhoseNewerAuthAttributesMore() {
        let ledger = WorkerPaymentLedger()
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 100_000))
        ledger.served(channel: channel, cost: 10_000)
        // The buyer re-signs the same cumulative amount, now attributing 10,000 to this worker.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 10_000, cumulative: 100_000))
        ledger.served(channel: channel, cost: 10_000)
        // The pool had already snapshotted the older auth, and settles it: nothing credited.
        XCTAssertTrue(ledger.reconcile(channel: channel, settled: 100_000, credited: 0))
        // Both answers are owed again, so no third runs on that payment...
        XCTAssertNotNil(ledger.admit(channel: channel, parties: parties, attributed: 0, cumulative: 100_000))
        // ...but a newer payment, which a later settlement can still fund, pays for them.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 20_000, cumulative: 120_000))
        ledger.served(channel: channel, cost: 10_000)
        // That settlement catches the worker up: nothing short, nothing owed again.
        XCTAssertFalse(ledger.reconcile(channel: channel, settled: 120_000, credited: 20_000))
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 30_000, cumulative: 130_000))
    }

    @MainActor
    func testServesOnlyAFewCutOffAnswersPerChannelAndServesAgainOnceTheyAgeOut() {
        var now = Date(timeIntervalSince1970: 1_000_000)
        let ledger = WorkerPaymentLedger(now: { now })
        for _ in 0..<WorkerPayment.maxInterruptedAnswers {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.interrupted(channel: channel)
        }
        XCTAssertEqual(ledger.admit(channel: channel, parties: parties, attributed: 0), "2 of this worker's answers on this channel were cut off recently; retry in 1800s")
        now += WorkerPayment.interruptedWindow
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0), "neither was owed, so once they age out the buyer is served again")
    }

    @MainActor
    func testNeverQueuesAnAnswerThatCostsNothingEvenBehindAnUnpaidOne() {
        let ledger = WorkerPaymentLedger()
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        ledger.served(channel: channel, cost: 9_000)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
        ledger.served(channel: channel, cost: 0)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0), "one answer unpaid, so one more may run")
    }

    func testAClosedChannelsShortfallIsStillPayableBySellerWhileThePoolHoldsItsProceeds() throws {
        let channel = "0x" + String(repeating: "ab", count: 32)
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        XCTAssertNil(WorkerPayment.closedChannelNote(channel: channel, trusted: 900, credited: 900, held: 50, releaseAt: 0, now: now),
                     "nothing short")

        let open = try XCTUnwrap(WorkerPayment.closedChannelNote(channel: channel, trusted: 900, credited: 600, held: 50,
                                                                 releaseAt: 1_800_086_400, now: now))
        XCTAssertTrue(open.contains("300 of the 900"), open)
        XCTAssertTrue(open.contains("the pool's seller can still pay this Mac until someone releases them to the pool's remainder recipient, which anyone may do from 2027-01-16T08:00:00Z"), open)

        // Past the release time nothing moved yet: the seller can still pay it until a release does.
        let releasable = try XCTUnwrap(WorkerPayment.closedChannelNote(channel: channel, trusted: 900, credited: 600, held: 50,
                                                                       releaseAt: 1_800_000_000, now: now))
        XCTAssertTrue(releasable.contains("can still pay this Mac until someone releases them"), releasable)
        XCTAssertTrue(releasable.contains("which anyone may do now"), releasable)

        let notStarted = try XCTUnwrap(WorkerPayment.closedChannelNote(channel: channel, trusted: 900, credited: 600, held: 50,
                                                                       releaseAt: 0, now: now))
        XCTAssertTrue(notStarted.contains("a first release call allows after a 7-day wait"), notStarted)

        let final = try XCTUnwrap(WorkerPayment.closedChannelNote(channel: channel, trusted: 900, credited: 600, held: 0,
                                                                  releaseAt: 1_800_086_400, now: now))
        XCTAssertTrue(final.contains("holds nothing more on the channel"), final)
    }

    @MainActor
    func testForgetsAClosedChannel() {
        let ledger = WorkerPaymentLedger()
        for _ in 0..<WorkerPayment.maxUnpaidAnswers {
            XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
            ledger.served(channel: channel, cost: 9_000)
        }
        // What its buyer signed to this worker, for a check against what the pool finally credited.
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 9_000))
        XCTAssertEqual(ledger.forget(channel: channel), 9_000)
        XCTAssertEqual(ledger.forget(channel: channel), 0)
        XCTAssertNil(ledger.admit(channel: channel, parties: parties, attributed: 0))
    }

    @MainActor
    func testMakesRoomPastItsChannelLimitByForgettingAnIdleChannel() {
        let ledger = WorkerPaymentLedger()
        let channelAt = { (i: Int) in "0x" + String(repeating: "0", count: 64 - String(i, radix: 16).count) + String(i, radix: 16) }
        for i in 0..<10_000 {
            XCTAssertNil(ledger.admit(channel: channelAt(i), parties: parties, attributed: 0))
            ledger.served(channel: channelAt(i), cost: 9_000)
        }
        XCTAssertNil(ledger.admit(channel: channelAt(10_000), parties: parties, attributed: 0))
    }
}
