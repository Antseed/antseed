import Foundation

/// One epoch of one emissions contract (`source`): the pool keeps ANTS weights, pulls and claims per
/// pair (epoch N of one emissions contract has nothing to do with epoch N of another). Every pull and
/// ANTS claim names its source: claimEpochEmissions(source, epochs), claimAnts(source, epochs),
/// claimAntsFor(worker, source, epochs).
struct SourceEpoch: Hashable, Comparable, Sendable {
    /// Lowercase 0x address.
    let source: String
    let epoch: Int

    static func < (a: SourceEpoch, b: SourceEpoch) -> Bool { (a.source, a.epoch) < (b.source, b.epoch) }

    /// The payments page's shape for an epoch list: `[{"source": "0x…", "epoch": 3}]` (api.ts `ColonyEpoch`).
    static func json(_ epochs: [SourceEpoch]) -> [[String: Any]] {
        epochs.map { ["source": $0.source, "epoch": $0.epoch] }
    }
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
    /// Finished epochs with ANTS owed to the wallet, each with its emissions contract.
    var antsEpochs: [SourceEpoch]
    /// Finished epochs whose emissions the pool hasn't pulled yet, each with the emissions contract it
    /// pulls them from, and whose pull brings the wallet ANTS (it has weight in them, or the pull credits
    /// it outright): claiming first pulls them, so more ANTS may come than `ants` shows.
    var unpulled: [SourceEpoch]
    /// The registry's current emissions contract (lowercase).
    var emissions = ""
    /// Epochs whose ANTS are still the worker key's own after it linked a payout wallet (outside what
    /// setPayout moves), each with its emissions contract: counted in `ants`, and paid to the payout
    /// wallet with claimAntsFor.
    var workerAntsEpochs: [SourceEpoch] = []
    /// Whether the pool can send ANTS yet (`antsTransferable()`): until ANTS transfers open, what it
    /// owes stays recorded there and only USDC can be claimed.
    var antsTransferable = true
    /// ANTS the pool owes the wallet outright rather than by epoch (`antsOwed`: its operator fee, or the
    /// emissions of an epoch nobody earned in): counted in `ants`, and claimed with claimOwedAnts.
    var outrightAnts: Decimal = 0
    /// The block every read of this answer was made at (0 when read at "latest"): the payments page
    /// claims ANTS only from a read at or after its pull's block.
    var block: UInt64 = 0
    /// Why the ANTS could not be read, when the USDC could: `usdc` stands and can be claimed alone,
    /// while the ANTS fields are empty and must not be claimed from.
    var antsError: String?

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


    var isEmpty: Bool { usdc == 0 && ants == 0 && unpulled.isEmpty }

    var usdcLabel: String { Self.format(usdc, decimals: 6, prefix: "$", small: 0.0001) }
    var antsLabel: String { antsError == nil ? Self.format(ants, decimals: 18, prefix: "", small: 0.01) + " ANTS" : "ANTS unknown" }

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

/// A view's single uint256 answer: exactly one ABI word, or the read failed (an empty or short
/// answer must never read as zero).
func abiScalar(_ answer: Data, _ view: String) throws -> Decimal {
    guard answer.count == 32 else { throw Chain.Failure.rpc("Malformed \(view) answer") }
    return abiDecimal(answer)
}

extension Chain {
    /// What every rewards read of a pool shares: the block it is read at, its emissions contract, the
    /// finished epochs, and the finished epochs it earned weight in and has not pulled, from whichever
    /// emissions contract. Read once per refresh (never cached across refreshes, so new epochs and
    /// registry changes show).
    struct RewardsContext: Sendable {
        let emissions: String
        /// "latest", or the 0x-hex block number every read of the refresh is made at.
        var block = "latest"
        /// The ANTS ledger's (emissions contract, epoch) pairs (`ledgerEpochs`): every epoch ended on each
        /// emissions contract the pool settled under (`emissionsSourceAt`) or lists, the registry's current
        /// one included. An epoch a contract funded stays owed after its pull unlists it.
        let ended: [SourceEpoch]
        /// The pool's own list (`unpulledEpochAt`), current and earlier emissions contracts alike.
        var pulls: [SourceEpoch] = []
        /// The pool's `antsTransferable()`.
        var antsTransferable = true
        /// The account a pull credits the operator fee of its epoch to outright (`epochOperatorFeeBps`).
        var operatorFeeRecipient: String?
        /// The account a pull credits outright for an epoch nobody earned in.
        var remainderRecipient: String?
    }

    /// The pool's rewards context, every read at `block` ("latest", or a 0x-hex block number).
    func rewardsContext(pool: String, block: String = "latest") async throws -> RewardsContext {
        let registry = try await address(of: pool, "registry()", block: block)
        let emissions = try await address(of: registry, "emissions()", block: block).lowercased()
        let current = try await epochCount(of: emissions, block: block)
        let (pulls, clocks) = try await unpulledPulls(pool: pool, emissions: emissions, current: current, block: block)
        // Independent of each other: read together.
        async let transferRead = ethCall(to: pool, data: Self.selector("antsTransferable()"), block: block)
        async let feeRead = address(of: pool, "operatorFeeRecipient()", block: block)
        async let remainderRead = address(of: pool, "remainderRecipient()", block: block)
        let transferable = try abiScalar(try await transferRead, "antsTransferable") != 0
        let feeRecipient = try await feeRead
        let remainder = try await remainderRead
        return RewardsContext(
            emissions: emissions, block: block, ended: Self.ledgerEpochs(clocks), pulls: pulls, antsTransferable: transferable,
            operatorFeeRecipient: feeRecipient, remainderRecipient: remainder
        )
    }

    /// The (emissions contract, epoch) pairs the pool's ANTS ledger (epochWeight, pendingAnts,
    /// epochTotalWeight, claimAnts) can owe in: it is keyed by both, so every epoch ended on each
    /// emissions contract in `clocks` (each one's current epoch) is one entry, by source then epoch.
    static func ledgerEpochs(_ clocks: [String: Int]) -> [SourceEpoch] {
        clocks.flatMap { source, clock in (0..<clock).map { SourceEpoch(source: source, epoch: $0) } }.sorted()
    }

    /// An emissions contract's current epoch. It is the pool's to choose: a count no real schedule
    /// reaches is refused before anything is allocated for it.
    private func epochCount(of emissions: String, block: String) async throws -> Int {
        let answer = try await ethCall(to: emissions, data: Self.selector("currentEpoch()"), block: block)
        guard answer.count == 32 else { throw Failure.rpc("Malformed currentEpoch answer") }
        let current = abiUInt64(answer)
        guard current <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool's emissions contract reports \(current) epochs, more than any real schedule")
        }
        return Int(current)
    }

    /// The pool's weighted epochs not pulled yet (`unpulledEpochCount`, `unpulledEpochAt`) that have ended
    /// on their emissions contract, so they can be pulled now; and the current epoch of every emissions
    /// contract the pool settled under or lists, by lowercase address. Every clock is the pool's to
    /// choose, so their total is bounded too (`ledgerBudget`) before the next one is read.
    private func unpulledPulls(pool: String, emissions: String, current: Int, block: String) async throws -> ([SourceEpoch], [String: Int]) {
        async let sourcesRead = emissionsSources(pool: pool, block: block)
        let countAnswer = try await ethCall(to: pool, data: Self.selector("unpulledEpochCount()"), block: block)
        guard countAnswer.count == 32 else { throw Failure.rpc("Malformed unpulledEpochCount answer") }
        let count = abiUInt64(countAnswer)
        guard count <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool reports \(count) unpulled epochs, more than any real schedule")
        }
        let unpulledEpochAt = Self.selector("unpulledEpochAt(uint256)")
        let answers = try await batchEthCall((0..<count).map {
            Read(to: pool, data: unpulledEpochAt + Data(abiWord($0)))
        }, block: block)
        let listed = try answers.map { word -> SourceEpoch in
            guard word.count >= 64 else { throw Failure.rpc("Malformed unpulledEpochAt answer") }
            let epoch = abiUInt64(word[word.startIndex + 32..<word.startIndex + 64])
            guard epoch <= UInt64(Self.maxRewardEpochs) else { throw Failure.rpc("The pool lists epoch \(epoch), beyond any real schedule") }
            return SourceEpoch(source: Data(word.prefix(32).suffix(20)).prefixedHex.lowercased(), epoch: Int(epoch))
        }
        // Each earlier emissions contract keeps its own clock: an epoch is pullable once it ended there.
        var currents = [emissions: current]
        let sources = Set(try await sourcesRead + listed.map(\.source)).subtracting([emissions])
        try Self.ledgerBudget(sources: sources.count + 1, pairs: current)
        var pairs = current
        for source in sources {
            let clock = try await epochCount(of: source, block: block)
            pairs += clock
            try Self.ledgerBudget(sources: sources.count + 1, pairs: pairs)
            currents[source] = clock
        }
        return (Array(Set(listed.filter { $0.epoch < currents[$0.source]! })).sorted(), currents)
    }

    /// Most (emissions contract, epoch) pairs a pool's ANTS ledger may span across all its emissions
    /// contracts, each contract counting one more for its clock read: each pair is read once for each of
    /// the at most two accounts a refresh reads (the payout wallet and this Mac's own key). Weekly epochs
    /// would take a century to reach it on one contract.
    static let maxLedgerPairs = 5_000

    /// Throws once `sources` emissions contracts with `pairs` finished epochs among them are more than
    /// `maxLedgerPairs`: refused before any epoch list is built or another clock is read.
    static func ledgerBudget(sources: Int, pairs: Int) throws {
        guard sources + pairs > maxLedgerPairs else { return }
        throw Failure.rpc("The pool's ANTS ledger spans more than \(maxLedgerPairs) epochs across its \(sources) emissions contracts, more than this app reads")
    }

    /// Every emissions contract the pool settled under (`emissionsSourceCount`, `emissionsSourceAt`), lowercase.
    private func emissionsSources(pool: String, block: String) async throws -> [String] {
        let countAnswer = try await ethCall(to: pool, data: Self.selector("emissionsSourceCount()"), block: block)
        guard countAnswer.count == 32 else { throw Failure.rpc("Malformed emissionsSourceCount answer") }
        let count = abiUInt64(countAnswer)
        guard count <= UInt64(Self.maxRewardEpochs) else {
            throw Failure.rpc("The pool reports \(count) emissions contracts, more than any real registry")
        }
        let emissionsSourceAt = Self.selector("emissionsSourceAt(uint256)")
        let answers = try await batchEthCall((0..<count).map { Read(to: pool, data: emissionsSourceAt + Data(abiWord($0))) }, block: block)
        return try answers.map { word in
            guard word.count >= 32 else { throw Failure.rpc("Malformed emissionsSourceAt answer") }
            return Data(word.prefix(32).suffix(20)).prefixedHex.lowercased()
        }
    }

    /// What `pool` owes `account` in USDC alone, at `block`: what a claim can still take when its ANTS can't be read.
    func usdcBalance(pool: String, account: String, block: String = "latest") async throws -> Decimal {
        try abiScalar(try await ethCall(to: pool, data: Self.selector("usdcBalance(address)") + Self.addressWord(account), block: block), "usdcBalance")
    }

    /// What `pool` owes `account`, over every finished epoch (pool ANTS never expire), read at the
    /// context's block.
    func colonyRewards(pool: String, account: String, context: RewardsContext? = nil) async throws -> ColonyRewards {
        let resolved: RewardsContext
        if let context { resolved = context } else { resolved = try await rewardsContext(pool: pool) }
        let emissions = resolved.emissions
        let block = resolved.block
        // Every epoch ended on each emissions contract the pool settled under, funded or still to pull.
        let epochs = Array(Set(resolved.ended + resolved.pulls)).sorted()
        let account = try Self.addressWord(account)
        let epochWeight = Self.selector("epochWeight(address,uint256,address)")
        let pendingAnts = Self.selector("pendingAnts(address,address,uint256[])")
        let pendingEmissions = Self.selector("pendingEmissions(address,uint256[])")
        let epochTotalWeight = Self.selector("epochTotalWeight(address,uint256)")
        // The source and epoch words every per-pair pool view starts with (epochWeight, epochTotalWeight).
        @Sendable func pair(_ key: SourceEpoch) throws -> Data { try Self.addressWord(key.source) + Data(abiWord(UInt64(key.epoch))) }

        let balances = try await batchEthCall([
            Read(to: pool, data: Self.selector("usdcBalance(address)") + account),
            Read(to: pool, data: Self.selector("antsOwed(address)") + account),
        ], block: block)
        let (usdc, outright) = (try abiScalar(balances[0], "usdcBalance"), try abiScalar(balances[1], "antsOwed"))
        let weights = try await reads(epochs, "epochWeight", block: block) { key in
            Read(to: pool, data: epochWeight + (try pair(key)) + account)
        }
        let weighted = epochs.filter { weights[$0]! > 0 }
        // A one-epoch uint256[] after `heads` static words: its offset, length and element.
        @Sendable func oneEpoch(_ epoch: Int, heads: UInt64) -> Data { Data(abiWord(32 * (heads + 1)) + abiWord(1) + abiWord(UInt64(epoch))) }
        let owed = try await reads(weighted, "pendingAnts", block: block) { key in
            Read(to: pool, data: pendingAnts + account + (try Self.addressWord(key.source)) + oneEpoch(key.epoch, heads: 2))
        }
        // A pull also credits the wallet outright, whatever its weight: every rewarded epoch that took an
        // operator fee when it is the fee recipient, and a rewarded epoch nobody earned in when it is the
        // remainder recipient. The fee is each epoch's own, whatever the current one is.
        // Every finished epoch of each emissions contract the pool settled under is scanned; the pool lists
        // every epoch it earned in.
        let takesFee = try resolved.operatorFeeRecipient.map { try Self.addressWord($0) } == account
        let takesRemainder = try resolved.remainderRecipient.map { try Self.addressWord($0) } == account
        let weightedSet = Set(weighted)
        let earnedPulls = resolved.pulls.filter(weightedSet.contains)
        var outrightPulls = takesFee ? resolved.pulls : []
        if takesFee || takesRemainder { outrightPulls += resolved.ended }
        // Only a pull the emissions contract would pay the pool for is worth making: one read of its
        // reward per pull answers that for both the earned and the outright ones. A reward that can't be
        // read (a short answer) keeps its pull, so the pull says why rather than its ANTS go missing.
        let poolWord = try Self.addressWord(pool)
        let candidates = Array(Set(earnedPulls + outrightPulls)).sorted()
        let answers = try await batchEthCall(candidates.map {
            Read(to: $0.source, data: pendingEmissions + poolWord + oneEpoch($0.epoch, heads: 1))
        }, block: block)
        let rewardedPulls = Set(zip(candidates, answers).filter { $1.count < 32 || abiDecimal($1.prefix(32)) > 0 }.map(\.0))
        let earned = earnedPulls.filter(rewardedPulls.contains)
        let rewarded = Array(Set(outrightPulls.filter(rewardedPulls.contains))).sorted()
        var credited = Set<SourceEpoch>()
        if takesFee {
            let epochOperatorFeeBps = Self.selector("epochOperatorFeeBps(address,uint256)")
            let fees = try await reads(rewarded, "epochOperatorFeeBps", block: block) { key in
                Read(to: pool, data: epochOperatorFeeBps + (try pair(key)))
            }
            credited.formUnion(rewarded.filter { fees[$0]! > 0 })
        }
        if takesRemainder {
            let ended = Set(resolved.ended)
            let rest = rewarded.filter { ended.contains($0) && !credited.contains($0) }
            let totals = try await reads(rest, "epochTotalWeight", block: block) { key in
                Read(to: pool, data: epochTotalWeight + (try pair(key)))
            }
            credited.formUnion(rest.filter { totals[$0]! == 0 })
        }
        let antsEpochs = weighted.filter { owed[$0]! > 0 }
        return ColonyRewards(
            usdc: usdc,
            ants: antsEpochs.reduce(outright) { $0 + owed[$1]! },
            antsEpochs: antsEpochs,
            unpulled: credited.union(earned).sorted(),
            emissions: emissions,
            antsTransferable: resolved.antsTransferable,
            outrightAnts: outright,
            block: UInt64(block.dropFirst(2), radix: 16) ?? 0
        )
    }

    /// Epochs a rewards read covers at most: weekly epochs would take a century to reach it.
    static let maxRewardEpochs = 5_000

    private func address(of contract: String, _ getter: String, block: String = "latest") async throws -> String {
        let word = try await ethCall(to: contract, data: Self.selector(getter), block: block)
        guard word.count >= 32 else { throw Failure.rpc("Malformed \(getter) answer") }
        return Data(word.prefix(32).suffix(20)).prefixedHex
    }

    /// One uint256 `view` read per (emissions contract, epoch) at `block`, batched (batchEthCall); any
    /// failure or malformed answer fails the whole read (a missing value must never show as nothing owed).
    private func reads(_ keys: [SourceEpoch], _ view: String, block: String, _ read: @Sendable (SourceEpoch) throws -> Read) async throws -> [SourceEpoch: Decimal] {
        let answers = try await batchEthCall(try keys.map(read), block: block)
        return Dictionary(uniqueKeysWithValues: try zip(keys, answers).map { ($0, try abiScalar($1, view)) })
    }
}
