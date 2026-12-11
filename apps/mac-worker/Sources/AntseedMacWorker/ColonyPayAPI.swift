import Foundation

/// The API of the Antseed payments page this app serves (PayServer): the chain to connect the
/// owner's wallet on, this Mac's pool and payout state, signing a link for the connected wallet,
/// and the page's "done", which refreshes the window. Connection state is read live through the
/// injected accessors, so each request sees the pool the app is on at that moment.
@MainActor
final class ColonyPayAPI {
    private let config: WorkerConfig
    private let payouts: WorkerPayoutController
    private let workerAddress: String
    private let pool: () -> String?
    private let chainId: () -> UInt64?
    private let channels: () -> String?

    init(
        config: WorkerConfig,
        payouts: WorkerPayoutController,
        workerAddress: String,
        pool: @escaping () -> String?,
        chainId: @escaping () -> UInt64?,
        channels: @escaping () -> String?
    ) {
        self.config = config
        self.payouts = payouts
        self.workerAddress = workerAddress
        self.pool = pool
        self.chainId = chainId
        self.channels = channels
    }

    func handle(_ request: HTTPRequest) async -> PayServer.Response {
        switch (request.method, request.path) {
        case ("GET", "/api/config"):
            return .json(200, await payConfig())
        case ("GET", "/api/colony"):
            return .json(200, colonyState(await payouts.refreshNow(pool: pool())))
        case ("POST", "/api/colony"):
            // A read that must include a transaction the page just confirmed: at its block or later.
            let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
            guard let minBlock = (body?["minBlock"] as? NSNumber)?.uint64Value else { return .error(400, "Missing minBlock") }
            return .json(200, colonyState(await payouts.refreshNow(pool: pool(), minBlock: minBlock)))
        case ("POST", "/api/colony/link"):
            guard let body = try? JSONSerialization.jsonObject(with: request.body) as? [String: Any],
                  let wallet = body["payout"] as? String else { return .error(400, "Missing payout") }
            guard await payouts.link(to: wallet, pool: pool(), copy: false), let link = payouts.pendingLink,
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

    /// The answer for `snapshot`, this request's own refresh: its payout and the claim read for that
    /// payout at one block, with `claimFresh`. When the refresh couldn't read the claim, the published
    /// payout and its last read are shown instead (published together, so never one wallet's claim
    /// beside another), with `claimFresh` false: good to show but not to choose a claim's transactions
    /// from. A fresh `claim` with an `antsError` read its USDC but not its ANTS: only the USDC may be
    /// claimed from it.
    ///
    /// Every epoch list in `claim` (`antsEpochs`, `workerAntsEpochs`, `unpulledEpochs`) is an array of
    /// (emissions contract, epoch) pairs, `[{"source": "0x…", "epoch": 3}]`, since the pool keys ANTS by
    /// both: the payments page (apps/payments web/src/api.ts `ColonyEpoch`) groups them by source into
    /// claimAnts(source, epochs), claimAntsFor(worker, source, epochs) and claimEpochEmissions(source, epochs).
    private func colonyState(_ snapshot: PayoutSnapshot?) -> [String: Any] {
        let claimFresh = snapshot?.rewards != nil
        let payout = claimFresh ? snapshot?.payout : payouts.payout
        let claim: Any = (claimFresh ? snapshot?.rewards : payouts.rewards).map {
            [
                "usdc": ColonyRewards.integerString($0.usdc), "ants": ColonyRewards.integerString($0.ants),
                "antsEpochs": SourceEpoch.json($0.antsEpochs), "unpulledEpochs": SourceEpoch.json($0.unpulled), "emissions": $0.emissions,
                "workerAntsEpochs": SourceEpoch.json($0.workerAntsEpochs),
                "antsTransferable": $0.antsTransferable, "outrightAnts": ColonyRewards.integerString($0.outrightAnts),
                "block": $0.block, "antsError": $0.antsError ?? NSNull(),
            ] as [String: Any]
        } ?? NSNull()
        return ["pool": pool() ?? NSNull(), "worker": workerAddress, "payout": payout ?? NSNull(), "claim": claim, "claimFresh": claimFresh]
    }
}
