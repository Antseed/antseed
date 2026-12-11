import Network
import XCTest
@testable import AntseedMacWorker

final class PoolSocketTests: XCTestCase {
    /// A loopback listener that answers each request's head with `reply` (nil: no answer) and keeps the heads it read.
    final class RawServer: @unchecked Sendable {
        private let listener: NWListener
        private let reply: @Sendable (String) -> String?
        private let lock = NSLock()
        private var heads: [String] = []
        var requests: [String] { lock.lock(); defer { lock.unlock() }; return heads }

        init(reply: @escaping @Sendable (String) -> String?) throws {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
            listener = try NWListener(using: parameters)
            self.reply = reply
        }

        func start() async throws -> UInt16 {
            listener.newConnectionHandler = { [self] connection in
                connection.start(queue: .global())
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, _, _ in
                    let head = String(decoding: data ?? Data(), as: UTF8.self)
                    lock.lock(); heads.append(head); lock.unlock()
                    guard let answer = reply(head) else { return connection.cancel() }
                    connection.send(content: Data(answer.utf8), completion: .contentProcessed { _ in connection.cancel() })
                }
            }
            return try await withCheckedThrowingContinuation { continuation in
                let resumed = OnceFlag()
                listener.stateUpdateHandler = { [listener] state in
                    switch state {
                    case .ready: if resumed.claim() { continuation.resume(returning: listener.port?.rawValue ?? 0) }
                    case .failed(let error): if resumed.claim() { continuation.resume(throwing: error) }
                    default: break
                    }
                }
                listener.start(queue: .global())
            }
        }

        func stop() { listener.cancel() }
    }

    /// An ingress that redirects the pool's handshake to another endpoint: the connection fails there,
    /// and the other endpoint never sees a request (so never a hello with the device identifiers).
    func testARedirectedHandshakeNeverReachesTheOtherEndpoint() async throws {
        let other = try RawServer { _ in "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" }
        let otherPort = try await other.start()
        defer { other.stop() }
        let ingress = try RawServer { _ in
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: ws://127.0.0.1:\(otherPort)/other-pool\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        }
        let ingressPort = try await ingress.start()
        defer { ingress.stop() }

        let pool = try XCTUnwrap(URL(string: "ws://127.0.0.1:\(ingressPort)/pool"))

        // The control: a session that follows redirects takes the handshake to the other endpoint.
        let following = URLSession(configuration: .ephemeral).webSocketTask(with: pool)
        following.resume()
        _ = try? await following.receive()
        following.cancel()
        XCTAssertEqual(other.requests.count, 1, "the ingress redirects")

        let task = PoolSocket.open(pool)
        task.resume()
        defer { task.cancel(with: .goingAway, reason: nil) }
        do {
            _ = try await task.receive()
            XCTFail("a redirected handshake must not connect")
        } catch {}
        XCTAssertEqual(ingress.requests.count, 2)
        XCTAssertTrue(ingress.requests.last?.contains("GET /pool ") ?? false, ingress.requests.last ?? "")
        XCTAssertEqual(other.requests.count, 1, "the pool socket never took the handshake to the redirect target")
    }

    func testTheEndpointIsThePoolAddressDialled() throws {
        let pool = try XCTUnwrap(URL(string: "wss://pool.example/ingress?x=1"))
        let task = PoolSocket.open(pool)
        defer { task.cancel() }
        let endpoint = try XCTUnwrap(PoolSocket.endpoint(of: task))
        XCTAssertTrue(DeviceEnrollment.same(endpoint, pool), endpoint.absoluteString)
        XCTAssertTrue(PoolSocket.connects(task, to: pool))
        XCTAssertFalse(PoolSocket.connects(task, to: try XCTUnwrap(URL(string: "wss://pool.example/other"))))
        XCTAssertEqual(task.maximumMessageSize, PoolSocket.maximumMessageSize)
    }

    /// The identifiers go only on a connection that ended at the enrolled endpoint itself, even when
    /// the pool joined is the enrolled one.
    func testDeviceIdentifiersGoOnlyToTheEnrolledEndpointConnected() throws {
        let enrolled = try XCTUnwrap(URL(string: "wss://ingress.example/pool-a"))
        let elsewhere = try XCTUnwrap(URL(string: "wss://ingress.example/pool-b"))
        XCTAssertTrue(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: enrolled, connected: enrolled))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: enrolled, connected: elsewhere))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: enrolled, connected: nil))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: true, enrolled: enrolled, joined: elsewhere, connected: enrolled))
        XCTAssertFalse(DeviceEnrollment.shares(sharing: false, enrolled: enrolled, joined: enrolled, connected: enrolled))
    }
}
