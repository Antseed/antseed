import Combine
import Foundation

/// The AntseedColonyPool contracts this app recognizes: the keccak-256 of a genuine pool's runtime code
/// (`eth_getCode`) on each chain (GeneratedContractAddresses, from the deployment records). The code
/// embeds the registry's address, so each chain has its own hash.
enum AntseedColonyPoolCode {
    /// The runtime code hash of a genuine pool on chain `chainId`, as 0x-prefixed lowercase hex; nil for a
    /// chain with none, where no pool contract is recognized.
    static func runtimeHash(chainId: UInt64) -> String? {
        GeneratedContractAddresses.colonyPoolCodeHashes[chainId]?.lowercased()
    }
}

/// What the pool address a Mac joined holds on-chain. The worker reads its credit from that address, so
/// only a recognized AntseedColonyPool is known to pay what it reports, and only its figures count
/// (`creditCounts`). Serving goes on either way: a pool with no contract (a seller paying workers from its
/// own address) is a documented setup, and a pool contract deployed after this app is not necessarily a
/// bad one.
enum PoolCode: Equatable {
    case checking
    /// A recognized AntseedColonyPool.
    case verified
    /// No contract at that address: the buyers' signed attribution is all that backs the Mac's earnings.
    case noContract
    /// A contract this app doesn't recognize as an AntseedColonyPool (its code hash).
    case unverified(String)
    /// The RPC didn't answer; checked again shortly.
    case unreadable

    /// What `code`, read on chain `chainId`, is.
    static func verdict(code: Data, chainId: UInt64) -> PoolCode {
        verdict(code: code, known: AntseedColonyPoolCode.runtimeHash(chainId: chainId))
    }

    static func verdict(code: Data, known: String?) -> PoolCode {
        if code.isEmpty { return .noContract }
        let hash = Data(keccak256(Array(code))).prefixedHex.lowercased()
        return hash == known?.lowercased() ? .verified : .unverified(hash)
    }

    /// One line for the window, when the pool isn't a recognized pool contract.
    var notice: String? {
        switch self {
        case .unverified: "Unverified pool: its contract isn't a known Antseed Colony pool, so what it reports you earned may not be paid"
        case .noContract: "This pool has no pool contract: the seller pays from its own address, backed only by the buyers' signed payments"
        case .checking, .verified, .unreadable: nil
        }
    }

    /// Whether credit figures read from the pool address may clear this Mac's unpaid answers: true for a
    /// recognized pool, false for any other contract (it can report credit it never pays), nil while that
    /// isn't known yet (still checking, or the read failed).
    var creditCounts: Bool? {
        switch self {
        case .verified: true
        case .unverified, .noContract: false
        case .checking, .unreadable: nil
        }
    }

    /// The payments page's name for `code` (api.ts `ColonyState.poolCode`): "unknown" while it is not
    /// known yet (nil, still checking, or the read failed).
    static func pageName(_ code: PoolCode?) -> String {
        switch code {
        case .verified?: "verified"
        case .noContract?: "noContract"
        case .unverified?: "unverified"
        case .checking?, .unreadable?, nil: "unknown"
        }
    }

    /// Why the payments page may not link a wallet to the pool or claim from it; nil for a recognized pool.
    /// Its link and claim transactions go to the pool address, so only a genuine pool contract is trusted with them.
    static func payPageProblem(_ code: PoolCode?) -> String? {
        switch code {
        case .verified?: nil
        case .noContract?: Chain.Failure.noContract.localizedDescription
        case .unverified?: "This pool's contract isn't a known Antseed Colony pool, so this Mac won't link a wallet to it or claim from it"
        case .checking?, .unreadable?, nil: "Antseed Colony couldn't check this pool's contract yet; try again in a minute"
        }
    }

    /// Whether the notice is a warning (amber) rather than information.
    var isWarning: Bool {
        if case .unverified = self { return true }
        return false
    }
}

extension Chain {
    /// The runtime code at `address` (empty when it holds none).
    func code(at address: String) async throws -> Data {
        guard let hex = try await call("eth_getCode", [address, "latest"]) as? String else { throw Failure.rpc("Malformed RPC answer") }
        return try Data(hexString: hex)
    }
}

/// Checks the code at each pool address the Mac joins, once per address (a contract's code doesn't
/// change), and again after a failed read.
@MainActor
final class PoolCodeCheck: ObservableObject {
    /// nil until the Mac joined a pool.
    @Published private(set) var state: PoolCode?
    private let read: (String) async throws -> PoolCode
    private let retryAfter: Duration
    /// The pool address `state` is about.
    private(set) var pool: String?
    private var task: Task<Void, Never>?
    private var subscription: AnyCancellable?

    /// `read` tells what a pool address holds (PoolCode.verdict); a throw is an unreadable answer.
    init(pool: some Publisher<String?, Never>, retryAfter: Duration = .seconds(60), read: @escaping (String) async throws -> PoolCode) {
        self.read = read
        self.retryAfter = retryAfter
        subscription = pool.removeDuplicates().sink { [weak self] pool in
            MainActor.assumeIsolated { self?.check(pool) }
        }
    }

    /// Without an RPC the Mac serves no buyer, and nothing is checked. The code is compared with the
    /// genuine pool's hash on the chain that RPC serves.
    convenience init(pool: some Publisher<String?, Never>, rpcURLs: [URL]) {
        let chain = Chain(rpcURLs: rpcURLs, timeout: 10)
        self.init(pool: pool.map { rpcURLs.isEmpty ? nil : $0 }) { address in
            async let code = chain.code(at: address)
            async let chainId = chain.chainId()
            return PoolCode.verdict(code: try await code, chainId: try await chainId)
        }
    }

    /// What `pool` holds, waiting up to `timeout` for a check still running; nil when `pool` isn't the
    /// address checked, or nothing is known by then, or the waiting task is cancelled (it stops at once).
    func verdict(for pool: String, within timeout: Duration = .seconds(5)) async -> PoolCode? {
        let deadline = ContinuousClock.now + timeout
        while self.pool?.lowercased() == pool.lowercased(), state == .checking, ContinuousClock.now < deadline {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return nil }
        }
        guard self.pool?.lowercased() == pool.lowercased(), let state, state != .checking else { return nil }
        return state
    }

    private func check(_ pool: String?) {
        guard pool?.lowercased() != self.pool?.lowercased() else { return }
        self.pool = pool
        task?.cancel()
        guard let pool else { state = nil; return }
        state = .checking
        task = Task { [weak self, read, retryAfter] in
            while !Task.isCancelled {
                let verdict: PoolCode
                do { verdict = try await read(pool) } catch { verdict = .unreadable }
                guard let self, !Task.isCancelled else { return }
                self.state = verdict
                guard verdict == .unreadable else { return }
                try? await Task.sleep(for: retryAfter)
            }
        }
    }
}
