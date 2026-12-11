import Darwin
import XCTest
@testable import AntseedMacWorker

final class LocalModelLoadTests: XCTestCase {
    /// A model picked while another downloads cancels that load: its download must stop, and it
    /// must never go on to start an engine (which would stop the one the newer pick started).
    func testACancelledLoadStopsItsDownloadAndNeverStartsTheEngine() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let served = directory.appendingPathComponent("served")
        let engine = directory.appendingPathComponent("tensorfold")
        let script = """
        #!/bin/sh
        if [ "$1" = pull ]; then echo "0.10 of 1.00 GiB, 1.0 MiB/s"; exec sleep 30; fi
        touch "\(served.path)"
        exec sleep 30
        """
        try script.write(to: engine, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: engine.path)

        let model = LocalModel(modelId: "antseed-test/never-cached@" + UUID().uuidString.lowercased(), engine: engine, directory: directory)
        let downloading = expectation(description: "the download started")
        downloading.assertForOverFulfill = false
        let load = Task { try await model.load { _ in downloading.fulfill() } }
        await fulfillment(of: [downloading], timeout: 10)
        let pidFile = directory.appendingPathComponent("engine.pid")
        let pid = try XCTUnwrap(pid_t(try String(contentsOf: pidFile, encoding: .utf8)))

        load.cancel()
        do {
            _ = try await load.value
            XCTFail("a cancelled load must not finish")
        } catch {}

        XCTAssertFalse(FileManager.default.fileExists(atPath: pidFile.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: served.path), "a cancelled load never starts the engine")
        var stopped = false
        for _ in 0..<30 where !stopped {
            stopped = kill(pid, 0) != 0
            if !stopped { try await Task.sleep(nanoseconds: 100_000_000) }
        }
        XCTAssertTrue(stopped, "the download is stopped")
    }

    /// The engine gets a fixed environment and no core dumps, whatever the app was started with:
    /// `TENSORFOLD_REQUEST_LOG` would have it write every decrypted prompt to a file.
    func testTheEngineGetsAFixedEnvironmentAndNoCoreDumps() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let seen = directory.appendingPathComponent("seen")
        let engine = directory.appendingPathComponent("tensorfold")
        try "#!/bin/sh\nenv > \"\(seen.path)\"\necho \"core=$(ulimit -c)\" >> \"\(seen.path)\"\nexit 1\n".write(to: engine, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: engine.path)
        setenv("TENSORFOLD_REQUEST_LOG", directory.appendingPathComponent("prompts.log").path, 1)
        defer { unsetenv("TENSORFOLD_REQUEST_LOG") }

        let model = LocalModel(modelId: "antseed-test/never-cached@" + UUID().uuidString.lowercased(), engine: engine, directory: directory, engineRequirement: nil)
        do {
            _ = try await model.load { _ in }
            XCTFail("the fake download fails")
        } catch {}
        let lines = try String(contentsOf: seen, encoding: .utf8).split(separator: "\n").map(String.init)
        XCTAssertFalse(lines.contains { $0.hasPrefix("TENSORFOLD_REQUEST_LOG=") })
        XCTAssertTrue(lines.contains("HOME=\(EngineCode.accountHome())"))
        XCTAssertTrue(lines.contains { $0.hasPrefix("HF_HUB_CACHE=") })
        XCTAssertTrue(lines.contains("core=0"))
    }

    func testRefusesToRunAnEngineFileThatIsNotThisTeams() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let ran = directory.appendingPathComponent("ran")
        let engine = directory.appendingPathComponent("tensorfold")
        try "#!/bin/sh\ntouch \"\(ran.path)\"\nexit 1\n".write(to: engine, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: engine.path)

        let model = LocalModel(modelId: "antseed-test/never-cached@" + UUID().uuidString.lowercased(), engine: engine, directory: directory,
                               engineRequirement: EngineCode.requirement(teamId: "ABCDE12345"))
        do {
            _ = try await model.load { _ in }
            XCTFail("expected a refusal")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("is not the one this app ships"), error.localizedDescription)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: ran.path), "the engine never ran")
    }

    /// A restart serves only the files a load attested: with none attested, the engine never starts.
    func testNeverRestartsTheEngineWithoutAttestedFiles() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let ran = directory.appendingPathComponent("ran")
        let engine = directory.appendingPathComponent("tensorfold")
        try "#!/bin/sh\ntouch \"\(ran.path)\"\nexec sleep 30\n".write(to: engine, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: engine.path)

        let model = LocalModel(modelId: "antseed-test/never-cached@" + UUID().uuidString.lowercased(), engine: engine, directory: directory, engineRequirement: nil)
        do {
            _ = try await model.engineSocket()
            XCTFail("expected a refusal")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("Model not loaded"), error.localizedDescription)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: ran.path), "the engine never ran")
    }

    /// Requests that find the engine stopped share one restart: the restarted process runs before its
    /// socket answers, and a second request must wait for it rather than fail with "Model not loaded".
    func testConcurrentRequestsWaitForTheSharedRestart() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let revision = String(repeating: "ab", count: 20)
        let modelId = "antseed-test/fake@\(revision)"
        let hub = directory.appendingPathComponent("hub")
        let snapshot = LocalModel.snapshotDirectory(modelId, hub: hub)
        try FileManager.default.createDirectory(at: snapshot, withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: snapshot.appendingPathComponent("config.json"))
        try modelId.write(to: directory.appendingPathComponent("engine-model"), atomically: true, encoding: .utf8)
        setenv("HF_HUB_CACHE", hub.path, 1)
        defer { unsetenv("HF_HUB_CACHE") }
        // An engine on the socket the app passes it: slow to answer after each start, like one loading a model.
        let engine = directory.appendingPathComponent("tensorfold")
        try #"""
        #!/usr/bin/perl
        use strict;
        # Connections made before this listens again name the app as their peer, and the app hangs them up.
        $SIG{PIPE} = "IGNORE";
        open(my $server, "+<&=0") or die "fd 0: $!";
        listen($server, 64) or die "listen: $!";
        select(undef, undef, undef, 0.8);
        while (accept(my $client, $server)) {
            my $head = "";
            while (sysread($client, my $byte, 1)) { $head .= $byte; last if $head =~ /\r\n\r\n$/; }
            my ($path) = $head =~ m{^\S+ (\S+)};
            my ($status, $body) = $path eq "/v1/models" ? ("200 OK", "{\"data\":[]}") : ("404 Not Found", "{}");
            print $client "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: " . length($body) . "\r\nConnection: close\r\n\r\n$body";
            close $client;
        }
        """#.write(to: engine, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: engine.path)

        let model = LocalModel(modelId: modelId, engine: engine, directory: directory, engineRequirement: nil)
        _ = try await model.load { _ in }
        let pidFile = directory.appendingPathComponent("engine.pid")
        let pid = try XCTUnwrap(pid_t(try String(contentsOf: pidFile, encoding: .utf8)))
        kill(pid, SIGKILL)
        for _ in 0..<50 where kill(pid, 0) == 0 { try await Task.sleep(nanoseconds: 100_000_000) }

        async let first = model.engineSocket()
        async let second: EngineSocket = {
            // Arrives while the first one's restart waits for the engine to answer.
            try await Task.sleep(nanoseconds: 200_000_000)
            return try await model.engineSocket()
        }()
        let (a, b) = try await (first, second)
        await model.stop()
        XCTAssertEqual(a.path, b.path, "one restart, one socket")
        XCTAssertNotEqual(a.enginePID, pid)
    }

    /// Agents compact their history when an error reads as a context overflow; OpenAI's wording is
    /// the one they all match.
    func testAPromptThatDoesNotFitReadsAsAContextOverflow() {
        let error = LocalModel.EngineError.promptTooLong(tokens: 40_000, limit: LocalModel.contextTokens - 1)
        XCTAssertEqual(error.localizedDescription, "This model's maximum context length is 32767 tokens. However, your messages resulted in 40000 tokens.")
    }
}

final class FileStampTests: XCTestCase {
    private func snapshot() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory.appendingPathComponent("sub"), withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: directory.appendingPathComponent("config.json"))
        try Data(repeating: 7, count: 4096).write(to: directory.appendingPathComponent("sub/model.safetensors"))
        return directory
    }

    func testUnchangedFilesPassTheRecheck() throws {
        let directory = try snapshot()
        defer { try? FileManager.default.removeItem(at: directory) }
        let (digest, stamps) = try LocalModel.filesDigestAndStamps(of: directory)
        XCTAssertEqual(digest, try LocalModel.filesDigest(of: directory))
        XCTAssertEqual(Set(stamps.keys), ["config.json", "sub/model.safetensors"])
        XCTAssertTrue(LocalModel.unchanged(stamps, in: directory))
    }

    func testAFileRewrittenAfterTheHashFailsTheRecheck() throws {
        let directory = try snapshot()
        defer { try? FileManager.default.removeItem(at: directory) }
        let (_, stamps) = try LocalModel.filesDigestAndStamps(of: directory)
        // Same size and content, written again: only the stamp tells.
        try Data(repeating: 7, count: 4096).write(to: directory.appendingPathComponent("sub/model.safetensors"))
        XCTAssertFalse(LocalModel.unchanged(stamps, in: directory))
    }

    func testAFileAddedOrRemovedAfterTheHashFailsTheRecheck() throws {
        let directory = try snapshot()
        defer { try? FileManager.default.removeItem(at: directory) }
        let (_, stamps) = try LocalModel.filesDigestAndStamps(of: directory)
        try Data("x".utf8).write(to: directory.appendingPathComponent("extra.safetensors"))
        XCTAssertFalse(LocalModel.unchanged(stamps, in: directory))
        try FileManager.default.removeItem(at: directory.appendingPathComponent("extra.safetensors"))
        try FileManager.default.removeItem(at: directory.appendingPathComponent("config.json"))
        XCTAssertFalse(LocalModel.unchanged(stamps, in: directory))
    }
}
