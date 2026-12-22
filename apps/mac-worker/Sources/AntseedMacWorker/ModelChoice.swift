import Foundation

/// The service this Mac sells and the pinned checkpoint that serves it: chosen
/// by its owner from the pool's pins (`--model`/`--service` override), and
/// kept in the data directory.
struct ModelChoice: Codable, Equatable, Hashable {
    let service: String
    /// `repo@<40-character commit>` (`WorkerConfig.isPinned`).
    let model: String

    /// What the app runs on a pool that pins no models.
    static let fallback = ModelChoice(service: "qwen3.5-2b", model: "mlx-community/Qwen3.5-2B-MLX-4bit@93760be4f1f69842a46bc13dbdc0f19e291392a3")
    static let fileName = "model.json"

    var repository: String { model.split(separator: "@", maxSplits: 1).first.map(String.init) ?? model }

    /// The model's short name, for display.
    var displayName: String { repository.split(separator: "/").last.map(String.init) ?? repository }

    static func saved(in directory: URL) -> ModelChoice? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent(fileName)),
              let choice = try? JSONDecoder().decode(ModelChoice.self, from: data),
              WorkerConfig.isPinned(choice.model) else { return nil }
        return choice
    }

    func save(in directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONEncoder().encode(self).write(to: directory.appendingPathComponent(Self.fileName), options: .atomic)
    }

    /// Most offers the app takes from a pool's welcome: each one is listed for the owner and has its
    /// size looked up, so a pool can't make the Mac do that work without bound.
    static let maxOffers = 32

    /// What a pool's welcome pins (service → `repo@revision`, maybe `#sha256`) that this app can run:
    /// pinned to a full commit, so the files can't change under the service name. Sorted by service,
    /// the first `maxOffers` of them.
    static func offers(from pins: [String: String]) -> [ModelChoice] {
        Array(pins.compactMap { service, pin in
            let model = pin.split(separator: "#", maxSplits: 1).first.map(String.init) ?? pin
            return WorkerConfig.isPinned(model) ? ModelChoice(service: service, model: model) : nil
        }
        .sorted { $0.service < $1.service }
        .prefix(maxOffers))
    }
}

/// Looks up the download size of the models a pool offers (ModelSize.bytes), one at a time: each model
/// once however many services share it, a newer list drops what an older one queued (cancelling the
/// lookup running for a model it no longer lists), a model is looked up at most once per `retryAfter`,
/// and lookups start at most once per `spacing`. A pool that keeps changing its list can't make the Mac
/// flood Hugging Face with requests.
@MainActor
final class ModelSizeLookups {
    private let spacing: TimeInterval
    private let retryAfter: TimeInterval
    private let fetch: (String) async -> UInt64?
    private let found: (String, UInt64) -> Void
    private var queued: [String] = []
    /// The model being looked up now, by the run numbered `generation`.
    private var current: String?
    private var running: Task<Void, Never>?
    private var generation = 0
    private var lastStart: Date?
    private var tried: [String: Date] = [:]

    init(spacing: TimeInterval = 1, retryAfter: TimeInterval = 600,
         fetch: @escaping (String) async -> UInt64? = { await ModelSize.bytes(of: $0) },
         found: @escaping (String, UInt64) -> Void) {
        self.spacing = spacing
        self.retryAfter = retryAfter
        self.fetch = fetch
        self.found = found
    }

    /// Look up `models` not in `known`, instead of what an earlier list queued.
    func update(_ models: [String], known: Set<String>) {
        var seen = Set<String>()
        queued = models.filter { !known.contains($0) && $0 != current && seen.insert($0).inserted }
        if let current, !models.contains(current) {
            running?.cancel()
            running = nil
            self.current = nil
        }
        if running == nil, !queued.isEmpty { start() }
    }

    private func start() {
        generation += 1
        let run = generation
        running = Task { [weak self] in
            while let self, self.generation == run, !Task.isCancelled, !self.queued.isEmpty {
                let model = self.queued.removeFirst()
                if let last = self.tried[model], Date().timeIntervalSince(last) < self.retryAfter { continue }
                if let lastStart = self.lastStart {
                    let wait = self.spacing - Date().timeIntervalSince(lastStart)
                    if wait > 0 { try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000)) }
                    guard self.generation == run, !Task.isCancelled else { return }
                }
                self.lastStart = Date()
                self.tried[model] = Date()
                self.current = model
                let bytes = await self.fetch(model)
                guard self.generation == run, !Task.isCancelled else { return }
                self.current = nil
                if let bytes { self.found(model, bytes) }
            }
            guard let self, self.generation == run else { return }
            self.running = nil
        }
    }
}

/// How much a pinned checkpoint downloads, and whether this Mac has the memory to run it.
enum ModelSize {
    /// The checkpoint's total file size from the Hugging Face API; nil when it can't be read.
    static func bytes(of model: String) async -> UInt64? {
        guard let siblings = await revision(of: model)?["siblings"] as? [[String: Any]] else { return nil }
        return total(of: siblings)
    }

    /// The files' total size; nil (unknown) when any file's size isn't a nonnegative integer, or the total
    /// is past what a byte count can show (Int64).
    static func total(of siblings: [[String: Any]]) -> UInt64? {
        var total: UInt64 = 0
        for file in siblings {
            guard let size = byteCount(file["size"]) else { return nil }
            let (sum, overflow) = total.addingReportingOverflow(size)
            guard !overflow, sum <= UInt64(Int64.max) else { return nil }
            total = sum
        }
        return total
    }

    /// A file size the Hugging Face API reports: a nonnegative integer a byte count can show (Int64); nil
    /// for anything else (a negative or fractional number, a boolean, a string).
    static func byteCount(_ value: Any?) -> UInt64? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let size = Int64(exactly: number), size >= 0 else { return nil }
        return UInt64(size)
    }

    /// `repo@commit` as the Hugging Face API describes it, with its files; nil when it can't be read.
    static func revision(of model: String) async -> [String: Any]? {
        let parts = model.split(separator: "@", maxSplits: 1).map(String.init)
        guard parts.count == 2,
              let url = URL(string: "https://huggingface.co/api/models/\(parts[0])/revision/\(parts[1])?blobs=true") else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    /// What the weights leave free on a Mac with memory to spare, for the context cache and everything else.
    static let reserve: UInt64 = 24 << 30

    /// Weights take at most half the Mac's memory, or all of it but `reserve` when that is more
    /// (above 48 GB): a 128 GB Mac runs up to 104 GB of weights, a 16 GB one up to 8 GB.
    static func fits(_ bytes: UInt64, memory: UInt64 = ProcessInfo.processInfo.physicalMemory) -> Bool {
        bytes <= max(memory / 2, memory - min(memory, reserve))
    }

    static func label(_ bytes: UInt64) -> String {
        guard let count = Int64(exactly: bytes) else { return "Size unknown" }
        return ByteCountFormatter.string(fromByteCount: count, countStyle: .file)
    }
}
