import CryptoSwift
import Foundation
import libsecp256k1
import P256K

enum EthereumError: Error {
    case invalidSignature
    case invalidHex
}

func keccak256(_ data: [UInt8]) -> [UInt8] {
    SHA3(variant: .keccak256).calculate(for: data)
}

func keccak256(_ data: Data) -> [UInt8] {
    keccak256([UInt8](data))
}

extension Data {
    init(hexString hex: String) throws {
        let clean = hex.hasPrefix("0x") ? String(hex.dropFirst(2)) : hex
        guard clean.count % 2 == 0 else { throw EthereumError.invalidHex }
        var bytes = [UInt8]()
        bytes.reserveCapacity(clean.count / 2)
        var index = clean.startIndex
        while index < clean.endIndex {
            let next = clean.index(index, offsetBy: 2)
            guard let byte = UInt8(clean[index..<next], radix: 16) else { throw EthereumError.invalidHex }
            bytes.append(byte)
            index = next
        }
        self = Data(bytes)
    }

    var hex: String { map { String(format: "%02x", $0) }.joined() }
    var prefixedHex: String { "0x" + hex }
}

/// A UInt64 as one 32-byte ABI word (24 zero bytes, then 8 big-endian bytes).
func abiWord(_ value: UInt64) -> [UInt8] {
    [UInt8](repeating: 0, count: 24) + withUnsafeBytes(of: value.bigEndian) { Array($0) }
}

/// A big-endian unsigned integer (an ABI word, or any slice of one) as UInt64, saturating.
func abiUInt64(_ bigEndian: some Collection<UInt8>) -> UInt64 {
    let significant = bigEndian.drop { $0 == 0 }
    guard significant.count <= 8 else { return .max }
    return significant.reduce(0) { ($0 << 8) | UInt64($1) }
}

/// EIP-191 personal_sign digest of a message.
func personalMessageDigest(_ message: [UInt8]) -> [UInt8] {
    keccak256(Array("\u{19}Ethereum Signed Message:\n\(message.count)".utf8) + message)
}

/// Ethereum address of an uncompressed secp256k1 public key (65 bytes, 0x04 prefix).
func ethereumAddress(uncompressedPublicKey key: Data) -> String {
    let hash = keccak256(Array(key.dropFirst()))
    return Data(hash.suffix(20)).prefixedHex
}

/// Recover the signer address of a 65-byte (r ‖ s ‖ v) signature over a 32-byte digest. Throws for
/// a signature no key recovers from (one that parses yet names no curve point included): signatures
/// come off the network, so this calls libsecp256k1 directly, as P256K's recovering initializer
/// traps instead of throwing.
func recoverAddress(digest: [UInt8], signature: Data) throws -> String {
    guard digest.count == 32, signature.count == 65 else { throw EthereumError.invalidSignature }
    var v = Int32(signature[64])
    if v >= 27 { v -= 27 }
    guard v == 0 || v == 1 else { throw EthereumError.invalidSignature }
    let context = P256K.Context.rawRepresentation
    var recoverable = secp256k1_ecdsa_recoverable_signature()
    var key = secp256k1_pubkey()
    var serialized = [UInt8](repeating: 0, count: 65)
    var length = serialized.count
    guard secp256k1_ecdsa_recoverable_signature_parse_compact(context, &recoverable, [UInt8](signature.prefix(64)), v) == 1,
          secp256k1_ecdsa_recover(context, &key, &recoverable, digest) == 1,
          secp256k1_ec_pubkey_serialize(context, &serialized, &length, &key, P256K.Format.uncompressed.rawValue) == 1,
          length == 65 else { throw EthereumError.invalidSignature }
    return ethereumAddress(uncompressedPublicKey: Data(serialized))
}

/// The worker's Ethereum identity: its address receives payouts and signs pool messages.
struct EthereumKey {
    let privateKey: P256K.Recovery.PrivateKey
    let address: String

    init(privateKey bytes: Data) throws {
        privateKey = try P256K.Recovery.PrivateKey(dataRepresentation: bytes, format: .uncompressed)
        address = ethereumAddress(uncompressedPublicKey: privateKey.publicKey.dataRepresentation)
    }

    static func generate() throws -> (EthereumKey, Data) {
        let key = try P256K.Recovery.PrivateKey(format: .uncompressed)
        return (try EthereumKey(privateKey: key.dataRepresentation), key.dataRepresentation)
    }

    /// 65-byte r ‖ s ‖ v signature (v = 27/28) over a digest.
    func sign(digest: [UInt8]) throws -> Data {
        let signature = privateKey.signature(for: HashDigest(digest))
        let compact = try signature.compactRepresentation
        return compact.signature + Data([UInt8(compact.recoveryId) + 27])
    }

    /// EIP-191 personal_sign of a UTF-8 message, as 0x-hex.
    func personalSign(_ message: String) throws -> String {
        try sign(digest: personalMessageDigest(Array(message.utf8))).prefixedHex
    }
}
