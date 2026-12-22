import CryptoKit
import XCTest
@testable import AntseedMacWorker

/// Vectors produced by the TypeScript implementation (ethers + @antseed/node/worker-e2e).
final class InteropTests: XCTestCase {
    func testEthereumAddressAndPersonalSignMatchEthers() throws {
        let key = try EthereumKey(privateKey: try Data(hexString: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"))
        XCTAssertEqual(key.address, "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266")
        // RFC 6979 signing is deterministic, so the signature matches ethers byte for byte.
        XCTAssertEqual(
            try key.personalSign("antseed-colony-pool/v1\npool:demo\nnonce:abc"),
            "0xf205a95a5e2a200ed183a7fe28b968a3b6d851c8837ac4d0ea26a2553dbbf39e62acd609041876574ccc5eb4cb62dcba072509a79cde86304da7243a57abf1211b"
        )
    }

    func testPayoutLinksRefuseTheZeroAddress() {
        XCTAssertNil(WorkerPayoutController.payoutWalletProblem("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"))
        XCTAssertNotNil(WorkerPayoutController.payoutWalletProblem("0x" + String(repeating: "0", count: 40)), "the pool contract rejects it")
        XCTAssertNotNil(WorkerPayoutController.payoutWalletProblem("0x1234"))
        XCTAssertNotNil(WorkerPayoutController.payoutWalletProblem("0x" + String(repeating: "g", count: 40)))
    }

    func testPayoutLinkSignatureMatchesTheContractDigest() throws {
        let key = try EthereumKey(privateKey: try Data(hexString: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"))
        let digest = PayoutAuthorization.digest(chainId: 31337, pool: "0xa85233c63b9ee964add6f2cffe00fd84eb32338f", worker: key.address,
                                                payout: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", nonce: 2, deadline: 2_000_000_000)
        // AntseedColonyPool.payoutDigest for the same arguments.
        XCTAssertEqual(Data(digest), try Data(hexString: "0xdb41b3b2acdc64eee8c7887ce758e6bd8c9f976f6f634b243c4966d31675c577"))
        XCTAssertEqual(
            try key.sign(digest: personalMessageDigest(digest)).prefixedHex,
            "0xa7ecd142fa0fddf28b82fb040fc8dac58e1bca88b0a2a6f1157ae651d483775100b623e798ba7d98cf075379d1b69b2463b863ac3b7a465877bd62b5ef5363c91c"
        )
    }

    /// sealRequest({ worker, buyer }) in @antseed/node/worker-e2e, for POST /v1/chat/completions.
    func testOpensARequestSealedByTheBuyerAndVerifiesItsBinding() throws {
        let body = #"{"model":"qwen2.5-0.5b","stream":true,"antseed_e2e":{"v":3,"recipients":[{"worker":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","epk":"BAQipAckWjR3Cu2Q2MG+u+jMLhzlzesEVp+jvzYZ79vBIYdeArfCM7Dx51+Uv6CpZq7chYTxuRWh0gBQCSE/AN0=","wk":"GFpYtMwHBQqCxQZqfl2V3KjUgkcgHa48jBxXi3GuPAroXgDuf4nK+QxwuCB1OPoy"}],"ct":"Ww31Q/JEqNwIRnQYgWzhH9ijbvEvF/dToy0HYoJBmVwGsbCpQ7XIlONcPZGMFQCkD2q25sba9wD+S05wmFFn06oLDm4zlJJ93TctEAC0o+rKFMIhcu7UUW3/M6GaeAli3nxBHQQ3YOJqt8Xn","buyer":"0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC","channel":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","exp":2000000000,"sig":"0x9742b55275ddd202aa328be3fad98e994df6581bae0d7c3070bf751c31dee4211d75690fa52df82a29238aacd4b82b00a32f0dfea95daad36c3a0ee2cab7d09c1b"}}"#
        let worker = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: try Data(hexString: "c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721"))
        let opened = try WorkerE2E.openRequest(Data(body.utf8), workerAddress: worker, key: key)
        XCTAssertEqual(opened.model, "qwen2.5-0.5b")
        XCTAssertTrue(String(decoding: opened.body, as: UTF8.self).contains("hi from node"))
        XCTAssertEqual(opened.buyer?.lowercased(), "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc")
        XCTAssertEqual(opened.expires, 2_000_000_000)
        // The signature covers the expiry: a changed one leaves the request unbound.
        let extended = body.replacingOccurrences(of: #""exp":2000000000"#, with: #""exp":2000000001"#)
        XCTAssertNil(try WorkerE2E.openRequest(Data(extended.utf8), workerAddress: worker, key: key).buyer)
        XCTAssertThrowsError(try WorkerE2E.openRequest(Data(body.utf8), workerAddress: "0x0000000000000000000000000000000000000001", key: key))
        XCTAssertThrowsError(try WorkerE2E.openRequest(Data(body.utf8), workerAddress: worker, key: P256.KeyAgreement.PrivateKey()))
        // The binding is read and verified before anything is decrypted: no key needed.
        let sealed = try WorkerE2E.inspectRequest(Data(body.utf8), workerAddress: worker)
        XCTAssertEqual(sealed.buyer?.lowercased(), "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc")
        XCTAssertEqual(sealed.channel?.lowercased(), "0x" + String(repeating: "cd", count: 32))
        XCTAssertEqual(sealed.expires, 2_000_000_000)
        XCTAssertEqual(sealed.binding, opened.binding)
        XCTAssertEqual(sealed.bodyBytes, opened.body.count)
        XCTAssertEqual(try WorkerE2E.decrypt(sealed, key: key).body, opened.body)
    }

    func testLeavesARequestUnboundWhenItsSignatureRecoversNoKey() throws {
        let body = #"{"model":"qwen2.5-0.5b","stream":true,"antseed_e2e":{"v":3,"recipients":[{"worker":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","epk":"BAQipAckWjR3Cu2Q2MG+u+jMLhzlzesEVp+jvzYZ79vBIYdeArfCM7Dx51+Uv6CpZq7chYTxuRWh0gBQCSE/AN0=","wk":"GFpYtMwHBQqCxQZqfl2V3KjUgkcgHa48jBxXi3GuPAroXgDuf4nK+QxwuCB1OPoy"}],"ct":"Ww31Q/JEqNwIRnQYgWzhH9ijbvEvF/dToy0HYoJBmVwGsbCpQ7XIlONcPZGMFQCkD2q25sba9wD+S05wmFFn06oLDm4zlJJ93TctEAC0o+rKFMIhcu7UUW3/M6GaeAli3nxBHQQ3YOJqt8Xn","buyer":"0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC","channel":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","exp":2000000000,"sig":"SIG"}}"#
        let worker = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        // Each parses as a compact signature, yet names no point on the curve (r = 5) or is all zeros.
        let unrecoverable = ["0x" + String(repeating: "00", count: 31) + "05" + String(repeating: "00", count: 31) + "01" + "1b",
                             "0x" + String(repeating: "00", count: 64) + "1c"]
        for sig in unrecoverable {
            let sealed = try WorkerE2E.inspectRequest(Data(body.replacingOccurrences(of: "SIG", with: sig).utf8), workerAddress: worker)
            XCTAssertNil(sealed.buyer)
            XCTAssertNil(sealed.binding)
        }
    }

    func testRefusesARequestSealedForAnotherRoute() throws {
        // sealRequest({ worker, buyer, route: { method: "POST", path: "/v1/embeddings" } }): the request AAD binds the route.
        let body = Data(#"{"model":"qwen2.5-0.5b","stream":true,"antseed_e2e":{"v":3,"recipients":[{"worker":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","epk":"BJzZmi9i+ByBefYlJab8VME3ilTtlnlUaeV4PqtyCN2KyCIBKTUn9rVFzDlwzGGN16kgBFH/gA+HE4vew8LzhHs=","wk":"llHtfWCg0x6mmFf9haibHpE3PFB1nx6LbYh2Kvuap1n+wdKK3DZWtdK6OO8b47PF"}],"ct":"jTIR/VLFJrmFrzSxIEo3qpqGSE7Cmo0Dgr8/abUrtvw/NDj29CI3J25MSl35gAbJD2twGUsuaZjM6yLRfJYjNHGDifpH79qwh1S95e9rZ6ojTgUJinbvongryfdGRzZOK6+7mtMvylGeRoq8","buyer":"0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC","channel":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","exp":2000000000,"sig":"0x332a2a3c8785dbfe08028ae06afb48640f2ed6ffd476a9910e57d39c4dfb79e174ed575240419e6af10896786c8a4ba5c7eaf6ea0974f7f52dbc71226491d72c1b"}}"#.utf8)
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: try Data(hexString: "c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721"))
        let sealed = try WorkerE2E.inspectRequest(body, workerAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
        XCTAssertNotNil(sealed.buyer, "the binding itself verifies")
        XCTAssertThrowsError(try WorkerE2E.decrypt(sealed, key: key)) { XCTAssertEqual($0 as? WorkerE2E.Failure, .malformed) }
    }

    func testEachRecipientOpensARequestSealedForTwoWorkers() throws {
        // sealRequest({ recipients: [w1, w2], buyer }) in @antseed/node/worker-e2e.
        let body = Data(#"{"model":"qwen2.5-0.5b","stream":true,"antseed_e2e":{"v":3,"recipients":[{"worker":"0x70997970C51812dc3A010C7d01b50e0d17dc79C8","epk":"BMt6xg+uowiKJ8Rx2k9WJ+OBWvS0+d8U18EdYST4aRv4Ri0rZi2zc5VO6FcZcucyD9Fvgb19O8Za4UTMRifmW5k=","wk":"g+NGao8A0RCk38aIz3/mCP1d8z8hFAMQK9HkZAbTEhVCsj9DlKLwltPp/fGXHFeI"},{"worker":"0x90F79bf6EB2c4f870365E785982E1f101E93b906","epk":"BI7yq3X6sgj3z9tdAql/I4TigL3pWmBX85qq9dJqgQRSkhbyTHfxTJWbMCAgItj+knpsgGO4UTRXZ7C9aGAxr7Y=","wk":"FIGWM8zeixZc0v/rtRIZDxRq9knWyzL8XuZjvbWeUNWHCA6mT1Wheq2nysIuJ9FG"}],"ct":"PmuuSLaoTyM63wQJHUQGUFgkfe9lIoVNABmZ8/4hRSipwM90WpAp2HyxPEqvCFRWhDYbQ3kAjjvMKy3hvlbzM7nE9vUBw8k7Ok2TPTwXcONMLxXencktRvi9xHRrfMpksZVM2unaCnl5lWRv","buyer":"0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC","channel":"0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","exp":2000000000,"sig":"0x20216d27fefff5fd3b0959ff36e3729cd30bed23231a8a41fa30f11a71d9645614655085a4a82ec426cce4f4e49800dad0fddc9b9d6bc64478aaef6e40a22e731c"}}"#.utf8)
        let w1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
        let w2 = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        let k1 = try P256.KeyAgreement.PrivateKey(rawRepresentation: try Data(hexString: "c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721"))
        let k2 = try P256.KeyAgreement.PrivateKey(rawRepresentation: try Data(hexString: "519b423d715f8b581f4fa8ee59f4771a5b44c8130b4e3eacca54a56dda72b464"))
        for (worker, key) in [(w1, k1), (w2, k2)] {
            let opened = try WorkerE2E.openRequest(body, workerAddress: worker, key: key)
            XCTAssertTrue(String(decoding: opened.body, as: UTF8.self).contains("hi from node"))
            XCTAssertEqual(opened.recipients, [w1, w2])
            // The buyer's signature covers both recipients, in order.
            XCTAssertEqual(opened.buyer?.lowercased(), "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc")
        }
        // A worker the envelope does not name, or a recipient's address with another key, can't open it.
        XCTAssertThrowsError(try WorkerE2E.openRequest(body, workerAddress: "0x0000000000000000000000000000000000000001", key: k1)) {
            XCTAssertEqual($0 as? WorkerE2E.Failure, .wrongWorker)
        }
        XCTAssertThrowsError(try WorkerE2E.openRequest(body, workerAddress: w2, key: k1))
        // Reordering the recipients breaks the binding: the request no longer opens.
        var outer = try JSONSerialization.jsonObject(with: body) as! [String: Any]
        var envelope = outer["antseed_e2e"] as! [String: Any]
        envelope["recipients"] = Array((envelope["recipients"] as! [[String: Any]]).reversed())
        outer["antseed_e2e"] = envelope
        XCTAssertThrowsError(try WorkerE2E.openRequest(try JSONSerialization.data(withJSONObject: outer), workerAddress: w1, key: k1))
    }

    func testAnswerNamesTheWorkerAndOpensWithItsResponseKey() throws {
        let sealer = ResponseSealer(key: SymmetricKey(data: Data(repeating: 0x11, count: 32)), worker: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", salt: Data(repeating: 0x22, count: 16))
        let body = try JSONSerialization.jsonObject(with: try sealer.sealBody(Data(#"{"answer":1}"#.utf8), status: 200, usage: nil)) as! [String: Any]
        let envelope = body["antseed_e2e"] as! [String: Any]
        XCTAssertEqual(envelope["worker"] as? String, "0x90F79bf6EB2c4f870365E785982E1f101E93b906")
        let key = ResponseSealer.responseKey(base: SymmetricKey(data: Data(repeating: 0x11, count: 32)), salt: Data(repeating: 0x22, count: 16))
        let plain = try WorkerE2E.open(key, seq: 0, aad: WorkerE2E.responseAAD(status: 200, 0, end: true), Data(base64Encoded: envelope["ct"] as! String)!)
        XCTAssertEqual(String(decoding: plain, as: UTF8.self), #"{"answer":1}"#)
        // A stream names it on its first event only.
        let stream = ResponseSealer(key: SymmetricKey(data: Data(repeating: 0x11, count: 32)), worker: "0xabc")
        let first = String(decoding: try stream.sealEvent("data: {}", status: 200), as: UTF8.self)
        let second = String(decoding: try stream.sealEvent("data: {}", status: 200), as: UTF8.self)
        XCTAssertTrue(first.contains(#""worker":"0xabc""#))
        XCTAssertFalse(second.contains("worker"))
    }

    func testSealsTheAnswerStatusAsNodeDoes() throws {
        let base = SymmetricKey(data: Data(repeating: 0x11, count: 32))
        let salt = Data(repeating: 0x22, count: 16)
        let worker = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"
        // new ResponseSealer(0x11…, worker, 0x22…).sealBody('{"answer":1}', 400) in @antseed/node/worker-e2e.
        let refusal = try JSONSerialization.jsonObject(with: try ResponseSealer(key: base, worker: worker, salt: salt).sealBody(Data(#"{"answer":1}"#.utf8), status: 400, usage: nil)) as! [String: Any]
        let ct = try XCTUnwrap((refusal["antseed_e2e"] as? [String: Any])?["ct"] as? String)
        XCTAssertEqual(ct, "sUSju58i2LzeJcdsRd+Xp71snZvsVv5tf8QYlg==")
        // The pool relabelling it 200 makes it fail to open: the buyer opens with the status it received.
        let key = ResponseSealer.responseKey(base: base, salt: salt)
        XCTAssertThrowsError(try WorkerE2E.open(key, seq: 0, aad: WorkerE2E.responseAAD(status: 200, 0, end: true), Data(base64Encoded: ct)!))
        XCTAssertNoThrow(try WorkerE2E.open(key, seq: 0, aad: WorkerE2E.responseAAD(status: 400, 0, end: true), Data(base64Encoded: ct)!))
        // pushStream('data: {}\n\n', 200) then finishStream(200) on the same sealer in Node.
        let stream = ResponseSealer(key: base, worker: worker, salt: salt)
        let wire = String(decoding: try stream.sealEvent("data: {}", status: 200) + stream.finish(status: 200), as: UTF8.self)
        let records = wire.components(separatedBy: "\n\n").filter { !$0.isEmpty }.map { event in
            (try! JSONSerialization.jsonObject(with: Data(event.dropFirst("data: ".count).utf8)) as! [String: Any])["antseed_e2e"] as! [String: Any]
        }
        XCTAssertEqual(records.map { $0["ct"] as? String }, ["rge2tNZ1xrMFkgaYazlrnPGw3UbKV2EQ", "Oqhjh7ujIh8OkyAIwyn/xw=="])
        XCTAssertEqual(records.last?["end"] as? Bool, true)
    }

    func testChunksABufferedAnswerToFitThePoolsMessageLimit() throws {
        // 13 MiB sealed: under the 15 MiB buffered cap, but over the pool's 16 MiB message limit once base64-encoded.
        let sealed = Data((0..<(13 * 1024 * 1024)).map { UInt8(truncatingIfNeeded: $0 &* 31) })
        XCTAssertLessThan(sealed.count, WorkerController.maxBufferedAnswerBytes)
        let frames = WorkerController.chunkFrames(sealed, id: "r1")
        XCTAssertEqual(frames.count, 4)
        var joined = Data()
        for frame in frames {
            XCTAssertEqual(frame["t"] as? String, "response-chunk")
            XCTAssertEqual(frame["id"] as? String, "r1")
            XCTAssertLessThan(try jsonString(frame).utf8.count, 16 * 1024 * 1024)
            joined += try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(frame["data"] as? String)))
        }
        XCTAssertEqual(joined, sealed)
        // A slice of a larger buffer chunks the same, and nothing is no frames.
        let slice = (Data([0xff]) + Data("abcdefg".utf8)).dropFirst()
        XCTAssertEqual(WorkerController.chunkFrames(slice, id: "r2", maxChunkBytes: 3).compactMap { $0["data"] as? String }.map { Data(base64Encoded: $0)! },
                       [Data("abc".utf8), Data("def".utf8), Data("g".utf8)])
        XCTAssertTrue(WorkerController.chunkFrames(Data(), id: "r3").isEmpty)
    }

    func testResponseKeyFromSaltMatchesNode() {
        // responseKey(base, salt) in @antseed/node/worker-e2e: HKDF-SHA256(base, salt, "antseed-worker-e2e/v3|resp-key").
        let key = ResponseSealer.responseKey(base: SymmetricKey(data: Data(repeating: 0x11, count: 32)), salt: Data(repeating: 0x22, count: 16))
        XCTAssertEqual(key.withUnsafeBytes { Data($0) }.hex, "b7da4356e6d473751b91b59ac1f256a2f1bf9fb943d3c429463a5ac538d7c386")
    }

    func testAttestedModelsSignAsInNode() {
        let statement: [String: Any] = [
            "v": 1, "teamId": "H3M5BXXQR2", "signingId": "com.antseed.colony", "cdhash": String(repeating: "ab", count: 20),
            "sip": true, "hardenedRuntime": true, "debuggerDenied": false, "keyAppBound": true, "os": "macOS 26.2",
            "serial": "C02TEST0MD6T", "udid": "00000000-0000-1000-8000-0123456789AB", "issued": 1767225600, "nonce": "n0",
            "models": [
                "qwen3.5-2b": [
                    "model": "mlx-community/Qwen3.5-2B-MLX-4bit@93760be4f1f69842a46bc13dbdc0f19e291392a3", "sha256": String(repeating: "12", count: 32),
                    "engine": String(repeating: "78", count: 32),
                    "witness": ["path": "qwen3_5-2b/metal/tp1/mlx-q4g64/text", "engine": String(repeating: "56", count: 32),
                                "binary": String(repeating: "78", count: 32), "text": String(repeating: "9a", count: 32)],
                ],
                "a-svc": ["model": "org/a@" + String(repeating: "0", count: 40), "sha256": String(repeating: "34", count: 32), "engine": String(repeating: "78", count: 32)],
            ],
        ]
        // workerAttestationMessage in @antseed/node/worker-e2e for the same statement.
        XCTAssertEqual(
            Protection.attestationMessage(worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", statement: statement),
            "antseed-worker-attestation/v1\nworker:0x70997970c51812dc3a010c7d01b50e0d17dc79c8\nkey:04ab\nteam:H3M5BXXQR2\nsigning-id:com.antseed.colony\ncdhash:abababababababababababababababababababab\nsip:1\nhardened-runtime:1\ndebugger-denied:0\nkey-app-bound:1\nos:macOS 26.2\nserial:C02TEST0MD6T\nudid:00000000-0000-1000-8000-0123456789AB\nmodels:a-svc=org/a@0000000000000000000000000000000000000000#3434343434343434343434343434343434343434343434343434343434343434#7878787878787878787878787878787878787878787878787878787878787878,qwen3.5-2b=mlx-community/Qwen3.5-2B-MLX-4bit@93760be4f1f69842a46bc13dbdc0f19e291392a3#1212121212121212121212121212121212121212121212121212121212121212#7878787878787878787878787878787878787878787878787878787878787878\nwitness:qwen3.5-2b=qwen3_5-2b/metal/tp1/mlx-q4g64/text#5656565656565656565656565656565656565656565656565656565656565656#7878787878787878787878787878787878787878787878787878787878787878#9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a9a\nissued:1767225600\nnonce:n0"
        )
    }

    /// The app attests its own hash of the engine for every model, and a witness only when it names that same executable.
    func testAttestsTheEngineDigestAndOnlyAWitnessOfTheSameBinary() throws {
        let report = Protection.Report(identity: .init(teamId: nil, signingId: nil, cdhash: nil, hardenedRuntime: false), sip: true, debuggerDenied: false, keyAppBound: false)
        let engine = String(repeating: "03", count: 32)
        let known = EngineWitness.Known(witness: String(repeating: "01", count: 32), path: "qwen3_5-2b/metal/tp1/mlx-q4g64/text",
                                        engine: String(repeating: "02", count: 32), binary: engine, text: String(repeating: "04", count: 32))
        let other = EngineWitness.Known(witness: known.witness, path: known.path, engine: known.engine, binary: String(repeating: "05", count: 32), text: known.text)
        let models = [
            "a": LocalModel.Checkpoint(model: "org/a@1", sha256: String(repeating: "aa", count: 32), witness: .known(known), engine: engine),
            "b": LocalModel.Checkpoint(model: "org/b@1", sha256: String(repeating: "bb", count: 32), witness: .unknown(reason: "unsupported_path", feature: nil), engine: engine),
            "c": LocalModel.Checkpoint(model: "org/c@1", sha256: String(repeating: "cc", count: 32), witness: .known(other), engine: engine),
        ]
        XCTAssertEqual(models["a"]?.attestableWitness?.binary, models["a"]?.engine, "a known witness names the engine the app hashed")
        let attestation = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab",
                                                signer: AttestationKey(P256.Signing.PrivateKey()), models: models)
        let attested = try XCTUnwrap(attestation["models"] as? [String: [String: Any]])
        for service in ["a", "b", "c"] { XCTAssertEqual(attested[service]?["engine"] as? String, engine, service) }
        XCTAssertNotNil(attested["a"]?["witness"])
        XCTAssertNil(attested["b"]?["witness"])
        XCTAssertNil(attested["c"]?["witness"], "a witness of another executable is not attested")
    }

    func testAttestationNamesTheMacOnlyWhenEnrolledForDeviceVerification() throws {
        let report = Protection.Report(identity: .init(teamId: nil, signingId: nil, cdhash: nil, hardenedRuntime: false), sip: true, debuggerDenied: false, keyAppBound: false)
        let signer = AttestationKey(P256.Signing.PrivateKey())
        let ordinary = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", signer: signer)
        XCTAssertTrue(ordinary["serial"] is NSNull)
        XCTAssertTrue(ordinary["udid"] is NSNull)
        let enrolled = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", signer: signer,
                                             device: (serial: "C02TEST0MD6T", udid: "00000000-0000-1000-8000-0123456789AB"))
        XCTAssertEqual(enrolled["serial"] as? String, "C02TEST0MD6T")
        XCTAssertEqual(enrolled["udid"] as? String, "00000000-0000-1000-8000-0123456789AB")
    }

    func testDeviceVerificationAndANameAreOptIn() throws {
        let plain = try WorkerConfig.fromCommandLine(["app"])
        XCTAssertEqual(plain.name, "Mac", "the computer's own name can carry its owner's name")
        XCTAssertFalse(plain.shareDeviceIdentity)
        XCTAssertTrue(try WorkerConfig.fromCommandLine(["app", "--device-verification", "on"]).shareDeviceIdentity)
        XCTAssertFalse(try WorkerConfig.fromCommandLine(["app", "--device-verification", "off"]).shareDeviceIdentity)
        XCTAssertTrue(try WorkerConfig.fromCommandLine(["app", "--device-verification", "on"]).deviceVerificationConsent)
        XCTAssertFalse(try WorkerConfig.fromCommandLine(["app", "--device-verification", "off"]).deviceVerificationConsent)
    }

    /// The serial number and hardware UUID go only to the pool the Mac enrolled with: joining another pool
    /// sends none, until the owner consents for that pool; the enrolled pool is kept across launches.
    func testDeviceIdentityGoesOnlyToTheEnrolledPool() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("antseed-enroll-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let managed = try XCTUnwrap(PoolAddress.parse("wss://mdm-pool.example:8790"))
        let other = try XCTUnwrap(PoolAddress.parse("wss://other-pool.example"))

        // Off: nothing is enrolled and nothing is shared.
        XCTAssertNil(try DeviceEnrollment.enroll(managed, enrolled: nil, sharing: false, consent: true, in: directory))
        XCTAssertNil(DeviceEnrollment.saved(in: directory))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: false, enrolled: managed, joined: managed))

        // On: the first pool joined is enrolled, saved for later launches.
        let enrolled = try DeviceEnrollment.enroll(managed, enrolled: nil, sharing: true, consent: false, in: directory)
        XCTAssertEqual(enrolled, managed)
        XCTAssertEqual(DeviceEnrollment.saved(in: directory), managed)
        XCTAssertTrue(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: managed))
        XCTAssertTrue(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: try XCTUnwrap(URL(string: "wss://MDM-pool.example:8790/"))))

        // Another pool joined later: still enrolled with the first, so the other gets nothing.
        let afterSwitch = try DeviceEnrollment.enroll(other, enrolled: enrolled, sharing: true, consent: false, in: directory)
        XCTAssertEqual(afterSwitch, managed)
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: afterSwitch, joined: other))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: afterSwitch, joined: try XCTUnwrap(URL(string: "wss://mdm-pool.example:9000"))))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: nil, joined: managed))
        XCTAssertEqual(DeviceEnrollment.saved(in: directory), managed)

        // The owner consents for the other pool: it is enrolled instead, and the first gets nothing more.
        let consented = try DeviceEnrollment.enroll(other, enrolled: afterSwitch, sharing: true, consent: true, in: directory)
        XCTAssertEqual(consented, other)
        XCTAssertEqual(DeviceEnrollment.saved(in: directory), other)
        XCTAssertTrue(DeviceEnrollment.shares(sharing: true, enrolled: consented, joined: other))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: consented, joined: managed))
    }

    /// Consent is for the exact endpoint the Mac connects to: another path or query on the same host and
    /// port may reach another pool behind a shared ingress, so it inherits no enrollment.
    func testDeviceEnrollmentIsScopedToTheExactPoolEndpoint() throws {
        let enrolled = try XCTUnwrap(PoolAddress.parse("wss://pools.example/a?pool=1"))
        func shares(_ joined: String) throws -> Bool {
            DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: try XCTUnwrap(PoolAddress.parse(joined)))
        }
        XCTAssertTrue(try shares("wss://pools.example/a?pool=1"))
        XCTAssertTrue(try shares("WSS://Pools.Example:443/a?pool=1"), "scheme and host case and the default port don't matter")
        XCTAssertFalse(try shares("wss://pools.example/a?pool=2"))
        XCTAssertFalse(try shares("wss://pools.example/a"))
        XCTAssertFalse(try shares("wss://pools.example/a?"))
        XCTAssertFalse(try shares("wss://pools.example/a/?pool=1"))
        XCTAssertFalse(try shares("wss://pools.example/A?pool=1"))
        XCTAssertFalse(try shares("wss://pools.example/b?pool=1"))
        XCTAssertFalse(try shares("wss://pools.example:8443/a?pool=1"))
        XCTAssertFalse(try shares("wss://pools.example/a%3Fpool=1"))
        // An empty path is sent as "/".
        let root = try XCTUnwrap(PoolAddress.parse("wss://pools.example"))
        XCTAssertTrue(DeviceEnrollment.same(root, try XCTUnwrap(URL(string: "wss://pools.example/"))))
        XCTAssertFalse(DeviceEnrollment.same(root, try XCTUnwrap(URL(string: "wss://pools.example//"))))

        // Joining another endpoint on the same host needs fresh consent.
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("antseed-enroll-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let other = try XCTUnwrap(PoolAddress.parse("wss://pools.example/a?pool=2"))
        XCTAssertEqual(try DeviceEnrollment.enroll(other, enrolled: enrolled, sharing: true, consent: false, in: directory), enrolled)
        XCTAssertNil(DeviceEnrollment.saved(in: directory))
        XCTAssertEqual(try DeviceEnrollment.enroll(other, enrolled: enrolled, sharing: true, consent: true, in: directory), other)
        XCTAssertEqual(DeviceEnrollment.saved(in: directory), other)
    }

    func testAttestationCarriesOnlyAKnownWitness() throws {
        let report = Protection.Report(identity: .init(teamId: nil, signingId: nil, cdhash: nil, hardenedRuntime: false), sip: true, debuggerDenied: false, keyAppBound: false)
        let known = EngineWitness.Known(witness: String(repeating: "01", count: 32), path: "qwen3_5-2b/metal/tp1/mlx-q4g64/text",
                                        engine: String(repeating: "02", count: 32), binary: String(repeating: "03", count: 32), text: String(repeating: "04", count: 32))
        let models = [
            "a": LocalModel.Checkpoint(model: "org/a@1", sha256: String(repeating: "aa", count: 32), witness: .known(known), engine: known.binary),
            "b": LocalModel.Checkpoint(model: "org/b@1", sha256: String(repeating: "bb", count: 32), witness: .unknown(reason: "unsupported_path", feature: nil), engine: known.binary),
        ]
        let attestation = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab",
                                                signer: AttestationKey(P256.Signing.PrivateKey()), models: models)
        let attested = try XCTUnwrap(attestation["models"] as? [String: [String: Any]])
        XCTAssertEqual(attested["a"]?["witness"] as? [String: String], ["path": known.path, "engine": known.engine, "binary": known.binary, "text": known.text])
        XCTAssertNil(attested["b"]?["witness"])
        let message = Protection.attestationMessage(worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", statement: attestation)
        XCTAssertTrue(message.contains("\nwitness:a=\(known.path)#\(known.engine)#\(known.binary)#\(known.text)\nissued:"))
    }

    func testFilesDigestMatchesShasumAndNode() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let snapshot = root.appendingPathComponent("snapshots/abc")
        try FileManager.default.createDirectory(at: snapshot.appendingPathComponent("sub"), withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("blobs"), withIntermediateDirectories: true)
        try Data("a\n".utf8).write(to: root.appendingPathComponent("blobs/x"))
        try FileManager.default.createSymbolicLink(atPath: snapshot.appendingPathComponent("model.safetensors").path, withDestinationPath: "../../blobs/x")
        for (path, text) in [("config.json", "{}\n"), ("sub/tok.json", "t\n"), ("sub-a.json", "z\n"), (".gitattributes", "g\n")] {
            try Data(text.utf8).write(to: snapshot.appendingPathComponent(path))
        }
        // cd snapshot && find -L . -type f -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 | shasum -a 256
        XCTAssertEqual(try LocalModel.filesDigest(of: snapshot), "8abebad2c580890a7a7cb2319ac8416f6b03f2346e008911323cd50a3eb56991")
    }

    func testServesThePinnedSnapshotFromTheEnginesCache() {
        let model = "mlx-community/Qwen3.5-2B-MLX-4bit@93760BE4F1F69842A46BC13DBDC0F19E291392A3"
        XCTAssertEqual(
            LocalModel.snapshotDirectory(model, hub: LocalModel.hubCache(["HF_HOME": "/h", "HF_HUB_CACHE": "/c"])).path,
            "/c/models--mlx-community--Qwen3.5-2B-MLX-4bit/snapshots/93760be4f1f69842a46bc13dbdc0f19e291392a3"
        )
        XCTAssertEqual(LocalModel.hubCache(["HF_HOME": "/h"]).path, "/h/hub")
        XCTAssertTrue(LocalModel.hubCache([:]).path.hasSuffix("/.cache/huggingface/hub"))
    }

    func testAttestationMessageAndSignatureMatchNode() throws {
        let keyHex = "0460fed4ba255a9d31c961eb74c6356d68c049b8923b61fa6ce669622e60f29fb67903fe1008b8bc99a41ae9e95628bc64f2f1b20c2d7e9f5177a3c294d4462299"
        let statement: [String: Any] = [
            "v": 1, "teamId": "H3M5BXXQR2", "signingId": "com.antseed.colony", "cdhash": String(repeating: "ab", count: 20),
            "sip": true, "hardenedRuntime": true, "debuggerDenied": false, "keyAppBound": true, "os": "macOS 26.2",
            "serial": "C02TEST0MD6T", "udid": "00000000-0000-1000-8000-0123456789AB", "issued": 1767225600, "nonce": "n0",
        ]
        let message = Protection.attestationMessage(worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: keyHex, statement: statement)
        // workerAttestationMessage in @antseed/node/worker-e2e for the same statement.
        XCTAssertEqual(message, "antseed-worker-attestation/v1\nworker:0x70997970c51812dc3a010c7d01b50e0d17dc79c8\nkey:\(keyHex)\nteam:H3M5BXXQR2\nsigning-id:com.antseed.colony\ncdhash:abababababababababababababababababababab\nsip:1\nhardened-runtime:1\ndebugger-denied:0\nkey-app-bound:1\nos:macOS 26.2\nserial:C02TEST0MD6T\nudid:00000000-0000-1000-8000-0123456789AB\nissued:1767225600\nnonce:n0")
        // Node's DER signature (crypto.sign sha256) verifies with CryptoKit, so the reverse direction uses the same encoding.
        let publicKey = try P256.Signing.PublicKey(x963Representation: try Data(hexString: keyHex))
        let signature = try P256.Signing.ECDSASignature(derRepresentation: Data(base64Encoded: "MEYCIQC34v9uMdLNKQ3xDsoEzTE79CLxMrTUkjxDbVmhUEEYgQIhAOYM+1MQU2M9xt41aWgOhBccC3b4xSF8ZE9IPnD/cLhG")!)
        XCTAssertTrue(publicKey.isValidSignature(signature, for: Data(message.utf8)))
        XCTAssertFalse(publicKey.isValidSignature(signature, for: Data(message.replacingOccurrences(of: "sip:1", with: "sip:0").utf8)))
    }

    func testAFullySignedBuildIsHardenedOnlyWhileItsEngineRunsConfidential() throws {
        let identity = Protection.CodeIdentity(teamId: "H3M5BXXQR2", signingId: "com.antseed.colony", cdhash: "ab", hardenedRuntime: true)
        let signer = AttestationKey(P256.Signing.PrivateKey())
        var report = Protection.Report(identity: identity, sip: true, debuggerDenied: true, keyAppBound: true)
        XCTAssertFalse(report.hardened, "no confidential engine yet")
        XCTAssertTrue(report.summary.contains("confidential"))
        var attestation = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", signer: signer)
        XCTAssertEqual(attestation["debuggerDenied"] as? Bool, false)

        report.engineConfidential = true
        XCTAssertTrue(report.hardened)
        XCTAssertTrue(report.summary.hasPrefix("Prompts protected"))
        attestation = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", signer: signer)
        XCTAssertEqual(attestation["debuggerDenied"] as? Bool, true)

        let unsigned = Protection.Report(identity: .init(teamId: nil, signingId: nil, cdhash: nil, hardenedRuntime: false),
                                         sip: true, debuggerDenied: true, keyAppBound: true, engineConfidential: true)
        XCTAssertFalse(unsigned.hardened, "a development build never is")
        let debuggable = Protection.Report(identity: identity, sip: true, debuggerDenied: false, keyAppBound: true, engineConfidential: true)
        XCTAssertFalse(debuggable.hardened)
    }

    func testThisMacReportsItsProtectionsAndSignsWithTheSecureEnclave() throws {
        let identity = Protection.codeIdentity()
        // `swift test` runs unsigned: never reported as hardened.
        XCTAssertNil(identity.teamId)
        let report = Protection.Report(identity: identity, sip: Protection.sipEnabled(), debuggerDenied: false, keyAppBound: false)
        XCTAssertFalse(report.hardened)
        XCTAssertNotNil(Protection.device.serial)
        XCTAssertEqual(Protection.device.udid?.count, 36)
        try XCTSkipUnless(SecureEnclave.isAvailable, "no Secure Enclave")
        let signer = AttestationKey(try SecureEnclave.P256.Signing.PrivateKey())
        let attestation = try Protection.attest(report, nonce: "n1", worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", signer: signer)
        let message = Protection.attestationMessage(worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8", keyHex: "04ab", statement: attestation)
        let signature = try P256.Signing.ECDSASignature(derRepresentation: Data(base64Encoded: attestation["signature"] as! String)!)
        XCTAssertTrue(signer.publicKey.isValidSignature(signature, for: Data(message.utf8)))
    }

    /// parseResponseUsage and computeUsageCostUsdc in @antseed/buyer-core: what a seller bills, at $3 fresh,
    /// $0.30 cached and $15 out per million.
    func testReadsUsageAndPricesItAsTheSellerBillsIt() throws {
        let price = WorkerPayment.Price(input: 3, output: 15, cachedInput: 0.3)
        let vectors: [(json: String, prompt: Int, cached: Int, completion: Int, cost: UInt64)] = [
            (#"{"prompt_tokens":1000,"completion_tokens":400,"prompt_cache_hit_tokens":900,"prompt_cache_miss_tokens":100}"#, 1000, 900, 400, 6570),
            (#"{"input_tokens":1000,"output_tokens":400,"input_tokens_details":{"cached_tokens":900}}"#, 1000, 900, 400, 6570),
            (#"{"prompt_tokens":1000,"completion_tokens":400,"prompt_tokens_details":{"cached_tokens":900},"cache_read_input_tokens":900}"#, 1000, 900, 400, 6570),
            (#"{"input_tokens":50,"cache_creation_input_tokens":50,"cache_read_input_tokens":900,"output_tokens":400}"#, 1000, 900, 400, 6570),
            (#"{"prompt_tokens":26,"completion_tokens":10}"#, 26, 0, 10, 228),
            (#"{"input_tokens":7,"output_tokens":3,"input_tokens_details":{"cached_tokens":null},"cache_read_input_tokens":2}"#, 7, 2, 3, 61),
            (#"{"prompt_tokens":null,"input_tokens":12,"cache_read_input_tokens":4,"completion_tokens":5}"#, 16, 4, 5, 112),
        ]
        for vector in vectors {
            let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(vector.json.utf8)) as? [String: Any])
            let usage = EngineChat.usageCounts(object)
            XCTAssertEqual(usage, EngineChat.Usage(prompt: vector.prompt, cached: vector.cached, completion: vector.completion), vector.json)
            // The usage the worker seals for those counts reads back as them, and it owes what the seller bills.
            let result = LocalModel.Result(text: "", toolCalls: [], finishReason: "stop", promptTokens: usage.prompt,
                                           completionTokens: usage.completion, tokensPerSecond: 0, cachedTokens: usage.cached)
            XCTAssertEqual(EngineChat.usageCounts(EngineChat.Response.usage(result)), usage, vector.json)
            XCTAssertEqual(WorkerPayment.cost(promptTokens: usage.prompt, cachedTokens: usage.cached, completionTokens: usage.completion, price: price),
                           vector.cost, vector.json)
        }
    }
}
