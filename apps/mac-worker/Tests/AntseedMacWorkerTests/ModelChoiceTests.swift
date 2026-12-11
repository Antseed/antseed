import XCTest
@testable import AntseedMacWorker

final class ModelChoiceTests: XCTestCase {
    private let commit = String(repeating: "a", count: 40)

    func testOffersOnlyPinsToAFullCommitAndDropsTheDigest() {
        let offers = ModelChoice.offers(from: [
            "qwen3.5-9b": "mlx-community/Qwen3.5-9B-MLX-4bit@\(commit)#\(String(repeating: "b", count: 64))",
            "qwen3.5-2b": "mlx-community/Qwen3.5-2B-MLX-4bit@\(commit)",
            "branch": "mlx-community/Some-Model@main",
        ])
        XCTAssertEqual(offers, [
            ModelChoice(service: "qwen3.5-2b", model: "mlx-community/Qwen3.5-2B-MLX-4bit@\(commit)"),
            ModelChoice(service: "qwen3.5-9b", model: "mlx-community/Qwen3.5-9B-MLX-4bit@\(commit)"),
        ])
        XCTAssertEqual(offers.first?.displayName, "Qwen3.5-2B-MLX-4bit")
    }

    func testKeepsTheChoiceAcrossLaunchesAndTheCommandLineOverridesIt() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertNil(try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path]).choice)
        let picked = ModelChoice(service: "qwen3.5-9b", model: "mlx-community/Qwen3.5-9B-MLX-4bit@\(commit)")
        try picked.save(in: directory)
        XCTAssertEqual(try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path]).choice, picked)
        let override = try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path, "--model", "org/repo@\(commit)"]).choice
        XCTAssertEqual(override, ModelChoice(service: ModelChoice.fallback.service, model: "org/repo@\(commit)"))
        // Only a model on the command line (a host run headless) keeps the window from opening by itself.
        XCTAssertFalse(try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path]).modelFromCommandLine)
        XCTAssertTrue(try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path, "--model", "org/repo@\(commit)"]).modelFromCommandLine)
        XCTAssertTrue(try WorkerConfig.fromCommandLine(["app", "--data-dir", directory.path, "--service", "qwen3.5-9b"]).modelFromCommandLine)
    }

    func testFitsWhenTheWeightsTakeAtMostHalfTheMemory() {
        XCTAssertTrue(ModelSize.fits(8 << 30, memory: 16 << 30))
        XCTAssertFalse(ModelSize.fits(9 << 30, memory: 16 << 30))
        XCTAssertTrue(ModelSize.fits(24 << 30, memory: 48 << 30))
        XCTAssertFalse(ModelSize.fits(25 << 30, memory: 48 << 30))
    }

    func testALargeMacFitsAllButTheReserve() {
        XCTAssertTrue(ModelSize.fits(40 << 30, memory: 64 << 30))
        XCTAssertFalse(ModelSize.fits(41 << 30, memory: 64 << 30))
        XCTAssertTrue(ModelSize.fits(104 << 30, memory: 128 << 30))
        XCTAssertFalse(ModelSize.fits(105 << 30, memory: 128 << 30))
    }

    /// Sizes from the Hugging Face API are checked before they are summed or shown: anything but a
    /// nonnegative integer, a sum that overflows, or a total too large to format is unknown, never a crash.
    func testOutOfRangeModelSizesAreUnknown() throws {
        let json = { (text: String) throws -> [[String: Any]] in
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [[String: Any]])
        }
        XCTAssertEqual(ModelSize.total(of: try json(#"[{"size": 1000}, {"size": 24}]"#)), 1024)
        XCTAssertEqual(ModelSize.total(of: []), 0)
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": 1}, {"size": -1}]"#)))
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": 1.5}]"#)))
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": true}]"#)))
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": "10"}]"#)))
        XCTAssertNil(ModelSize.total(of: try json(#"[{"rfilename": "a"}]"#)))
        // Each fits in UInt64, the sum does not.
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": 18446744073709551615}, {"size": 1}]"#)))
        // The sum fits in UInt64 but not in the formatter's Int64.
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": 9223372036854775807}, {"size": 1}]"#)))
        XCTAssertNil(ModelSize.total(of: try json(#"[{"size": 100000000000000000000000}]"#)))
        XCTAssertEqual(ModelSize.label(UInt64.max), "Size unknown")
        XCTAssertFalse(ModelSize.label(UInt64(Int64.max)).isEmpty)
    }
}
