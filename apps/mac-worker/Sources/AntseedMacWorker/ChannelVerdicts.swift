import Foundation

/// Which channels the worker serves full requests on (docs/protocol/colony-pool.md,
/// "Workers"). A binding's channel is verified (the chain shows it is that
/// buyer's channel with this pool), refused (the chain shows otherwise) or
/// unknown (not on-chain within `wait`). Only a verified channel gets full
/// requests, so a pool cannot buy real work by signing bindings to channels
/// that do not exist or are closed. Every full request reads the channel
/// again, so one closed since its last request gets no more work. To keep
/// that to one RPC read a request: requests that arrive while a lookup runs
/// share it, a refusal is cached (a closed channel never reopens), and a
/// channel proven to be another buyer's refuses that buyer without a read.
/// An unknown channel is looked up again by the next request (a fresh
/// reserve can lag the RPC).
@MainActor
final class ChannelVerdicts {
    /// Whether `channel` belongs to `buyer` and the pool; nil = not on-chain (yet).
    typealias Lookup = @MainActor (_ channel: String, _ buyer: String) async throws -> Bool?

    private let lookup: Lookup
    private let wait: TimeInterval
    private let pollInterval: TimeInterval
    /// Channel → the buyer the chain says owns it (ownership never changes).
    private var owners: [String: String] = [:]
    /// "channel|buyer" pairs already reported verified, so `onVerdict` fires once for each.
    private var reported: Set<String> = []
    /// Refused: "channel|buyer" pairs the chain says don't match.
    private var refused: Set<String> = []
    private var pending: [String: Task<Bool?, Never>] = [:]
    /// Called on a channel's first verification and on each refusal (channel, buyer, verified).
    var onVerdict: ((String, String, Bool) -> Void)?

    private static let maxCached = 10_000

    init(wait: TimeInterval = 5, pollInterval: TimeInterval = 1, lookup: @escaping Lookup) {
        self.wait = wait
        self.pollInterval = pollInterval
        self.lookup = lookup
    }

    /// true = verified, false = refused, nil = not on-chain within the wait,
    /// or the waiting request was cancelled (it returns at once; the shared
    /// lookup carries on for the others).
    func verdict(channel: String, buyer: String) async -> Bool? {
        let channel = channel.lowercased(), buyer = buyer.lowercased()
        // A channel proven to be another buyer's never serves this one.
        if let owner = owners[channel], owner != buyer { return false }
        let key = "\(channel)|\(buyer)"
        if refused.contains(key) { return false }
        if Task.isCancelled { return nil }
        let task = pending[key] ?? {
            let task = Task { () -> Bool? in
                let result = await self.look(channel: channel, buyer: buyer)
                self.pending[key] = nil
                return result
            }
            pending[key] = task
            return task
        }()
        return await Self.value(of: task)
    }

    /// The task's value, or nil as soon as the caller is cancelled.
    private static func value(of task: Task<Bool?, Never>) async -> Bool? {
        let once = ResumeOnce()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                once.set(continuation)
                Task { once.resume(await task.value) }
            }
        } onCancel: {
            once.resume(nil)
        }
    }

    private func look(channel: String, buyer: String) async -> Bool? {
        let deadline = Date().addingTimeInterval(wait)
        while true {
            switch try? await lookup(channel, buyer) {
            case true?:
                if owners.count >= Self.maxCached { owners.removeAll(); reported.removeAll() }
                owners[channel] = buyer
                if reported.insert("\(channel)|\(buyer)").inserted { onVerdict?(channel, buyer, true) }
                return true
            case false?:
                if refused.count >= Self.maxCached { refused.removeAll() }
                refused.insert("\(channel)|\(buyer)")
                onVerdict?(channel, buyer, false)
                return false
            default:
                if Date().addingTimeInterval(pollInterval) >= deadline { return nil }
                try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
            }
        }
    }
}

/// Resumes a continuation exactly once, from whichever side gets there first.
private final class ResumeOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Bool?, Never>?
    private var result: Bool??

    func set(_ continuation: CheckedContinuation<Bool?, Never>) {
        lock.lock()
        if let result {
            lock.unlock()
            continuation.resume(returning: result)
            return
        }
        self.continuation = continuation
        lock.unlock()
    }

    func resume(_ value: Bool?) {
        lock.lock()
        guard result == nil else { lock.unlock(); return }
        result = .some(value)
        let continuation = self.continuation
        self.continuation = nil
        lock.unlock()
        continuation?.resume(returning: value)
    }
}

/// Channels whose buyer requested a timeout close, or that ended (the node worker's watchClose). The
/// ledger keeps each one's account, with the most its buyer signed to this Mac, until the channel has
/// ended and what the pool finally credited there was checked against it. Each is read every
/// `recheck` for `activeFor` after its close was seen, then every `reconcileEvery`, however long it
/// takes to end. Open channels whose buyer signed this Mac payment the pool has yet to credit
/// (`WorkerPaymentLedger.openChannels`) are read every `reconcileEvery` too: the pool can close one
/// after its last request, with an older payment, and no request would show that. Each pass reads at
/// most `maxReads`, those read least recently first.
@MainActor
final class ClosingChannels {
    typealias Parties = WorkerPaymentLedger.Parties
    /// What a read showed: still open, its buyer requested a timeout close, or it ended (no longer Active).
    enum State { case open, closing, ended }
    /// `channel`'s state, read with `parties`; throws when it couldn't be read.
    typealias Read = @MainActor (_ channel: String, _ parties: Parties) async throws -> State
    /// Check what the pool finally credited this Mac on the ended `channel` against `trusted`; false
    /// when that couldn't be read, so the account stays for the next pass.
    typealias FinalCheck = @MainActor (_ channel: String, _ trusted: UInt64, _ parties: Parties) async -> Bool

    private let ledger: WorkerPaymentLedger
    private let recheck: Duration
    private let activeFor: TimeInterval
    private let reconcileEvery: TimeInterval
    private let maxReads: Int
    private let now: () -> Date
    private let read: Read
    private let finalCheck: FinalCheck
    private var loop: Task<Void, Never>?
    /// Channels whose final credit is being checked now.
    private var finishing: Set<String> = []
    /// When each watched channel was last read.
    private var lastRead: [String: Date] = [:]

    init(ledger: WorkerPaymentLedger, recheck: Duration = .seconds(60), activeFor: TimeInterval = 24 * 3600,
         reconcileEvery: TimeInterval = 3600, maxReads: Int = 100, now: @escaping () -> Date = Date.init,
         read: @escaping Read, finalCheck: @escaping FinalCheck) {
        self.ledger = ledger
        self.recheck = recheck
        self.activeFor = activeFor
        self.reconcileEvery = reconcileEvery
        self.maxReads = maxReads
        self.now = now
        self.read = read
        self.finalCheck = finalCheck
    }

    /// `channel`'s buyer requested a timeout close, or it ended (`ended`): it serves nothing more, and
    /// its account stays until it ended and its final credit was checked. A channel this Mac has no
    /// account on has nothing to check.
    func watch(_ channel: String, parties: Parties, ended: Bool) {
        let key = channel.lowercased()
        guard ledger.closing(channel: key, parties: parties) else { return }
        if ended, let close = ledger.closingChannels.first(where: { $0.channel == key })?.close {
            Task { await finish(key, close.parties) }
        }
        start()
    }

    /// Read the ledger's closing channels, and open ones with uncredited payment, every `recheck` while
    /// there are any, those kept from an earlier run included.
    func start() {
        guard loop == nil, !ledger.closingChannels.isEmpty || !ledger.openChannels.isEmpty else { return }
        let recheck = self.recheck
        loop = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: recheck)
                guard !Task.isCancelled, let self else { return }
                if await !self.pass() {
                    self.loop = nil
                    return
                }
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    /// One pass over the watched channels; false once none is left. A closing one is due every pass for
    /// `activeFor` after its close was seen, then every `reconcileEvery`; an open one every `reconcileEvery`.
    @discardableResult
    func pass() async -> Bool {
        let closing = ledger.closingChannels
        let open = ledger.openChannels
        guard !closing.isEmpty || !open.isEmpty else { return false }
        let now = self.now()
        var due: [(channel: String, parties: Parties)] = closing.filter { entry in
            guard !finishing.contains(entry.channel) else { return false }
            guard let last = lastRead[entry.channel], now.timeIntervalSince1970 - entry.close.since >= activeFor else { return true }
            return now.timeIntervalSince(last) >= reconcileEvery
        }.map { ($0.channel, $0.close.parties) }
        due += open.filter { entry in
            guard !finishing.contains(entry.channel) else { return false }
            guard let last = lastRead[entry.channel] else { return true }
            return now.timeIntervalSince(last) >= reconcileEvery
        }
        // Forget when channels the ledger no longer watches (forgotten, credited, or evicted) were read.
        let watched = Set(closing.map(\.channel) + open.map(\.channel))
        lastRead = lastRead.filter { watched.contains($0.key) }
        // Least recently read first (never read first of all, closing before open, oldest close first), so
        // channels past the per-pass limit take their turn instead of the same ones being read every pass.
        let reads = due.enumerated().sorted { a, b in
            let (left, right) = (lastRead[a.element.channel] ?? .distantPast, lastRead[b.element.channel] ?? .distantPast)
            return left == right ? a.offset < b.offset : left < right
        }
        .prefix(maxReads).map(\.element)
        for entry in reads { lastRead[entry.channel] = now }
        await withTaskGroup(of: Void.self) { group in
            for (channel, parties) in reads {
                group.addTask { @MainActor in
                    guard let state = try? await self.read(channel, parties), state != .open else { return }
                    // An open channel seen closing is kept from now on as one (and one that ended is checked now).
                    guard self.ledger.closing(channel: channel, parties: parties), state == .ended,
                          let close = self.ledger.closingChannels.first(where: { $0.channel == channel })?.close else { return }
                    await self.finish(channel, close.parties)
                }
            }
        }
        return true
    }

    /// The closing `channel` ended: check its final credit, then forget its account (no old payment can
    /// be replayed on it). When the credit can't be read the account stays, read again by a later pass.
    private func finish(_ channel: String, _ parties: Parties) async {
        guard finishing.insert(channel).inserted else { return }
        defer { finishing.remove(channel) }
        let trusted = ledger.trusted(channel: channel)
        if trusted > 0, await !finalCheck(channel, trusted, parties) { return }
        ledger.forget(channel: channel)
        lastRead[channel] = nil
    }
}
