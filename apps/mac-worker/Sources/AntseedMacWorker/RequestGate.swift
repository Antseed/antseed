import Foundation

/// What the worker lets a decrypted request do (docs/protocol/colony-pool.md, "Workers").
enum Admission: Equatable {
    /// A buyer's request on a channel verified on-chain.
    case full
    /// A buyer's signed request on the zero channel, for a model the pool prices at zero: served in full, owed nothing.
    case free
    /// The pool's own check: small input, at most this many output tokens.
    case check(maxTokens: Int)
    case refused(String)
    /// Cancelled (by the pool, a disconnect or quitting) while it waited.
    case cancelled
}

/// How a buyer's channel binding is checked. A signature alone proves a key,
/// not a payment, so there is no way to serve a buyer's request unverified.
enum ChannelCheck {
    /// The channel can't be checked (no RPC, no trusted Channels contract for
    /// its chain, or no pool yet): full requests are refused.
    case unavailable(String)
    /// true = verified, false = refused, nil = not on-chain yet (or cancelled).
    case verify(() async -> Bool?)
}

/// Admission for the pool's requests: how many run at once, and what each may do.
@MainActor
final class RequestGate {
    /// Requests served at once (announced to the pool as `maxConcurrency`).
    nonisolated static let maxConcurrency = 1
    /// Pool checks: decrypted body and prompt bounds, output tokens, and rate.
    static let checkBodyBytes = 8 * 1024
    static let checkPromptTokens = 2048
    static let checkMaxTokens = 16
    nonisolated static let checksPerHour = 240
    /// A buyer request's signed expiry may be at most this far ahead (the buyer's 600 s, plus clock skew).
    static let maxRequestLifetime: TimeInterval = 660

    let maxConcurrency: Int
    let checksPerHour: Int
    private(set) var active: Set<String> = []
    /// The owner's own requests running now (LocalAPI): the Mac is theirs first, so the pool's
    /// requests go to other Macs meanwhile instead of waiting behind them in the engine.
    var localActive = 0
    private var checkTimes: [Date] = []
    /// Served buyer requests: binding hash → signed expiry, kept until then so a replay is refused.
    private var served: [Data: Date] = [:]

    init(maxConcurrency: Int = RequestGate.maxConcurrency, checksPerHour: Int = RequestGate.checksPerHour) {
        self.maxConcurrency = maxConcurrency
        self.checksPerHour = checksPerHour
    }

    /// Take a slot for `id` before any asynchronous work; nil when taken, else why not.
    /// Requests waiting on a channel check hold their slot.
    func reserve(_ id: String) -> String? {
        if active.contains(id) { return "Duplicate request id" }
        guard localActive == 0 else { return "Worker busy: its owner is using the model" }
        guard active.count < maxConcurrency else { return "Worker busy: \(maxConcurrency) request(s) at a time" }
        active.insert(id)
        return nil
    }

    func release(_ id: String) {
        active.remove(id)
    }

    /// Whether the pool's price for a model makes its requests free: declared, and zero for input,
    /// output and cached input. A model the pool declared no price for is not free.
    nonisolated static func isFree(_ price: WorkerPayment.Price?) -> Bool {
        price.map { !$0.isChargeable } ?? false
    }

    /// Admit a buyer's signed request once, before its expiry, so the pool can't
    /// replay it under another request ID. nil when admitted, else why not.
    func claimOnce(binding: Data, expires: Date, now: Date = Date()) -> String? {
        guard expires >= now else { return "Request has expired" }
        guard expires.timeIntervalSince(now) <= Self.maxRequestLifetime else { return "Request expiry is too far ahead" }
        guard served[binding] == nil else { return "Request was already served" }
        served = served.filter { $0.value >= now }
        served[binding] = expires
        return nil
    }

    /// Decide what a decrypted request may do. `poolCheck` is the request
    /// frame's `check` flag: only the pool's own requests (health probes, join
    /// checks) carry it, with no buyer binding, and only they spend the check
    /// allowance. Any other request needs `buyer`/`channel`, its signed binding
    /// to a nonzero channel, so buyer traffic never reaches the check path, or,
    /// when `free` (the pool declared a zero price for the model), to the zero channel.
    func admit(buyer: String?, channel: String?, poolCheck: Bool, bodyBytes: Int, requestedMaxTokens: Int, check: ChannelCheck, free: Bool = false, now: Date = Date()) async -> Admission {
        if poolCheck {
            guard buyer == nil else { return .refused("A pool check carries no buyer binding") }
            guard bodyBytes <= Self.checkBodyBytes else { return .refused("Check request too large") }
            checkTimes = checkTimes.filter { now.timeIntervalSince($0) < 3600 }
            guard checkTimes.count < checksPerHour else { return .refused("Check rate limit exceeded") }
            checkTimes.append(now)
            return .check(maxTokens: max(1, min(requestedMaxTokens, Self.checkMaxTokens)))
        }
        guard buyer != nil, let channel else {
            return .refused("Buyer requests must be signed by the buyer and bound to a payment channel")
        }
        if channel.allSatisfy({ $0 == "0" || $0 == "x" }) {
            return free ? .free : .refused("The pool prices this model above zero: buyer requests must be bound to a payment channel")
        }
        switch check {
        case .unavailable(let reason):
            return .refused(reason)
        case .verify(let verdict):
            let result = await verdict()
            if Task.isCancelled { return .cancelled }
            switch result {
            case true?: return .full
            case false?: return .refused("Request channel does not belong to a buyer of this pool")
            case nil: return .refused("Request channel is not on-chain yet; retry shortly")
            }
        }
    }
}
