import XCTest
@testable import AntseedMacWorker

final class WorkerStatusTests: XCTestCase {
    func testAPoolThatRefusesTheOfferedServiceIsAFailureNotSharing() {
        let refused = WorkerStatus.joined(sharing: true, service: "qwen", rejected: ["qwen"])
        guard case .failed(let message) = refused else { return XCTFail("expected a failure, got \(refused)") }
        XCTAssertTrue(message.contains("qwen"))
        XCTAssertEqual(WorkerStatus.joined(sharing: true, service: "qwen", rejected: []), .serving)
        XCTAssertEqual(WorkerStatus.joined(sharing: true, service: "qwen", rejected: ["other"]), .serving)
        // Offering nothing on purpose stays paused.
        XCTAssertEqual(WorkerStatus.joined(sharing: false, service: "qwen", rejected: []), .paused)
    }

    /// Pausing outlasts the app: a relaunch (at login, with a saved pool and a model that loads) reads
    /// the owner's switch from the data directory and offers the pool nothing until it is switched on.
    func testSharingSwitchedOffStaysOffAcrossLaunches() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let choice = ModelChoice(service: "qwen", model: "mlx-community/Qwen@" + String(repeating: "a", count: 40))
        XCTAssertTrue(SharingSetting.saved(in: directory), "sharing is on until the owner pauses it")
        try SharingSetting.save(true, in: directory)
        XCTAssertTrue(SharingSetting.saved(in: directory), "switching on when it already is changes nothing")

        try SharingSetting.save(false, in: directory)
        let relaunched = SharingSetting.saved(in: directory)
        XCTAssertFalse(relaunched)
        XCTAssertEqual(WorkerStatus.offered(sharing: relaunched, ownerUsing: false, loaded: true, choice: choice), [])
        XCTAssertEqual(WorkerStatus.welcomed(choice: choice, loaded: true, loadError: nil, sharing: relaunched, rejected: [], current: .connecting), .paused)

        try SharingSetting.save(true, in: directory)
        XCTAssertTrue(SharingSetting.saved(in: directory))
        XCTAssertEqual(WorkerStatus.offered(sharing: true, ownerUsing: false, loaded: true, choice: choice), ["qwen"])
        // The owner using the model withdraws it for the moment, whatever the switch says.
        XCTAssertEqual(WorkerStatus.offered(sharing: true, ownerUsing: true, loaded: true, choice: choice), [])
    }

    /// A saved model that fails to load at launch still joins the pool: its welcome lists the
    /// models to switch to, and the status keeps saying why the chosen one failed.
    func testAWelcomeAfterAFailedLoadKeepsTheErrorAndAWelcomeBeforeAChoicePicks() {
        let choice = ModelChoice(service: "qwen", model: "mlx-community/Qwen@" + String(repeating: "a", count: 40))
        XCTAssertEqual(WorkerStatus.welcomed(choice: choice, loaded: false, loadError: "Model failed to load: out of memory",
                                             sharing: true, rejected: [], current: .connecting),
                       .failed("Model failed to load: out of memory"))
        XCTAssertEqual(WorkerStatus.welcomed(choice: nil, loaded: false, loadError: nil, sharing: true, rejected: [], current: .connecting), .choosingModel)
        XCTAssertEqual(WorkerStatus.welcomed(choice: choice, loaded: true, loadError: nil, sharing: true, rejected: [], current: .connecting), .serving)
        // Still downloading: its progress stays.
        XCTAssertEqual(WorkerStatus.welcomed(choice: choice, loaded: false, loadError: nil, sharing: true, rejected: [], current: .loadingModel(DownloadProgress(done: 4, total: 10))), .loadingModel(DownloadProgress(done: 4, total: 10)))
    }

    /// Picking a model leaves the pool while it loads: a load that fails must join again, or the
    /// Mac stays off the pool with no list of models to switch to.
    func testAFailedModelLoadRejoinsThePoolAndASupersededOneLeavesItToTheNewerPick() {
        XCTAssertTrue(ModelLoad.loaded.rejoins)
        XCTAssertTrue(ModelLoad.failed.rejoins)
        XCTAssertFalse(ModelLoad.superseded.rejoins)
    }

    /// The app has no Dock icon: launched with a pool but no model (the join scripts), the window must
    /// open by itself or the model picker stays hidden behind the menu bar. A host launched with its model doesn't.
    func testTheWindowOpensAtLaunchUntilThereIsAModelToRun() {
        let pool = URL(string: "wss://pool.example/pool")!
        let choice = ModelChoice(service: "qwen", model: "mlx-community/Qwen@" + String(repeating: "a", count: 40))
        XCTAssertTrue(WorkerStatus.opensWindowAtLaunch(poolURL: nil, choice: nil))
        XCTAssertTrue(WorkerStatus.opensWindowAtLaunch(poolURL: nil, choice: choice))
        XCTAssertTrue(WorkerStatus.opensWindowAtLaunch(poolURL: pool, choice: nil))
        XCTAssertFalse(WorkerStatus.opensWindowAtLaunch(poolURL: pool, choice: choice))
    }

    func testTheWindowOpensWhenTheOwnerHasAModelToPickExceptOnAHost() {
        XCTAssertTrue(WorkerStatus.choosingModel.asksOwner(after: .connecting, modelFromCommandLine: false))
        XCTAssertFalse(WorkerStatus.choosingModel.asksOwner(after: .choosingModel, modelFromCommandLine: false))
        XCTAssertFalse(WorkerStatus.choosingModel.asksOwner(after: .connecting, modelFromCommandLine: true))
        XCTAssertFalse(WorkerStatus.serving.asksOwner(after: .connecting, modelFromCommandLine: false))
        XCTAssertFalse(WorkerStatus.loadingModel(nil).asksOwner(after: .choosingModel, modelFromCommandLine: false))
    }

    /// A pool refuses a Mac with no model running, so the app takes its list from the challenge and leaves.
    func testOnlyAMacWithARunningModelSaysHello() {
        let choice = ModelChoice(service: "qwen", model: "mlx-community/Qwen@" + String(repeating: "a", count: 40))
        XCTAssertEqual(WorkerStatus.challenged(choice: choice, loaded: true, loadError: nil, offers: [choice]), .hello)
        XCTAssertEqual(WorkerStatus.challenged(choice: nil, loaded: false, loadError: nil, offers: [choice]), .leave(.choosingModel))
        XCTAssertEqual(WorkerStatus.challenged(choice: nil, loaded: false, loadError: nil, offers: []), .load(.fallback))
        XCTAssertEqual(WorkerStatus.challenged(choice: choice, loaded: false, loadError: "Model failed to load: out of memory", offers: [choice]),
                       .leave(.failed("Model failed to load: out of memory")))
    }

    func testPanelShowsCentsOnceThereAreSomeAndFourDecimalsBelow() {
        XCTAssertEqual(usdShort(0), "$0.00")
        XCTAssertEqual(usdShort(9_527), "$0.0095")
        XCTAssertEqual(usdShort(1_234_567), "$1.23")
    }

    func testTheAntsMoodFollowsTheStatus() {
        XCTAssertEqual(Mascot.mood(.serving), "happy")
        XCTAssertEqual(Mascot.mood(.loadingModel(nil)), "think")
        XCTAssertEqual(Mascot.mood(.loadingModel(DownloadProgress(done: 1, total: 2))), "think")
        XCTAssertEqual(Mascot.mood(.choosingModel), "idle")
        XCTAssertEqual(Mascot.mood(.failed("x")), "oops")
    }
}
