import Foundation
import Network

/// An HTTP/1.1 request as the app's loopback servers read it off a connection.
struct HTTPRequest: Equatable {
    let method: String
    /// The request target without its query.
    let path: String
    /// By lowercased name.
    let headers: [String: String]
    let body: Data

    enum Parsed: Equatable {
        case incomplete
        case malformed
        case request(HTTPRequest)
    }

    /// The request in `buffer` once its headers and body have arrived; a body declared longer than
    /// `maxBytes` is malformed.
    static func parse(_ buffer: Data, maxBytes: Int) -> Parsed {
        guard let end = buffer.range(of: Data("\r\n\r\n".utf8)) else { return .incomplete }
        guard let head = String(data: buffer[buffer.startIndex..<end.lowerBound], encoding: .utf8) else { return .malformed }
        var lines = head.components(separatedBy: "\r\n")
        let start = lines.removeFirst().split(separator: " ")
        guard start.count >= 2 else { return .malformed }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        // Digits only, within the size limit: a sign, garbage or an overflow is a bad request, never a length.
        let declared = headers["content-length"] ?? "0"
        guard !declared.isEmpty, declared.allSatisfy(\.isASCII), declared.allSatisfy(\.isNumber),
              let length = Int(declared), length <= maxBytes else { return .malformed }
        let body = buffer[end.upperBound...]
        guard body.count >= length else { return .incomplete }
        let target = String(start[1])
        let path = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? target
        return .request(HTTPRequest(method: String(start[0]), path: path, headers: headers, body: Data(body.prefix(length))))
    }
}

extension HTTPRequest {
    /// What a loopback server read off a connection.
    enum Received: Equatable {
        case request(HTTPRequest)
        /// More than the server reads before answering 413.
        case tooLarge
        case malformed
    }

    /// Reads one request off `connection`, `chunk` bytes at a time, and hands it (or why there is
    /// none) to `handle`. The connection closes, and `ended` runs, when it ends first, or when `open`
    /// turns false (the server stopped). Bodies over `maxBytes` are malformed; buffers over `maxBuffered` too large.
    @MainActor
    static func receive(on connection: NWConnection, maxBytes: Int, maxBuffered: Int, chunk: Int, buffer: Data = Data(),
                        open: @escaping @MainActor () -> Bool, ended: @escaping @MainActor () -> Void = {},
                        handle: @escaping @MainActor (Received) async -> Void) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: chunk) { data, _, done, error in
            Task { @MainActor in
                guard open() else { connection.cancel(); return ended() }
                var buffer = buffer
                if let data { buffer.append(data) }
                if buffer.count > maxBuffered { return await handle(.tooLarge) }
                switch HTTPRequest.parse(buffer, maxBytes: maxBytes) {
                case .request(let request): return await handle(.request(request))
                case .malformed: return await handle(.malformed)
                case .incomplete: break
                }
                if done || error != nil { connection.cancel(); return ended() }
                HTTPRequest.receive(on: connection, maxBytes: maxBytes, maxBuffered: maxBuffered, chunk: chunk, buffer: buffer,
                                    open: open, ended: ended, handle: handle)
            }
        }
    }
}

/// The requests a loopback server is still reading: at most `limit` at once, each for at most
/// `deadline` seconds, so a local process can't hold the server's connections (and their buffers)
/// with requests it never finishes, before either API key is checked. A connection over the limit
/// or past its deadline is closed unanswered.
@MainActor
final class PendingRequests {
    let limit: Int
    let deadline: TimeInterval
    private var reading: [UUID: (connection: NWConnection, timer: Task<Void, Never>)] = [:]
    var count: Int { reading.count }

    nonisolated init(limit: Int, deadline: TimeInterval) {
        self.limit = limit
        self.deadline = deadline
    }

    /// HTTPRequest.receive, within the limit and the deadline: `handle` runs once the request is read.
    func receive(on connection: NWConnection, maxBytes: Int, maxBuffered: Int, chunk: Int,
                 open: @escaping @MainActor () -> Bool, handle: @escaping @MainActor (HTTPRequest.Received) async -> Void) {
        guard reading.count < limit else { return connection.cancel() }
        let id = UUID()
        let deadline = deadline
        let timer = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(deadline * 1_000_000_000))
            guard !Task.isCancelled, let self, self.reading[id] != nil else { return }
            self.finish(id)
            connection.cancel()
        }
        reading[id] = (connection, timer)
        HTTPRequest.receive(on: connection, maxBytes: maxBytes, maxBuffered: maxBuffered, chunk: chunk, open: open,
                            ended: { [weak self] in self?.finish(id) }) { [weak self] received in
            self?.finish(id)
            await handle(received)
        }
    }

    /// Close every connection still being read (the server stopped).
    func cancelAll() {
        let all = reading.values
        reading.removeAll()
        for (connection, timer) in all {
            timer.cancel()
            connection.cancel()
        }
    }

    private func finish(_ id: UUID) {
        reading.removeValue(forKey: id)?.timer.cancel()
    }
}
