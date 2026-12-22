import CryptoKit
import Foundation
import Security

/// Settings from the command line (or defaults), e.g.
/// `AntseedMacWorker --pool wss://pool.example:8790 --rpc https://… --channels 0x…`.
struct WorkerConfig {
    /// The pool to join: `--pool`, else the one the owner entered in the app; nil until there is one.
    var poolURL: URL?
    /// The service this Mac sells and the checkpoint behind it: `--service`/`--model`, else the owner's
    /// choice from the pool's pins (saved in the data directory); nil until there is one.
    var choice: ModelChoice?
    /// The model came from `--service`/`--model` (a host Mac run headless), not from the owner's pick.
    var modelFromCommandLine = false
    /// The TensorFold engine; `scripts/build-app.sh` bundles it.
    var engineURL = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/tensorfold/bin/tensorfold-native")
    /// RPCs that request channels (and the payout wallet) are read on, in the
    /// order tried: Base mainnet's default RPC and its fallbacks, unless `--rpc`
    /// names one (which replaces them all). Buyer requests are refused without
    /// one, so the pool can't buy work with made-up channels.
    var rpcURLs: [URL] = ([GeneratedContractAddresses.defaultRPC] + GeneratedContractAddresses.fallbackRPCs).compactMap(URL.init(string:))
    /// The AntseedChannels contract to check request channels on (default: the
    /// deployment for the RPC's chain; required on other chains, such as a local one).
    var channelsAddress: String?
    var dataDirectory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("AntseedMacWorker", isDirectory: true)
    /// Write PNG renderings of the dashboard here every few seconds.
    var snapshotDirectory: URL?
    /// How the pool lists this Mac: `--name`, else a generic label (the computer's own name often carries
    /// its owner's name).
    var name = "Mac"
    /// Send this Mac's serial number and hardware UUID in its attestation, so a pool that manages it through
    /// MDM can verify it with Apple: `--device-verification on`, or the `DeviceVerification` managed
    /// preference an MDM profile sets for `com.antseed.colony`. Off by default. Only the pool the Mac is
    /// enrolled with gets them (DeviceEnrollment).
    var shareDeviceIdentity = UserDefaults.standard.bool(forKey: "DeviceVerification")
    /// `--device-verification on` was given: the owner's consent for the pool joined at this launch,
    /// which becomes the enrolled one.
    var deviceVerificationConsent = false
    /// Append activity lines here.
    var logFile: URL?
    /// Sign a payout link for this wallet once joined (a Mac with no one at the
    /// screen); the code is also written to the log.
    var linkPayoutTo: String?
    /// The port of the owner's local endpoint (LocalAPI), instead of the saved one.
    var localPort: UInt16?

    /// Whether `modelId` is `repo@revision` with a full commit hash: an
    /// unpinned model could change under the service name the pool sells.
    static func isPinned(_ modelId: String) -> Bool {
        let parts = modelId.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false)
        guard parts.count == 2, parts[0].split(separator: "/").count == 2 else { return false }
        return parts[1].count == 40 && parts[1].allSatisfy(\.isHexDigit)
    }

    enum ConfigError: Error, LocalizedError, Equatable {
        case invalidPool(String)
        var errorDescription: String? {
            switch self {
            case .invalidPool(let value):
                "--pool \(value) is not a pool address this app joins: it needs wss://, or ws:// only to this Mac (127.0.0.1, localhost or ::1)."
            }
        }
    }

    /// Throws on a `--pool` that isn't one the app would join from its window (PoolAddress.parse),
    /// rather than falling back to the saved pool.
    static func fromCommandLine(_ arguments: [String] = CommandLine.arguments) throws -> WorkerConfig {
        var config = WorkerConfig()
        var service: String?
        var model: String?
        var iterator = arguments.dropFirst().makeIterator()
        while let flag = iterator.next() {
            guard let value = iterator.next() else { break }
            switch flag {
            case "--pool":
                guard let url = PoolAddress.parse(value) else { throw ConfigError.invalidPool(value) }
                config.poolURL = url
            case "--service": service = value
            case "--model": model = value
            case "--engine": config.engineURL = URL(fileURLWithPath: value)
            case "--rpc": config.rpcURLs = URL(string: value).map { [$0] } ?? []
            case "--channels": config.channelsAddress = value
            case "--data-dir": config.dataDirectory = URL(fileURLWithPath: value, isDirectory: true)
            case "--snapshot": config.snapshotDirectory = URL(fileURLWithPath: value, isDirectory: true)
            case "--name": config.name = value
            case "--log": config.logFile = URL(fileURLWithPath: value)
            case "--link-payout": config.linkPayoutTo = value
            case "--local-port": config.localPort = UInt16(value)
            case "--device-verification":
                config.shareDeviceIdentity = ["on", "true", "1", "yes"].contains(value.lowercased())
                config.deviceVerificationConsent = config.shareDeviceIdentity
            default: break
            }
        }
        if config.poolURL == nil { config.poolURL = PoolAddress.saved(in: config.dataDirectory) }
        if service != nil || model != nil {
            config.choice = ModelChoice(service: service ?? ModelChoice.fallback.service, model: model ?? ModelChoice.fallback.model)
            config.modelFromCommandLine = true
        } else {
            config.choice = ModelChoice.saved(in: config.dataDirectory)
        }
        return config
    }
}

/// The pool address the owner enters in the app, kept in the data directory.
enum PoolAddress {
    static let fileName = "pool"

    /// A pool the app may join from what the owner typed: `wss://`, or `ws://` only to this Mac
    /// (a pool on the same machine). Without a scheme, `wss://` is assumed. nil when it isn't one.
    static func parse(_ text: String) -> URL? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme = trimmed.contains("://") ? trimmed : "wss://" + trimmed
        guard let url = URL(string: withScheme), let host = url.host, !host.isEmpty else { return nil }
        switch url.scheme?.lowercased() {
        case "wss": return url
        case "ws": return ["127.0.0.1", "localhost", "::1"].contains(host.lowercased()) ? url : nil
        default: return nil
        }
    }

    static func saved(in directory: URL) -> URL? {
        guard let text = try? String(contentsOf: directory.appendingPathComponent(fileName), encoding: .utf8) else { return nil }
        return parse(text)
    }

    static func save(_ url: URL, in directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(url.absoluteString.utf8).write(to: directory.appendingPathComponent(fileName), options: .atomic)
    }
}

/// The pool a Mac enrolled for Apple device verification shares its serial number and hardware UUID
/// with, kept in the data directory. With device verification on, the first pool joined is enrolled
/// (or the one joined at a launch with `--device-verification on`); any other pool gets no identifier
/// until the owner shares them with that pool (`WorkerController.shareDeviceIdentityWithPool`).
enum DeviceEnrollment {
    static let fileName = "device-verification-pool"

    static func saved(in directory: URL) -> URL? {
        guard let text = try? String(contentsOf: directory.appendingPathComponent(fileName), encoding: .utf8) else { return nil }
        return PoolAddress.parse(text)
    }

    static func save(_ url: URL, in directory: URL) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(url.absoluteString.utf8).write(to: directory.appendingPathComponent(fileName), options: .atomic)
    }

    /// The enrolled pool once `pool` is joined, saved before it is used: `pool` itself when verification
    /// is on and the owner consented to it (`consent`) or no pool is enrolled yet, else `enrolled`.
    static func enroll(_ pool: URL?, enrolled: URL?, sharing: Bool, consent: Bool, in directory: URL) throws -> URL? {
        guard sharing, let pool, consent || enrolled == nil else { return enrolled }
        if let enrolled, same(enrolled, pool) { return enrolled }
        try save(pool, in: directory)
        return pool
    }

    /// Whether `a` and `b` are the same pool endpoint: the same scheme and host (ignoring case), effective
    /// port, and request target, the percent-encoded path and query exactly as sent (an empty path is
    /// sent as "/"). A shared ingress may route any other path or query to another pool, so each needs
    /// its own consent.
    static func same(_ a: URL, _ b: URL) -> Bool {
        func key(_ url: URL) -> [String?]? {
            guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
            let scheme = parts.scheme?.lowercased() ?? ""
            let port = parts.port ?? (scheme == "wss" || scheme == "https" ? 443 : 80)
            let path = parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
            return [scheme, parts.percentEncodedHost?.lowercased(), String(port), path, parts.percentEncodedQuery]
        }
        guard let left = key(a), let right = key(b) else { return false }
        return left == right
    }

    /// The identifiers go to the joined pool only when device verification is on and it is the enrolled one.
    static func shares(sharing: Bool, enrolled: URL?, joined: URL?) -> Bool {
        guard sharing, let enrolled, let joined else { return false }
        return same(enrolled, joined)
    }

    /// As `shares(sharing:enrolled:joined:)`, on a connection whose handshake ended at `connected`
    /// (PoolSocket.endpoint): only one to the enrolled endpoint itself gets the identifiers.
    static func shares(sharing: Bool, enrolled: URL?, joined: URL?, connected: URL?) -> Bool {
        guard shares(sharing: sharing, enrolled: enrolled, joined: joined), let enrolled, let connected else { return false }
        return same(enrolled, connected)
    }
}

/// The owner's sharing switch, kept in the data directory: a Mac switched to Paused stays paused
/// across launches (at login, say) until its owner switches sharing back on.
enum SharingSetting {
    static let pausedFileName = "sharing-paused"

    /// Whether sharing is on: true unless the owner paused it.
    static func saved(in directory: URL) -> Bool {
        !FileManager.default.fileExists(atPath: directory.appendingPathComponent(pausedFileName).path)
    }

    static func save(_ sharing: Bool, in directory: URL) throws {
        let file = directory.appendingPathComponent(pausedFileName)
        if sharing {
            do { try FileManager.default.removeItem(at: file) } catch CocoaError.fileNoSuchFile {}
        } else {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try Data().write(to: file, options: .atomic)
        }
    }
}

/// The worker's keys. The address key (identity and payout signer) is kept in
/// the data-protection keychain under this app's access group, so no other
/// process can read it; `keys.json` records which keychain item holds it and
/// its address. The decryption and attestation keys live in the Secure
/// Enclave: they never leave it, and their handles are kept in the same
/// keychain, so only this signed app can use them.
///
/// Unsigned development builds can't use the keychain: they keep the address
/// key and the handles in the 0600 key file instead, and attest
/// `keyAppBound: false`. A signed build never does: it refuses a key file that
/// holds the address key itself, and stops when its keychain can't be used.
struct WorkerKeys {
    let ethereum: EthereumKey
    let encryption: DecryptionKey
    let attestation: AttestationKey
    /// Only this signed app can use the decryption key.
    let appBound: Bool

    var encryptionKeyHex: String { encryption.publicKey.x963Representation.hex }
    var attestationKeyHex: String { attestation.publicKey.x963Representation.hex }

    /// `keys.json` fields: the keychain item that holds the address key, and that key's address.
    static let keychainAccountField = "ethereum-keychain"
    static let addressField = "address"

    enum LoadError: Error, LocalizedError {
        case damaged(URL, String)
        /// The key file names a keychain item that can't be used.
        case keychain(URL, String)
        /// A signed build whose keychain can't be used (the probe's status).
        case keychainUnavailable(URL, OSStatus)
        var errorDescription: String? {
            switch self {
            case .damaged(let url, let reason):
                "\(url.path) \(reason). It holds this Mac's worker identity (the address its earnings are credited to), so it was left untouched. Restore it from a backup, or move it aside to start over as a new worker."
            case .keychain(let url, let reason):
                "This Mac's worker identity (the address its earnings are credited to) is kept in the app's keychain, as \(url.path) records, but \(reason). The file and the keychain were left untouched. Run the signed Antseed Colony app, or move the file aside to start over as a new worker."
            case .keychainUnavailable(let url, let status):
                "Antseed Colony can't use its keychain (error \(status)), where it keeps this Mac's worker identity (the address its earnings are credited to), so it stopped without creating or changing that identity in \(url.deletingLastPathComponent().path). Log out of this Mac and back in (or restart it) so your login keychain unlocks, then open Antseed Colony again. If it keeps happening, delete the app and install it again from Antseed-Colony.dmg: a modified app loses its keychain access."
            }
        }
    }

    /// `keychain`: where the address key and the encryption and attestation key handles go, rather
    /// than the key file; nil without one. Only an unsigned development build goes on without it: a
    /// `signed` build (one with a team ID) stops first, `probeStatus` saying why, so a keychain that is
    /// locked or not provisioned never puts its identity in a file. Tests pass nil or a stand-in, so
    /// they never touch the app's keychain (not even to probe it).
    static func loadOrCreate(in directory: URL, keychain: KeyStore?, signed: Bool, probeStatus: OSStatus = errSecSuccess) throws -> WorkerKeys {
        let url = directory.appendingPathComponent("keys.json")
        guard keychain != nil || !signed else { throw LoadError.keychainUnavailable(url, probeStatus) }
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        // New keys only on a first launch: a file that exists but can't be read
        // or decoded is never replaced, since that would lose the worker identity.
        let firstLaunch = !fm.fileExists(atPath: url.path)
        var stored: [String: String] = [:]
        if !firstLaunch {
            let data: Data
            do { data = try Data(contentsOf: url) } catch { throw LoadError.damaged(url, "can't be read (\(error.localizedDescription))") }
            guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: String] else {
                throw LoadError.damaged(url, "is not a valid key file")
            }
            stored = object
        }
        var changed = false

        let ethereum = try addressKey(stored: &stored, changed: &changed, firstLaunch: firstLaunch, keychain: keychain, url: url)

        let appBound = keychain != nil
        func handle(_ name: String, create: () throws -> Data) throws -> Data {
            if let keychain {
                if let data = try keychain.load(name) { return data }
                let data = try create()
                try keychain.save(name, data, thisDeviceOnly: true)
                return data
            }
            if let b64 = stored[name], let data = Data(base64Encoded: b64) { return data }
            let data = try create()
            stored[name] = data.base64EncodedString()
            changed = true
            return data
        }

        let encryption: DecryptionKey
        let attestation: AttestationKey
        if SecureEnclave.isAvailable {
            let agreement = try handle("se-encryption") { try SecureEnclave.P256.KeyAgreement.PrivateKey().dataRepresentation }
            let signing = try handle("se-attestation") { try SecureEnclave.P256.Signing.PrivateKey().dataRepresentation }
            encryption = try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: agreement)
            attestation = AttestationKey(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: signing))
        } else {
            // No Secure Enclave (a VM): software keys, never reported as app-bound.
            let agreement = try handle("p256-encryption") { P256.KeyAgreement.PrivateKey().rawRepresentation }
            let signing = try handle("p256-attestation") { P256.Signing.PrivateKey().rawRepresentation }
            encryption = try P256.KeyAgreement.PrivateKey(rawRepresentation: agreement)
            attestation = AttestationKey(try P256.Signing.PrivateKey(rawRepresentation: signing))
        }

        if changed {
            try JSONSerialization.data(withJSONObject: stored).write(to: url, options: .atomic)
            try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        }
        return WorkerKeys(ethereum: ethereum, encryption: encryption, attestation: attestation, appBound: appBound && SecureEnclave.isAvailable)
    }

    /// The address key: from the keychain item the key file names (signed builds) or from the file
    /// (development builds), else new on a first launch. Never a new key in place of one the file
    /// says exists.
    private static func addressKey(stored: inout [String: String], changed: inout Bool, firstLaunch: Bool,
                                   keychain: KeyStore?, url: URL) throws -> EthereumKey {
        if let account = stored[keychainAccountField] {
            guard let keychain else { throw LoadError.keychain(url, "this build can't open that keychain (a development build)") }
            guard stored["ethereum"] == nil else { throw LoadError.keychain(url, "the file also holds an address key") }
            let raw: Data?
            do { raw = try keychain.load(account) } catch { throw LoadError.keychain(url, "the keychain can't be read (\(error.localizedDescription))") }
            guard let raw else { throw LoadError.keychain(url, "the keychain no longer holds it") }
            guard let key = try? EthereumKey(privateKey: raw), key.address.lowercased() == stored[addressField]?.lowercased() else {
                throw LoadError.keychain(url, "the keychain holds another key than the one for \(stored[addressField] ?? "the recorded address")")
            }
            return key
        }

        if let hex = stored["ethereum"] {
            // Only a development build keeps the address key in the file.
            guard keychain == nil else { throw LoadError.damaged(url, "holds a development build's address key, which the signed app keeps only in its keychain") }
            guard let raw = try? Data(hexString: hex), let key = try? EthereumKey(privateKey: raw) else {
                throw LoadError.damaged(url, "holds an invalid address key")
            }
            return key
        }

        guard firstLaunch else { throw LoadError.damaged(url, "has no address key") }
        let (key, raw) = try EthereumKey.generate()
        if let keychain {
            try saveToKeychain(raw, address: key.address, keychain: keychain, stored: &stored)
        } else {
            stored["ethereum"] = raw.hex
        }
        changed = true
        return key
    }

    /// Saves the address key under a new keychain item and records it in the file's fields, only once
    /// the keychain gives back the same bytes. The item is new for each data directory, so two data
    /// directories never share an identity, and is not tied to this device, so the identity can move
    /// with the owner's other keychain items.
    private static func saveToKeychain(_ raw: Data, address: String, keychain: KeyStore, stored: inout [String: String]) throws {
        let account = "ethereum-" + UUID().uuidString.lowercased()
        try keychain.save(account, raw, thisDeviceOnly: false)
        guard try keychain.load(account) == raw else { throw Keychain.KeychainError(status: errSecDecode) }
        stored[keychainAccountField] = account
        stored[addressField] = address
    }
}

/// Where the worker keeps keys outside its key file: the app's keychain, or a stand-in in tests.
protocol KeyStore {
    func load(_ account: String) throws -> Data?
    /// Adds a new item. `thisDeviceOnly`: never restored onto another Mac (the Secure Enclave handles,
    /// which work only on this one).
    func save(_ account: String, _ data: Data, thisDeviceOnly: Bool) throws
}

/// Generic-password items in the data-protection keychain, under the app's
/// default access group (`keychain-access-groups` entitlement).
struct Keychain: KeyStore {
    private static let service = "com.antseed.macworker.keys"

    /// This app's keychain, or nil when it can't be used: the app lacks the entitlement (development
    /// builds), or the keychain is locked or not provisioned (`probeStatus` says which).
    static var app: KeyStore? { available ? Keychain() : nil }

    private static func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true,
        ]
    }

    /// What a test write to the keychain answered. Lookups succeed without the
    /// entitlement, so this probes with a write.
    static let probeStatus: OSStatus = {
        var probe = query("probe")
        probe[kSecValueData as String] = Data()
        let status = SecItemAdd(probe as CFDictionary, nil)
        SecItemDelete(query("probe") as CFDictionary)
        return status
    }()

    /// Whether the probe could write: false without the entitlement (development builds), and when
    /// the keychain is locked or not provisioned.
    static var available: Bool { probeStatus == errSecSuccess || probeStatus == errSecDuplicateItem }

    func load(_ account: String) throws -> Data? {
        var q = Self.query(account)
        q[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return result as? Data
    }

    func save(_ account: String, _ data: Data, thisDeviceOnly: Bool) throws {
        var q = Self.query(account)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = thisDeviceOnly ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleAfterFirstUnlock
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    struct KeychainError: Error, LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "Keychain error \(status)" }
    }
}
