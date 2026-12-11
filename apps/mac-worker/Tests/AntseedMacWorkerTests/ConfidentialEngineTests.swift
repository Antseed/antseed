import Darwin
import XCTest
@testable import AntseedMacWorker

/// The real engine, started as the app starts it: on the socket the app passed it, in confidential mode.
/// Opt-in, since it needs a TensorFold build with `--listen-fd` and `--confidential` and a cached model:
/// `ANTSEED_TEST_ENGINE=<tensorfold-native> ANTSEED_TEST_MODEL=<repo@revision> swift test --filter ConfidentialEngineTests`.
final class ConfidentialEngineTests: XCTestCase {
    func testServesOnlyThisAppOnTheSocketItPassed() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let enginePath = environment["ANTSEED_TEST_ENGINE"], let modelId = environment["ANTSEED_TEST_MODEL"] else {
            throw XCTSkip("set ANTSEED_TEST_ENGINE and ANTSEED_TEST_MODEL")
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let model = LocalModel(modelId: modelId, engine: URL(fileURLWithPath: enginePath), directory: directory, engineRequirement: nil)
        let checkpoint = try await model.load { _ in }
        XCTAssertNotNil(checkpoint.witness, "the execution witness answers over the passed socket")
        do {
            try await checkServesOnlyThisApp(model, directory: directory)
        } catch {
            await model.stop()
            throw error
        }
        await model.stop()
    }

    private func checkServesOnlyThisApp(_ model: LocalModel, directory: URL) async throws {
        let socket = try await model.engineSocket()
        let reply = try await socket.send("GET", "/v1/models")
        reply.close()
        XCTAssertEqual(reply.status, 200)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent("engine.key").path), "no key file")

        // Any other process, even this user's, is turned away.
        let curl = Process()
        curl.executableURL = URL(fileURLWithPath: "/usr/bin/curl")
        curl.arguments = ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5", "--unix-socket", socket.path, "http://localhost/v1/models"]
        let out = Pipe()
        curl.standardOutput = out
        try curl.run()
        curl.waitUntilExit()
        let code = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        XCTAssertNotEqual(code, "200", "another process got an answer from the engine")
    }
}
