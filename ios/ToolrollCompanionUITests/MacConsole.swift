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
