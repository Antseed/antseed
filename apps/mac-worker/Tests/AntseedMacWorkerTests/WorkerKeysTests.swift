import CryptoKit
import Security
import XCTest
@testable import AntseedMacWorker

final class WorkerKeysTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("antseed-keys-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        let file = directory.appendingPathComponent("keys.json")
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        try? FileManager.default.removeItem(at: directory)
    }

    /// File-only: a test stays in its temporary directory and never reaches the app's keychain.
    private func load(_ keychain: KeyStore? = nil) throws -> WorkerKeys { try WorkerKeys.loadOrCreate(in: directory, keychain: keychain, signed: false) }

    private var keyFile: URL { directory.appendingPathComponent("keys.json") }

    private func storedFields() throws -> [String: String] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: keyFile)) as? [String: String])
    }

    private func assertRefusedAndUntouched(_ contents: Data, keychain: KeyStore? = nil, file: StaticString = #filePath, line: UInt = #line) throws {
        let url = directory.appendingPathComponent("keys.json")
        try contents.write(to: url)
        XCTAssertThrowsError(try load(keychain), file: file, line: line) { error in
            XCTAssertTrue(error.localizedDescription.contains("left untouched"), file: file, line: line)
        }
        XCTAssertEqual(try Data(contentsOf: url), contents, "the damaged file is preserved", file: file, line: line)
    }

    func testMalformedKeyFileIsNotOverwritten() throws {
        try assertRefusedAndUntouched(Data("{\"ethereum\": \"0x12".utf8))
        try assertRefusedAndUntouched(Data("[1, 2, 3]".utf8))
        try assertRefusedAndUntouched(Data("{\"se-encryption\": \"AAAA\"}".utf8)) // no address key
        try assertRefusedAndUntouched(Data("{\"ethereum\": \"zz\"}".utf8))
        // The same with a keychain: a damaged file is never taken for a first launch.
        try assertRefusedAndUntouched(Data("[1, 2, 3]".utf8), keychain: MemoryKeychain())
        try assertRefusedAndUntouched(Data("{\"se-encryption\": \"AAAA\"}".utf8), keychain: MemoryKeychain())
    }

    func testUnreadableKeyFileIsNotOverwritten() throws {
        let url = directory.appendingPathComponent("keys.json")
        let contents = Data("{\"ethereum\": \"\(String(repeating: "11", count: 32))\"}".utf8)
        try contents.write(to: url)
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: url.path)
        XCTAssertThrowsError(try load())
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        XCTAssertEqual(try Data(contentsOf: url), contents)
    }

    /// A signed build whose keychain can't be used stops before touching the data directory: it never
    /// writes its address key to a file, on a first launch or a later one.
    func testASignedBuildWithoutItsKeychainStopsWithoutWritingAKey() throws {
        XCTAssertThrowsError(try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: true, probeStatus: errSecInteractionNotAllowed)) { error in
            guard case WorkerKeys.LoadError.keychainUnavailable(_, let status) = error else { return XCTFail("\(error)") }
            XCTAssertEqual(status, errSecInteractionNotAllowed)
            XCTAssertTrue(error.localizedDescription.contains("without creating or changing that identity"))
            XCTAssertTrue(error.localizedDescription.contains("open Antseed Colony again"), "it says how to recover")
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: keyFile.path))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), [])

        // A signed build's existing identity stays as it was too.
        let keychain = MemoryKeychain()
        let first = try WorkerKeys.loadOrCreate(in: directory, keychain: keychain, signed: true)
        let saved = try Data(contentsOf: keyFile)
        XCTAssertThrowsError(try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: true, probeStatus: errSecNotAvailable))
        XCTAssertEqual(try Data(contentsOf: keyFile), saved)
        XCTAssertNil(try storedFields()["ethereum"], "the address key is only in the keychain")
        XCTAssertEqual(try WorkerKeys.loadOrCreate(in: directory, keychain: keychain, signed: true).ethereum.address, first.ethereum.address)
    }

    /// Only an unsigned development build keeps its address key in the key file.
    func testOnlyAnUnsignedBuildKeepsItsKeyInTheFile() throws {
        let keys = try WorkerKeys.loadOrCreate(in: directory, keychain: nil, signed: false, probeStatus: errSecMissingEntitlement)
        XCTAssertFalse(keys.appBound)
        XCTAssertNotNil(try storedFields()["ethereum"])
    }

    func testFirstLaunchCreatesAndKeepsTheIdentity() throws {
        let first = try load()
        let again = try load()
        XCTAssertEqual(first.ethereum.address, again.ethereum.address)
        XCTAssertEqual(first.encryptionKeyHex, again.encryptionKeyHex)
        XCTAssertEqual(first.attestationKeyHex, again.attestationKeyHex)
        // Every key is in the file, so none went to the keychain.
        XCTAssertFalse(first.appBound)
        let stored = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("keys.json"))) as? [String: String])
        XCTAssertEqual(stored.keys.filter { $0.hasSuffix("-encryption") || $0.hasSuffix("-attestation") }.count, 2)
    }

    // MARK: the address key in the keychain

    private let plaintextKey = String(repeating: "11", count: 32)

    func testASignedBuildRefusesAKeyFileHoldingTheAddressKey() throws {
        let contents = Data("{\"ethereum\": \"\(plaintextKey)\"}".utf8)
        try assertRefusedAndUntouched(contents, keychain: MemoryKeychain())
        // Beside a keychain item, too.
        try FileManager.default.removeItem(at: keyFile)
        let keychain = MemoryKeychain()
        _ = try load(keychain)
        var stored = try storedFields()
        stored["ethereum"] = plaintextKey
        let both = try JSONSerialization.data(withJSONObject: stored)
        try both.write(to: keyFile)
        XCTAssertThrowsError(try load(keychain))
        XCTAssertEqual(try Data(contentsOf: keyFile), both)
    }

    func testAFirstLaunchFailsWhenTheKeychainDoesNotKeepTheAddressKey() throws {
        let garbled = MemoryKeychain()
        garbled.garbleReads = true
        XCTAssertThrowsError(try load(garbled))
        let refusing = MemoryKeychain()
        refusing.refuseSaves = true
        XCTAssertThrowsError(try load(refusing))
        XCTAssertFalse(FileManager.default.fileExists(atPath: keyFile.path), "no identity is recorded that the keychain doesn't hold")
    }

    func testNeverReplacesAnIdentityTheKeychainNoLongerHolds() throws {
        let first = try load(MemoryKeychain())
        let contents = try Data(contentsOf: keyFile)
        XCTAssertThrowsError(try load(MemoryKeychain())) { error in
            XCTAssertTrue(error.localizedDescription.contains("no longer holds it"), error.localizedDescription)
            XCTAssertTrue(error.localizedDescription.contains("left untouched"), error.localizedDescription)
        }
        XCTAssertEqual(try Data(contentsOf: keyFile), contents)
        XCTAssertEqual(try storedFields()[WorkerKeys.addressField], first.ethereum.address)
    }

    func testADevelopmentBuildRefusesAKeychainHeldIdentity() throws {
        _ = try load(MemoryKeychain())
        let contents = try Data(contentsOf: keyFile)
        XCTAssertThrowsError(try load(nil)) { error in
            XCTAssertTrue(error.localizedDescription.contains("development build"), error.localizedDescription)
        }
        XCTAssertEqual(try Data(contentsOf: keyFile), contents, "never a new identity in place of the keychain's")
    }

    func testRefusesAKeychainItemForAnotherAddress() throws {
        let keychain = MemoryKeychain()
        _ = try load(keychain)
        var stored = try storedFields()
        let account = try XCTUnwrap(stored[WorkerKeys.keychainAccountField])
        keychain.items[account] = try Data(hexString: plaintextKey)
        stored[WorkerKeys.addressField] = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        try JSONSerialization.data(withJSONObject: stored).write(to: keyFile)
        XCTAssertThrowsError(try load(keychain))
    }

    func testFirstLaunchWithAKeychainWritesNoKeyToTheFile() throws {
        let keychain = MemoryKeychain()
        let first = try load(keychain)
        XCTAssertNil(try storedFields()["ethereum"])
        XCTAssertEqual(try load(keychain).ethereum.address, first.ethereum.address)
        XCTAssertEqual(first.appBound, SecureEnclave.isAvailable)
        XCTAssertEqual(keychain.items.count, 3, "the address key and both key handles")
        XCTAssertEqual(keychain.portable.values.filter { !$0 }.count, 2, "the handles work only on this Mac")
    }

    func testEachDataDirectoryHasItsOwnIdentity() throws {
        let keychain = MemoryKeychain()
        let first = try load(keychain)
        let other = directory.appendingPathComponent("other", isDirectory: true)
        let second = try WorkerKeys.loadOrCreate(in: other, keychain: keychain, signed: false)
        XCTAssertNotEqual(first.ethereum.address, second.ethereum.address)
    }
}

/// The app's keychain, in memory.
private final class MemoryKeychain: KeyStore {
    var items: [String: Data] = [:]
    var portable: [String: Bool] = [:]
    /// Reads give back other bytes than were saved.
    var garbleReads = false
    var refuseSaves = false

    func load(_ account: String) throws -> Data? {
        guard let data = items[account] else { return nil }
        return garbleReads ? Data(data.map { $0 ^ 0xff }) : data
    }

    func save(_ account: String, _ data: Data, thisDeviceOnly: Bool) throws {
        if refuseSaves { throw Keychain.KeychainError(status: errSecNotAvailable) }
        guard items[account] == nil else { throw Keychain.KeychainError(status: errSecDuplicateItem) }
        items[account] = data
        portable[account] = !thisDeviceOnly
    }
}
