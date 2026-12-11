import Combine
import Foundation

/// The AntseedColonyPool contracts this app recognizes: the keccak-256 of each deployment's runtime code
/// (`eth_getCode`), as 0x-prefixed lowercase hex. The code embeds the registry's address, so each chain's
/// deployment has its own hash.
enum AntseedColonyPoolCode {
    static let knownRuntimeHashes: Set<String> = []
}

/// What the pool address a Mac joined holds on-chain. The worker reads its credit from that address, so
/// only a recognized AntseedColonyPool is known to pay what it reports. Serving goes on either way: a pool
/// with no contract (a seller paying workers from its own address) is a documented setup, and a pool
/// contract deployed after this app is not necessarily a bad one.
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

    static func verdict(code: Data, known: Set<String> = AntseedColonyPoolCode.knownRuntimeHashes) -> PoolCode {
        if code.isEmpty { return .noContract }
        let hash = Data(keccak256(Array(code))).prefixedHex
        return known.contains(hash) ? .verified : .unverified(hash)
    }

    /// One line for the window, when the pool isn't a recognized pool contract.
    var notice: String? {
        switch self {
        case .unverified: "Unverified pool: its contract isn't a known Antseed Colony pool, so what it reports you earned may not be paid"
        case .noContract: "This pool has no pool contract: the seller pays from its own address, backed only by the buyers' signed payments"
        case .checking, .verified, .unreadable: nil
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
    private let read: (String) async throws -> Data
    private let retryAfter: Duration
    private var pool: String?
    private var task: Task<Void, Never>?
    private var subscription: AnyCancellable?

    init(pool: some Publisher<String?, Never>, retryAfter: Duration = .seconds(60), read: @escaping (String) async throws -> Data) {
        self.read = read
        self.retryAfter = retryAfter
        subscription = pool.removeDuplicates().sink { [weak self] pool in
            MainActor.assumeIsolated { self?.check(pool) }
        }
    }

    /// Without an RPC the Mac serves no buyer, and nothing is checked.
    convenience init(pool: some Publisher<String?, Never>, rpcURLs: [URL]) {
        let chain = Chain(rpcURLs: rpcURLs, timeout: 10)
        self.init(pool: pool.map { rpcURLs.isEmpty ? nil : $0 }) { try await chain.code(at: $0) }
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
                do { verdict = PoolCode.verdict(code: try await read(pool)) } catch { verdict = .unreadable }
                guard let self, !Task.isCancelled else { return }
                self.state = verdict
                guard verdict == .unreadable else { return }
                try? await Task.sleep(for: retryAfter)
            }
        }
    }
}
