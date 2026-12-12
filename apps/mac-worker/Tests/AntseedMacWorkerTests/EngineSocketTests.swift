import Darwin
import XCTest
@testable import AntseedMacWorker

final class EngineSocketTests: XCTestCase {
    /// A one-connection server on a Unix socket: records the request it receives
    /// and answers with `reply`.
    private final class FakeEngine: @unchecked Sendable {
        let path: String
        private let listener: Int32
        private(set) var request = ""
        private let done = DispatchSemaphore(value: 0)

        init(reply: String) throws {
            path = try LocalModel.newSocketPath()
            listener = socket(AF_UNIX, SOCK_STREAM, 0)
            // Accepted sockets inherit it: a client that hangs up at once (a refusal) can close its end before
            // the accept thread could set it, and macOS may then refuse the option, so the reply would raise SIGPIPE.
            var noSigpipe: Int32 = 1
            setsockopt(listener, SOL_SOCKET, SO_NOSIGPIPE, &noSigpipe, socklen_t(MemoryLayout<Int32>.size))
            var address = sockaddr_un()
            address.sun_family = sa_family_t(AF_UNIX)
            address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
            let bytes = Array(path.utf8)
            withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
            let bound = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
            }
            guard bound == 0, listen(listener, 1) == 0 else { throw NSError(domain: "FakeEngine", code: Int(errno)) }
            Thread.detachNewThread { [self] in
                let fd = Darwin.accept(listener, nil, nil)
                guard fd >= 0 else { done.signal(); return }
                var on: Int32 = 1
                setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
                var received: [UInt8] = []
                var chunk = [UInt8](repeating: 0, count: 4096)
                while true {
                    let text = String(decoding: received, as: UTF8.self)
                    if let end = text.range(of: "\r\n\r\n") {
                        let length = text.components(separatedBy: "\r\n").first { $0.lowercased().hasPrefix("content-length:") }
                            .flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
                        if text[end.upperBound...].utf8.count >= length { break }
                    }
                    let n = Darwin.read(fd, &chunk, chunk.count)
                    if n <= 0 { break }
                    received.append(contentsOf: chunk[..<n])
                }
                request = String(decoding: received, as: UTF8.self)
                _ = Array(reply.utf8).withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
                Darwin.close(fd)
                done.signal()
            }
        }

        private var finished = false

        func finish() {
            guard !finished else { return }
            finished = true
            _ = done.wait(timeout: .now() + 5)
            Darwin.close(listener)
            unlink(path)
        }
    }

    /// A server in another process. By default it serves the socket the test listens on, passed as its
    /// standard input as the app passes the engine its socket, and accepts only after `delay` seconds;
    /// with `ownSocket` it listens on the path itself, as a process that took the engine's path would.
    /// It answers each connection `200 OK` and writes what it received to `received`.
    private final class ChildEngine {
        let path: String
        let received: String
        let process = Process()

        init(delay: Double = 0, ownSocket: Bool = false) throws {
            path = try LocalModel.newSocketPath()
            received = path + ".received"
            let script = #"""
            use strict; use Socket;
            $SIG{PIPE} = "IGNORE";
            my ($delay, $path, $received, $own) = @ARGV;
            my $server;
            if ($own) {
                socket($server, PF_UNIX, SOCK_STREAM, 0) or die "socket: $!";
                bind($server, pack_sockaddr_un($path)) or die "bind: $!";
                listen($server, 8) or die "listen: $!";
            } else {
                open($server, "+<&=0") or die "fd 0: $!";
            }
            select(undef, undef, undef, $delay);
            while (accept(my $client, $server)) {
                my $head = "";
                while (sysread($client, my $byte, 1)) { $head .= $byte; last if $head =~ /\r\n\r\n$/; }
                open(my $out, ">", $received) or die; print $out $head; close $out;
                print $client "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
                close $client;
            }
            """#
            process.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
            process.arguments = ["-e", script, String(delay), path, received, ownSocket ? "1" : ""]
            if ownSocket {
                try process.run()
                for _ in 0..<50 where !FileManager.default.fileExists(atPath: path) { Thread.sleep(forTimeInterval: 0.05) }
            } else {
                let listener = try LocalModel.listeningSocket(at: path)
                defer { Darwin.close(listener) }
                process.standardInput = FileHandle(fileDescriptor: listener, closeOnDealloc: false)
                try process.run()
            }
        }

        func finish() {
            if process.isRunning { process.terminate() }
            process.waitUntilExit()
            unlink(path)
            unlink(received)
        }
    }

    func testStreamsAChunkedReplyAsLinesAndSendsTheKey() async throws {
        let events = "data: {\"a\":1}\n\ndata: [DONE]\n\n"
        let split = events.index(events.startIndex, offsetBy: 9)
        let first = String(events[..<split]), second = String(events[split...])
        let engine = try FakeEngine(reply: "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
            + "\(String(first.utf8.count, radix: 16))\r\n\(first)\r\n\(String(second.utf8.count, radix: 16))\r\n\(second)\r\n0\r\n\r\n")
        defer { engine.finish() }
        let socket = EngineSocket(path: engine.path, enginePID: getpid(), apiKey: "k1")
        let reply = try await socket.send("POST", "/v1/chat/completions", body: Data(#"{"x":1}"#.utf8))
        XCTAssertEqual(reply.status, 200)
        var lines: [String] = []
        while let line = try await reply.nextLine() { lines.append(line) }
        XCTAssertEqual(lines, [#"data: {"a":1}"#, "", "data: [DONE]", ""])
        engine.finish()
        XCTAssertTrue(engine.request.hasPrefix("POST /v1/chat/completions HTTP/1.1\r\n"))
        XCTAssertTrue(engine.request.contains("Authorization: Bearer k1\r\n"))
        XCTAssertTrue(engine.request.hasSuffix("\r\n\r\n{\"x\":1}"))
    }

    func testReadsALengthDelimitedBodyAndAnErrorStatus() async throws {
        let engine = try FakeEngine(reply: "HTTP/1.1 400 Bad Request\r\nContent-Length: 11\r\n\r\n{\"count\":3}")
        defer { engine.finish() }
        let reply = try await EngineSocket(path: engine.path, enginePID: getpid(), apiKey: "k").send("POST", "/v1/tokenize", body: Data("{}".utf8))
        XCTAssertEqual(reply.status, 400)
        let body = try await reply.data()
        XCTAssertEqual(String(decoding: body, as: UTF8.self), #"{"count":3}"#)
    }

    func testRefusesASocketThatAnotherProcessListensOn() async throws {
        let other = try ChildEngine(ownSocket: true)
        defer { other.finish() }
        let started = ContinuousClock.now
        do {
            _ = try await EngineSocket(path: other.path, enginePID: other.process.processIdentifier + 1, apiKey: "k").send("GET", "/v1/models")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Another process is listening on the engine's socket")
        }
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(2), "refused at once, not waited on")
        for _ in 0..<50 where !FileManager.default.fileExists(atPath: other.received) { try await Task.sleep(nanoseconds: 50_000_000) }
        XCTAssertEqual(try String(contentsOfFile: other.received, encoding: .utf8), "", "nothing, the key included, is sent to another process")
    }

    /// The engine serves the socket the app listens on: until it accepts a connection, the kernel names
    /// the app as the connection's other end. A request waits for it rather than refusing the engine.
    func testWaitsForTheEngineToAcceptBeforeCheckingItsProcess() async throws {
        let engine = try ChildEngine(delay: 0.6)
        defer { engine.finish() }
        let socket = EngineSocket(path: engine.path, enginePID: engine.process.processIdentifier, apiKey: "k", timeout: 5)
        for _ in 0..<2 {
            let reply = try await socket.send("GET", "/v1/models")
            XCTAssertEqual(reply.status, 200)
            let body = try await reply.data()
            XCTAssertEqual(body, Data("ok".utf8))
        }
    }

    func testGivesUpOnAnEngineThatNeverAccepts() async throws {
        let engine = try ChildEngine(delay: 30)
        defer { engine.finish() }
        do {
            _ = try await EngineSocket(path: engine.path, enginePID: engine.process.processIdentifier, timeout: 1).send("GET", "/v1/models")
            XCTFail("expected it to give up")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The engine did not accept the connection")
        }
        // Cancelling a request that waits for the engine ends it at once.
        let waiting = Task { try await EngineSocket(path: engine.path, enginePID: engine.process.processIdentifier).send("GET", "/v1/models") }
        try await Task.sleep(nanoseconds: 100_000_000)
        let started = ContinuousClock.now
        waiting.cancel()
        do {
            _ = try await waiting.value
            XCTFail("a cancelled request must not finish")
        } catch {}
        XCTAssertLessThan(ContinuousClock.now - started, .seconds(2))
    }

    func testRefusesAnEngineThatIsNotSignedByThisTeam() async throws {
        let engine = try FakeEngine(reply: "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
        defer { engine.finish() }
        let requirement = try XCTUnwrap(EngineCode.requirement(teamId: "ABCDE12345"))
        do {
            _ = try await EngineSocket(path: engine.path, enginePID: getpid(), apiKey: "k", requirement: requirement).send("GET", "/v1/models")
            XCTFail("expected a refusal")
        } catch {
            XCTAssertEqual(error.localizedDescription, "The process on the engine's socket is not the engine this app ships")
        }
        engine.finish()
        XCTAssertEqual(engine.request, "", "nothing, the key included, is sent to it")
    }

    func testSendsToAnEngineThatMeetsTheRequirement() async throws {
        let engine = try FakeEngine(reply: "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
        defer { engine.finish() }
        let socket = EngineSocket(path: engine.path, enginePID: getpid(), apiKey: "k", requirement: try EngineCodeTests.ownRequirement())
        // Meeting the requirement is not enough without the hardened runtime, which `swift test` may not have.
        guard try EngineCodeTests.ownHardenedRuntime() else {
            do { _ = try await socket.send("GET", "/v1/models"); XCTFail("sent to an engine without the hardened runtime") } catch {}
            return
        }
        let reply = try await socket.send("GET", "/v1/models")
        XCTAssertEqual(reply.status, 200)
    }

    func testSocketPathsAreNewAndFitASocketAddress() throws {
        let a = try LocalModel.newSocketPath(), b = try LocalModel.newSocketPath()
        XCTAssertNotEqual(a, b)
        XCTAssertLessThan(a.utf8.count, 104)
        XCTAssertTrue(a.hasSuffix(".sock"))
    }
}
