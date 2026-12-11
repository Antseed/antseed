import Foundation

/// The API of the Antseed payments page this app serves (PayServer): the chain to connect the
/// owner's wallet on, this Mac's pool and payout state, signing a link for the connected wallet,
/// and the page's "done", which refreshes the window. Connection state is read live through the
/// injected accessors, so each request sees the pool the app is on at that moment.
///
/// The page's link and claim transactions go to the pool address, so it is told what that address
/// holds (PoolCode, `poolCode`) and offers neither for anything but a recognized AntseedColonyPool; the
/// app signs no link for one either.
@MainActor
final class ColonyPayAPI {
    private let config: WorkerConfig
    private let payouts: WorkerPayoutController
    private let workerAddress: String
    private let pool: () -> String?
    private let chainId: () -> UInt64?
    private let channels: () -> String?
    private let poolCode: (String) async -> PoolCode?

    init(
        config: WorkerConfig,
        payouts: WorkerPayoutController,
        workerAddress: String,
        pool: @escaping () -> String?,
        chainId: @escaping () -> UInt64?,
        channels: @escaping () -> String?,
        poolCode: @escaping (String) async -> PoolCode?
    ) {
        self.config = config
        self.payouts = payouts
        self.workerAddress = workerAddress
        self.pool = pool
        self.chainId = chainId
        self.channels = channels
        self.poolCode = poolCode
    }

    func handle(_ request: HTTPRequest) async -> PayServer.Response {
        switch (request.method, request.path) {
        case ("GET", "/api/config"):
            return .json(200, await payConfig())
        case ("GET", "/api/colony"):
            return .json(200, await colonyState(account: nil))
        case ("POST", "/api/colony"):
            // A read that must include a transaction the page just confirmed (at its block or later),
            // and/or of what another wallet (the connected one) is owed itself.
            let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any] ?? [:]
            let minBlock = (body["minBlock"] as? NSNumber)?.uint64Value
            let account = body["account"] as? String
            guard body["minBlock"] == nil || minBlock != nil else { return .error(400, "Malformed minBlock") }
            let validAccount = account.map { WorkerPayoutController.payoutWalletProblem($0) == nil } ?? false
            guard body["account"] == nil || validAccount else { return .error(400, "Malformed account") }
            guard minBlock != nil || account != nil else { return .error(400, "Missing minBlock or account") }
            return .json(200, await colonyState(account: account, minBlock: minBlock))
        case ("POST", "/api/colony/link"):
            guard let body = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any],
                  let wallet = body["payout"] as? String else { return .error(400, "Missing payout") }
            // One read of the pool for the check and the link: the link signed is for the pool checked.
            let current = pool()
            guard let current else { return .error(400, "Join a pool first") }
            if let problem = PoolCode.payPageProblem(await poolCode(current)) { return .error(400, problem) }
            guard await payouts.link(to: wallet, pool: current, copy: false), let link = payouts.pendingLink,
                  let json = try? JSONEncoder().encode(link), let object = try? JSONSerialization.jsonObject(with: json) else {
                return .error(400, payouts.linkError ?? "Could not sign the link")
            }
            return .json(200, object)
        case ("POST", "/api/pay/completed"):
            payouts.refresh(pool: pool())
            return .json(200, ["ok": true])
        default:
            return .error(404, "Not found")
        }
    }

    /// The payments page's network settings (its PaymentConfig): only the chain and RPC matter for these steps.
    private func payConfig() async -> [String: Any] {
        var id = chainId()
        if id == nil { id = try? await Chain(rpcURLs: config.rpcURLs, timeout: 5).chainId() }
        let evmChainId = id ?? 8453
        let names: [UInt64: String] = [8453: "base-mainnet", 84532: "base-sepolia", 31337: "base-local"]
        let none = NSNull()
        return [
            "chainId": names[evmChainId] ?? "chain-\(evmChainId)", "evmChainId": evmChainId, "rpcUrl": config.rpcURLs.first?.absoluteString ?? "",
            "depositsContractAddress": "", "channelsContractAddress": channels() ?? "", "usdcContractAddress": "",
            "emissionsContractAddress": none, "legacyEmissionsContractAddress": none, "usageAccountingAddress": none,
            "usageRewardsAddress": none, "recognizedUsageEffectiveEpoch": none, "antsTokenAddress": none,
            "networkStatsUrl": none, "evmAddress": none,
        ]
    }

    /// This request's own refresh, with what the pool address holds (`poolCode`, PoolCode.pageName).
    private func colonyState(account: String?, minBlock: UInt64? = nil) async -> [String: Any] {
        let current = pool()
        var code: PoolCode?
        if let current { code = await poolCode(current) }
        let snapshot = await payouts.refreshNow(pool: current, minBlock: minBlock, account: account)
        var state = colonyState(snapshot, pool: current, account: account)
        state["poolCode"] = PoolCode.pageName(code)
        return state
    }

    /// The answer for `snapshot`, this request's own refresh: its payout and the claim read at one
    /// block for `account` (the wallet `claim` is for: the one asked about, else the payout, else this
    /// Mac's key), with `claimFresh`. When the refresh couldn't read the claim, the published payout and
    /// its last read are shown instead (published together, so never one wallet's claim beside another;
    /// for another wallet there is no last read, and `claim` is null), with `claimFresh` false: good to
    /// show but not to choose a claim's transactions from. A fresh `claim` with an `antsError` read its
    /// USDC but not its ANTS: only the USDC may be claimed from it. Only the payout's claim lists
    /// `workerAntsEpochs` (claimAntsFor pays the payout, whoever sends it).
    ///
    /// Every epoch list in `claim` (`antsEpochs`, `workerAntsEpochs`, `unpulledEpochs`) is an array of
    /// (emissions contract, epoch) pairs, `[{"source": "0x…", "epoch": 3}]`, since the pool keys ANTS by
    /// both: the payments page (apps/payments web/src/api.ts `ColonyEpoch`) groups them by source into
    /// claimAnts(source, epochs), claimAntsFor(worker, source, epochs) and claimEpochEmissions(source, epochs).
    private func colonyState(_ snapshot: PayoutSnapshot?, pool: String?, account requested: String?) -> [String: Any] {
        let claimFresh = snapshot?.rewards != nil
        let payout = claimFresh ? snapshot?.payout : payouts.payout
        // The wallet the published rewards are for.
        let published = payouts.payout ?? workerAddress
        let account = claimFresh ? snapshot!.account : requested ?? published
        let rewards = claimFresh ? snapshot?.rewards : (account.lowercased() == published.lowercased() ? payouts.rewards : nil)
        let claim: Any = rewards.map {
            [
                "usdc": ColonyRewards.integerString($0.usdc), "ants": ColonyRewards.integerString($0.ants),
                "antsEpochs": SourceEpoch.json($0.antsEpochs), "unpulledEpochs": SourceEpoch.json($0.unpulled), "emissions": $0.emissions,
                "workerAntsEpochs": SourceEpoch.json($0.workerAntsEpochs),
                "antsTransferable": $0.antsTransferable, "outrightAnts": ColonyRewards.integerString($0.outrightAnts),
                "block": $0.block, "antsError": $0.antsError ?? NSNull(),
            ] as [String: Any]
        } ?? NSNull()
        return [
            "pool": pool ?? NSNull(), "worker": workerAddress, "payout": payout ?? NSNull(), "account": account,
            "claim": claim, "claimFresh": claimFresh,
        ]
    }
}
