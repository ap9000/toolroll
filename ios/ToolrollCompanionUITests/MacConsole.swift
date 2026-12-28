import Foundation
import XCTest

/// One Mac the journeys pair with, as `scripts/companion-e2e-mac.ts` (or `toolroll demo`) printed it. The run script
/// passes every Mac as JSON in `TEST_RUNNER_E2E_MACS` (`{"a": {...}, "b": {...}}`); the runner hands the test
/// `E2E_MACS`.
struct E2EMac: Decodable {
    let url: String
    let name: String
    let password: String
    let tasks: Tasks?
    /// Its folder on this computer, which the Simulator shares.
    let world: String?

    struct Tasks: Decodable {
        let reversible: String
        let irreversible: String
        let held: String
        let failed: String
        let planStopped: String
        let live: String
        let stopped: String
        let approve: String
        let liveRun: Int
        let cards: [Int]
    }

    static func named(_ key: String) throws -> E2EMac {
        guard let raw = ProcessInfo.processInfo.environment["E2E_MACS"], let data = raw.data(using: .utf8) else {
            throw XCTSkip("No Macs to pair with: run ios/scripts/run-ui-journeys.sh (it starts them and sets TEST_RUNNER_E2E_MACS).")
        }
        let all = try JSONDecoder().decode([String: E2EMac].self, from: data)
        guard let mac = all[key] else { throw XCTSkip("No Mac \"\(key)\" in E2E_MACS.") }
        return mac
    }
}

/// The Mac's console, driven over HTTP the way a person's browser does: sign in, turn on phone access, start a pairing,
/// read the code the Mac shows, and click "Codes match — pair". The Simulator shares the Mac's loopback, so the test
/// runner reaches the console at 127.0.0.1.
final class MacConsole: @unchecked Sendable {
    let mac: E2EMac
    private let session: URLSession
    private var csrf = ""
    /// The console's cookies, kept by hand: a POST's 303 carries the session cookie, and redirects are never followed.
    private var cookies: [String: String] = [:]

    init(_ mac: E2EMac) {
        self.mac = mac
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
            nil
        }
    }

    private func send(_ request: URLRequest) async throws -> (Int, String) {
        var request = request
        if !cookies.isEmpty { request.setValue(cookies.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie") }
        let (data, response) = try await session.data(for: request)
        let http = response as? HTTPURLResponse
        for (key, value) in http?.allHeaderFields ?? [:] where (key as? String)?.lowercased() == "set-cookie" {
            for one in String(describing: value).components(separatedBy: ", ") {
                let pair = one.split(separator: ";", maxSplits: 1).first.map(String.init) ?? ""
                let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
                if parts.count == 2, !parts[0].contains(" ") { cookies[parts[0]] = parts[1] }
            }
        }
        let page = String(decoding: data, as: UTF8.self)
        if let token = Self.first(#"name="csrf" value="([^"]*)""#, in: page) { csrf = token }
        return (http?.statusCode ?? 0, page)
    }

    @discardableResult
    func get(_ path: String) async throws -> String {
        try await send(URLRequest(url: URL(string: mac.url + path)!)).1
    }

    @discardableResult
    func post(_ path: String, _ form: [String: String]) async throws -> (status: Int, page: String) {
        var request = URLRequest(url: URL(string: mac.url + path)!)
        request.httpMethod = "POST"
        request.setValue(mac.url, forHTTPHeaderField: "Origin")
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var fields = form
        if fields["csrf"] == nil, !csrf.isEmpty, path != "/login" { fields["csrf"] = csrf }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        request.httpBody = fields.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&").data(using: .utf8)
        let (status, page) = try await send(request)
        return (status, page)
    }

    func signIn() async throws {
        let (status, _) = try await post("/login", ["name": mac.name, "token": mac.password])
        XCTAssertTrue(status == 303 || status == 200, "sign-in answered \(status)")
        try await get("/settings/phone")
    }

    func openTask(_ id: String) async throws {
        struct Detail: Decodable { let opening: String }
        struct Receipt: Decodable { let ok: Bool }
        let (status, page) = try await send(URLRequest(url: URL(string: mac.url + "/t/\(id)/steps")!))
        guard status == 200 else { throw URLError(.badServerResponse) }
        let detail = try JSONDecoder().decode(Detail.self, from: Data(page.utf8))
        XCTAssertTrue(detail.opening.hasPrefix("task:\(id)|"))
        var request = URLRequest(url: URL(string: mac.url + "/engine/chat/thread/task%3A\(id)/read")!)
        request.httpMethod = "POST"
        request.setValue(mac.url, forHTTPHeaderField: "Origin")
        request.setValue(csrf, forHTTPHeaderField: "x-csrf-token")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["opening": detail.opening])
        let (code, body) = try await send(request)
        XCTAssertEqual(code, 200)
        XCTAssertTrue(try JSONDecoder().decode(Receipt.self, from: Data(body.utf8)).ok)
    }

    /// Turns phone access on (an operator's act, with the password) and starts a pairing. Returns the `--pair-payload`
    /// argument: the pairing code as base64url, exactly what "Can't scan?" takes.
    func startPairing() async throws -> String {
        try await post("/settings/phone/access", ["act": "on", "password": mac.password])
        try await get("/settings/phone")
        let (_, page) = try await post("/settings/phone/pair", ["password": mac.password])
        var shown = page
        if Self.first(#"aria-label="Pairing code">([^<]*)</textarea>"#, in: shown) == nil { shown = try await get("/settings/phone/pair") }
        guard let escaped = Self.first(#"aria-label="Pairing code">([^<]*)</textarea>"#, in: shown) else {
            throw NSError(domain: "MacConsole", code: 1, userInfo: [NSLocalizedDescriptionKey: "no pairing code on the Mac's page"])
        }
        let code = Self.unescape(escaped)
        return Data(code.utf8).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// The pairing waiting for "Codes match": its id and the short code the Mac shows, once the phone has reached it.
    func waitingPairing(timeout: TimeInterval = 30) async throws -> (id: String, code: String) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let page = try await get("/settings/phone")
            if page.contains("Codes match"), let id = Self.first(#"name="pairing" value="([^"]*)""#, in: page),
               let code = Self.first(#"\b([A-Z0-9]{3}-[A-Z0-9]{3})\b"#, in: page) {
                return (id, code)
            }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw NSError(domain: "MacConsole", code: 2, userInfo: [NSLocalizedDescriptionKey: "the Mac never showed a code to compare"])
    }

    /// "Codes match — pair", from the form that also opens passkey setup for this phone.
    func confirm(_ id: String) async throws {
        let (status, _) = try await post("/settings/phone/confirm", ["pairing": id, "setup": "1"])
        XCTAssertTrue(status == 303 || status == 200, "confirm answered \(status)")
    }

    struct TerminalGrantRow: Decodable, Sendable {
        let device: String
        let deviceName: String
        let account: String
        let project: String
        let name: String
        let principal: String
        let revision: Int
        let before: String
        let previousRelay: String?
        let approvedRelay: String?
    }

    struct TerminalAccessResponse: Decodable, Sendable {
        let enabled: Bool
        let rows: [TerminalGrantRow]
    }

    struct TerminalStateResponse: Decodable, Sendable {
        struct Project: Decodable, Sendable { let path: String; let name: String }
        struct Session: Decodable, Sendable { let id: String; let program: String; let branch: String; let task: String?; let run: Int?; let endedAt: String? }
        let available: Bool
        let projects: [Project]
        let sessions: [Session]
    }

    func terminalAccessRows() async throws -> TerminalAccessResponse {
        let raw = try await get("/settings/phone?terminals=1")
        return try JSONDecoder().decode(TerminalAccessResponse.self, from: Data(raw.utf8))
    }

    /// Updates Settings → Phone → Terminal access via the protected local POST, returning HTTP status.
    @discardableResult
    func setTerminalAccess(level: String, includePassword: Bool = true, projectName: String? = nil) async throws -> Int {
        _ = try await get("/settings/phone")
        let response = try await terminalAccessRows()
        guard let row = response.rows.first(where: { projectName == nil || $0.name == projectName }) else {
            throw NSError(domain: "MacConsole", code: 3, userInfo: [NSLocalizedDescriptionKey: "no terminal access row for paired phone"])
        }
        var request = URLRequest(url: URL(string: mac.url + "/settings/phone/terminals")!)
        request.httpMethod = "POST"
        request.setValue(mac.url, forHTTPHeaderField: "Origin")
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        var fields: [String: String] = [
            "device": row.device,
            "deviceName": row.deviceName,
            "account": row.account,
            "project": row.project,
            "revision": String(row.revision),
            "principal": row.principal,
            "before": row.before,
            "previousRelay": row.previousRelay ?? "",
            "level": level,
            "relay": "",
            "csrf": csrf,
        ]
        if includePassword { fields["password"] = mac.password }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        request.httpBody = fields.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&").data(using: .utf8)
        let (status, _) = try await send(request)
        return status
    }

    func terminalState() async throws -> TerminalStateResponse {
        let raw = try await get("/term/state")
        return try JSONDecoder().decode(TerminalStateResponse.self, from: Data(raw.utf8))
    }

    func startShell(task: String? = nil, run: Int? = nil) async throws -> String {
        _ = try await get("/settings/phone")
        let state = try await terminalState()
        guard let project = state.projects.first else {
            throw NSError(domain: "MacConsole", code: 4, userInfo: [NSLocalizedDescriptionKey: "no terminal project in /term/state"])
        }
        var fields: [String: String] = ["program": "shell", "password": mac.password]
        if let task, let run {
            fields["task"] = task
            fields["run"] = String(run)
        } else {
            fields["repo"] = project.path
        }
        let (status, body) = try await post("/term/start", fields)
        struct Started: Decodable { let ok: Bool; let id: String?; let error: String? }
        let decoded = try JSONDecoder().decode(Started.self, from: Data(body.utf8))
        guard status == 200, decoded.ok, let id = decoded.id else {
            throw NSError(domain: "MacConsole", code: 5, userInfo: [NSLocalizedDescriptionKey: "startShell failed (\(status)): \(decoded.error ?? body)"])
        }
        return id
    }

    func closeTerminal(_ id: String) async throws {
        _ = try await get("/settings/phone")
        _ = try await post("/term/\(id)/close", [:])
    }

    /// Restarts the companion listener while keeping phone access enabled, simulating a transient transport drop.
    func restartPhoneAccess() async throws {
        _ = try await get("/settings/phone")
        let (status, _) = try await post("/settings/phone/access", ["act": "on", "password": mac.password])
        XCTAssertTrue(status == 303 || status == 200, "restartPhoneAccess answered \(status)")
    }

    func attachTerminalSocket(_ id: String) -> MacTerminalSocket {
        let wsURLString = mac.url.replacingOccurrences(of: "http://", with: "ws://") + "/term/\(id)/socket"
        var request = URLRequest(url: URL(string: wsURLString)!)
        request.setValue(mac.url, forHTTPHeaderField: "Origin")
        request.setValue("toolroll", forHTTPHeaderField: "Sec-WebSocket-Protocol")
        if !cookies.isEmpty {
            request.setValue(cookies.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie")
        }
        let task = session.webSocketTask(with: request)
        return MacTerminalSocket(task: task)
    }

    static func first(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1, let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range])
    }

    static func unescape(_ text: String) -> String {
        var out = text
        for (entity, char) in [("&quot;", "\""), ("&#39;", "'"), ("&#x27;", "'"), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&")] {
            out = out.replacingOccurrences(of: entity, with: char)
        }
        return out
    }
}

/// Live Mac-side WebSocket viewer for a terminal session (`/term/<id>/socket`): observes PTY output and writer transfers,
/// and can take or release control on the Mac side.
final class MacTerminalSocket: @unchecked Sendable {
    private let task: URLSessionWebSocketTask
    private let lock = NSLock()
    private var reader: Task<Void, Never>?
    private var _transcript = ""
    private var _role: String?
    private var _controller: String?
    private var _hasControlEvent = false
    private var _epoch: Int = 0
    private var _closed = false

    init(task: URLSessionWebSocketTask) {
        self.task = task
        task.resume()
        reader = Task { [weak self] in
            await self?.readLoop()
        }
    }

    private func readLoop() async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                switch message {
                case .data(let data):
                    let text = String(decoding: data, as: UTF8.self)
                    lock.withLock { _transcript += text }
                case .string(let text):
                    if let data = text.data(using: .utf8),
                       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let t = obj["t"] as? String {
                        if t == "control" {
                            let role = obj["role"] as? String
                            let controller = obj["controller"] as? String
                            let epoch = obj["epoch"] as? Int ?? 0
                            lock.withLock {
                                _hasControlEvent = true
                                _role = role
                                _controller = controller
                                _epoch = epoch
                            }
                        }
                    }
                @unknown default:
                    break
                }
            } catch {
                lock.withLock { _closed = true }
                return
            }
        }
    }

    var transcript: String { lock.withLock { _transcript } }
    var role: String? { lock.withLock { _role } }
    var controller: String? { lock.withLock { _controller } }
    var epoch: Int { lock.withLock { _epoch } }

    func occurrences(of needle: String) -> Int {
        guard !needle.isEmpty else { return 0 }
        let text = transcript
        var count = 0
        var range = text.startIndex..<text.endIndex
        while let found = text.range(of: needle, range: range) {
            count += 1
            range = found.upperBound..<text.endIndex
        }
        return count
    }

    func waitForRole(_ expected: String, timeout: TimeInterval = 15) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if role == expected { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw NSError(domain: "MacTerminalSocket", code: 1, userInfo: [NSLocalizedDescriptionKey: "Mac socket never reached role \(expected) (actual: \(role ?? "nil"))"])
    }

    func waitForNoController(timeout: TimeInterval = 15) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            let state = lock.withLock { (_hasControlEvent, _controller) }
            if state.0 && state.1 == nil { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw NSError(domain: "MacTerminalSocket", code: 2, userInfo: [NSLocalizedDescriptionKey: "Mac socket still reports controller \(controller ?? "nil")"])
    }

    func waitForTranscript(containing needle: String, timeout: TimeInterval = 15) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if transcript.contains(needle) { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw NSError(domain: "MacTerminalSocket", code: 3, userInfo: [NSLocalizedDescriptionKey: "Mac transcript never contained “\(needle)” (tail: \(transcript.suffix(200)))"])
    }

    func takeControl() async throws {
        try await task.send(.string("{\"t\":\"take-control\"}"))
    }

    func releaseControl() async throws {
        try await task.send(.string("{\"t\":\"release-control\"}"))
    }

    func sendInput(_ text: String) async throws {
        let payload = try JSONSerialization.data(withJSONObject: ["t": "in", "d": text])
        try await task.send(.string(String(decoding: payload, as: UTF8.self)))
    }

    func close() {
        reader?.cancel()
        reader = nil
        task.cancel(with: .goingAway, reason: nil)
    }
}
