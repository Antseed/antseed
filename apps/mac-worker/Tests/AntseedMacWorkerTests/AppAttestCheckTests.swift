import Foundation
import XCTest
@testable import AntseedMacWorker

final class AppAttestCheckTests: XCTestCase {
    private struct FakeService: AppAttestCheck.Service {
        var isSupported = true
        var keyId: String? = "key-1"
        var attestation: Data? = Data(count: 5)
        var error: Error? = NSError(domain: "com.apple.devicecheck.error", code: 2, userInfo: [NSLocalizedDescriptionKey: "invalid input"])

        func generateKey(completionHandler: @escaping (String?, Error?) -> Void) {
            DispatchQueue.global().async { completionHandler(keyId, keyId == nil ? error : nil) }
        }

        func attestKey(_ keyId: String, clientDataHash: Data, completionHandler: @escaping (Data?, Error?) -> Void) {
            XCTAssertEqual(clientDataHash.count, 32)
            DispatchQueue.global().async { completionHandler(attestation, attestation == nil ? error : nil) }
        }
    }

    private func output(_ service: FakeService) -> (Bool, [String]) {
        var lines: [String] = []
        let ok = AppAttestCheck.run(service) { lines.append($0) }
        return (ok, lines)
    }

    func testRequestedOnlyByTheFlag() {
        XCTAssertTrue(AppAttestCheck.requested(["app", "--app-attest-check"]))
        XCTAssertFalse(AppAttestCheck.requested(["app", "--pool", "ws://x"]))
        XCTAssertFalse(AppAttestCheck.requested(["--app-attest-check"]), "the executable path is not a flag")
    }

    func testPrintsKeyIdAndAttestationSize() {
        let (ok, lines) = output(FakeService())
        XCTAssertTrue(ok)
        XCTAssertEqual(lines, ["isSupported: true", "keyId: key-1", "attestation: 5 bytes"])
    }

    func testStopsWhenUnsupported() {
        let (ok, lines) = output(FakeService(isSupported: false))
        XCTAssertFalse(ok)
        XCTAssertEqual(lines, ["isSupported: false"])
    }

    func testPrintsTheExactError() {
        let (ok, lines) = output(FakeService(attestation: nil))
        XCTAssertFalse(ok)
        XCTAssertEqual(lines.last, "attestKey failed: com.apple.devicecheck.error 2: invalid input (DCError invalidInput)")
    }
}
