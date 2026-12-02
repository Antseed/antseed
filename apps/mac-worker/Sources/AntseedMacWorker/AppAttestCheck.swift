import CryptoKit
import DeviceCheck
import Foundation

/// `--app-attest-check`: a diagnostic launch that tries Apple App Attest once and exits,
/// without starting the menu bar app. Prints whether the service is supported and, if so,
/// the new key's id and the attestation object's size, or the exact error.
enum AppAttestCheck {
    static let flag = "--app-attest-check"
    /// A fixed client data hash: the check proves only that attestation works, not freshness.
    static let clientDataHash = Data(SHA256.hash(data: Data("antseed-colony-app-attest-check".utf8)))

    protocol Service {
        var isSupported: Bool { get }
        func generateKey(completionHandler: @escaping (String?, Error?) -> Void)
        func attestKey(_ keyId: String, clientDataHash: Data, completionHandler: @escaping (Data?, Error?) -> Void)
    }

    static func requested(_ arguments: [String] = CommandLine.arguments) -> Bool {
        arguments.dropFirst().contains(flag)
    }

    /// Runs the check and exits when the flag is present; returns otherwise.
    static func runIfRequested() {
        guard requested() else { return }
        let ok = run(DCAppAttestService.shared) { print($0); fflush(stdout) }
        exit(ok ? 0 : 1)
    }

    /// True when a key was generated and attested. Blocks until Apple answers.
    static func run(_ service: Service, print: (String) -> Void) -> Bool {
        print("isSupported: \(service.isSupported)")
        guard service.isSupported else { return false }
        let done = DispatchSemaphore(value: 0)
        var keyId: String?
        var failure: Error?
        service.generateKey { id, error in
            keyId = id
            failure = error
            done.signal()
        }
        done.wait()
        guard let keyId else {
            print("generateKey failed: \(describe(failure))")
            return false
        }
        print("keyId: \(keyId)")
        var attestation: Data?
        service.attestKey(keyId, clientDataHash: clientDataHash) { object, error in
            attestation = object
            failure = error
            done.signal()
        }
        done.wait()
        guard let attestation else {
            print("attestKey failed: \(describe(failure))")
            return false
        }
        print("attestation: \(attestation.count) bytes")
        return true
    }

    /// DCError.Code's cases (an imported enum prints only its raw value).
    static let dcErrorNames = [0: "unknownSystemFailure", 1: "featureUnsupported", 2: "invalidInput",
                               3: "invalidKey", 4: "serverUnavailable"]

    static func describe(_ error: Error?) -> String {
        guard let error else { return "no result and no error" }
        let ns = error as NSError
        var text = "\(ns.domain) \(ns.code): \(ns.localizedDescription)"
        if ns.domain == DCError.errorDomain, let name = dcErrorNames[ns.code] { text += " (DCError \(name))" }
        if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError {
            text += "; underlying \(underlying.domain) \(underlying.code): \(underlying.localizedDescription)"
        }
        return text
    }
}

extension DCAppAttestService: AppAttestCheck.Service {}
