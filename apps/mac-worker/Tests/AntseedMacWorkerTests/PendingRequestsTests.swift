import XCTest
@testable import AntseedMacWorker

/// A local process that opens connections to a loopback server and never finishes its request.
final class PendingRequestsTests: XCTestCase {
    /// A blocking loopback TCP client.
    final class RawClient {
        let fd: Int32

        init(port: UInt16) throws {
            fd = socket(AF_INET, SOCK_STREAM, 0)
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = port.bigEndian
            address.sin_addr.s_addr = inet_addr("127.0.0.1")
            let connected = withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) == 0 }
            }
            guard connected else { close(fd); throw XCTSkip("no loopback connection") }
        }

        deinit { close(fd) }

        func send(_ text: String) {
            _ = text.withCString { Darwin.send(fd, $0, strlen($0), 0) }
        }

        /// Whether the server closed the connection within `seconds`, having sent nothing.
        func closedUnanswered(within seconds: Double) async -> Bool {
            let fd = fd
            return await Task.detached {
                var timeout = timeval(tv_sec: Int(seconds), tv_usec: Int32((seconds - Double(Int(seconds))) * 1_000_000))
                setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
                var byte: UInt8 = 0
                return recv(fd, &byte, 1, 0) == 0
            }.value
        }
    }

    @MainActor
    func testTheLocalEndpointClosesRequestsOverTheLimitAndPastTheDeadline() async throws {
        let pending = PendingRequests(limit: 2, deadline: 0.5)
        let server = LocalAPIServer(settings: { LocalAPISettings(enabled: true, port: 0, key: "k") }, target: { nil },
                                    onStart: {}, onEnd: {}, incoming: pending)
        let port = try await startLocal(server)
        defer { server.stop() }

        let first = try RawClient(port: port), second = try RawClient(port: port)
        first.send("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1")
        second.send("POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nContent-Length: 100\r\n\r\n{")
        await waitFor { pending.count == 2 }
        let third = try RawClient(port: port)
        let thirdClosed = await third.closedUnanswered(within: 0.4)
        XCTAssertTrue(thirdClosed, "over the limit: closed at once")
        XCTAssertEqual(pending.count, 2)

        let firstClosed = await first.closedUnanswered(within: 2)
        let secondClosed = await second.closedUnanswered(within: 2)
        XCTAssertTrue(firstClosed, "unfinished headers: closed at the deadline")
        XCTAssertTrue(secondClosed, "unfinished body: closed at the deadline")
        XCTAssertEqual(pending.count, 0)
    }

    @MainActor
    func testAFinishedOrAbandonedRequestFreesItsSlot() async throws {
        let pending = PendingRequests(limit: 1, deadline: 30)
        let server = LocalAPIServer(settings: { LocalAPISettings(enabled: true, port: 0, key: "k") }, target: { nil },
                                    onStart: {}, onEnd: {}, incoming: pending)
        let port = try await startLocal(server)
        defer { server.stop() }

        var abandoned: RawClient? = try RawClient(port: port)
        abandoned?.send("GET /v1/models HTTP/1.1\r\n")
        await waitFor { pending.count == 1 }
        abandoned = nil
        await waitFor { pending.count == 0 }
        XCTAssertEqual(pending.count, 0, "a caller that hung up frees its slot")

        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/models")!)
        request.setValue("Bearer k", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 5
        let status = ((try? await URLSession.shared.data(for: request))?.1 as? HTTPURLResponse)?.statusCode
        XCTAssertEqual(status, 503, "answered: no model loaded")
        XCTAssertEqual(pending.count, 0)
    }

    @MainActor
    func testStoppingTheLocalEndpointClosesRequestsStillArriving() async throws {
        let pending = PendingRequests(limit: 4, deadline: 30)
        let server = LocalAPIServer(settings: { LocalAPISettings(enabled: true, port: 0, key: "k") }, target: { nil },
                                    onStart: {}, onEnd: {}, incoming: pending)
        let port = try await startLocal(server)
        let client = try RawClient(port: port)
        client.send("GET /v1/models HTTP/1.1\r\n")
        await waitFor { pending.count == 1 }
        server.stop()
        let closed = await client.closedUnanswered(within: 2)
        XCTAssertTrue(closed)
        XCTAssertEqual(pending.count, 0)
    }

    @MainActor
    func testThePaymentsPageClosesRequestsPastTheDeadline() async throws {
        let pending = PendingRequests(limit: 1, deadline: 0.5)
        let server = PayServer(api: { _ in .error(404, "Not found") }, incoming: pending)
        let url = try await server.dashboardURL()
        let port = try XCTUnwrap(url.port)
        let stalled = try RawClient(port: UInt16(port))
        stalled.send("GET /api/colony HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\n")
        await waitFor { pending.count == 1 }
        let over = try RawClient(port: UInt16(port))
        let overClosed = await over.closedUnanswered(within: 0.4)
        XCTAssertTrue(overClosed, "over the limit: closed at once")
        let stalledClosed = await stalled.closedUnanswered(within: 2)
        XCTAssertTrue(stalledClosed, "closed at the deadline")
        XCTAssertEqual(pending.count, 0)
    }

    /// Starts `server` on a free loopback port and returns it.
    @MainActor
    private func startLocal(_ server: LocalAPIServer) async throws -> UInt16 {
        for port in UInt16(41_000)..<UInt16(41_100) {
            do {
                try await server.start(port: port)
                return port
            } catch {}
        }
        throw XCTSkip("no free loopback port")
    }

    @MainActor
    private func waitFor(_ done: @escaping @MainActor () -> Bool) async {
        for _ in 0..<400 where !done() { try? await Task.sleep(nanoseconds: 5_000_000) }
    }
}
