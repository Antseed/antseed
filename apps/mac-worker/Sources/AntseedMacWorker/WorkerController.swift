import AppKit
import CryptoKit
import Foundation
import SwiftUI

struct PoolStats: Equatable {
    var earnedToday: UInt64 = 0
    var earnedLast7Days: UInt64 = 0
    var earnedTotal: UInt64 = 0
    var requestsTotal = 0
    var outputTokensTotal = 0
    var connectedSecondsLast7Days = 0
}

/// A model download's progress: the bytes on disk so far and, once known, how many in all.
struct DownloadProgress: Equatable, Sendable {
    var done: UInt64
    var total: UInt64?

    var fraction: Double? {
        guard let total, total > 0 else { return nil }
        return min(Double(done) / Double(total), 1)
    }

    /// e.g. "Downloading model · 23.4 of 110.2 GB (21%)".
    var label: String {
        amount.map { "Downloading model · \($0)" } ?? "Downloading model"
    }

    /// e.g. "23.4 of 110.2 GB (21%)"; nil before anything is on disk and the total is known.
    var amount: String? {
        if let total, let fraction {
            return "\(Self.gigabytes(min(done, total))) of \(Self.gigabytes(total)) GB (\(Int(fraction * 100))%)"
        }
        return done > 0 ? "\(Self.gigabytes(done)) GB" : nil
    }

    /// The engine's own count (`reported`, whose total covers the weights) or the blocks its files take
    /// on disk, whichever is further along.
    static func combined(reported: DownloadProgress?, onDisk: UInt64) -> DownloadProgress {
        DownloadProgress(done: max(reported?.done ?? 0, onDisk), total: reported?.total)
    }

    /// `progress` with the checkpoint's full size from the Hugging Face API, when read, as its total.
    func withTotal(_ total: UInt64?) -> DownloadProgress {
        DownloadProgress(done: done, total: total ?? self.total)
    }

    private static func gigabytes(_ bytes: UInt64) -> String {
        String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), Double(bytes) / 1e9)
    }
}

/// What the app does with a pool's challenge (WorkerStatus.challenged).
enum ChallengeStep: Equatable {
    case hello
    case load(ModelChoice)
    case leave(WorkerStatus)
}

enum WorkerStatus: Equatable {
    case starting
    /// Downloading (with its progress), then loading the model into the engine (nil).
    case loadingModel(DownloadProgress?)
    case needsPool
    case choosingModel
    case connecting
    case serving
    case paused
    case failed(String)

    var label: String {
        switch self {
        case .starting: "Starting"
        case .loadingModel(let download): download?.label ?? "Loading model"
        case .needsPool: "Enter a pool to join"
        case .choosingModel: "Choose a model to run"
        case .connecting: "Connecting to pool"
        case .serving: "Sharing this Mac"
        case .paused: "Paused"
        case .failed(let message): message
        }
    }

    /// The status once the pool's welcome lists what it took: a pool that refused
    /// the service this Mac offers routes it nothing, however sharing is set.
    static func joined(sharing: Bool, service: String, rejected: [String]) -> WorkerStatus {
        if rejected.contains(service) { return .failed("The pool doesn't accept \(service) with this model") }
        return sharing ? .serving : .paused
    }

    /// The services a Mac offers the pool: its chosen one, once loaded, while sharing and while its
    /// owner isn't using the model.
    static func offered(sharing: Bool, ownerUsing: Bool, loaded: Bool, choice: ModelChoice?) -> [String] {
        guard sharing, !ownerUsing, loaded, let choice else { return [] }
        return [choice.service]
    }

    /// What to do with the pool's challenge. A pool admits only a hardened Mac, and the app is hardened
    /// only once its engine serves a model, so a Mac with none running reads the pool's list and leaves.
    static func challenged(choice: ModelChoice?, loaded: Bool, loadError: String?, offers: [ModelChoice]) -> ChallengeStep {
        if loaded { return .hello }
        if let loadError { return .leave(.failed(loadError)) }
        // With nothing pinned to pick from, the built-in model runs.
        if choice == nil { return offers.isEmpty ? .load(.fallback) : .leave(.choosingModel) }
        return .leave(.loadingModel(nil))
    }

    /// The status once the pool's welcome arrives (it lists the models the owner can pick):
    /// picking one when none is chosen, serving once the chosen one loaded, still saying why it
    /// failed to load when it did (the picker and Retry are offered beside it), and otherwise
    /// the load's own progress (`current`).
    static func welcomed(choice: ModelChoice?, loaded: Bool, loadError: String?, sharing: Bool, rejected: [String], current: WorkerStatus) -> WorkerStatus {
        guard let choice else { return .choosingModel }
        if loaded { return joined(sharing: sharing, service: choice.service, rejected: rejected) }
        if let loadError { return .failed(loadError) }
        return current
    }

    /// Whether the window opens at launch: nothing set up yet (no pool), or no model to run yet, even when
    /// the pool came on the command line. The app has no Dock icon, so the model picker would stay hidden
    /// behind the menu bar. A Mac launched with its model (`--model`, a host run headless) starts quietly.
    static func opensWindowAtLaunch(poolURL: URL?, choice: ModelChoice?) -> Bool {
        poolURL == nil || choice == nil
    }

    /// Whether the window opens by itself as the status changes from `old` to `self`: when the owner has a
    /// model to pick (`choosingModel`), unless the model came on the command line.
    func asksOwner(after old: WorkerStatus, modelFromCommandLine: Bool) -> Bool {
        !modelFromCommandLine && self == .choosingModel && old != .choosingModel
    }
}

/// How a model load ended.
enum ModelLoad: Equatable {
    case loaded
    case failed
    /// A newer pick replaced it; that pick's own load decides what happens next.
    case superseded

    /// Whether the Mac joins the pool again now. A load that failed joins too, offering nothing:
    /// the pool's welcome lists the models the owner can switch to, beside Retry.
    var rejoins: Bool { self != .superseded }
}

/// Runs the worker: keeps a connection to the pool, serves its encrypted
/// requests with the local model, and tracks what this Mac earned.
@MainActor
final class WorkerController: ObservableObject {
    @Published private(set) var status: WorkerStatus = .starting {
        didSet {
            guard oldValue != status else { return }
            mac.refreshAwake()
            // Once per pick: a reconnect asks again only after the owner chose (choose()).
            if !askedForModel, status.asksOwner(after: oldValue, modelFromCommandLine: config.modelFromCommandLine) {
                askedForModel = true
                onNeedsOwner?()
            }
        }
    }
    /// Opens the window: the owner has a model to pick, or the chosen one failed to load (set by the app).
    var onNeedsOwner: (() -> Void)?
    private var askedForModel = false
    /// Automatic updates (release builds only).
    let updates = Updates()
    /// Start at login and staying awake while sharing.
    lazy var mac = MacSettings { [weak self] in
        guard let self, self.sharing else { return false }
        switch self.status {
        case .starting, .loadingModel, .connecting, .serving: return true
        case .paused, .needsPool, .choosingModel, .failed: return false
        }
    }
    @Published private(set) var stats = PoolStats()
    @Published private(set) var poolShareBps = 0
    @Published private(set) var poolSeller: String?
    /// What the joined pool's address holds on-chain (PoolCode), for the window.
    lazy var poolCode = PoolCodeCheck(pool: $poolSeller, rpcURLs: config.rpcURLs)
    /// The pool this Mac joins; nil until the owner enters one.
    @Published private(set) var poolURL: URL?
    /// The pool this Mac shares its serial number and hardware UUID with (DeviceEnrollment); nil until one is enrolled.
    @Published private(set) var deviceVerificationPool: URL?

    /// The service this Mac sells and its checkpoint; nil until the owner picks one.
    @Published private(set) var choice: ModelChoice?
    /// Why the chosen model failed to load (download or engine start), shown again once the pool's
    /// welcome arrives; nil while it loads or once it loaded.
    @Published private(set) var modelLoadError: String? {
        didSet {
            // The picker and Retry are in the window: open it when a load fails (not for a host's --model).
            if oldValue == nil, modelLoadError != nil, !config.modelFromCommandLine { onNeedsOwner?() }
        }
    }
    /// The chosen model failed to load: the owner may try it again, or pick another.
    var modelLoadFailed: Bool { modelLoadError != nil }
    /// The chosen model is loaded and its engine runs.
    var modelReady: Bool { checkpoint != nil }
    /// The owner has a model to pick before the Mac can serve: none chosen yet from the pool's, or
    /// the chosen one failed to load.
    var needsModelChoice: Bool { !poolModels.isEmpty && (choice == nil || modelLoadFailed) }
    /// The models the pool pins that this app can run, for the owner to pick from.
    @Published private(set) var poolModels: [ModelChoice] = []
    /// Download size of each offered checkpoint (`ModelChoice.model`), once read.
    @Published private(set) var modelSizes: [String: UInt64] = [:]
    /// The offered checkpoints (`ModelChoice.model`) already complete on this Mac.
    @Published private(set) var cachedModels: Set<String> = []
    /// Set while a folder the owner picked is checked, and when it can't be used.
    @Published private(set) var checkingFolder = false
    @Published private(set) var folderError: String?
    /// When the pool connection last showed signs of life.
    private var liveness = PoolLiveness()
    /// The owner's payout wallet and the link that sets it.
    let payouts: WorkerPayoutController
    /// What keeps this Mac's owner out of the prompts it serves, re-checked on every attestation.
    @Published private(set) var protection: Protection.Report
    /// What the engine and GPU are doing, refreshed while the window is open.
    @Published private(set) var activity = Activity()
    /// The owner's own endpoint to the model (LocalAPI), and why it couldn't start if it couldn't.
    @Published private(set) var localAPI: LocalAPISettings
    @Published private(set) var localAPIError: String?
    /// The owner's switch, kept across launches (SharingSetting); separate from the withdrawal while
    /// the owner uses the model (`ownerUsing`).
    @Published var sharing = true {
        didSet {
            guard oldValue != sharing else { return }
            do { try SharingSetting.save(sharing, in: config.dataDirectory) } catch {
                log("could not save that sharing is \(sharing ? "on" : "paused") for later launches: \(error.localizedDescription)")
            }
            announceServices()
            mac.refreshAwake()
        }
    }

    let config: WorkerConfig
    let keys: WorkerKeys
    private let identity: Protection.CodeIdentity
    private let debuggerDenied: Bool
    private var model: LocalModel?
    /// The checkpoint behind `choice` and the digest of its files, attested to the pool once loaded.
    @Published private var checkpoint: LocalModel.Checkpoint? {
        didSet { updateEngineProtection() }
    }
    private let terminationSignal = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    private var socket: URLSessionWebSocketTask?
    private var backoff: UInt64 = 1
    /// The pending reconnect, if one is waiting out its backoff; any new connection cancels it.
    private var reconnectTask: Task<Void, Never>?
    private var active: [String: Task<Void, Never>] = [:]
    /// Streamed answers that have sent response-start.
    private var startedStreams = Set<String>()
    /// Requests some of whose answer was sent to the pool.
    private var sentOutput = Set<String>()
    private let gate = RequestGate()
    /// The Channels contract channels are checked on, once the RPC's chain id is known.
    private var trustedChannels: String?
    /// The chain `trustedChannels` is on: buyers sign SpendingAuths for that contract on it.
    private var trustedChainId: UInt64?
    /// Each checked channel's on-chain reserve, from its latest read.
    private var channelDeposits: [String: UInt64] = [:]
    /// What buyers pay for each service, as the pool's welcome declares it.
    private var prices: [String: WorkerPayment.Price] = [:]
    /// What each channel's buyer owes this Mac for its answers, and has paid; kept across restarts.
    private lazy var payments = WorkerPaymentLedger(file: config.dataDirectory.appendingPathComponent("payments.json"))
    /// Answers sent whole, owed once the pool says their buyer took them.
    private lazy var deliveries = AnswerDeliveries(ledger: payments)
    /// Channels whose buyer requested a timeout close, read until they end and their final credit was checked,
    /// and open ones with signed payment the pool has yet to credit, read for their end.
    private lazy var closingChannels = ClosingChannels(ledger: payments, read: { [weak self] channel, parties in
        guard let self else { throw CancellationError() }
        let state = try await Chain(rpcURLs: self.config.rpcURLs, timeout: 2)
            .channelState(channel: channel, buyer: parties.buyer, pool: parties.pool, channels: parties.channels)
        return state.ended ? .ended : state.closed ? .closing : .open
    }, finalCheck: { [weak self] channel, trusted, parties in
        await self?.checkClosedChannel(channel, trusted: trusted, parties: parties) ?? false
    })
    /// On-chain channel checks (when an RPC is set), each read bounded so a slow RPC can't hold a request.
    /// Its verdicts are for `verdictsSeller` only: a challenge naming another pool seller starts a fresh one,
    /// whatever happened to the connection in between.
    private lazy var channels = makeChannelVerdicts(for: nil)
    private var verdictsSeller: String?

    /// Verdicts on channels with `seller`'s pool; every lookup checks that seller, even one still running after a switch.
    private func makeChannelVerdicts(for seller: String?) -> ChannelVerdicts {
        let verdicts = ChannelVerdicts { [weak self] channel, buyer in
            guard let self, !self.config.rpcURLs.isEmpty, let pool = seller, let trusted = self.trustedChannels else { return nil }
            let state = try await Chain(rpcURLs: self.config.rpcURLs, timeout: 2).channelState(channel: channel, buyer: buyer, pool: pool, channels: trusted)
            if state.belongs == true {
                if self.channelDeposits.count >= 10_000 { self.channelDeposits.removeAll() }
                self.channelDeposits[channel.lowercased()] = state.deposit
            }
            if state.closed {
                self.closingChannels.watch(channel, parties: .init(buyer: buyer, pool: pool, channels: trusted), ended: state.ended)
            }
            return state.belongs
        }
        verdicts.onVerdict = { [weak self] channel, buyer, verified in
            self?.log(verified
                ? "on-chain check: channel \(channel.prefix(12))… belongs to buyer \(buyer.prefix(10))… and this pool"
                : "on-chain check FAILED: channel \(channel.prefix(12))… is not this buyer's; refusing it")
        }
        return verdicts
    }

    var address: String { keys.ethereum.address }

    private func log(_ line: String) {
        Self.append(line, to: config.logFile)
    }

    /// Append a timestamped line to `url`, when one is set.
    nonisolated static func append(_ line: String, to url: URL?) {
        guard let url else { return }
        let stamp = Date().formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).second(.twoDigits))
        let data = Data("\(stamp) \(line)\n".utf8)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        } else {
            try? data.write(to: url)
        }
    }

    init(config: WorkerConfig) throws {
        self.config = config
        self.poolURL = config.poolURL
        self.choice = config.choice
        self.sharing = SharingSetting.saved(in: config.dataDirectory)
        self.deviceVerificationPool = DeviceEnrollment.saved(in: config.dataDirectory)
        // The signing identity decides where the keys may live, so it is read before any key is.
        let identity = Protection.codeIdentity()
        self.identity = identity
        let keys = try WorkerKeys.loadOrCreate(in: config.dataDirectory, keychain: Keychain.app,
                                               signed: identity.teamId != nil, probeStatus: Keychain.probeStatus)
        self.keys = keys
        // Signed builds refuse debuggers for the life of the process; development builds stay debuggable.
        let denied = identity.teamId != nil && Protection.denyDebuggers()
        self.debuggerDenied = denied
        self.protection = Protection.Report(identity: identity, sip: Protection.sipEnabled(), debuggerDenied: denied && !Protection.debuggerAttached(), keyAppBound: keys.appBound)
        self.payouts = WorkerPayoutController(config: config, keys: keys, log: { line in WorkerController.append(line, to: config.logFile) })
        var localAPI = LocalAPISettings.load(in: config.dataDirectory)
        if let port = config.localPort { localAPI.port = port }
        self.localAPI = localAPI
        // `--device-verification on` consents for the pool joined at this launch.
        enrollDevice(config.poolURL, consent: config.deviceVerificationConsent)
    }

    /// Whether the engine serving now is protected like the app (`Protection.Report.engineConfidential`):
    /// a signed build only runs and talks to an engine signed by its team with the hardened runtime, so
    /// that leaves its witness, which must report confidential mode for the binary this app hashed.
    private var engineConfidential: Bool {
        identity.teamId != nil && checkpoint?.attestableWitness?.confidential == true
    }

    private func updateEngineProtection() {
        guard protection.engineConfidential != engineConfidential else { return }
        protection.engineConfidential = engineConfidential
        log(protection.summary)
    }

    /// Re-read SIP and debugger state. A signed build with SIP off stops serving.
    @discardableResult
    private func refreshProtection() -> Bool {
        protection = Protection.Report(identity: identity, sip: Protection.sipEnabled(), debuggerDenied: debuggerDenied && !Protection.debuggerAttached(), keyAppBound: keys.appBound, engineConfidential: engineConfidential)
        if identity.teamId != nil && !protection.sip {
            status = .failed(protection.summary)
            return false
        }
        return true
    }

    func start() {
        log(protection.summary)
        if let choice, !WorkerConfig.isPinned(choice.model) {
            status = .failed("--model must pin a revision: repo@<40-character commit>")
            return
        }
        guard refreshProtection() else { return }
        let config = self.config
        NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: nil) { _ in
            LocalModel.stopEngine(in: config.dataDirectory, engine: config.engineURL)
        }
        // `kill` skips that notification unless it becomes a normal quit.
        signal(SIGTERM, SIG_IGN)
        terminationSignal.setEventHandler { NSApplication.shared.terminate(nil) }
        terminationSignal.resume()
        log("Antseed Colony \(config.name) · payout address \(address)")
        mac.start()
        // Channels whose close was pending, or with payment uncredited, when the app last quit are still read until they end.
        closingChannels.start()
        startPolling()
        if localAPI.enabled { startLocalAPI() }
        Task {
            if let choice { _ = await load(choice) }
            rejoin()
        }
    }

    /// The model load in progress, if any: a newer pick cancels it and waits for it to stop.
    private var loadTask: Task<ModelLoad, Never>?

    /// Download (first time), hash and start the chosen checkpoint. Loads run one at a time: a
    /// newer one cancels the one before and waits until its download or engine stopped, so the
    /// superseded load can't stop the new engine.
    private func load(_ choice: ModelChoice) async -> ModelLoad {
        let previous = loadTask
        previous?.cancel()
        let task = Task { [weak self] () -> ModelLoad in
            _ = await previous?.value
            guard let self, !Task.isCancelled else { return .superseded }
            return await self.loadNow(choice)
        }
        loadTask = task
        return await task.value
    }

    private func loadNow(_ choice: ModelChoice) async -> ModelLoad {
        let local = LocalModel(modelId: choice.model, engine: config.engineURL, directory: config.dataDirectory)
        model = local
        checkpoint = nil
        modelLoadError = nil
        status = .loadingModel(nil)
        log("loading \(choice.model) with TensorFold…")
        do {
            let loaded = try await local.load { progress in
                Task { @MainActor in
                    // A late report from a load that ended or was replaced changes nothing.
                    guard self.model === local, case .loadingModel = self.status else { return }
                    self.status = .loadingModel(progress?.withTotal(self.modelSizes[choice.model]))
                }
            }
            guard model === local, !Task.isCancelled else {
                // Another pick replaced it meanwhile: stop the engine this load started.
                await local.stop()
                return .superseded
            }
            checkpoint = loaded
            noteCachedModels()
            log("model ready on TensorFold (Apple GPU) · files sha256 \(loaded.sha256)")
            log(loaded.witness?.summary ?? "no execution witness (the engine didn't answer one)")
            return .loaded
        } catch {
            guard model === local, !Task.isCancelled else { return .superseded }
            let message = "Model failed to load: \(error.localizedDescription)"
            modelLoadError = message
            status = .failed(message)
            log(message)
            return .failed
        }
    }

    /// Run `offer` from now on (saved for later launches): load it, then rejoin the pool with it,
    /// or with nothing to offer when it failed to load.
    func choose(_ offer: ModelChoice) {
        guard offer != choice || checkpoint == nil else { return }
        do {
            try offer.save(in: config.dataDirectory)
        } catch {
            status = .failed("Could not save the model choice: \(error.localizedDescription)")
            return
        }
        log("owner chose \(offer.service) on \(offer.model)")
        choice = offer
        // The old model's checkpoint no longer backs the choice: nothing is offered until the new one loads.
        checkpoint = nil
        askedForModel = false
        folderError = nil
        // Stop serving the old model while the new one loads.
        disconnect()
        Task { if await load(offer).rejoins { rejoin() } }
    }

    /// Run the pool's model that `folder` holds, with the files there instead of a download.
    func useFolder(_ folder: URL) {
        guard !checkingFolder else { return }
        checkingFolder = true
        folderError = nil
        let offers = poolModels
        Task {
            do {
                let offer = try await Self.addFolder(folder, offers: offers)
                log("using \(offer.model) from \(folder.path)")
                checkingFolder = false
                noteCachedModels()
                // The pool may have dropped it while its files were checked.
                if poolModels.contains(offer) { choose(offer) }
            } catch {
                checkingFolder = false
                folderError = error.localizedDescription
                log("could not use \(folder.path): \(error.localizedDescription)")
            }
        }
    }

    /// Off the main actor: it hashes gigabytes.
    private nonisolated static func addFolder(_ folder: URL, offers: [ModelChoice]) async throws -> ModelChoice {
        var known: [(offer: ModelChoice, files: [ModelFolder.PinnedFile])] = []
        for offer in offers {
            if let files = await ModelFolder.files(of: offer.model) { known.append((offer, files)) }
        }
        guard !known.isEmpty else { throw ModelFolder.FolderError.unreachable }
        guard let match = try ModelFolder.match(folder, offers: known) else {
            throw known.count < offers.count ? ModelFolder.FolderError.unreachable : ModelFolder.FolderError.noMatch
        }
        try ModelFolder.add(match.files, from: folder, as: match.offer.model)
        return match.offer
    }

    private func noteCachedModels() {
        cachedModels = Set(poolModels.map(\.model).filter { ModelFolder.isCached($0) })
    }

    /// Load the chosen model again after it failed to (a download or engine start that broke off).
    func retryModel() {
        guard modelLoadFailed else { return }
        guard let choice else { return }
        choose(choice)
    }

    /// The services this Mac offers the pool now (WorkerStatus.offered).
    private var offeredServices: [String] {
        WorkerStatus.offered(sharing: sharing, ownerUsing: ownerUsing, loaded: servedCheckpoint != nil, choice: choice)
    }

    /// The loaded checkpoint, only while it is the chosen model's: between a new pick and its load
    /// the old one may still be loaded, and must never be offered or attested as the new service.
    private var servedCheckpoint: LocalModel.Checkpoint? {
        guard let checkpoint, checkpoint.model == choice?.model else { return nil }
        return checkpoint
    }

    /// The checkpoint each service runs, for the attestation: a pool that pins its files' digest routes only on it.
    private var attestedModels: [String: LocalModel.Checkpoint] {
        guard let checkpoint = servedCheckpoint, let choice else { return [:] }
        return [choice.service: checkpoint]
    }

    /// The Mac's serial number and hardware UUID, only once it is enrolled for Apple device verification,
    /// and only to the pool it enrolled with (DeviceEnrollment), on a connection to that endpoint itself.
    private func attestedDevice(on connection: URLSessionWebSocketTask?) -> (serial: String?, udid: String?)? {
        DeviceEnrollment.shares(sharing: config.shareDeviceIdentity, enrolled: deviceVerificationPool, joined: poolURL,
                                connected: connection.flatMap(PoolSocket.endpoint)) ? Protection.device : nil
    }

    /// Device verification is on, but the pool joined now isn't the enrolled one: it gets no identifier
    /// unless the owner shares them with it.
    var deviceVerificationWithheld: Bool {
        config.shareDeviceIdentity && poolURL != nil
            && !DeviceEnrollment.shares(sharing: true, enrolled: deviceVerificationPool, joined: poolURL)
    }

    /// Enroll `pool` when verification is on and the owner consented to it or none is enrolled yet; a
    /// pool that can't be saved as the enrolled one gets no identifier.
    private func enrollDevice(_ pool: URL?, consent: Bool) {
        do {
            let enrolled = try DeviceEnrollment.enroll(pool, enrolled: deviceVerificationPool, sharing: config.shareDeviceIdentity,
                                                       consent: consent, in: config.dataDirectory)
            if enrolled != deviceVerificationPool, let enrolled { log("device verification: this Mac's serial number and hardware UUID go to pool \(enrolled.host ?? "") only") }
            deviceVerificationPool = enrolled
        } catch {
            log("could not save the pool enrolled for device verification, so it gets no serial number or hardware UUID: \(error.localizedDescription)")
        }
    }

    /// The owner shares this Mac's serial number and hardware UUID with the pool joined now, instead of
    /// the one enrolled before, and joins it again so its attestation carries them.
    func shareDeviceIdentityWithPool() {
        guard deviceVerificationWithheld, let poolURL else { return }
        enrollDevice(poolURL, consent: true)
        if !deviceVerificationWithheld { rejoin() }
    }

    /// The engine's witness changed while serving (it restarted, or its files changed): attest the new one from now on.
    private func noteWitness(_ witness: EngineWitness.Snapshot?, from local: LocalModel) {
        guard model === local, var current = checkpoint, current.witness != witness else { return }
        current.witness = witness
        checkpoint = current
        log(witness?.summary ?? "no execution witness (the engine didn't answer one)")
    }

    /// The pins the pool's welcome lists (ModelChoice.maxOffers at most), kept for the owner to pick
    /// from, with each one's download size.
    private func notePoolModels(_ pins: [String: String]) {
        let offers = ModelChoice.offers(from: pins)
        guard offers != poolModels else { return }
        poolModels = offers
        noteCachedModels()
        sizeLookups.update(offers.map(\.model), known: Set(modelSizes.keys))
    }

    private lazy var sizeLookups = ModelSizeLookups { [weak self] model, bytes in self?.modelSizes[model] = bytes }

    // MARK: rewards page

    /// The Antseed payments page, served by this app, for the steps that need the owner's wallet.
    private lazy var payAPI = ColonyPayAPI(
        config: config, payouts: payouts, workerAddress: address,
        pool: { [weak self] in self?.poolSeller },
        chainId: { [weak self] in self?.trustedChainId },
        channels: { [weak self] in self?.trustedChannels },
        poolCode: { [weak self] pool in await self?.poolCode.verdict(for: pool) }
    )
    private lazy var payServer = PayServer(api: { [weak self] request in
        guard let self else { return .error(503, "Antseed Colony is quitting") }
        return await self.payAPI.handle(request)
    }, engine: { [weak self] path in
        await self?.engineDashboard(path)
    })
    /// Why the rewards page could not open, if it couldn't.
    @Published private(set) var payPageError: String?

    /// Open the payments page in the owner's browser: `colony-link` (link a wallet) or `colony-claim`.
    func openPayPage(_ action: String) {
        Task {
            do {
                NSWorkspace.shared.open(try await payServer.url(for: action))
                payPageError = nil
            } catch {
                payPageError = error.localizedDescription
            }
        }
    }

    /// Open the engine's live dashboard in the owner's browser.
    func openDashboard() {
        Task {
            do {
                NSWorkspace.shared.open(try await payServer.dashboardURL())
                payPageError = nil
            } catch {
                payPageError = error.localizedDescription
            }
        }
    }

    /// The engine's dashboard page or the stats it polls, as the engine answers them.
    private func engineDashboard(_ path: String) async -> PayServer.Response? {
        guard checkpoint != nil, let model, var socket = try? await model.engineSocket() else { return nil }
        socket.timeout = 5
        guard let reply = try? await socket.send("GET", path) else { return nil }
        defer { reply.close() }
        guard let body = try? await reply.data(limit: 4 << 20) else { return nil }
        return PayServer.Response(status: reply.status, contentType: reply.contentType ?? "application/octet-stream", body: body)
    }

    // MARK: activity

    private var activityTask: Task<Void, Never>?

    /// Refresh `activity` every two seconds while the window shows it.
    func watchActivity(_ visible: Bool) {
        activityTask?.cancel()
        activityTask = nil
        guard visible else { return }
        activityTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let engine = self.checkpoint == nil ? nil : await self.model?.stats()
                guard !Task.isCancelled else { return }
                self.activity.engine = engine
                self.activity.gpu = GPUSample.read()
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    // MARK: the owner's own endpoint

    private lazy var localServer = LocalAPIServer(
        settings: { [weak self] in self?.localAPI ?? LocalAPISettings(key: "") },
        target: { [weak self] in
            guard let self, self.checkpoint != nil, let model = self.model, let service = self.choice?.service else { return nil }
            return LocalAPIServer.Target(socket: try await model.engineSocket(), service: service)
        },
        onStart: { [weak self] in
            guard let self else { return }
            self.gate.localActive += 1
            self.activity.localRequests += 1
            self.activity.localRunning += 1
            self.ownerStarted()
        },
        onEnd: { [weak self] in
            guard let self else { return }
            self.gate.localActive = max(0, self.gate.localActive - 1)
            self.activity.localRunning = max(0, self.activity.localRunning - 1)
            if self.gate.localActive == 0 { self.ownerIdle() }
        }
    )

    /// How long after the owner's last request the Mac offers its model to the pool again: a burst
    /// of the owner's requests withdraws it once, rather than once per request (each offer makes the
    /// pool check the Mac again).
    static let ownerIdleDelay: UInt64 = 60

    /// Most a buffered (not streamed) answer may be, sealed: the pool passes on no larger one
    /// (MAX_BUFFERED_RESPONSE_BYTES in the pool's protocol.ts), so its buyer never receives it.
    static let maxBufferedAnswerBytes = 15 * 1024 * 1024

    /// Sealed bytes per response-chunk frame: base64 and the JSON around it keep each frame well under
    /// the pool's 16 MiB WebSocket message limit (MAX_CHUNK_BYTES in the reference worker).
    static let maxChunkBytes = 4 * 1024 * 1024

    /// A streamed answer starts once output does, so always as a success: errors are answered whole.
    static let streamStatus = 200

    /// `sealed` as response-chunk frames of `id`, each carrying at most `maxChunkBytes` of it.
    nonisolated static func chunkFrames(_ sealed: Data, id: String, maxChunkBytes: Int = maxChunkBytes) -> [[String: Any]] {
        stride(from: 0, to: sealed.count, by: maxChunkBytes).map { at in
            let start = sealed.startIndex + at
            let piece = sealed[start..<min(start + maxChunkBytes, sealed.endIndex)]
            return ["t": "response-chunk", "id": id, "data": piece.base64EncodedString()]
        }
    }

    /// The owner is using the model: the Mac stops offering it to the pool, so the pool assigns
    /// buyers elsewhere instead of sending requests the Mac would turn away.
    private var ownerUsing = false
    private var reofferTask: Task<Void, Never>?

    private func ownerStarted() {
        reofferTask?.cancel()
        reofferTask = nil
        guard !ownerUsing else { return }
        ownerUsing = true
        if sharing, checkpoint != nil { log("you are using the model; the pool sends its requests to other Macs meanwhile") }
        announceServices()
    }

    private func ownerIdle() {
        reofferTask?.cancel()
        reofferTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.ownerIdleDelay * 1_000_000_000)
            guard let self, !Task.isCancelled, self.gate.localActive == 0, self.ownerUsing else { return }
            self.ownerUsing = false
            if self.sharing, self.checkpoint != nil { self.log("offering the model to the pool again") }
            self.announceServices()
        }
    }

    /// Turn the owner's local endpoint on or off (saved for later launches).
    func setLocalAPI(enabled: Bool) {
        var settings = localAPI
        settings.enabled = enabled
        saveLocalAPI(settings)
        if enabled { startLocalAPI() } else { localServer.stop(); localAPIError = nil }
    }

    /// Replace the endpoint's key: callers with the old one are refused from now on.
    func newLocalAPIKey() {
        var settings = localAPI
        settings.key = LocalAPISettings.newKey()
        saveLocalAPI(settings)
    }

    private func saveLocalAPI(_ settings: LocalAPISettings) {
        localAPI = settings
        do {
            try settings.save(in: config.dataDirectory)
        } catch {
            localAPIError = "Could not save the setting: \(error.localizedDescription)"
        }
    }

    private func startLocalAPI() {
        let port = localAPI.port
        Task {
            // Switched off again before this ran, or while the listener came up: stay off.
            guard localAPI.enabled else { return }
            do {
                try await localServer.start(port: port)
                guard localAPI.enabled else { return localServer.stop() }
                localAPIError = nil
                log("local endpoint on \(localAPI.baseURL)")
            } catch is CancellationError {
                // Stopped, or replaced by a later start, which reports for itself.
            } catch {
                localAPIError = error.localizedDescription
            }
        }
    }

    // MARK: pool connection

    /// Join the pool the owner entered (saved for later launches), leaving the current one.
    /// Returns why it can't, or nil once it is joining.
    func join(pool text: String) -> String? {
        guard let url = PoolAddress.parse(text) else {
            return "Enter the pool's wss:// address from its operator"
        }
        do {
            try PoolAddress.save(url, in: config.dataDirectory)
        } catch {
            return "Could not save the pool: \(error.localizedDescription)"
        }
        log("joining pool \(url.host ?? "")")
        poolURL = url
        rejoin()
        return nil
    }

    /// (Re)connect to the pool, fresh: the hello names the model this Mac runs now.
    private func rejoin() {
        disconnect()
        backoff = 1
        connect()
    }

    /// Leave the current pool connection, cancelling its requests and any pending reconnect.
    private func disconnect() {
        reconnectTask?.cancel()
        reconnectTask = nil
        for task in active.values { task.cancel() }
        active.removeAll()
        deliveries.connectionEnded()
        let previous = socket
        socket = nil
        previous?.cancel(with: .goingAway, reason: nil)
        poolSeller = nil
    }

    private func connect() {
        // This connection supersedes a reconnect still waiting: it must not replace this socket later.
        reconnectTask?.cancel()
        reconnectTask = nil
        guard let poolURL else {
            status = .needsPool
            return
        }
        // Still loading: its progress stays, and the load joins again once it ends.
        if choice != nil, checkpoint == nil, modelLoadError == nil { return }
        // With none enrolled yet, the first pool joined with device verification on is.
        enrollDevice(poolURL, consent: false)
        status = .connecting
        let task = PoolSocket.open(poolURL)
        socket = task
        liveness = PoolLiveness()
        task.resume()
        receive(on: task)
        watch(task)
    }

    /// URLSession answers the pool's pings without telling us, so the app pings
    /// the pool itself and reconnects when neither a message nor a pong arrives
    /// for `PoolLiveness.silenceLimit` (a sleeping Mac, a dropped network path).
    private func watch(_ task: URLSessionWebSocketTask) {
        Task { [weak self] in
            while true {
                try? await Task.sleep(nanoseconds: UInt64(PoolLiveness.pingInterval * 1_000_000_000))
                guard let self, self.socket === task else { return }
                if self.liveness.isSilent() {
                    self.log("pool connection silent for \(Int(PoolLiveness.silenceLimit)) s; reconnecting")
                    self.reconnect()
                    task.cancel(with: .goingAway, reason: nil)
                    return
                }
                task.sendPing { [weak self] error in
                    guard error == nil else { return }
                    Task { @MainActor in
                        guard let self, self.socket === task else { return }
                        self.liveness.heard()
                    }
                }
            }
        }
    }

    private func receive(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.socket === task else { return }
                if case .success = result { self.liveness.heard() }
                switch result {
                case .success(.string(let text)):
                    self.handle(text)
                    self.receive(on: task)
                case .success:
                    self.receive(on: task)
                case .failure(let error):
                    self.log("pool connection lost: \(error.localizedDescription)")
                    self.reconnect()
                }
            }
        }
    }

    private func reconnect() {
        for task in active.values { task.cancel() }
        active.removeAll()
        // The pool can't say any more whether the buyer took an answer it holds: cut off, not owed.
        deliveries.connectionEnded()
        socket = nil
        status = .connecting
        let delay = backoff
        backoff = min(backoff * 2, 60)
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            // Cancelled by a join, rejoin or disconnect while waiting: that connection stands.
            guard !Task.isCancelled, let self else { return }
            self.reconnectTask = nil
            self.connect()
        }
    }

    private func send(_ frame: [String: Any]) {
        guard let socket, let text = try? jsonString(frame) else { return }
        socket.send(.string(text)) { _ in }
    }

    /// Sends a request's `frame` on the pool connection the request came in on, only while it is still
    /// the current one: a request's frames never reach another pool joined meanwhile.
    private func send(_ frame: [String: Any], on connection: URLSessionWebSocketTask?) {
        guard let connection, connection === socket, let text = try? jsonString(frame) else { return }
        connection.send(.string(text)) { _ in }
    }

    /// Sends a request's `frame` on its pool connection, as `send(_:on:)`, and waits for it to take it:
    /// false once that connection is no longer the current one, or when the send failed.
    private func sendConfirmed(_ frame: [String: Any], on connection: URLSessionWebSocketTask?) async -> Bool {
        guard !Task.isCancelled, let connection, connection === socket, let text = try? jsonString(frame) else { return false }
        do {
            try await connection.send(.string(text))
            return true
        } catch {
            return false
        }
    }

    private func announceServices() {
        send(["t": "services", "services": offeredServices])
        if case .serving = status, !sharing { status = .paused }
        if case .paused = status, sharing { status = .serving }
    }

    private func handle(_ text: String) {
        guard let frame = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let type = frame["t"] as? String else { return }
        switch type {
        case "challenge":
            guard let pool = frame["pool"] as? String, let nonce = frame["nonce"] as? String,
                  let seller = frame["seller"] as? String else { return }
            // Verdicts say "this buyer's channel with that pool": none carry over to another pool seller.
            if seller.lowercased() != verdictsSeller {
                channels = makeChannelVerdicts(for: seller)
                verdictsSeller = seller.lowercased()
            }
            poolSeller = seller
            // Every pool this app can join lists its pins here, if only as none. One of an earlier release
            // lists them after the join only, and would have the app save a built-in model over them.
            guard let pins = frame["models"] as? [String: String] else {
                disconnect()
                status = .failed("This pool has to be upgraded before this Mac can join it")
                return
            }
            // Before the join too: a Mac whose model failed to load is refused, and picks another from these.
            notePoolModels(pins)
            switch WorkerStatus.challenged(choice: choice, loaded: checkpoint != nil, loadError: modelLoadError, offers: poolModels) {
            case .hello: break
            case .load(let offer):
                log("pool \(poolURL?.host ?? "") pins no models; running \(offer.model)")
                choose(offer)
                return
            case .leave(let next):
                disconnect()
                status = next
                return
            }
            // Checked from the start, not only once the window shows it: buyers' payments wait on it.
            _ = poolCode
            guard refreshProtection() else { socket?.cancel(with: .goingAway, reason: nil); return }
            do {
                let keyHex = keys.encryptionKeyHex
                let expires = Int(Date().timeIntervalSince1970) + 24 * 3600
                send([
                    "t": "hello",
                    "address": address,
                    "signature": try keys.ethereum.personalSign("antseed-colony-pool/v1\npool:\(pool)\nnonce:\(nonce)"),
                    "services": offeredServices,
                    "maxConcurrency": RequestGate.maxConcurrency,
                    // The app serves a pool's free services too; a worker that says false is never sent them.
                    "serveFree": true,
                    // The pinned checkpoint behind each service, so a pool can refuse one it didn't expect.
                    "models": servedCheckpoint == nil ? [:] : choice.map { [$0.service: $0.model] } ?? [:],
                    "encryption": [
                        "key": keyHex,
                        "expires": expires,
                        "certificate": try keys.ethereum.personalSign(WorkerE2E.keyCertificateMessage(pool: seller, keyHex: keyHex, expires: expires, attestationKeyHex: keys.attestationKeyHex)),
                        "attestationKey": keys.attestationKeyHex,
                    ],
                    "attestation": try Protection.attest(protection, nonce: nonce, worker: address, keyHex: keyHex, signer: keys.attestation, models: attestedModels, device: attestedDevice(on: socket)),
                    "agent": "antseed-mac/0.1.0 (\(config.name))",
                ])
            } catch {
                status = .failed("Could not sign: \(error.localizedDescription)")
            }
        case "welcome":
            backoff = 1
            poolShareBps = frame["workerShareBps"] as? Int ?? 0
            prices = ((frame["prices"] as? [String: Any]) ?? [:]).compactMapValues { WorkerPayment.Price($0) }
            notePoolModels(frame["models"] as? [String: String] ?? [:])
            status = .welcomed(choice: choice, loaded: checkpoint != nil, loadError: modelLoadError,
                               sharing: sharing, rejected: frame["rejected"] as? [String] ?? [], current: status)
            log("joined pool \(poolURL?.host ?? "") · encryption key certified for \(poolSeller ?? "") · attested \(protection.hardened ? "hardened" : "not hardened")")
            requestStats()
            payouts.joined(pool: poolSeller)
        case "request":
            guard let id = frame["id"] as? String else { return }
            // An ID is taken until its answer's delivery is decided, not only while it runs.
            if deliveries.awaiting(id) { return fail(id, "Duplicate request id") }
            // The slot is taken before any asynchronous work, so the pool can't run more at once than announced.
            if let refusal = gate.reserve(id) { return fail(id, refusal) }
            active[id] = Task {
                await self.serve(frame, id: id)
                self.gate.release(id)
                if self.active[id] != nil { self.active.removeValue(forKey: id) }
            }
        case "attest":
            guard let nonce = frame["nonce"] as? String else { return }
            guard refreshProtection() else { socket?.cancel(with: .goingAway, reason: nil); return }
            if let attestation = try? Protection.attest(protection, nonce: nonce, worker: address, keyHex: keys.encryptionKeyHex, signer: keys.attestation, models: attestedModels, device: attestedDevice(on: socket)) {
                send(["t": "attestation", "attestation": attestation])
            }
        case "cancel":
            if let id = frame["id"] as? String {
                active.removeValue(forKey: id)?.cancel()
                deliveries.cancelled(id)
            }
        case "delivered":
            if let id = frame["id"] as? String { deliveries.delivered(id, running: active[id] != nil) }
        case "stats":
            if let stats = frame["stats"] as? [String: Any] { apply(stats) }
        case "error":
            status = .failed(frame["message"] as? String ?? "Pool error")
        default:
            break
        }
    }

    // MARK: serving

    private func fail(_ id: String, _ message: String) {
        send(["t": "response-error", "id": id, "message": message])
    }

    /// How this request's channel binding can be checked: on the trusted
    /// Channels contract for the RPC's chain (`--channels`, or the known
    /// deployment). Without an RPC, or with none for its chain, full requests
    /// are refused.
    private func channelCheck(channel: String, buyer: String) async -> ChannelCheck {
        guard !config.rpcURLs.isEmpty else { return .unavailable("This worker has no RPC to check request channels on, so it refuses buyer requests; start it with --rpc") }
        guard poolSeller != nil else { return .unavailable("Not joined to a pool yet; retry shortly") }
        if trustedChannels == nil {
            guard let chainId = try? await Chain(rpcURLs: config.rpcURLs, timeout: 2).chainId() else {
                return .unavailable("Could not read the chain id to check the request channel; retry shortly")
            }
            guard let address = TrustedChannels.address(chainId: chainId, override: config.channelsAddress) else {
                return .unavailable("No trusted Channels contract for chain \(chainId); start the worker with --channels")
            }
            trustedChannels = address
            trustedChainId = chainId
        }
        return .verify { [weak self] in
            guard let self else { return nil }
            return await self.channels.verdict(channel: channel, buyer: buyer)
        }
    }

    /// A channel this Mac served on ended: compare what the pool credited it there with the most
    /// the buyer's payments attributed to it (`trusted`). An honest pool settles an auth that pays
    /// at least that, so a shortfall means it settled an older payment and closed without the newer
    /// one. The pool's seller can still pay it from what the channel holds until that is released
    /// (WorkerPayment.closedChannelNote); this Mac sends no transaction. The figures must be for the
    /// Channels contract saved with the close (`parties.channels`), so the check needs nothing a buyer
    /// request sets up and holds after a restart. Returns whether the check ran (false when the credit
    /// could not be read, or not known to be for that contract).
    private func checkClosedChannel(_ channel: String, trusted: UInt64, parties: ClosingChannels.Parties) async -> Bool {
        let rpcURLs = config.rpcURLs
        guard !rpcURLs.isEmpty else { return true }
        let pool = parties.pool
        do {
            let chain = Chain(rpcURLs: rpcURLs, timeout: 2)
            guard let credit = try await chain.poolCredit(channel: channel, worker: address, pool: pool) else { return true }
            switch WorkerPayment.creditScope(credit.channels, channels: parties.channels) {
            case .unknown:
                log("could not read which Channels contract the pool settles on for closed channel \(channel.prefix(18))…; checking its credit again later")
                return false
            case .other:
                // Figures for another Channels contract's channel say nothing about this one, and never will.
                log("the pool settles on another Channels contract than closed channel \(channel.prefix(18))…'s, so what it credited this Mac there can't be read")
                return true
            case .same:
                break
            }
            guard credit.credited < trusted else { return true }
            let releaseAt = credit.held > 0 ? try await chain.heldReleaseAt(channel: channel, pool: pool, block: credit.block) : 0
            if let note = WorkerPayment.closedChannelNote(channel: channel, trusted: trusted, credited: credit.credited,
                                                          held: credit.held, releaseAt: releaseAt) {
                log(note)
            }
            return true
        } catch {
            log("could not read what the pool credited this Mac on closed channel \(channel.prefix(18))…: \(error.localizedDescription)")
            return false
        }
    }

    /// What the request's payment attributes to this Mac: 0 when it carries
    /// none, or one that does not verify (unsigned by the buyer, for another
    /// Channels contract, beyond the channel's reserve, or on a channel whose
    /// reserve is unknown: the buyer's own signed amount can't bound it).
    private func attributed(_ sealed: WorkerE2E.SealedRequest, channel: String, buyer: String) -> (attributed: UInt64, cumulative: UInt64) {
        guard let payment = sealed.payment, let chainId = trustedChainId, let channels = trustedChannels else { return (0, 0) }
        guard let deposit = channelDeposits[channel.lowercased()] else {
            log("ignoring the payment on channel \(channel.prefix(18))…: its on-chain reserve is unknown")
            return (0, 0)
        }
        do {
            let amount = try WorkerPayment.attributed(payment, channel: channel, buyer: buyer, worker: address,
                                                      deposit: deposit, chainId: chainId, channels: channels)
            return (amount, abiUInt64(payment.cumulativeAmount))
        } catch {
            log("ignoring the payment on channel \(channel.prefix(18))…: \(error.localizedDescription)")
            return (0, 0)
        }
    }

    /// What of `paid` the pool can still pay this Mac (WorkerPayment.redeemable), what the pool contract
    /// has credited it on the channel (`credited`, 0 when nothing on-chain counts: that is paid whatever
    /// payment the request carries), and a settlement check. The pool contract pays a worker from what a
    /// later settlement adds to the channel, then from what earlier settlements left unattributed, so
    /// attribution beyond what it already paid this Mac plus those two is credit nothing funds. Read with
    /// the settlement (one block): once a payment the buyer showed this Mac can no longer be paid in full
    /// (the channel settled past it crediting less, or another worker drew the held value it counted on),
    /// the answers it covered are owed again (WorkerPaymentLedger.reconcile). When the read fails the
    /// request is refused (retryable): attribution the pool may never pay must not clear this Mac's unpaid
    /// answers. A contract's figures count only once its code is a recognized AntseedColonyPool's
    /// (PoolCode), so the code is classified before any figure is read: a pool that is no contract (a
    /// seller paying workers from its own address) has nothing on-chain to check, so the signed attribution
    /// stands; any other contract may report credit it never pays (or have no such getters at all), so
    /// under one the payment pays for nothing and the request gets only the unpaid allowance; and until
    /// the check completes the request is refused (retryable). Returns why it is refused, or what the
    /// payment counts for.
    private func redeemable(channel: String, paid: (attributed: UInt64, cumulative: UInt64)) async -> Result<Counted, Refusal> {
        let rpcURLs = config.rpcURLs
        guard !rpcURLs.isEmpty, let pool = poolSeller else { return .success((paid.attributed, paid.cumulative, 0)) }
        let code = await poolCode.verdict(for: pool)
        let worker = address
        return await Self.redeemable(channel: channel, paid: paid, code: code, trustedChannels: trustedChannels, read: {
            try await Chain(rpcURLs: rpcURLs, timeout: 2).poolCredit(channel: channel, worker: worker, pool: pool)
        }, reconcile: { [weak self] credit in
            guard let self, self.payments.reconcile(channel: channel, settled: credit.settled, credited: credit.credited, held: credit.held) else { return }
            self.log("the pool can pay this Mac less on channel \(channel.prefix(18))… than the buyer signed; those answers are owed again")
        }, log: { [weak self] line in self?.log(line) })
    }

    /// What a request's payment counts for: what it attributes to this Mac as far as the pool can still pay
    /// it, the channel's cumulative amount it is signed at, and what the pool contract credited this Mac there.
    typealias Counted = (attributed: UInt64, cumulative: UInt64, credited: UInt64)

    /// `redeemable`'s rule for a request on `channel`, given the pool's code verdict (`code`, nil while unknown), the Channels contract
    /// this Mac checks payments on, and how to read the pool's credit (nil for an address with no contract)
    /// and reconcile the ledger with it.
    static func redeemable(channel: String, paid: (attributed: UInt64, cumulative: UInt64), code: PoolCode?, trustedChannels: String?,
                           read: () async throws -> Chain.PoolCredit?, reconcile: (Chain.PoolCredit) -> Void,
                           log: (String) -> Void) async -> Result<Counted, Refusal> {
        let signed: Counted = (paid.attributed, paid.cumulative, 0)
        switch code {
        case .verified?: break
        case .noContract?: return .success(signed)
        case .unverified?: return .success((0, paid.cumulative, 0))
        case .checking?, .unreadable?, nil: return .failure(Refusal("Could not check the pool's contract; retry shortly"))
        }
        let credit: Chain.PoolCredit
        do {
            guard let read = try await read() else { return .success(signed) }
            credit = read
        } catch {
            log("could not read the pool's credit on channel \(channel.prefix(18))…: \(error.localizedDescription)")
            return .failure(Refusal("Could not read the pool's settlement for this channel; retry shortly"))
        }
        // The pool keys credit by the Channels contract its registry names now: once that is no longer the
        // one this Mac checks payments on, this channel's figures read as never settled, so none count.
        guard let channels = trustedChannels, let current = credit.channels else {
            return .failure(Refusal("Could not read which Channels contract the pool settles on; retry shortly"))
        }
        guard credit.isFor(channels: channels) else {
            log("the pool settles on Channels contract \(current), not \(channels) that this Mac checks payments on; refusing paid requests")
            return .failure(Refusal("The pool settles on another Channels contract than the one this worker checks payments on"))
        }
        reconcile(credit)
        return .success((WorkerPayment.redeemable(attributed: paid.attributed, cumulative: paid.cumulative,
                                                  settled: credit.settled, credited: credit.credited, held: credit.held),
                         paid.cumulative, credit.credited))
    }

    /// Why a request is refused, retryably.
    struct Refusal: Error {
        let message: String
        init(_ message: String) { self.message = message }
    }

    private func serve(_ frame: [String: Any], id: String) async {
        let connection = socket
        guard frame["method"] as? String == WorkerE2E.routeMethod, frame["path"] as? String == WorkerE2E.routePath,
              let bodyB64 = frame["body"] as? String, let body = Data(base64Encoded: bodyB64) else {
            return fail(id, "Unsupported route")
        }
        guard WorkerE2E.isSealed(body) else { return fail(id, WorkerE2E.Failure.notEncrypted.localizedDescription) }
        // Everything up to admission reads only what is in the clear: a request this
        // worker refuses (its channel, its binding, a replay) is never decrypted.
        let sealed: WorkerE2E.SealedRequest
        do {
            sealed = try WorkerE2E.inspectRequest(body, workerAddress: address)
        } catch {
            return fail(id, error.localizedDescription)
        }
        guard let model, checkpoint != nil, let service = choice?.service, sealed.model == service, sharing else {
            return fail(id, "Not serving \(sealed.model)")
        }

        let check: ChannelCheck
        if let buyer = sealed.buyer, let channel = sealed.channel, !channel.allSatisfy({ $0 == "0" || $0 == "x" }) {
            check = await channelCheck(channel: channel, buyer: buyer)
        } else {
            check = .unavailable("No buyer binding") // never consulted: an unbound request is refused unless it is a pool check
        }
        // The channel and price this request's answer is owed on, once admitted: settled when it ends.
        var owed: (channel: String, price: WorkerPayment.Price)?
        var answered: (promptTokens: Int, cachedTokens: Int, completionTokens: Int)?
        defer {
            let cutOff = sentOutput.remove(id) != nil
            if let owed {
                if let answered, !Task.isCancelled {
                    // The pool took it whole, but the buyer may not have yet: owed once the pool says the
                    // buyer took its end, cut off when it cancels it first.
                    // Priced on the usage it sealed (EngineChat.Response.usage), cache hits at the cached price.
                    deliveries.sent(id, channel: owed.channel, cost: WorkerPayment.cost(promptTokens: answered.promptTokens, cachedTokens: answered.cachedTokens,
                                                                                       completionTokens: answered.completionTokens, price: owed.price))
                } else if answered != nil || cutOff {
                    // Output sent and then cut off (cancelled, failed, or the pool connection
                    // dropped): not owed, since the buyer never pays for an answer without its end,
                    // but counted, so cancelling each answer before it completes gets only a few.
                    payments.interrupted(channel: owed.channel)
                } else {
                    // Nothing reached the pool: nothing to pay for.
                    payments.released(channel: owed.channel)
                }
            }
            deliveries.finished(id)
        }
        // Pool checks are bounded by size here, before the body is even decrypted.
        var full = false
        var checkLimit = RequestGate.checkMaxTokens
        var promptLimit: Int?
        let free = RequestGate.isFree(prices[sealed.model])
        switch await gate.admit(buyer: sealed.buyer, channel: sealed.channel, poolCheck: frame["check"] as? Bool == true,
                                bodyBytes: sealed.bodyBytes, requestedMaxTokens: RequestGate.checkMaxTokens, check: check, free: free) {
        case .full:
            guard let channel = sealed.channel, let buyer = sealed.buyer, let price = prices[sealed.model], price.isChargeable else {
                return fail(id, "The pool declared no price for \(sealed.model), so this worker can't check it is paid")
            }
            // Paid before served: the buyer's signed payments must cover this Mac's earlier answers on the channel.
            let paid: Counted
            switch await redeemable(channel: channel, paid: attributed(sealed, channel: channel, buyer: buyer)) {
            case .success(let counted): paid = counted
            case .failure(let refusal): return fail(id, refusal.message)
            }
            guard let pool = poolSeller, let trusted = trustedChannels else { return fail(id, "Not joined to a pool yet; retry shortly") }
            // The parties let the channel be read for its end even when no further request comes (ClosingChannels).
            if let refused = payments.admit(channel: channel, parties: .init(buyer: buyer, pool: pool, channels: trusted),
                                            attributed: paid.attributed, cumulative: paid.cumulative, credited: paid.credited) {
                return fail(id, refused)
            }
            closingChannels.start()
            if let binding = sealed.binding, let expires = sealed.expires,
               let refused = gate.claimOnce(binding: binding, expires: Date(timeIntervalSince1970: TimeInterval(expires))) {
                payments.released(channel: channel)
                return fail(id, refused)
            }
            owed = (channel, price)
            full = true
        case .free:
            // Owed nothing, so it never enters the payment ledger: every free request shares the zero channel.
            guard let binding = sealed.binding, let expires = sealed.expires else { return fail(id, "Free requests must be signed by the buyer") }
            if let refused = gate.claimOnce(binding: binding, expires: Date(timeIntervalSince1970: TimeInterval(expires))) {
                return fail(id, refused)
            }
            full = true
        case .check(let limit):
            checkLimit = limit
            promptLimit = RequestGate.checkPromptTokens
        case .refused(let reason):
            return fail(id, reason)
        case .cancelled:
            return
        }
        // Cancelled, or the pool connection changed, while the channel was checked: don't start.
        guard !Task.isCancelled, socket === connection else { return }

        let opened: WorkerE2E.OpenedRequest
        do {
            opened = try WorkerE2E.decrypt(sealed, key: keys.encryption)
        } catch {
            return fail(id, error.localizedDescription)
        }
        log(opened.buyer.map { "decrypted request from buyer \($0.prefix(10))… (pool saw only ciphertext)" } ?? "pool check request")
        guard let request = try? JSONSerialization.jsonObject(with: opened.body) as? [String: Any] else {
            return fail(id, "Request body is not JSON")
        }
        let chat: [String: Any]
        let generation: (maxTokens: Int, temperature: Float, stream: Bool)
        do {
            chat = try EngineChat.fields(of: request)
            generation = try EngineChat.generation(of: request)
        } catch {
            // The buyer's request, not this worker, is at fault: answered, never billed, never failed over.
            return await refuse(id, status: 400, error.localizedDescription, sealer: opened.sealer, connection: connection)
        }
        // Taken: the pool now gives it the full first-byte deadline instead of failing over.
        send(["t": "accepted", "id": id], on: connection)

        let maxTokens = full ? generation.maxTokens : min(generation.maxTokens, checkLimit)
        do {
            guard let result = try await generateAndSend(id: id, model: model, service: service, chat: chat, maxTokens: maxTokens, promptLimit: promptLimit,
                                                         temperature: generation.temperature, stream: generation.stream,
                                                         sealer: opened.sealer, connection: connection) else { return }
            answered = (result.promptTokens, result.cachedTokens, result.completionTokens)
            let calls = result.toolCalls.isEmpty ? "" : " · \(result.toolCalls.count) tool call(s)"
            log("answered with TensorFold: \(result.promptTokens) in / \(result.completionTokens) out\(calls) · \(Int(result.tokensPerSecond)) tok/s · sealed for the buyer")
            requestStats()
        } catch let error as LocalModel.EngineError {
            guard case .promptTooLong = error else { return fail(id, error.localizedDescription) }
            // Checked before prefill and before any output: the buyer's request, not this worker, is at
            // fault. Answered, never billed; a failure here benched the Mac and sank the next requests too.
            await refuse(id, status: 400, error.localizedDescription, code: "context_length_exceeded", sealer: opened.sealer, connection: connection)
        } catch {
            fail(id, Task.isCancelled ? "cancelled" : error.localizedDescription)
        }
    }

    /// Runs the model and sends its answer, sealed for the buyer, streamed or whole. Returns the result
    /// only when the pool took the answer whole on the connection the request came in on and passes it
    /// on (a buffered one at most `maxBufferedAnswerBytes`). Any of the answer sent before that is
    /// recorded in `sentOutput`, so a cut-off answer counts against the channel (WorkerPaymentLedger.interrupted).
    private func generateAndSend(
        id: String,
        model: LocalModel,
        service: String,
        chat: [String: Any],
        maxTokens: Int,
        promptLimit: Int?,
        temperature: Float,
        stream: Bool,
        sealer: ResponseSealer,
        connection: URLSessionWebSocketTask?
    ) async throws -> LocalModel.Result? {
        let response = EngineChat.Response(id: "chatcmpl-\(UUID().uuidString.prefix(12).lowercased())",
                                           created: Int(Date().timeIntervalSince1970), model: service)
        defer { startedStreams.remove(id) }
        let result = try await model.generate(chat: chat, maxTokens: maxTokens, maxPromptTokens: promptLimit, temperature: temperature) { [weak self] output in
            guard stream else { return }
            await self?.startStream(id, connection: connection)
            guard let event = try? "data: " + jsonString(response.chunk(output)), let sealed = try? sealer.sealEvent(event, status: Self.streamStatus) else { return }
            await self?.sendOutput(id, sealed, connection: connection)
        }
        noteWitness(result.witness, from: model)
        let usage = EngineChat.Response.usage(result)
        let sent: Bool
        var oversize = false
        if stream {
            startStream(id, connection: connection)
            var tail = try sealer.sealEvent("data: " + jsonString(response.finish(result)), status: Self.streamStatus)
            tail += try sealer.sealEvent("data: " + jsonString(EngineChat.Response.usageEvent(usage)), status: Self.streamStatus, usage: usage)
            tail += try sealer.sealEvent("data: [DONE]", status: Self.streamStatus)
            tail += try sealer.finish(status: Self.streamStatus)
            sent = await sendChunks(tail, id: id, connection: connection)
            if sent { sentOutput.insert(id) }
        } else {
            let sealed = try sealer.sealBody(Data(try jsonString(response.completion(result)).utf8), status: 200, usage: usage)
            // Decided before sending: the pool discards a larger one whole, so it is never owed.
            oversize = sealed.count > Self.maxBufferedAnswerBytes
            sent = await sendBufferedBody(sealed, id: id, status: 200, connection: connection)
            if sent { sentOutput.insert(id) }
        }
        guard sent, await sendConfirmed(["t": "response-end", "id": id], on: connection), socket === connection else {
            log(sentOutput.contains(id)
                ? "the answer was cut off on its way to the pool; it counts as cut off, not owed"
                : "the answer could not be sent to the pool; it is not owed")
            return nil
        }
        if oversize {
            // The pool discards it whole, so its buyer receives none of it: like an answer that never left, it is not owed.
            sentOutput.remove(id)
            log("the answer is larger than the \(Self.maxBufferedAnswerBytes) bytes the pool passes on buffered; it is not owed")
            return nil
        }
        return result
    }

    /// Answers a request the worker can't serve as asked (a part or role the model
    /// can't read) with a sealed OpenAI error, before any inference. `message` can quote
    /// the decrypted request, so only the buyer reads it: the log and the pool get a fixed line.
    private func refuse(_ id: String, status: Int, _ message: String, code: String? = nil, sealer: ResponseSealer, connection: URLSessionWebSocketTask?) async {
        var detail: [String: Any] = ["message": message, "type": "invalid_request_error"]
        if let code { detail["code"] = code }
        let error: [String: Any] = ["error": detail]
        guard let body = try? jsonString(error), let sealed = try? sealer.sealBody(Data(body.utf8), status: status, usage: nil) else {
            return fail(id, "The worker could not seal its error answer")
        }
        log("refused a request the model can't serve as asked (\(code ?? "invalid_request_error"), HTTP \(status))")
        if await sendBufferedBody(sealed, id: id, status: status, connection: connection) {
            send(["t": "response-end", "id": id], on: connection)
        }
    }

    /// A whole (not streamed) sealed JSON answer: its response-start and its chunks, on `connection`.
    /// False when the connection didn't take all of it; nothing more is sent after a send that failed.
    @discardableResult
    private func sendBufferedBody(_ sealed: Data, id: String, status: Int, connection: URLSessionWebSocketTask?) async -> Bool {
        guard await sendConfirmed(["t": "response-start", "id": id, "status": status, "headers": ["content-type": "application/json"]], on: connection) else { return false }
        return await sendChunks(sealed, id: id, connection: connection)
    }

    /// `sealed` in bounded response-chunk frames (chunkFrames), in order; false once one didn't go.
    private func sendChunks(_ sealed: Data, id: String, connection: URLSessionWebSocketTask?) async -> Bool {
        for frame in Self.chunkFrames(sealed, id: id) {
            guard await sendConfirmed(frame, on: connection) else { return false }
        }
        return true
    }

    /// Sends one streamed output of `id`'s answer, recording that the buyer may now hold it.
    private func sendOutput(_ id: String, _ sealed: Data, connection: URLSessionWebSocketTask?) {
        guard connection === socket else { return }
        sentOutput.insert(id)
        send(["t": "response-chunk", "id": id, "data": sealed.base64EncodedString()], on: connection)
    }

    /// Starts a streamed answer once, at its first generated output: the pool keeps its first-byte deadline
    /// until response-start, so model startup and prefill get that allowance rather than the idle one.
    private func startStream(_ id: String, connection: URLSessionWebSocketTask?) {
        guard startedStreams.insert(id).inserted else { return }
        send(["t": "response-start", "id": id, "status": Self.streamStatus, "headers": ["content-type": "text/event-stream"]], on: connection)
    }

    // MARK: earnings

    private func requestStats() {
        send(["t": "stats-request", "id": UUID().uuidString])
    }

    private func apply(_ raw: [String: Any]) {
        func amount(_ key: String) -> UInt64 { UInt64(raw[key] as? String ?? "0") ?? 0 }
        stats = PoolStats(
            earnedToday: amount("earnedToday"), earnedLast7Days: amount("earnedLast7Days"), earnedTotal: amount("earnedTotal"),
            requestsTotal: raw["requestsTotal"] as? Int ?? 0,
            outputTokensTotal: raw["outputTokensTotal"] as? Int ?? 0, connectedSecondsLast7Days: raw["connectedSecondsLast7Days"] as? Int ?? 0
        )
    }

    private func startPolling() {
        Task {
            var tick = 0
            while true {
                requestStats()
                // A pending link waits on the owner's transaction; otherwise rewards change only as the pool settles.
                if payouts.pendingLink != nil || tick % 6 == 0 { payouts.refresh(pool: poolSeller) }
                tick += 1
                try? await Task.sleep(nanoseconds: 10_000_000_000)
            }
        }
    }
}

