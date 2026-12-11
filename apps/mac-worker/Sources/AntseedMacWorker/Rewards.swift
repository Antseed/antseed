import Foundation

/// A finished epoch whose emissions the pool can still pull from `source`, the emissions contract it earned
/// them under: claimEpochEmissions for the registry's current one, claimEpochEmissionsFrom for an earlier one.
struct EmissionsPull: Hashable, Comparable, Sendable {
    /// Lowercase 0x address.
    let source: String
    let epoch: Int

    static func < (a: EmissionsPull, b: EmissionsPull) -> Bool { (a.source, a.epoch) < (b.source, b.epoch) }
}

/// What the pool owes a wallet: its USDC, the ANTS of finished epochs, and the
/// epochs to claim them for. Read the way the ANTS dashboard's claim reads them
/// (apps/ants colony-pools.ts), so a claim from this Mac's rewards page sends
/// the same transactions.
struct ColonyRewards: Equatable, Sendable {
    /// USDC base units (6 decimals).
    var usdc: Decimal
    /// ANTS base units (18 decimals) the pool can pay now: those of epochs whose emissions it already
    /// holds, plus `outrightAnts`.
    var ants: Decimal
    /// Finished epochs with ANTS owed to the wallet.
    var antsEpochs: [Int]
    /// Finished epochs whose emissions the pool hasn't pulled yet, each with the emissions contract it
    /// pulls them from, and whose pull brings the wallet ANTS (it has weight in them, or the pull credits
    /// it outright): claiming first pulls them, so more ANTS may come than `ants` shows.
    var unpulled: [EmissionsPull]
    /// The registry's current emissions contract (lowercase): its pulls go through claimEpochEmissions.
    var emissions = ""
    /// Epochs whose ANTS are still the worker key's own after it linked a payout wallet (older than
    /// setPayout moves): counted in `ants`, and paid to the payout wallet with claimAntsFor.
    var workerAntsEpochs: [Int] = []
    /// Whether the pool can send ANTS yet (`antsTransferable()`): until ANTS transfers open, what it
    /// owes stays recorded there and only USDC can be claimed.
    var antsTransferable = true
    /// ANTS the pool owes the wallet outright rather than by epoch (`antsOwed`: its operator fee, or the
    /// emissions of an epoch nobody earned in): counted in `ants`, and claimed with claimOwedAnts.
    var outrightAnts: Decimal = 0

    /// The payout wallet's rewards plus what the linked worker key still holds itself.
    func adding(worker: ColonyRewards) -> ColonyRewards {
        // Its USDC always moves with the link (and later credit goes to the payout), so only ANTS stay behind.
        var merged = self
        // What the pool owes the key outright only the key itself can claim: it is not this wallet's.
        merged.ants += worker.ants - worker.outrightAnts
        merged.workerAntsEpochs = worker.antsEpochs
        merged.unpulled = Array(Set(unpulled + worker.unpulled)).sorted()
        return merged
    }

    /// The epochs of `unpulled`, each once.
    var unpulledEpochs: [Int] { Array(Set(unpulled.map(\.epoch))).sorted() }

    /// `unpulled` for the payments page: a bare epoch for the current emissions contract, a
    /// `{source, epoch}` pair for an earlier one (pulled with claimEpochEmissionsFrom).
    var unpulledJSON: [Any] {
        unpulled.map { $0.source == emissions ? $0.epoch as Any : ["source": $0.source, "epoch": $0.epoch] as Any }
    }

    var isEmpty: Bool { usdc == 0 && ants == 0 && unpulled.isEmpty }

    var usdcLabel: String { Self.format(usdc, decimals: 6, prefix: "$", small: 0.0001) }
    var antsLabel: String { Self.format(ants, decimals: 18, prefix: "", small: 0.01) + " ANTS" }

    /// The amount in whole units, two decimals (four below a cent for USDC); "<x" below the smallest shown.
    static func format(_ units: Decimal, decimals: Int, prefix: String, small: Double) -> String {
        let value = NSDecimalNumber(decimal: units / pow(Decimal(10), decimals)).doubleValue
        if value == 0 { return prefix + "0" }
        if value < small { return "<" + prefix + String(small) }
        return prefix + String(format: value < 0.01 ? "%.4f" : "%.2f", value)
    }

    /// An integer amount as a decimal string, for the rewards page (exact for any USDC or ANTS amount).
    static func integerString(_ units: Decimal) -> String { NSDecimalNumber(decimal: units).stringValue }
}

/// An unsigned big-endian ABI word as a Decimal: exact up to 38 digits, beyond any USDC or ANTS amount.
func abiDecimal(_ word: some Sequence<UInt8>) -> Decimal {
    word.reduce(Decimal(0)) { $0 * 256 + Decimal($1) }
}

extension Chain {
    /// What every rewards read of a pool shares: its emissions contract, the finished epochs, and the
    /// finished epochs it earned weight in and has not pulled, from whichever emissions contract. Read
    /// once per refresh (never cached across refreshes, so new epochs and registry changes show).
    struct RewardsContext: Sendable {
        let emissions: String
        /// The current emissions contract's finished epochs.
        let epochs: [Int]
        /// Every epoch ended on some emissions contract the pool settled under (`emissionsSourceAt`): an
        /// earlier one's clock may run past the current one's, and an epoch it funded stays owed after
        /// its pull unlists it.
        var ended: [Int] = []
        /// The pool's own list (`unpulledEpochAt`), current and earlier emissions contracts alike.
        var pulls: [EmissionsPull] = []
        /// The pool's `antsTransferable()`; true when the pool predates it.
        var antsTransferable = true
        /// The account every pull credits the pool's operator fee to outright; nil while the fee is zero.
        var operatorFeeRecipient: String?
        /// The account a pull credits outright for an epoch nobody earned in.
        var remainderRecipient: String?
    }

    func rewardsContext(pool: String) async throws -> RewardsContext {
        let registry = try await address(of: pool, "registry()")
        let emissions = try await address(of: registry, "emissions()").lowercased()
        let current = try await epochCount(of: emissions)
        let (pulls, clocks) = try await unpulledPulls(pool: pool, emissions: emissions, current: current)
        // Independent of each other: read together.
        async let transferRead = try? await ethCall(to: pool, data: Self.selector("antsTransferable()"))
        async let feeRead = ethCall(to: pool, data: Self.selector("operatorFeeBps()"))
        async let remainderRead = address(of: pool, "remainderRecipient()")
        // A pool without the view (or a read that fails) is taken as able to send: its claims say otherwise.
        let transferable = await transferRead.map { abiDecimal($0.prefix(32)) != 0 } ?? true
        let feeBps = abiDecimal(try await feeRead.prefix(32))
        var feeRecipient: String?
        if feeBps > 0 { feeRecipient = try await address(of: pool, "operatorFeeRecipient()") }
        let remainder = try await remainderRead
        return RewardsContext(
            emissions: emissions, epochs: Array(0..<current), ended: Array(0..<(clocks.values.max() ?? current)),
            pulls: pulls, antsTransferable: transferable,
            operatorFeeRecipient: feeRecipient, remainderRecipient: remainder
        )
    }

    /// An emissions contract's current epoch. It is the pool's to choose: a count no real schedule
    /// reaches is refused before anything is allocated for it.
    private func epochCount(of emissions: String) async throws -> Int {
        let current = WorkerPayment.saturating([UInt8](try await ethCall(to: emissions, data: Self.selector("currentEpoch()"))))
        guard current <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool's emissions contract reports \(current) epochs, more than any real schedule")
        }
        return Int(current)
    }

    /// The pool's weighted epochs not pulled yet (`unpulledEpochCount`, `unpulledEpochAt`) that have ended
    /// on their emissions contract, so they can be pulled now; and the current epoch of every emissions
    /// contract the pool settled under or lists, by lowercase address.
    private func unpulledPulls(pool: String, emissions: String, current: Int) async throws -> ([EmissionsPull], [String: Int]) {
        async let sourcesRead = emissionsSources(pool: pool)
        let count = WorkerPayment.saturating([UInt8](try await ethCall(to: pool, data: Self.selector("unpulledEpochCount()"))))
        guard count <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool reports \(count) unpulled epochs, more than any real schedule")
        }
        let unpulledEpochAt = Self.selector("unpulledEpochAt(uint256)")
        let answers = try await batchEthCall((0..<count).map {
            Read(to: pool, data: unpulledEpochAt + Data(abiWord($0)))
        })
        let listed = try answers.map { word -> EmissionsPull in
            guard word.count >= 64 else { throw Failure.rpc("Malformed unpulledEpochAt answer") }
            let epoch = WorkerPayment.saturating([UInt8](word[word.startIndex + 32..<word.startIndex + 64]))
            guard epoch <= UInt64(Self.maxRewardEpochs) else { throw Failure.rpc("The pool lists epoch \(epoch), beyond any real schedule") }
            return EmissionsPull(source: Data(word.prefix(32).suffix(20)).prefixedHex.lowercased(), epoch: Int(epoch))
        }
        // Each earlier emissions contract keeps its own clock: an epoch is pullable once it ended there.
        var currents = [emissions: current]
        for source in Set(try await sourcesRead + listed.map(\.source)) where currents[source] == nil {
            currents[source] = try await epochCount(of: source)
        }
        return (Array(Set(listed.filter { $0.epoch < currents[$0.source]! })).sorted(), currents)
    }

    /// Every emissions contract the pool settled under (`emissionsSourceCount`, `emissionsSourceAt`), lowercase.
    private func emissionsSources(pool: String) async throws -> [String] {
        let count = WorkerPayment.saturating([UInt8](try await ethCall(to: pool, data: Self.selector("emissionsSourceCount()"))))
        guard count <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool reports \(count) emissions contracts, more than any real registry")
        }
        let emissionsSourceAt = Self.selector("emissionsSourceAt(uint256)")
        let answers = try await batchEthCall((0..<count).map { Read(to: pool, data: emissionsSourceAt + Data(abiWord($0))) })
        return try answers.map { word in
            guard word.count >= 32 else { throw Failure.rpc("Malformed emissionsSourceAt answer") }
            return Data(word.prefix(32).suffix(20)).prefixedHex.lowercased()
        }
    }

    /// What `pool` owes `account`, over every finished epoch (pool ANTS never expire).
    func colonyRewards(pool: String, account: String, context: RewardsContext? = nil) async throws -> ColonyRewards {
        let resolved: RewardsContext
        if let context { resolved = context } else { resolved = try await rewardsContext(pool: pool) }
        let emissions = resolved.emissions
        // Every epoch ended on an emissions contract the pool settled under, funded or still to pull.
        let epochs = Array(Set(resolved.epochs + resolved.ended + resolved.pulls.map(\.epoch))).sorted()
        let account = try Self.addressWord(account)
        let epochWeight = Self.selector("epochWeight(uint256,address)")
        let pendingAnts = Self.selector("pendingAnts(address,uint256[])")
        let pendingEmissions = Self.selector("pendingEmissions(address,uint256[])")
        let epochTotalWeight = Self.selector("epochTotalWeight(uint256)")

        let balances = try await batchEthCall([
            Read(to: pool, data: Self.selector("usdcBalance(address)") + account),
            Read(to: pool, data: Self.selector("antsOwed(address)") + account),
        ])
        let (usdc, outright) = (abiDecimal(balances[0]), abiDecimal(balances[1]))
        let weights = try await reads(epochs) { epoch in
            Read(to: pool, data: epochWeight + Data(abiWord(UInt64(epoch))) + account)
        }
        let weighted = epochs.filter { abiDecimal(weights[$0] ?? Data()) > 0 }
        // A one-epoch uint256[]: its offset, length and element after the address.
        @Sendable func oneEpoch(_ epoch: Int) -> Data { Data(abiWord(0x40) + abiWord(1) + abiWord(UInt64(epoch))) }
        let owed = try await reads(weighted) { epoch in
            Read(to: pool, data: pendingAnts + account + oneEpoch(epoch))
        }
        // A pull also credits the wallet outright, whatever its weight: every rewarded epoch when it takes
        // the pool's operator fee, and a rewarded epoch nobody earned in when it is the remainder recipient.
        // Those of the current emissions contract are scanned; the pool lists every epoch it earned in.
        let takesFee = try resolved.operatorFeeRecipient.map { try Self.addressWord($0) } == account
        let takesRemainder = try resolved.remainderRecipient.map { try Self.addressWord($0) } == account
        let weightedSet = Set(weighted)
        let earnedPulls = resolved.pulls.filter { weightedSet.contains($0.epoch) }
        var outrightPulls = takesFee ? resolved.pulls : []
        if takesFee || takesRemainder {
            outrightPulls += resolved.epochs.map { EmissionsPull(source: emissions, epoch: $0) }
        }
        // Only a pull the emissions contract would pay the pool for is worth making: one read of its
        // reward per pull answers that for both the earned and the outright ones.
        let poolWord = try Self.addressWord(pool)
        let candidates = Array(Set(earnedPulls + outrightPulls)).sorted()
        let answers = try await batchEthCall(candidates.map {
            Read(to: $0.source, data: pendingEmissions + poolWord + oneEpoch($0.epoch))
        })
        let rewardedPulls = Set(zip(candidates, answers).filter { abiDecimal($1.prefix(32)) > 0 }.map(\.0))
        let earned = earnedPulls.filter(rewardedPulls.contains)
        var credited = outrightPulls.filter(rewardedPulls.contains)
        if !takesFee {
            let totals = try await reads(credited.map(\.epoch)) { epoch in
                Read(to: pool, data: epochTotalWeight + Data(abiWord(UInt64(epoch))))
            }
            credited = credited.filter { abiDecimal(totals[$0.epoch] ?? Data()) == 0 }
        }
        let antsEpochs = weighted.filter { abiDecimal(owed[$0] ?? Data()) > 0 }
        return ColonyRewards(
            usdc: usdc,
            ants: antsEpochs.reduce(outright) { $0 + abiDecimal(owed[$1] ?? Data()) },
            antsEpochs: antsEpochs,
            unpulled: Array(Set(earned + credited)).sorted(),
            emissions: emissions,
            antsTransferable: resolved.antsTransferable,
            outrightAnts: outright
        )
    }

    /// Epochs a rewards read covers at most: weekly epochs would take a century to reach it.
    static let maxRewardEpochs = 5_000

    private func address(of contract: String, _ getter: String) async throws -> String {
        let word = try await ethCall(to: contract, data: Self.selector(getter))
        guard word.count >= 32 else { throw Failure.rpc("Malformed \(getter) answer") }
        return Data(word.prefix(32).suffix(20)).prefixedHex
    }

    /// One read per epoch, batched (batchEthCall); any failure fails the whole read (a missing value must never show as nothing owed).
    private func reads(_ epochs: [Int], _ read: @Sendable (Int) -> Read) async throws -> [Int: Data] {
        let answers = try await batchEthCall(epochs.map(read))
        return Dictionary(uniqueKeysWithValues: zip(epochs, answers))
    }
}
