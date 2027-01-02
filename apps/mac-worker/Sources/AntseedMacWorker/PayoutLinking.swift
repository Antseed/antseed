import AppKit
import Foundation

/// One refresh's reads, all at one block: the payout wallet the pool records for this Mac, and what
/// `account` is owed (nil when even its USDC could not be read).
struct PayoutSnapshot: Sendable {
    let payout: String?
    /// The wallet `rewards` are for: the payout (this Mac's key until one is linked), or another wallet
    /// the rewards page asked about (an earlier payout wallet claiming what the pool credited it).
    let account: String
    let rewards: ColonyRewards?
}

/// The owner's payout wallet: what the pool contract records for this Mac, the
/// signed link that wallet submits (from the rewards page this app opens, or
/// the ANTS dashboard's Rewards → Link a Mac), and what the pool owes it.
@MainActor
final class WorkerPayoutController: ObservableObject {
    /// The owner's wallet this Mac's earnings are paid to, as the pool contract records it.
    @Published private(set) var payout: String?
    /// A signed link the owner has not submitted yet. Kept until the contract
    /// records it or it expires, so its code can be copied again after a restart.
    @Published private(set) var pendingLink: PayoutAuthorization?
    @Published private(set) var linkError: String?
    /// What the pool owes the payout wallet (this Mac's key until one is linked), with the ANTS the
    /// linked key still holds itself (epochs older than linking moves); nil until read.
    @Published private(set) var rewards: ColonyRewards?
    /// Why the last rewards read failed, if it did.
    @Published private(set) var rewardsError: String?
    /// The pool address holds no contract (a free pool, or a seller paying from its own address): there is
    /// no payout record to link and nothing to claim, so nothing is read.
    @Published private(set) var noContract = false

    private static let pendingLinkFile = "payout-link.json"
    private let config: WorkerConfig
    private let keys: WorkerKeys
    private let log: (String) -> Void
    private let session: URLSession
    /// `--link-payout` signs once per launch, not on every reconnect.
    private var linkRequested = false
    /// The pool contract the published state is for: reads that finish after a switch are dropped.
    private var pool: String?
    /// Refreshes started, and the newest one whose reads were published: an older one finishing later is dropped.
    private var refreshesStarted = 0
    private var refreshPublished = 0

    init(config: WorkerConfig, keys: WorkerKeys, log: @escaping (String) -> Void, session: URLSession = .shared) {
        self.config = config
        self.keys = keys
        self.log = log
        self.session = session
        self.pendingLink = (try? Data(contentsOf: config.dataDirectory.appendingPathComponent(Self.pendingLinkFile)))
            .flatMap { try? JSONDecoder().decode(PayoutAuthorization.self, from: $0) }
    }

    private var address: String { keys.ethereum.address }

    /// Joined `pool`: read its payout record, and sign `--link-payout`'s link once per launch.
    /// Another pool's payout, rewards and unsubmitted link are not this one's: they go.
    func joined(pool: String?) {
        if pool?.lowercased() != self.pool?.lowercased() {
            self.pool = pool
            payout = nil
            rewards = nil
            rewardsError = nil
            linkError = nil
            noContract = false
        }
        if let link = pendingLink, link.pool.lowercased() != pool?.lowercased() { dropPendingLink() }
        refresh(pool: pool)
        if let wallet = config.linkPayoutTo, !linkRequested {
            linkRequested = true
            Task { await link(to: wallet, pool: pool) }
        }
    }

    /// Read the payout wallet from the pool contract, and drop a pending link
    /// once the contract records it or its deadline passes.
    func refresh(pool: String?) {
        Task { await refreshNow(pool: pool) }
    }

    /// `refresh`, finished before it returns: the rewards page answers with the snapshot it returns,
    /// not the published state. Nil when the payout wallet could not be read; a snapshot without
    /// `rewards` read the payout but not even the USDC, and the page must not choose a claim's
    /// transactions from it. Every read is made at one block, at least `minBlock` (the block of a pull
    /// the page just confirmed): an RPC that hasn't reached it yet is asked again for a few seconds,
    /// then the refresh fails. The payout and its rewards are published together, and only by a
    /// refresh newer than the last one published: one still reading the wallet from before a relink
    /// never shows that wallet's rewards beside the new one.
    ///
    /// With `account` other than the payout (an earlier payout wallet, say), the snapshot holds what the
    /// pool owes that wallet itself (claimUsdc, claimAnts and claimOwedAnts pay their sender), without
    /// this Mac's own ANTS, which go to the payout; it is the page's alone and is not published.
    @discardableResult
    func refreshNow(pool: String?, minBlock: UInt64? = nil, account: String? = nil) async -> PayoutSnapshot? {
        guard !config.rpcURLs.isEmpty, let pool, isCurrent(pool) else { return nil }
        refreshesStarted += 1
        let generation = refreshesStarted
        let read: String?
        let block: UInt64
        do {
            block = try await readBlock(atLeast: minBlock)
            read = try await chain.payoutOf(worker: address, pool: pool, block: Self.blockTag(block))
        } catch Chain.Failure.noContract {
            if isCurrent(pool) {
                noContract = true
                rewardsError = nil
            }
            return nil
        } catch {
            if isCurrent(pool), generation > refreshPublished { rewardsError = "Could not read rewards: \(error.localizedDescription)" }
            return nil
        }
        // The wallet the rewards are for when none is asked about: the payout, else this Mac's key.
        let payee = read ?? address
        if let account, account.lowercased() != payee.lowercased(), account.lowercased() != address.lowercased() {
            let result = await readRewards(pool: pool, account: account, workerToo: false, block: block)
            guard isCurrent(pool) else { return nil }
            return PayoutSnapshot(payout: read, account: account, rewards: try? result.get())
        }
        let result = await readRewards(pool: pool, account: payee, workerToo: payee.lowercased() != address.lowercased(), block: block)
        guard isCurrent(pool) else { return nil }
        let snapshot = PayoutSnapshot(payout: read, account: payee, rewards: try? result.get())
        guard generation > refreshPublished else { return snapshot }
        refreshPublished = generation
        noContract = false
        // Rewards read for another wallet are not this one's, even to show.
        if read?.lowercased() != payout?.lowercased() { rewards = nil }
        payout = read
        if let link = pendingLink,
           link.pool.lowercased() != pool.lowercased() || link.payout.lowercased() == read?.lowercased()
            || link.deadline <= UInt64(Date().timeIntervalSince1970) {
            dropPendingLink()
        }
        switch result {
        case .success(let value):
            rewards = value
            rewardsError = value.antsError.map { "Could not read ANTS (the USDC can still be claimed): \($0)" }
        case .failure(let error):
            rewardsError = "Could not read rewards: \(error.localizedDescription)"
        }
        return snapshot
    }

    private var chain: Chain { Chain(rpcURLs: config.rpcURLs, timeout: 10, session: session) }

    /// Reads of the block number while it is behind a refresh's `minBlock`, and the wait between them.
    nonisolated static let blockReadAttempts = 5
    nonisolated(unsafe) static var blockReadRetry: Duration = .seconds(1)

    /// The latest block, once it reaches `minBlock`.
    private func readBlock(atLeast minBlock: UInt64?) async throws -> UInt64 {
        var block: UInt64 = 0
        for attempt in 0..<Self.blockReadAttempts {
            if attempt > 0 { try await Task.sleep(for: Self.blockReadRetry) }
            block = try await chain.blockNumber()
            if block >= minBlock ?? 0 { return block }
        }
        throw Chain.Failure.rpc("The RPC is at block \(block), behind the claim's block \(minBlock ?? 0)")
    }

    private nonisolated static func blockTag(_ block: UInt64) -> String { "0x" + String(block, radix: 16) }

    /// Read what the pool owes `account` at `block`, with (`workerToo`, for the payout) the ANTS this
    /// Mac's key still holds; a failure when even its USDC could not be read. ANTS that can't be read
    /// leave the USDC claimable, with the ANTS failure in `antsError`.
    private func readRewards(pool: String, account: String, workerToo: Bool, block: UInt64) async -> Result<ColonyRewards, Error> {
        let chain = self.chain
        let tag = Self.blockTag(block)
        do {
            var read: ColonyRewards
            do {
                let context = try await chain.rewardsContext(pool: pool, block: tag)
                if workerToo {
                    // Linking moves only recent epochs' ANTS: older ones stay with this key, still this owner's to claim.
                    async let walletRewards = chain.colonyRewards(pool: pool, account: account, context: context)
                    async let workerRewards = chain.colonyRewards(pool: pool, account: address, context: context)
                    let (wallet, worker) = try await (walletRewards, workerRewards)
                    read = wallet.adding(worker: worker)
                } else {
                    read = try await chain.colonyRewards(pool: pool, account: account, context: context)
                }
            } catch {
                let usdc = try await chain.usdcBalance(pool: pool, account: account, block: tag)
                read = ColonyRewards(usdc: usdc, ants: 0, antsEpochs: [], unpulled: [], antsError: error.localizedDescription)
            }
            read.block = block
            return .success(read)
        } catch {
            return .failure(error)
        }
    }

    /// Whether `pool` is still the one joined (any pool counts before the first join).
    private func isCurrent(_ pool: String) -> Bool { self.pool == nil || self.pool?.lowercased() == pool.lowercased() }

    /// Forget the pending link (best effort on disk: a stale file left behind is dropped again by the
    /// next refresh, as the contract records it or its deadline passes).
    private func dropPendingLink() {
        pendingLink = nil
        try? FileManager.default.removeItem(at: config.dataDirectory.appendingPathComponent(Self.pendingLinkFile))
    }

    /// Keep `link` until it is submitted: saved first, then shown, so a link that couldn't be saved
    /// (and would be lost on restart) is never reported as signed, and signing again retries the save.
    private func savePendingLink(_ link: PayoutAuthorization) throws {
        try FileManager.default.createDirectory(at: config.dataDirectory, withIntermediateDirectories: true)
        try JSONEncoder().encode(link).write(to: config.dataDirectory.appendingPathComponent(Self.pendingLinkFile), options: .atomic)
        pendingLink = link
    }

    /// Copy the pending link's code again.
    func copyLinkCode() {
        guard let link = pendingLink else { return }
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(link.code, forType: .string)
    }

    /// Why `wallet` can't receive payouts, or nil when it can. The pool contract refuses the
    /// zero address, so a link to it is never signed.
    nonisolated static func payoutWalletProblem(_ wallet: String) -> String? {
        guard wallet.count == 42, wallet.hasPrefix("0x"), let bytes = try? Data(hexString: wallet) else {
            return "Enter a wallet address (0x…)"
        }
        return bytes.allSatisfy { $0 == 0 } ? "The zero address can't receive payouts; enter your wallet address" : nil
    }

    /// Sign the instruction for the pool contract to pay this Mac's earnings to
    /// `wallet`, and copy it. Returns whether a new link was signed; on failure
    /// `linkError` says why.
    @discardableResult
    func link(to wallet: String, pool: String?, copy: Bool = true) async -> Bool {
        let wallet = wallet.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = Self.payoutWalletProblem(wallet) {
            linkError = problem
            return false
        }
        guard !config.rpcURLs.isEmpty, let pool else {
            linkError = "Join a pool first"
            return false
        }
        linkError = nil
        do {
            let chain = self.chain
            let chainId = try await chain.chainId()
            // The link is a signature over this pool: only for one the chain's factory created.
            if let problem = PoolCode.payPageProblem(try await chain.poolCode(at: pool, chainId: chainId)) {
                linkError = problem
                return false
            }
            let nonce = try await chain.payoutNonce(worker: address, pool: pool)
            let deadline = UInt64(Date().timeIntervalSince1970) + 7 * 24 * 3600
            let digest = PayoutAuthorization.digest(chainId: chainId, pool: pool, worker: address, payout: wallet, nonce: nonce, deadline: deadline)
            let signature = try keys.ethereum.sign(digest: personalMessageDigest(digest))
            let link = PayoutAuthorization(chainId: chainId, pool: pool, worker: address, payout: wallet, deadline: deadline, signature: signature.prefixedHex)
            do { try savePendingLink(link) } catch {
                linkError = "Could not save the link, so it would be lost if the app restarts: \(error.localizedDescription)"
                return false
            }
            if copy {
                copyLinkCode()
                log("payout authorization for \(wallet) copied; paste it in the ANTS dashboard (Rewards → Link a Mac)")
            } else {
                log("payout authorization for \(wallet) signed for the rewards page")
            }
            if config.linkPayoutTo != nil { log("link code \(link.code)") }
            return true
        } catch {
            linkError = error.localizedDescription
            return false
        }
    }
}
