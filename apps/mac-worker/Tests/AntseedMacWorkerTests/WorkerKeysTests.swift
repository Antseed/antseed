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
    private func load(_ keychain: KeyStore? = nil) throws -> WorkerKeys { try WorkerKeys.loadOrCreate(in: directory, keychain: keychain) }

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

    func testMovesAPlaintextAddressKeyIntoTheKeychain() throws {
        try Data("{\"ethereum\": \"\(plaintextKey)\"}".utf8).write(to: keyFile)
        let expected = try EthereumKey(privateKey: try Data(hexString: plaintextKey)).address
        let keychain = MemoryKeychain()

        let keys = try load(keychain)
        XCTAssertEqual(keys.ethereum.address, expected, "the same identity, now from the keychain")
        let stored = try storedFields()
        XCTAssertNil(stored["ethereum"], "no plaintext copy is left in the file")
        XCTAssertFalse(String(decoding: try Data(contentsOf: keyFile), as: UTF8.self).contains(plaintextKey))
        let account = try XCTUnwrap(stored[WorkerKeys.keychainAccountField])
        XCTAssertEqual(stored[WorkerKeys.addressField], expected)
        XCTAssertEqual(keychain.items[account], try Data(hexString: plaintextKey))
        XCTAssertEqual(keychain.portable[account], true, "the identity is not pinned to this Mac like the Secure Enclave handles")
        XCTAssertEqual(try load(keychain).ethereum.address, expected)
    }

    func testKeepsThePlaintextKeyWhenTheKeychainDoesNotGiveItBack() throws {
        let contents = Data("{\"ethereum\": \"\(plaintextKey)\"}".utf8)
        try contents.write(to: keyFile)
        let keychain = MemoryKeychain()
        keychain.garbleReads = true
        XCTAssertThrowsError(try load(keychain))
        XCTAssertEqual(try Data(contentsOf: keyFile), contents, "the only copy that reads back stays in the file")
    }

    func testKeepsThePlaintextKeyWhenTheKeychainRefusesIt() throws {
        let contents = Data("{\"ethereum\": \"\(plaintextKey)\"}".utf8)
        try contents.write(to: keyFile)
        let keychain = MemoryKeychain()
        keychain.refuseSaves = true
        XCTAssertThrowsError(try load(keychain))
        XCTAssertEqual(try Data(contentsOf: keyFile), contents)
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

    func testALeftoverPlaintextCopyIsDroppedOnlyWhenItIsTheSameKey() throws {
        let keychain = MemoryKeychain()
        _ = try load(keychain)
        var stored = try storedFields()
        let account = try XCTUnwrap(stored[WorkerKeys.keychainAccountField])
        stored["ethereum"] = String(repeating: "22", count: 32)
        let conflicting = try JSONSerialization.data(withJSONObject: stored)
        try conflicting.write(to: keyFile)
        XCTAssertThrowsError(try load(keychain))
        XCTAssertEqual(try Data(contentsOf: keyFile), conflicting)

        stored["ethereum"] = try XCTUnwrap(keychain.items[account]).hex
        try JSONSerialization.data(withJSONObject: stored).write(to: keyFile)
        _ = try load(keychain)
        XCTAssertNil(try storedFields()["ethereum"])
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
        let second = try WorkerKeys.loadOrCreate(in: other, keychain: keychain)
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
