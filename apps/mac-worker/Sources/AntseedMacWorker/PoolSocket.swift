import Foundation

/// The pool connection's WebSocket. It never follows a redirect: the hello it sends can carry this
/// Mac's serial number and hardware UUID (DeviceEnrollment), which go only to the endpoint the Mac
/// dialled, never to one an ingress points the handshake at.
enum PoolSocket {
    /// Refuses every redirect, so a redirected handshake fails rather than reach another endpoint.
    final class RedirectRefusal: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    static let session = URLSession(configuration: .default, delegate: RedirectRefusal(), delegateQueue: nil)

    /// Most a pool message may be: the pool's own WebSocket limit (16 MiB).
    static let maximumMessageSize = 16 * 1024 * 1024

    /// A connection to `url`, not yet resumed.
    static func open(_ url: URL) -> URLSessionWebSocketTask {
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = maximumMessageSize
        return task
    }

    /// The endpoint `task` is connected to, as a pool address: its current request, with an http(s)
    /// scheme written back as ws(s).
    static func endpoint(of task: URLSessionTask) -> URL? {
        guard let url = task.currentRequest?.url, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        switch parts.scheme?.lowercased() {
        case "https": parts.scheme = "wss"
        case "http": parts.scheme = "ws"
        default: break
        }
        return parts.url
    }

    /// Whether `task` is connected to `pool` itself (DeviceEnrollment.same).
    static func connects(_ task: URLSessionTask, to pool: URL) -> Bool {
        guard let endpoint = endpoint(of: task) else { return false }
        return DeviceEnrollment.same(endpoint, pool)
    }
}
