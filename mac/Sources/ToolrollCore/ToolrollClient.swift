import struct ToolrollShared.TaskRecovery
import Foundation
import ToolrollShared

public enum ToolrollClientError: Error, LocalizedError, Sendable, Equatable {
    case invalidOrigin(String)
    case unauthenticated
    case refused(String)
    case passwordRequired(String)
    case passwordNotSet(String)
    case fullSignInNeeded(String)
    case httpStatus(Int, String)
    case unreachable(String)
    case decoding(String)

    public var errorDescription: String? {
        switch self {
        case .invalidOrigin(let o): return "Invalid workspace origin: \(o)"
        case .unauthenticated: return "Session ended or access changed — reconnect in Workspace Settings."
        case .refused(let m): return m
        case .passwordRequired(let m): return m
        case .passwordNotSet: return "Set a password to do this."
        case .fullSignInNeeded: return "Sign in with your password to do this."
        case .httpStatus(let code, let m): return m.isEmpty ? "Server answered HTTP \(code)." : m
        case .unreachable(let m): return "Could not reach Toolroll: \(m)"
        case .decoding(let m): return "Unexpected response shape: \(m)"
        }
    }
}

public enum ClientTransport: Sendable, Equatable {
    case localSession(LocalSessionCredentials)
    case remoteBearer(ConnectionProfile)

    public var origin: String {
        switch self {
        case .localSession(let s): return s.origin
        case .remoteBearer(let p): return p.origin
        }
    }

    public var account: String {
        switch self {
        case .localSession(let s): return s.account
        case .remoteBearer(let p): return p.account
        }
    }

    public var isLocalSession: Bool {
        if case .localSession = self { return true }
        return false
    }

    public var localSessionCookie: (name: String, value: String, origin: String)? {
        guard case .localSession(let s) = self,
              let eq = s.cookieHeader.firstIndex(of: "=")
        else { return nil }
        let name = String(s.cookieHeader[..<eq])
        let value = String(s.cookieHeader[s.cookieHeader.index(after: eq)...])
        return (name, value, s.origin)
    }
}

public actor ToolrollClient {
    public private(set) var transport: ClientTransport
    private var pinnedInstall: String?
    private var savedLogin: SavedLogin?
    private var renewal: Task<Bool, Never>?
    private enum SetupAttachment { case pending, consumed }
    private var setupTerminals: [String: SetupAttachment] = [:]
    private var terminalRepositories: [String: String] = [:]
    public var profile: ConnectionProfile {
        switch transport {
        case .remoteBearer(let p): return p
        case .localSession(let s):
            return ConnectionProfile(name: "local", origin: s.origin, account: s.account, token: "", label: "Local Toolroll")
        }
    }

    private let session: URLSession
    private let decoder: JSONDecoder
    private var unavailableRetryDelaysNanoseconds: [UInt64] = [250_000_000, 600_000_000]

    func setUnavailableRetryDelays(_ delays: [UInt64]) {
        unavailableRetryDelaysNanoseconds = delays
    }

    public init(profile: ConnectionProfile, session: URLSession = .shared) {
        self.transport = .remoteBearer(profile)
        self.session = session
        self.decoder = JSONDecoder()
    }

    public init(localSession: LocalSessionCredentials, session: URLSession = .shared, savedLogin: SavedLogin? = nil) {
        self.savedLogin = savedLogin
        self.transport = .localSession(localSession)
        self.pinnedInstall = Self.installPath(localSession.databasePath)
        self.session = session
        self.decoder = JSONDecoder()
    }

    public static func normalizedOrigin(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased()
        else {
            throw ToolrollClientError.invalidOrigin(raw)
        }
        let loopback = host == "127.0.0.1" || host == "localhost" || host == "::1"
        guard scheme == "https" || (scheme == "http" && loopback) else {
            throw ToolrollClientError.invalidOrigin("Origin must use HTTPS (or loopback HTTP).")
        }
        return url
    }

    func makeRequest(
        path: String,
        method: String = "GET",
        body: Data? = nil,
        contentType: String = "application/json",
        accept: String = "application/json",
        includeMutationKey: Bool = false
    ) throws -> URLRequest {
        let base = try Self.normalizedOrigin(transport.origin)
        guard let url = URL(string: path, relativeTo: base) else {
            throw ToolrollClientError.invalidOrigin(path)
        }
        var req = URLRequest(url: url, timeoutInterval: 25)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue(accept, forHTTPHeaderField: "Accept")

        switch transport {
        case .localSession(let s):
            req.setValue("terminal", forHTTPHeaderField: "x-toolroll-client")
            req.setValue(s.cookieHeader, forHTTPHeaderField: "Cookie")
            req.setValue(s.origin, forHTTPHeaderField: "Origin")
            req.setValue(s.csrf, forHTTPHeaderField: "x-csrf-token")
            if includeMutationKey || method == "POST" || method == "PATCH" || method == "PUT" || method == "DELETE" {
                req.setValue(s.key, forHTTPHeaderField: "x-toolroll-key")
                req.setValue("in-place", forHTTPHeaderField: "x-toolroll-act")
            }

        case .remoteBearer(let p):
            req.setValue("terminal-remote", forHTTPHeaderField: "x-toolroll-client")
            if !p.token.isEmpty {
                req.setValue("Bearer \(p.token)", forHTTPHeaderField: "Authorization")
            }
            if let ws = p.workspaceId, !ws.isEmpty {
                req.setValue(ws, forHTTPHeaderField: "x-toolroll-workspace")
            }
            if let rec = p.recoveryGeneration, !rec.isEmpty {
                req.setValue(rec, forHTTPHeaderField: "x-toolroll-recovery")
            }
        }

        if let body {
            req.httpBody = body
            req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    public struct FastReply: Decodable, Sendable {
        public let fast: FastApprovals?
        public let problem: String?
    }

    public func fastApprovals() async throws -> FastReply {
        try await send(try makeRequest(path: "/settings/approval?fast=1"), as: FastReply.self)
    }

    public func changeFast(_ preview: FastApprovals, password: String) async throws -> FastReply {
        guard case .localSession(let session) = transport else { throw ToolrollClientError.fullSignInNeeded("Sign in locally to change Fast.") }
        let fields = [("csrf", session.csrf), ("on", preview.on ? "0" : "1"), ("digest", preview.digest),
                      ("password", password), ("quiet", "1")]
        let request = try makeRequest(path: "/settings/fast-approvals", method: "POST",
                                      body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded")
        return try await send(request, as: FastReply.self)
    }

    public func appearance(_ value: AppearancePreference?, migrate: Bool) async throws -> AppearancePreference {
        guard let value else {
            return try await send(try makeRequest(path: "/settings/general?appearance=1"), as: AppearancePreference.self)
        }
        var fields = [("quiet", "1")] + value.fields(migrate: migrate).map { ($0.key, $0.value) }
        if case .localSession(let session) = transport { fields.append(("csrf", session.csrf)) }
        let request = try makeRequest(path: "/settings/appearance", method: "POST",
                                      body: Data(Self.formEncoded(fields).utf8),
                                      contentType: "application/x-www-form-urlencoded")
        return try await send(request, as: AppearancePreference.self)
    }

    private func formResponse(_ request: URLRequest, fields: [(String, String)],
                              delegate: (any URLSessionTaskDelegate)? = nil) async throws -> (Data, URLResponse) {
        if let ticket = fields.first(where: {
            ($0.0 == "password" || $0.0 == "token") && $0.1.hasPrefix(SavedLogin.prefix)
        })?.1 {
            guard case .localSession(let local) = transport, let savedLogin else { throw LoginConsole.failed }
            return try await savedLogin.submit(request, fields: fields, ticket: ticket, session: local)
        }
        do {
            let result = try await session.data(for: request, delegate: delegate)
            if (result.1 as? HTTPURLResponse)?.statusCode == 401, case .localSession(let local) = transport,
               request.value(forHTTPHeaderField: "Cookie") == local.cookieHeader {
                await savedLogin?.signedOut(local)
            }
            return result
        } catch { throw ToolrollClientError.unreachable(error.localizedDescription) }
    }

    func send<T: Decodable>(_ request: URLRequest, as type: T.Type, allowRedirects: Bool = true,
                            conflictError: (@Sendable (String?, String) -> any Error)? = nil, preserveForbidden: Bool = false,
                            fields: [(String, String)] = []) async throws -> T {
        let base = try Self.normalizedOrigin(transport.origin)
        let delegate: any URLSessionTaskDelegate = allowRedirects
            ? SameOriginRedirectSessionDelegate(expectedOrigin: base, requireLoopback: transport.isLocalSession)
            : NoRedirectSessionDelegate.shared
        let (data, response) = try await formResponse(request, fields: fields, delegate: delegate)
        guard let http = response as? HTTPURLResponse else {
            throw ToolrollClientError.unreachable("No HTTP response")
        }
        guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
            throw ToolrollClientError.refused("Refused response from unexpected host.")
        }
        if http.statusCode == 401 { throw ToolrollClientError.unauthenticated }
        if !(200...299).contains(http.statusCode) {
            if type == WorkflowEdit.self || type == WorkflowSaid.self || (type == WorkflowResult.self && fields.contains(where: { $0.0 == "act" && $0.1 == "save" })),
               let issue = try? decoder.decode(WorkflowEditError.self, from: data) { throw issue }
            if http.statusCode == 409, type == WorkflowReview.self,
               let issue = try? decoder.decode(WorkflowFieldError.self, from: data) { throw issue }
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            let msg = (obj?["words"] as? String)
                ?? (obj?["message"] as? String)
                ?? (obj?["error"] as? String)
                ?? (obj?["said"] as? String)
                ?? ""
            if http.statusCode == 409, let conflictError { throw conflictError(obj?["error"] as? String, msg) }
            if (http.statusCode == 403 && !preserveForbidden) || http.statusCode == 409 {
                throw ToolrollClientError.refused(msg.isEmpty ? "Action refused (\(http.statusCode))." : msg)
            }
            throw ToolrollClientError.httpStatus(http.statusCode, msg)
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            let preview = String(data: data.prefix(240), encoding: .utf8) ?? "<binary>"
            throw ToolrollClientError.decoding("\(String(describing: error)) | body: \(preview)")
        }
    }

    public static func formEncoded(_ fields: [(String, String)]) -> String {
        var allowed = CharacterSet.alphanumerics.intersection(CharacterSet(charactersIn: Unicode.Scalar(0)...Unicode.Scalar(127)))
        allowed.insert(charactersIn: "-._*")
        let encode = { (text: String) in text.addingPercentEncoding(withAllowedCharacters: allowed) ?? "" }
        return fields.map { "\(encode($0.0))=\(encode($0.1))" }.joined(separator: "&")
    }

    public static func refusal(_ words: String) -> ToolrollClientError {
        let said = words.trimmingCharacters(in: .whitespacesAndNewlines)
        if said == "Set a password to do this." { return .passwordNotSet(said) }
        if said == "Sign in with your password to do this." { return .fullSignInNeeded(said) }
        let lower = said.lowercased()
        if lower.contains("sign in with it") || lower.contains("sign in again") || lower.contains("sign in with your password") {
            return .fullSignInNeeded(said)
        }
        if lower.contains("password") || lower.contains("step-up") { return .passwordRequired(said) }
        return .refused(said)
    }

    public func setFirstPassword(_ password: String) async throws {
        guard case .localSession(let s) = transport else {
            throw ToolrollClientError.refused("Set a password from Toolroll on this Mac.")
        }
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(s.origin)
        let body = Self.formEncoded([("csrf", s.csrf), ("password", password), ("again", password)])
        let req = try makeRequest(path: "/password/set", method: "POST", body: Data(body.utf8),
                                  contentType: "application/x-www-form-urlencoded", accept: "text/html", includeMutationKey: true)
        let (_, response): (Data, URLResponse)
        do { (_, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared) } catch { throw ToolrollClientError.unreachable(error.localizedDescription) }
        if let http = response as? HTTPURLResponse, !LocalConsoleConnector.matchesOrigin(http.url, expected: base) {
            throw ToolrollClientError.refused("Refused response from unexpected host.")
        }
    }

    private struct LocalLoginPayload: Decodable {
        struct CookieObj: Decodable {
            let name: String
            let value: String
        }
        let version: Int
        let account: String
        let cookie: CookieObj
        let csrf: String
        let key: String
        let epoch: String
        let passwordSet: Bool?
    }

    public func signInWithPassword(
        account: String,
        password: String,
        expectedOrigin: String? = nil,
        authMethod: LocalSessionAuthMethod = .passwordSignIn
    ) async throws -> LocalSessionCredentials {
        guard !password.hasPrefix(SavedLogin.prefix) else { throw LoginConsole.failed }
        guard case .localSession(let current) = transport else {
            throw ToolrollClientError.refused("Sign in with your password on a local workspace.")
        }
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(current.origin)
        if let expectedOrigin {
            let expected = try LocalConsoleConnector.validatedLoopbackOrigin(expectedOrigin)
            guard LocalConsoleConnector.matchesOrigin(base, expected: expected) else {
                throw ToolrollClientError.refused("Workspace host changed. Sign in again.")
            }
        }
        let body = Self.formEncoded([("name", account), ("token", password)])
        var req = try makeRequest(
            path: "/login",
            method: "POST",
            body: Data(body.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json"
        )
        req.httpShouldHandleCookies = false
        req.setValue("terminal", forHTTPHeaderField: "X-Toolroll-Client")
        for header in ["Origin", "Cookie", "x-toolroll-key", "x-csrf-token", "x-toolroll-act"] {
            req.setValue(nil, forHTTPHeaderField: header)
        }
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        } catch {
            throw ToolrollClientError.unreachable(error.localizedDescription)
        }
        guard let http = response as? HTTPURLResponse else {
            throw ToolrollClientError.unreachable("No HTTP response from Toolroll.")
        }
        if (300...399).contains(http.statusCode) {
            throw ToolrollClientError.refused("Refused unexpected redirect during sign-in.")
        }
        guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
            throw ToolrollClientError.refused("Refused response from unexpected host during sign-in.")
        }
        if http.statusCode != 200 {
            struct ErrorPayload: Decodable { let error: String }
            if let ref = try? decoder.decode(ErrorPayload.self, from: data), !ref.error.isEmpty {
                throw ToolrollClientError.refused(ref.error)
            }
            throw ToolrollClientError.httpStatus(http.statusCode, "Sign-in failed (HTTP \(http.statusCode)).")
        }
        let parsed: LocalLoginPayload
        do {
            parsed = try decoder.decode(LocalLoginPayload.self, from: data)
        } catch {
            throw ToolrollClientError.decoding(error.localizedDescription)
        }
        guard parsed.account == account, case .localSession(let latest) = transport, latest == current
        else { throw ToolrollClientError.unauthenticated }
        let effectiveAuth: LocalSessionAuthMethod = authMethod == .keychainSignIn ? .keychainSignIn : .passwordSignIn
        var upgraded = LocalSessionCredentials(
            origin: current.origin,
            account: parsed.account,
            cookieHeader: "\(parsed.cookie.name)=\(parsed.cookie.value)",
            csrf: parsed.csrf,
            key: parsed.key,
            epoch: parsed.epoch,
            databasePath: current.databasePath,
            passwordSet: parsed.passwordSet ?? true,
            authMethod: effectiveAuth
        )
        upgraded.fullSignIn = true
        transport = .localSession(upgraded)
        sessionRenewed?(upgraded)
        return upgraded
    }

    public func adoptLogin(_ fresh: LocalSessionCredentials) -> Bool {
        guard case .localSession(let current) = transport, fresh.fullSignIn, fresh.origin == current.origin,
              Self.renewalAllowed(pinned: pinnedInstall, current: current, fresh: fresh) else { return false }
        transport = .localSession(fresh)
        return true
    }

    static let staleSessionWords = ["Toolroll restarted", "isn't connected to Toolroll"]

    static func isStaleSession(_ error: Error) -> Bool {
        let words = error.localizedDescription
        return staleSessionWords.contains { words.contains($0) }
    }

    private func reconnectLocalSession() async -> Bool {
        if let renewal { return await renewal.value }
        guard case .localSession(let current) = transport else { return false }
        let task = Task { () -> Bool in
            let fresh: LocalSessionCredentials?
            if let savedLogin, await savedLogin.hasSession {
                fresh = await savedLogin.renew(current)
            } else {
                fresh = await LocalConsoleConnector.discoverAndConnect()
            }
            guard let fresh, transport == .localSession(current),
                  Self.renewalAllowed(pinned: pinnedInstall, current: current, fresh: fresh) else { return false }
            transport = .localSession(fresh)
            sessionRenewed?(fresh)
            return true
        }
        renewal = task
        defer { renewal = nil }
        return await task.value
    }

    var permissionDatabase: String? {
        guard case .localSession(let session) = transport, let pinnedInstall,
              Self.installPath(session.databasePath) == pinnedInstall else { return nil }
        return pinnedInstall
    }

    public func servicePermissions() async -> ServicePermissions? {
        guard let database = permissionDatabase else { return nil }
        let status = await Task.detached(priority: .utility) {
            LocalConsoleConnector.servicePermissions(databasePath: database)
        }.value
        return permissionDatabase == database ? status : nil
    }

    public static func installPath(_ path: String) -> String {
        URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
    }

    static func renewalAllowed(pinned: String?, current: LocalSessionCredentials, fresh: LocalSessionCredentials) -> Bool {
        guard let pinned else { return false }
        return sameInstall(current, fresh) && installPath(fresh.databasePath) == pinned
    }

    static func sameInstall(_ a: LocalSessionCredentials, _ b: LocalSessionCredentials) -> Bool {
        a.account == b.account && installPath(a.databasePath) == installPath(b.databasePath)
    }

    private var sessionRenewed: (@Sendable (LocalSessionCredentials) -> Void)?

    public func onSessionRenewed(_ handler: @escaping @Sendable (LocalSessionCredentials) -> Void) {
        sessionRenewed = handler
    }

    private func renewingStaleSession<T>(renewOnStatus: Int? = nil, _ op: () async throws -> T) async throws -> T {
        do {
            return try await op()
        } catch {
            if !Self.isStaleSession(error) {
                guard case ToolrollClientError.httpStatus(let status, _) = error, status == renewOnStatus else { throw error }
            }
            guard await reconnectLocalSession() else { throw error }
            return try await op()
        }
    }

    func sendFormAct(path: String, fields: [(String, String)], defaultDone: String) async throws -> String {
        try await renewingStaleSession { try await sendFormActOnce(path: path, fields: fields, defaultDone: defaultDone) }
    }

    private func sendFormActOnce(path: String, fields: [(String, String)], defaultDone: String) async throws -> String {
        try await sendFormActReply(path: path, fields: fields, defaultDone: defaultDone).words
    }

    private struct FormActReply {
        let words: String
        let landedAt: URL?
        let location: String?
    }

    private func sendFormActReply(path: String, fields: [(String, String)], defaultDone: String) async throws -> FormActReply {
        guard case .localSession(let s) = transport else {
            throw ToolrollClientError.refused("This action requires a local or signed-in session.")
        }
        let formBody = Self.formEncoded([("csrf", s.csrf)] + fields)
        let req = try makeRequest(
            path: path,
            method: "POST",
            body: Data(formBody.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json",
            includeMutationKey: true
        )

        let base = try Self.normalizedOrigin(transport.origin)
        let taskNote = path.hasSuffix("/steer") && fields.count == 1 && fields.first?.0 == "note"
        let delegate: any URLSessionTaskDelegate = taskNote ? NoRedirectSessionDelegate.shared :
            SameOriginRedirectSessionDelegate(expectedOrigin: base, requireLoopback: transport.isLocalSession)
        let (data, response) = try await formResponse(req, fields: [("csrf", s.csrf)] + fields, delegate: delegate)
        guard let http = response as? HTTPURLResponse else {
            throw ToolrollClientError.unreachable("No HTTP response")
        }
        guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
            throw ToolrollClientError.refused("Refused response from unexpected host.")
        }
        if http.statusCode == 401 {
            throw ToolrollClientError.unauthenticated
        }

        let composer = path == "/tasks/add" || path == "/chat" || path.hasSuffix("/steer")
        let reply = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        if path.hasSuffix("/steer"), !taskNote, [400, 404, 409].contains(http.statusCode) {
            let words = reply?["words"] as? String ?? "The agent can’t take this note. Choose another recipient."
            throw ToolrollClientError.httpStatus(http.statusCode, words)
        }
        if let obj = reply {
            let words = (obj["words"] as? String)
                ?? (obj["error"] as? String)
                ?? (obj["said"] as? String)
                ?? (obj["message"] as? String)
                ?? ""
            let outcome = obj["outcome"] as? String
            let ok = obj["ok"] as? Bool
            if outcome == "refused" || http.statusCode >= 400 || (composer && (ok == false || (outcome != "done" && ok != true))) {
                throw Self.refusal(words.isEmpty ? "Action refused (\(http.statusCode))." : words)
            }
            return FormActReply(words: words.isEmpty ? defaultDone : words, landedAt: http.url,
                                location: http.value(forHTTPHeaderField: "Location"))
        }

        let redirectOutcome = Self.parseRedirectFeedback(
            finalURL: http.url,
            locationHeader: http.value(forHTTPHeaderField: "Location")
        )
        if let problem = redirectOutcome.problem {
            throw Self.refusal(problem)
        }
        let location = http.value(forHTTPHeaderField: "Location")
        if composer {
            let target = location.flatMap { URL(string: $0, relativeTo: http.url) } ?? http.url
            let task = Self.filedTaskId(landedAt: http.url, location: location)
            let sent = target.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: true) }?.queryItems?.first { $0.name == "sent" }?.value
            let started = fields.contains { $0.0 == "preset" } && flowCardRef(href: target.map { $0.path + "?" + ($0.query ?? "") }) != nil
            let confirmed = taskNote ? http.statusCode == 303 && location == String(path.dropLast("/steer".count)) :
                path == "/tasks/add" ? task != nil || started || Self.leadProject(target) != nil :
                task.map { "/t/\($0)/steer" } == path && sent != nil && sent == fields.first { $0.0 == "key" }?.1
            guard confirmed, (200...399).contains(http.statusCode) else {
                throw ToolrollClientError.refused("Toolroll didn’t confirm delivery. Check before retrying.")
            }
        }
        if let said = redirectOutcome.said {
            return FormActReply(words: said, landedAt: http.url, location: location)
        }

        if (200...399).contains(http.statusCode) {
            return FormActReply(words: defaultDone, landedAt: http.url, location: location)
        }
        throw ToolrollClientError.httpStatus(http.statusCode, "Action failed (HTTP \(http.statusCode)).")
    }

    public static func parseRedirectFeedback(finalURL: URL?, locationHeader: String?) -> (said: String?, problem: String?) {
        let candidates: [URL] = [
            locationHeader.flatMap { URL(string: $0, relativeTo: finalURL) },
            finalURL,
        ].compactMap { $0 }

        for url in candidates {
            guard let items = URLComponents(url: url, resolvingAgainstBaseURL: true)?.queryItems else { continue }
            if let problem = items.first(where: { $0.name == "problem" })?.value, !problem.isEmpty {
                return (nil, problem)
            }
            if let said = items.first(where: { $0.name == "said" })?.value, !said.isEmpty {
                return (said, nil)
            }
        }
        return (nil, nil)
    }

    public func alertTarget(_ id: Int) async throws -> AlertTarget? {
        guard id > 0 else { return nil }
        let target = try await send(try makeRequest(path: "/work/rows?alert=\(id)"), as: AlertTarget.self, allowRedirects: false)
        return target.id == id ? target : nil
    }

    public func fetchTaskConversation(taskId: String, before: String? = nil) async throws -> TaskConversation {
        guard Self.validFiledTaskId(taskId) else { throw ToolrollClientError.refused("Invalid task.") }
        let query = before.map { "?" + Self.formEncoded([("before", $0)]) } ?? ""
        let request = try makeRequest(path: "/t/\(taskId)/conversation" + query)
        return try await send(request, as: TaskConversation.self, allowRedirects: false, preserveForbidden: true)
    }

    public struct TaskTail: Decodable, Sendable {
        public let live: Bool
        public let window: LiveWindow

        public var runWindow: LiveRunWindowResponse {
            let records = (window.records ?? []).map {
                LiveAgentRecord(k: $0.kind.rawValue, at: $0.at, detail: $0.detail, textLines: $0.text ?? [],
                                stepId: $0.stepId, kind: $0.stepKind, target: $0.target, once: $0.once,
                                ok: $0.ok, out: $0.out ?? [], desc: $0.desc, subIndex: $0.stream,
                                via: $0.via, parent: $0.parent)
            }
            return LiveRunWindowResponse(live: live, records: records, cursor: window.cursor, restarted: window.restarted == true)
        }
    }

    public func fetchTaskTail(run: Int, cursor: String) async throws -> TaskTail {
        let request = try makeRequest(path: Self.liveRunWindowPath(runId: run, cursor: cursor))
        return try await send(request, as: TaskTail.self, allowRedirects: false, preserveForbidden: true)
    }

    private func workRequest(view: String?, order: NeedsOrder, cursor: String?) throws -> URLRequest {
        var request = try makeRequest(path: Self.workRowsPath(view: view, order: order, cursor: cursor))
        request.setValue("1", forHTTPHeaderField: "X-Toolroll-Agents")
        return request
    }

    private func sendRetryingUnavailable<T: Decodable>(_ request: URLRequest, as type: T.Type) async throws -> T {
        var attempt = 0
        while true {
            do {
                return try await send(request, as: type)
            } catch ToolrollClientError.httpStatus(503, _) where attempt < unavailableRetryDelaysNanoseconds.count {
                let delay = unavailableRetryDelaysNanoseconds[attempt]
                attempt += 1
                if delay > 0 {
                    try? await Task.sleep(nanoseconds: delay)
                }
                try Task.checkCancellation()
            }
        }
    }

    public func fetchWorkRows(view: String? = nil, order: NeedsOrder = .newest) async throws -> WorkRowsResponse {
        await renewAfterRestart()
        var request = try workRequest(view: view, order: order, cursor: nil)
        if view == nil { request.setValue("1", forHTTPHeaderField: "X-Toolroll-Alerts") }
        let first = try await sendRetryingUnavailable(request, as: WorkRowsResponse.self)
        guard view == nil, first.next != nil, first.rows.last?.rank == 0 else { return first }
        var waiting: [WorkRow] = []
        var cursor: String? = nil
        repeat {
            let page = try await sendRetryingUnavailable(try workRequest(view: "needs-you", order: order, cursor: cursor), as: WorkRowsResponse.self)
            waiting += page.rows
            cursor = Self.cursor(of: page)
        } while cursor != nil && waiting.count < Self.waitingMax
        let seen = Set(waiting.map(\.id))
        return first.withRows(waiting + first.rows.filter { $0.rank != 0 && !seen.contains($0.id) })
    }

    public func fetchQueuedRows(cursor: String? = nil) async throws -> (rows: [WorkRow], next: String?) {
        let page = try await sendRetryingUnavailable(try workRequest(view: "queued", order: .newest, cursor: cursor), as: WorkRowsResponse.self)
        return (page.rows, Self.cursor(of: page))
    }

    private static func cursor(of page: WorkRowsResponse) -> String? {
        page.next.flatMap { URLComponents(string: $0)?.queryItems?.first { $0.name == "cursor" }?.value }
    }

    static let waitingMax = 2_000

    static func workRowsPath(view: String?, order: NeedsOrder, cursor: String?) -> String {
        var items: [URLQueryItem] = []
        if let view { items.append(URLQueryItem(name: "view", value: view)) }
        if let cursor { items.append(URLQueryItem(name: "cursor", value: cursor)) }
        if order == .oldest { items.append(URLQueryItem(name: "order", value: "oldest")) }
        var parts = URLComponents()
        parts.path = "/work/rows"
        parts.queryItems = items.isEmpty ? nil : items
        return parts.string ?? "/work/rows"
    }

    public func fetchSteps(taskId: String, withChoices: Bool = false) async throws -> StepCardsResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        var request = try makeRequest(path: "/t/\(enc)/steps\(withChoices ? "?choices=1" : "")")
        request.setValue("task.recovery.v1,task.finish.v1", forHTTPHeaderField: "x-toolroll-features")
        return try await send(request, as: StepCardsResponse.self)
    }

    public func fetchApprovalCard(taskId: String) async throws -> ApprovalCard {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        return try await send(
            try makeRequest(path: "/t/\(enc)/approval?stepup=1", includeMutationKey: true),
            as: ApprovalCard.self
        )
    }

    public func fetchDiff(taskId: String, runId: Int? = nil) async throws -> ResultDiffResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let q = runId.map { "?run=\($0)" } ?? ""
        return try await send(try makeRequest(path: "/t/\(enc)/diff\(q)"), as: ResultDiffResponse.self)
    }

    public func fetchTaskResult(taskId: String, runId: Int? = nil) async throws -> TaskResultResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let q = runId.map { "?run=\($0)" } ?? ""
        return try await send(try makeRequest(path: "/t/\(enc)/result\(q)"), as: TaskResultResponse.self)
    }

    public func fetchTaskOverview(taskId: String) async throws -> TaskOverviewResponse? {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        do {
            return try await send(try makeRequest(path: "/engine/tasks/\(enc)/overview"), as: TaskOverviewResponse.self)
        } catch ToolrollClientError.httpStatus(404, _) {
            return nil
        }
    }

    public func fetchAuthenticatedBytes(path: String) async throws -> Data {
        let req = try makeRequest(path: path, accept: "*/*")
        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            throw ToolrollClientError.httpStatus(status, "Could not load evidence (\(status)).")
        }
        return data
    }

    public func fetchDiffFile(taskId: String, fileIndex: Int, runId: Int? = nil) async throws -> ResultDiffFileResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        var comps = URLComponents()
        comps.queryItems = [URLQueryItem(name: "file", value: String(fileIndex))]
        if let runId { comps.queryItems?.append(URLQueryItem(name: "run", value: String(runId))) }
        let query = comps.percentEncodedQuery.map { "?\($0)" } ?? ""
        return try await send(try makeRequest(path: "/t/\(enc)/diff\(query)"), as: ResultDiffFileResponse.self)
    }

    public func fetchDiffContext(
        taskId: String,
        fileIndex: Int,
        runId: Int,
        from: Int,
        count: Int
    ) async throws -> ResultDiffContext {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let clampedFrom = max(1, from)
        let clampedCount = min(max(1, count), EngineAPIConstants.diffContextMax)
        var comps = URLComponents()
        comps.queryItems = [
            URLQueryItem(name: "run", value: String(runId)),
            URLQueryItem(name: "file", value: String(fileIndex)),
            URLQueryItem(name: "from", value: String(clampedFrom)),
            URLQueryItem(name: "count", value: String(clampedCount)),
        ]
        let query = comps.percentEncodedQuery.map { "?\($0)" } ?? ""
        return try await send(try makeRequest(path: "/t/\(enc)/diff\(query)"), as: ResultDiffContext.self)
    }

    public func fetchPresence() async throws -> PresenceSnapshot {
        try await send(try makeRequest(path: "/api/presence"), as: PresenceSnapshot.self)
    }

    public func fetchCandidates(taskId: String) async throws -> CandidatesListResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        return try await send(try makeRequest(path: "/api/handoff/task/\(enc)/candidates"), as: CandidatesListResponse.self)
    }

    public func fetchDirectChatTermState(threadId: String) async throws -> TermStateResponse {
        guard Self.isHex32ThreadId(threadId) else {
            throw ToolrollClientError.refused("Invalid chat id.")
        }
        guard transport.isLocalSession else {
            throw ToolrollClientError.refused("Direct Chat terminals are only available on a local Toolroll console.")
        }
        return try await renewingStaleSession {
            try await send(
                try makeRequest(path: "/term/state?thread=\(threadId)"),
                as: TermStateResponse.self,
                allowRedirects: false
            )
        }
    }

    public static func isHex32ThreadId(_ value: String) -> Bool {
        value.count == 32 && value.unicodeScalars.allSatisfy {
            ($0.value >= 48 && $0.value <= 57) || ($0.value >= 97 && $0.value <= 102)
        }
    }

    public func fetchTerminals() async throws -> TermStateResponse {
        let path = transport.isLocalSession ? "/term/state" : "/api/handoff/terminals"
        let state = try await send(try makeRequest(path: path), as: TermStateResponse.self, allowRedirects: false)
        var repos: [String: String] = [:]
        for item in state.sessions {
            try Self.validateTerminalId(item.id)
            guard repos.updateValue(item.repo, forKey: item.id) == nil else {
                throw ToolrollClientError.refused("The server listed the same terminal twice.")
            }
        }
        terminalRepositories = repos
        return state
    }

    public func openedThread(_ opening: String) async throws {
        guard let thread = opening.split(separator: "|").first,
              let key = String(thread).addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return }
        let request = try makeRequest(path: "/engine/chat/thread/\(key)/read", method: "POST",
                                      body: JSONEncoder().encode(["opening": opening]))
        struct Receipt: Decodable { let ok: Bool }
        _ = try await send(request, as: Receipt.self, allowRedirects: false)
    }

    public func fetchLeadChat(project: String? = nil, past: Int? = nil) async throws -> LeadChatResponse {
        try await send(try makeRequest(path: Self.leadChatPath(project: project, past: past)), as: LeadChatResponse.self)
    }

    public func crewChat(_ call: CrewCall, project: String?) async throws -> CrewResult {
        let fields = call.params
        var result = CrewResult()
        if call.method == "lead.crew.read" {
            let path = Self.leadChatPath(project: project, past: nil)
            let position = fields.crewCursor.map { "crewCursor=\($0)&" } ?? fields.crewBefore.map { "crewBefore=\($0)&" } ?? ""
            let cursor = position + "jobCursor=\(fields.jobCursor ?? 0)"
            let request = try makeRequest(path: path + (path.contains("?") ? "&" : "?") + cursor)
            return try await send(request, as: CrewResult.self)
        }
        guard transport.isLocalSession else { throw ToolrollClientError.unauthenticated }
        if let task = fields.task, let run = fields.run {
            if let note = fields.note, let key = fields.idempotencyKey {
                if SecretText.mayHoldKey(note) { result.said = Self.secretNote; return result }
                do {
                    _ = try await steerTask(taskId: task, note: note, liveRun: run, key: key.replacingOccurrences(of: "-", with: ""))
                } catch ToolrollClientError.httpStatus(let code, let words) where [400, 404, 409].contains(code) {
                    result.said = words
                    return result
                }
            } else if call.method == "crew.board.stop" {
                _ = try await stopTask(taskId: task, runId: run)
                result.stopping = true
            } else { throw ToolrollClientError.refused("Select a running task.") }
            result.run = run
            return result
        }
        let request = try makeRequest(path: "/engine/chat/crew", method: "POST", body: JSONEncoder().encode(call),
                                      contentType: "application/json", includeMutationKey: true)
        do {
            return try await send(request, as: CrewResult.self, allowRedirects: false)
        } catch ToolrollClientError.refused(let words) where fields.idempotencyKey != nil {
            result.said = words
            return result
        }
    }

    public func taskWorkflowCards(_ task: String) async throws -> [LeadChatCard] {
        guard canConfirmWorkflow, !task.isEmpty, let key = task.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else {
            throw ToolrollClientError.fullSignInNeeded("Sign in to review workflows.")
        }
        let page = try await send(try makeRequest(path: "/engine/chat?task=" + key), as: LeadChatResponse.self)
        guard page.room.removingPercentEncoding == "chat?task=" + task else { return [] }
        return page.messages.flatMap(\.cards).filter { $0.workflow == true && $0.state == "pending" && $0.workflowDraft != nil }
    }

    public static func leadChatPath(project: String?, past: Int?) -> String {
        if let past { return "/engine/chat?past=\(past)" }
        if let project, !project.isEmpty,
           let enc = project.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            return "/engine/chat?project=\(enc)"
        }
        return "/engine/chat"
    }

    public func startNewLeadConversation(project: String?) async throws -> String {
        var fields: [(String, String)] = [("return", "/chat")]
        if let project, !project.isEmpty { fields.append(("project", project)) }
        return try await sendFormAct(path: "/chat/mate/new", fields: fields, defaultDone: "New conversation.")
    }

    private struct TeamReply: Decodable {
        struct Result: Decodable {
            let starters: [LeadStarter]?
            let leadId, conversationId: String?
            let messageId: Int?
            let pins: [LeadPin]?
        }
        let result: Result?
        struct Snapshot: Decodable {
            let leads: [TeamLeadSummary]?
            let canCreateLead: Bool?
            let projects: [String]?
        }
        let ok: Bool
        let message: String?
        let snapshot: Snapshot?
    }

    public func fetchLeadPins() async throws -> [LeadPin] {
        struct Reply: Decodable {
            let ok: Bool
            let result: LeadPins?
        }
        let request = try makeRequest(path: "/api/team?pins=1")
        let reply = try await send(request, as: Reply.self, allowRedirects: false)
        guard reply.ok, let result = reply.result else { throw ToolrollClientError.refused("Couldn’t load pinned Leads.") }
        return result.pins
    }

    public static let adviceChanged = Notification.Name("ToolrollAdviceChanged")
    private var adviceRead = 0

    public func adviceInbox() async throws -> AdviceInbox {
        adviceRead += 1
        let ticket = adviceRead
        let inbox = try await send(makeRequest(path: "/api/consultations?pending=1"), as: AdviceInbox.self, allowRedirects: false)
        if ticket == adviceRead {
            NotificationCenter.default.post(name: Self.adviceChanged, object: self, userInfo: ["count": inbox.result.count])
        }
        return inbox
    }

    public func decideAdvice(id: String, send shouldSend: Bool) async throws {
        struct Reply: Decodable { let ok: Bool }
        guard let uuid = UUID(uuidString: id) else { throw ToolrollClientError.refused("Reload requests.") }
        let action = shouldSend ? "confirm" : "decline"
        let path = "/api/consultations/\(uuid.uuidString.lowercased())/\(action)"
        let request = try makeRequest(path: path, method: "POST", body: Data("{}".utf8), includeMutationKey: true)
        let reply = try await send(request, as: Reply.self, allowRedirects: false)
        guard reply.ok else { throw ToolrollClientError.refused("Reload requests.") }
    }

    public func fetchTeam() async throws -> TeamLeadsRead {
        let reply = try await send(makeRequest(path: "/api/team?starters=1"), as: TeamReply.self, allowRedirects: false)
        guard reply.ok, let snapshot = reply.snapshot else { throw ToolrollClientError.refused("Couldn’t load Leads.") }
        return TeamLeadsRead(leads: snapshot.leads ?? [], canCreateLead: snapshot.canCreateLead ?? false,
                             projects: snapshot.projects ?? [], starters: reply.result?.starters ?? [])
    }

    private struct TeamBody<Args: Encodable>: Encodable {
        let operation: String
        let args: Args
    }

    private func teamChange<Args: Encodable>(_ operation: String, _ args: Args) async throws -> TeamReply {
        let body = try JSONEncoder().encode(TeamBody(operation: operation, args: args))
        let request = try makeRequest(path: "/api/team", method: "POST", body: body, includeMutationKey: true)
        let reply = try await send(request, as: TeamReply.self, allowRedirects: false)
        guard reply.ok else { throw ToolrollClientError.refused(reply.message ?? "Check this conversation and try again.") }
        return reply
    }

    public func createTeamLead(name: String, projects: [String], preset: String? = nil, focus: String? = nil,
                               instructions: String? = nil, requestId: String = UUID().uuidString) async throws -> String {
        struct Args: Encodable {
            let name: String
            let projects: [String]
            let preset, domain_summary, instructions: String?
            let requestId: String
        }
        let args = Args(name: name, projects: projects, preset: preset, domain_summary: focus, instructions: instructions, requestId: requestId)
        guard let id = try await teamChange("create-lead", args).result?.leadId, !id.isEmpty else {
            throw ToolrollClientError.refused("Check the Lead list before trying again.")
        }
        return id
    }

    public func setLeadPin(_ id: String, pinned: Bool) async throws -> [LeadPin] {
        struct Args: Encodable { let leadId: String; let pinned: Bool; let requestId: String }
        let args = Args(leadId: id, pinned: pinned, requestId: UUID().uuidString)
        guard let pins = try await teamChange("pin", args).result?.pins else { throw ToolrollClientError.refused("Reload pinned Leads.") }
        return pins
    }

    private struct TeamChatReply<Chat: Decodable>: Decodable {
        let ok: Bool
        let snapshot: Chat?
    }

    public func fetchDomainChat<Chat: Decodable & Sendable>(leadId: String, conversationId: String?, as: Chat.Type) async throws -> Chat {
        let fields = conversationId.map { [("conversation", $0)] } ?? [("lead", leadId)]
        let request = try makeRequest(path: "/api/team?" + Self.formEncoded(fields))
        let reply = try await send(request, as: TeamChatReply<Chat>.self, allowRedirects: false)
        guard reply.ok, let snapshot = reply.snapshot else { throw ToolrollClientError.refused("Reopen this Lead.") }
        return snapshot
    }

    public func startPrivateChat(leadId: String, title: String, projects: [String], requestId: String) async throws -> String {
        struct Args: Encodable {
            let leadId, title: String
            let projects: [String]
            let requestId: String
            let visibility = "private"
        }
        let args = Args(leadId: leadId, title: title, projects: projects, requestId: requestId)
        guard let id = try await teamChange("create-conversation", args).result?.conversationId else {
            throw ToolrollClientError.refused("Reload this Lead to check the conversation.")
        }
        return id
    }

    public func enableDomainChat(conversationId: String, terms: String) async throws {
        _ = try await teamChange("authorize", ["conversationId": conversationId, "termsDigest": terms])
    }

    public func sendDomainMessage(conversationId: String, text: String, requestId: String) async throws {
        let reply = try await teamChange("send", ["conversationId": conversationId, "text": text, "requestId": requestId])
        guard reply.result?.messageId != nil else { throw ToolrollClientError.refused("Check whether the message arrived.") }
    }

    private func sendDirectChatForm<T: Decodable>(
        path: String,
        fields: [(String, String)],
        as type: T.Type,
        timeoutInterval: TimeInterval = 30
    ) async throws -> T {
        try await renewingStaleSession {
            guard case .localSession(let s) = transport else {
                throw ToolrollClientError.refused("Direct chat is only available on your local Toolroll install.")
            }
            let formBody = Self.formEncoded([("csrf", s.csrf)] + fields)
            var req = try makeRequest(
                path: path,
                method: "POST",
                body: Data(formBody.utf8),
                contentType: "application/x-www-form-urlencoded",
                accept: "application/json",
                includeMutationKey: true
            )
            req.timeoutInterval = timeoutInterval
            let (data, response) = try await formResponse(req, fields: [("csrf", s.csrf)] + fields)
            guard let http = response as? HTTPURLResponse else {
                throw ToolrollClientError.unreachable("No HTTP response")
            }
            if http.statusCode == 401 {
                throw ToolrollClientError.unauthenticated
            }
            let sending = type == DirectChatStartedResponse.self || type == DirectChatMessageReply.self || type == DirectChatAttachedResponse.self
            if !sending || (200...299).contains(http.statusCode), let decoded = try? decoder.decode(T.self, from: data) {
                return decoded
            }
            if http.statusCode == 409, let reply = try? decoder.decode(DirectChatStartedResponse.self, from: data),
               let pasted = PastedSecret(reply) { throw pasted }
            if !(200...299).contains(http.statusCode) {
                let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                let msg = (obj?["error"] as? String)
                    ?? (obj?["words"] as? String)
                    ?? (obj?["message"] as? String)
                    ?? ""
                if http.statusCode == 403 || http.statusCode == 409 {
                    throw Self.refusal(msg.isEmpty ? "Action refused (\(http.statusCode))." : msg)
                }
                throw ToolrollClientError.httpStatus(http.statusCode, msg)
            }
            do {
                return try decoder.decode(T.self, from: data)
            } catch {
                let preview = String(data: data.prefix(240), encoding: .utf8) ?? "<binary>"
                throw ToolrollClientError.decoding("\(String(describing: error)) | body: \(preview)")
            }
        }
    }

    public func fetchDirectChats(project: String? = nil) async throws -> DirectChatsListResponse {
        try await renewingStaleSession {
            var url = URLComponents()
            url.path = "/engine/direct-chats"
            if let project, !project.isEmpty { url.queryItems = [URLQueryItem(name: "project", value: project)] }
            let path = url.string ?? "/engine/direct-chats"
            let req = try makeRequest(path: path)
            let (data, response): (Data, URLResponse)
            do {
                (data, response) = try await session.data(for: req)
            } catch {
                throw ToolrollClientError.unreachable(error.localizedDescription)
            }
            guard let http = response as? HTTPURLResponse else {
                throw ToolrollClientError.unreachable("No HTTP response")
            }
            if http.statusCode == 401 { throw ToolrollClientError.unauthenticated }
            if let decoded = try? decoder.decode(DirectChatsListResponse.self, from: data),
               http.statusCode == 200 || (http.statusCode == 403 && !decoded.available && decoded.threads.isEmpty) {
                return decoded
            }
            throw ToolrollClientError.httpStatus(http.statusCode, "Could not load direct chats.")
        }
    }

    public func answerDirectSecret(threadId: String, fields: [String: String]) async throws {
        guard Set(fields.keys).isSubset(of: ["turn", "secretCard", "destination", "secretValue", "secretRef", "replace", "githubRepo", "secretName"])
        else { throw DirectSecretFailure.changed }
        guard let (status, reply) = try await directSecret("messages", threadId: threadId, fields: fields, as: DirectChatStartedResponse.self)
        else { throw DirectSecretFailure.unavailable }
        guard status == 200, reply.ok, reply.threadId == threadId, Self.isHex32ThreadId(reply.turnId ?? "")
        else { throw DirectSecretFailure(reply.error) }
    }

    public func directSecretChoices(threadId: String, turn: String, secretCard: String, item: String?) async throws -> [DirectChatSecretChoice] {
        var fields = ["turn": turn, "secretCard": secretCard]
        fields["secretRef"] = item
        guard let (status, reply) = try await directSecret("secret-choices", threadId: threadId, fields: fields, as: DirectChatSecretChoicesResponse.self)
        else { throw DirectSecretFailure.noAnswer }
        guard status == 200, reply.ok, let choices = reply.choices else { throw DirectSecretFailure(reply.error) }
        return choices
    }

    private func directSecret<T: Decodable>(_ route: String, threadId: String, fields: [String: String], as type: T.Type) async throws -> (Int, T)? {
        guard case .localSession(let local) = transport, Self.isHex32ThreadId(threadId),
              Self.isHex32ThreadId(fields["turn"] ?? ""), Self.isHex32ThreadId(fields["secretCard"] ?? "")
        else { throw DirectSecretFailure.changed }
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(local.origin)
        let body = Self.formEncoded([("csrf", local.csrf)] + fields.map { ($0.key, $0.value) })
        var request = try makeRequest(path: "/engine/direct-chats/\(threadId)/\(route)", method: "POST",
                                      body: Data(body.utf8), contentType: "application/x-www-form-urlencoded")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.timeoutInterval = DirectSecretEntry.patience
        try Task.checkCancellation()
        guard let (data, response) = try? await formResponse(request, fields: [], delegate: NoRedirectSessionDelegate.shared),
              let http = response as? HTTPURLResponse, LocalConsoleConnector.matchesOrigin(http.url, expected: base),
              let reply = try? decoder.decode(type, from: data)
        else { return nil }
        return (http.statusCode, reply)
    }

    public func fetchDirectChatDetail(
        threadId: String,
        diffScope: DiffScopeMode = .branch,
        turnId: String? = nil
    ) async throws -> DirectChatDetailResponse {
        try await renewingStaleSession {
            let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
            var query = ["inline=1"]
            if diffScope == .turn {
                query.append("scope=turn")
            }
            if let turnId, !turnId.isEmpty {
                let encTurn = turnId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? turnId
                query.append("turn=\(encTurn)")
            }
            let suffix = query.isEmpty ? "" : "?\(query.joined(separator: "&"))"
            return try await send(try makeRequest(path: "/engine/direct-chats/\(enc)\(suffix)"), as: DirectChatDetailResponse.self)
        }
    }

    public func startDirectChat(
        project: String,
        prompt: String,
        provider: AgentChatProvider,
        modelId: String,
        effort: String? = nil,
        requestId: String = DirectChatDateParser.makeHex32RequestId(),
        sendAnyway: String? = nil
    ) async throws -> DirectChatStartedResponse {
        var fields: [(String, String)] = [
            ("project", project),
            ("prompt", prompt),
            ("provider", provider.rawValue),
            ("model", modelId),
            ("request", requestId),
            ("askSecrets", "1"),
        ]
        if let sendAnyway { fields.append(("sendAnyway", sendAnyway)) }
        if let effort, !effort.isEmpty {
            fields.append(("effort", effort))
        }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats",
            fields: fields,
            as: DirectChatStartedResponse.self,
            timeoutInterval: 60
        )
    }

    public func sendDirectChatMessage(
        threadId: String,
        prompt: String,
        requestId: String = DirectChatDateParser.makeHex32RequestId(),
        expectedPredecessor: String? = nil,
        queueIfRunning: Bool = false,
        sendAnyway: String? = nil
    ) async throws -> DirectChatMessageReply {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields = [("prompt", prompt), ("request", requestId), ("askSecrets", "1")]
        if let sendAnyway { fields.append(("sendAnyway", sendAnyway)) }
        if let expectedPredecessor { fields.append(("expectedPredecessor", expectedPredecessor)) }
        if queueIfRunning { fields.append(("queueIfRunning", "1")) }
        let reply = try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/messages",
            fields: fields,
            as: DirectChatMessageReply.self
        )
        guard reply.ok, reply.threadId == threadId, (reply.turnId?.isEmpty == false || (queueIfRunning && reply.queued == true)) else {
            throw ToolrollClientError.refused(reply.error ?? "Toolroll didn’t confirm the message.")
        }
        return reply
    }

    public func stopDirectChat(threadId: String) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/stop",
            fields: [],
            as: DirectChatMutatedResponse.self
        )
    }

    public func updateDirectChatModel(
        threadId: String,
        provider: AgentChatProvider,
        modelId: String,
        effort: String? = nil
    ) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields: [(String, String)] = [("provider", provider.rawValue), ("model", modelId)]
        if let effort {
            fields.append(("effort", effort))
        }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/model",
            fields: fields,
            as: DirectChatMutatedResponse.self
        )
    }

    public func deleteDirectChat(
        threadId: String,
        discard: Bool = false,
        keepBranch: Bool = false
    ) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields: [(String, String)] = []
        if discard { fields.append(("discard", "1")) }
        if keepBranch { fields.append(("keepBranch", "1")) }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/delete",
            fields: fields,
            as: DirectChatMutatedResponse.self
        )
    }

    public func attachDirectChatFile(
        threadId: String,
        filename: String,
        mimeType: String?,
        data: Data
    ) async throws -> DirectChatAttachedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields: [(String, String)] = [
            ("filename", filename),
            ("dataBase64", data.base64EncodedString()),
        ]
        if let mimeType, !mimeType.isEmpty {
            fields.append(("mimeType", mimeType))
        }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/attachments",
            fields: fields,
            as: DirectChatAttachedResponse.self,
            timeoutInterval: 45
        )
    }

    public func applyMainEditsToDirectChat(threadId: String) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/apply-main-edits",
            fields: [],
            as: DirectChatMutatedResponse.self
        )
    }

    public func repairDirectChatGit(threadId: String) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/repair",
            fields: [],
            as: DirectChatMutatedResponse.self
        )
    }

    public func previewDirectChatShip(
        threadId: String,
        mode: String? = nil,
        title: String? = nil,
        goal: String? = nil
    ) async throws -> DirectChatShipPreview {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields: [(String, String)] = []
        if let mode, !mode.isEmpty { fields.append(("mode", mode)) }
        if let title, !title.isEmpty { fields.append(("title", title)) }
        if let goal, !goal.isEmpty { fields.append(("goal", goal)) }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/ship-preview",
            fields: fields,
            as: DirectChatShipPreview.self
        )
    }

    public func executeDirectChatShip(
        threadId: String,
        mode: String,
        termsDigest: String,
        title: String? = nil,
        goal: String? = nil,
        password: String? = nil
    ) async throws -> DirectChatShippedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var fields: [(String, String)] = [
            ("mode", mode),
            ("termsDigest", termsDigest),
        ]
        if let title, !title.isEmpty { fields.append(("title", title)) }
        if let goal, !goal.isEmpty { fields.append(("goal", goal)) }
        if let password, !password.isEmpty { fields.append(("password", password)) }
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/ship",
            fields: fields,
            as: DirectChatShippedResponse.self,
            timeoutInterval: 45
        )
    }

    public func cancelDirectChatShip(threadId: String, shipId: String) async throws -> DirectChatMutatedResponse {
        let enc = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        return try await sendDirectChatForm(
            path: "/engine/direct-chats/\(enc)/ship-cancel",
            fields: [("shipId", shipId)],
            as: DirectChatMutatedResponse.self
        )
    }

    public func fetchDirectChatArtifactData(urlPath: String) async throws -> Data {
        try await renewingStaleSession {
            let req = try makeRequest(path: urlPath, accept: "*/*")
            let (data, response): (Data, URLResponse)
            do {
                (data, response) = try await session.data(for: req)
            } catch {
                throw ToolrollClientError.unreachable(error.localizedDescription)
            }
            guard let http = response as? HTTPURLResponse else {
                throw ToolrollClientError.unreachable("No HTTP response")
            }
            if http.statusCode == 401 { throw ToolrollClientError.unauthenticated }
            guard (200...299).contains(http.statusCode) else {
                throw ToolrollClientError.httpStatus(http.statusCode, "Could not load artifact.")
            }
            return data
        }
    }

    public func fetchWhatsNew(before: String?) async throws -> WhatsNew? {
        struct Hello: Decodable { let responses: [String]? }
        do {
            return try await renewingStaleSession(renewOnStatus: 303) {
                if before == nil {
                    let hello = try await send(makeRequest(path: "/engine/hello"), as: Hello.self,
                                               allowRedirects: false, preserveForbidden: true)
                    guard hello.responses?.contains("whatsNew") == true else { return nil }
                }
                var url = URLComponents()
                url.path = "/engine/whats-new"
                if let before { url.queryItems = [URLQueryItem(name: "before", value: before)] }
                return try await send(makeRequest(path: url.string ?? url.path), as: WhatsNew.self,
                                      allowRedirects: false, preserveForbidden: true)
            }
        } catch ToolrollClientError.httpStatus(403, _), ToolrollClientError.httpStatus(404, _) {
            return nil
        } catch ToolrollClientError.httpStatus(303, _) {
            if !transport.isLocalSession { return nil }
            throw ToolrollClientError.unauthenticated
        }
    }

    public func fetchAgents(project: String? = nil) async throws -> AgentsReadResponse {
        var url = URLComponents()
        url.path = "/engine/agents"
        if let project, !project.isEmpty { url.queryItems = [URLQueryItem(name: "project", value: project)] }
        var request = try makeRequest(path: url.string ?? "/engine/agents")
        if transport.isLocalSession { request.setValue("1", forHTTPHeaderField: "X-Toolroll-Diagnostics") }
        return try await send(request, as: AgentsReadResponse.self)
    }

    public func checkAgents(project: String? = nil) async throws -> AgentsReadResponse {
        guard case .localSession(let s) = transport else {
            return try await fetchAgents(project: project)
        }
        let body = "csrf=\(s.csrf.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? s.csrf)"
        var url = URLComponents()
        url.path = "/engine/agents/check"
        if let project, !project.isEmpty { url.queryItems = [URLQueryItem(name: "project", value: project)] }
        var req = try makeRequest(
            path: url.string ?? "/engine/agents/check",
            method: "POST",
            body: Data(body.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json",
            includeMutationKey: true
        )
        req.setValue("1", forHTTPHeaderField: "X-Toolroll-Diagnostics")
        return try await send(req, as: AgentsReadResponse.self)
    }

    public func startAgentTerminal(kind: String, agentId: String, confirmCommand: String? = nil, password: String? = nil) async throws -> String {
        try await renewingStaleSession {
            try await startAgentTerminalOnce(kind: kind, agentId: agentId, confirmCommand: confirmCommand, password: password)
        }
    }

    private func requireFreshPasswordForLocalTerminalStart(password: String?) async throws -> (LocalSessionCredentials, String) {
        guard case .localSession(let current) = transport else {
            throw ToolrollClientError.refused("Starting terminals requires a local Toolroll session on this Mac.")
        }
        guard password?.hasPrefix(SavedLogin.prefix) != true else { throw LoginConsole.failed }
        if current.canProveTerminalStartWithoutPassword {
            return (current, password ?? "")
        }
        guard let typed = password, !typed.isEmpty else {
            throw ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")
        }
        let verified = try await signInWithPassword(
            account: current.account,
            password: typed,
            expectedOrigin: current.origin,
            authMethod: .passwordSignIn
        )
        return (verified, typed)
    }

    private func startAgentTerminalOnce(kind: String, agentId: String, confirmCommand: String?, password: String?) async throws -> String {
        struct TermStartReply: Decodable {
            let ok: Bool?
            let id: String?
            let error: String?
        }
        guard case .localSession = transport else {
            throw ToolrollClientError.refused("Agent setup requires a local Toolroll session on this Mac.")
        }
        guard kind == "sign-in" || kind == "install" else {
            throw ToolrollClientError.refused("Choose installation or sign-in.")
        }
        let (verifiedSession, verifiedPassword) = try await requireFreshPasswordForLocalTerminalStart(password: password)
        try Task.checkCancellation()
        var fields = [("csrf", verifiedSession.csrf), ("agent", agentId), ("password", verifiedPassword)]
        if let confirmCommand { fields.append(("confirm", confirmCommand)) }
        let form = Self.formEncoded(fields)
        let req = try makeRequest(
            path: "/term/agent/\(kind)",
            method: "POST",
            body: Data(form.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json",
            includeMutationKey: true
        )
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(verifiedSession.origin)
        let (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        if let http = response as? HTTPURLResponse {
            if (300...399).contains(http.statusCode) {
                throw ToolrollClientError.refused("Refused unexpected redirect while starting agent \(kind).")
            }
            guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
                throw ToolrollClientError.refused("Refused response from unexpected host.")
            }
        }
        let reply = try? JSONDecoder().decode(TermStartReply.self, from: data)
        if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
           reply?.ok == true, let id = reply?.id {
            try Self.validateTerminalId(id)
            guard setupTerminals[id] == nil, terminalRepositories[id] == nil else {
                throw ToolrollClientError.refused("This setup terminal is already in use.")
            }
            setupTerminals[id] = .pending
            return id
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let message = reply?.error, !message.isEmpty {
            throw Self.refusal(message)
        }
        if status == 401 {
            throw ToolrollClientError.unauthenticated
        }
        throw ToolrollClientError.refused("Could not start agent \(kind) (HTTP \(status)).")
    }

    public func fetchLead(scope: String) async throws -> LeadSettings {
        struct Read: Decodable { let lead: LeadSettings? }
        let query = Self.formEncoded([("lead", "1"), ("scope", scope)])
        let response = try await send(try makeRequest(path: "/engine/models?" + query), as: Read.self)
        guard let lead = response.lead, lead.scope == scope else {
            throw ToolrollClientError.refused("Lead settings are unavailable. Reload or update Toolroll.")
        }
        return lead
    }

    public func fetchModels() async throws -> ModelsReadResponse {
        try await send(try makeRequest(path: "/engine/models?reviewSuggestion=1&names=1"), as: ModelsReadResponse.self)
    }

    public func runtimeInventory() async throws -> [CLIRuntime] {
        guard transport.isLocalSession else { return [] }
        let request = try makeRequest(path: "/settings/models", accept: "text/html")
        let (data, response) = try await session.data(for: request, delegate: NoRedirectSessionDelegate.shared)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw ToolrollClientError.unauthenticated }
        return try Self.runtimeInventory(String(decoding: data, as: UTF8.self))
    }

    static func runtimeInventory(_ html: String) throws -> [CLIRuntime] {
        struct Workspace: Decodable {
            struct Settings: Decodable {
                struct Inventory: Decodable { let runtimes: [CLIRuntime] }
                let kind: String
                let view: Inventory
            }
            let view: Settings
        }
        guard let tag = html.range(of: #"<script type="application/json" id="standing-orders-workspace-data""#),
              let start = html[tag.upperBound...].firstIndex(of: ">"),
              let end = html[start...].range(of: "</script>"),
              let settings = try? JSONDecoder().decode(Workspace.self, from: Data(html[html.index(after: start)..<end.lowerBound].utf8)).view,
              settings.kind == "settings-models" else { throw ToolrollClientError.refused("Couldn’t check CLI versions.") }
        return settings.view.runtimes
    }

    public func dismissReviewSuggestion() async throws {
        _ = try await sendFormAct(path: "/settings/models/not-now", fields: [("id", "review-default")], defaultDone: "Suggestion dismissed.")
    }

    public func updateModels(digest: String, fields: [String: String], password: String = "") async throws -> String {
        var formFields: [(String, String)] = [
            ("digest", digest),
            ("scope", fields["scope"] ?? "installation"),
            ("password", password),
        ]
        for (k, v) in fields.filter({ $0.key != "scope" }).sorted(by: { $0.key < $1.key }) {
            formFields.append((k, v))
        }
        return try await sendFormAct(
            path: "/settings/models/agent",
            fields: formFields,
            defaultDone: "Updated model selection."
        )
    }

    public func checkModelCatalog() async throws -> String {
        return try await sendFormAct(
            path: "/settings/models/check",
            fields: [],
            defaultDone: "Checked for installed agents & new models."
        )
    }

    public func attestAgent(
        provider: String,
        model: String,
        project: String,
        billing: String = "",
        password: String = ""
    ) async throws -> String {
        var fields: [(String, String)] = [
            ("provider", provider),
            ("model", model),
            ("repo", project),
            ("billing", billing),
        ]
        if !password.isEmpty {
            fields.append(("password", password))
        }
        return try await sendFormAct(
            path: "/engine/agents/attest",
            fields: fields,
            defaultDone: "Verification queued. You can keep working."
        )
    }

    public func saveProviderKey(
        provider: String,
        value: String,
        password: String
    ) async throws -> String {
        try await sendFormAct(
            path: "/settings/provider-key",
            fields: [
                ("provider", provider),
                ("auth-mode", "api-key"),
                ("value", value),
                ("password", password),
            ],
            defaultDone: "Saved API key for \(provider)."
        )
    }

    public static func liveRunWindowPath(runId: Int, file: String = "main", cursor: String? = nil) -> String {
        let safeFile = (file == "sub") ? "sub" : "main"
        var path = "/agents/live/run/\(runId)?file=\(safeFile)"
        if let cursor, !cursor.isEmpty {
            var allowed = CharacterSet.alphanumerics
            allowed.insert(charactersIn: "-._~")
            if let enc = cursor.addingPercentEncoding(withAllowedCharacters: allowed) {
                path += "&cursor=\(enc)"
            }
        }
        return path
    }

    public func fetchSessionInfo(for target: SessionInfoTarget) async throws -> SessionInfo {
        guard let path = target.path else { throw ToolrollClientError.refused("Invalid session.") }
        let info = try await renewingStaleSession {
            try Task.checkCancellation()
            return try await send(makeRequest(path: path), as: SessionInfo.self, allowRedirects: false, preserveForbidden: true)
        }
        guard target.matches(info),
              transport.isLocalSession || (info.folder == nil && info.processes == nil && info.moreProcesses == nil)
        else { throw ToolrollClientError.refused("Unexpected session details.") }
        return info
    }

    public func fetchLiveRunWindow(runId: Int, file: String = "main", cursor: String? = nil) async throws -> LiveRunWindowResponse {
        let path = Self.liveRunWindowPath(runId: runId, file: file, cursor: cursor)
        return try await send(try makeRequest(path: path), as: LiveRunWindowResponse.self)
    }

    public func fetchLiveRunDiff(runId: Int, file: Int? = nil) async throws -> ResultDiffResponse {
        var path = "/agents/live/run/\(runId)/diff"
        if let file {
            path += "?file=\(file)"
        }
        return try await send(try makeRequest(path: path), as: ResultDiffResponse.self)
    }

    public func fetchLiveRunDiffFile(runId: Int, fileIndex: Int) async throws -> ResultDiffFileResponse {
        let path = "/agents/live/run/\(runId)/diff?file=\(fileIndex)"
        return try await send(try makeRequest(path: path), as: ResultDiffFileResponse.self)
    }

    public func fetchLiveRunDiffContext(
        runId: Int,
        fileIndex: Int,
        from: Int,
        count: Int
    ) async throws -> ResultDiffContext {
        let clampedFrom = max(1, from)
        let clampedCount = min(max(1, count), EngineAPIConstants.diffContextMax)
        let path = "/agents/live/run/\(runId)/diff?file=\(fileIndex)&from=\(clampedFrom)&count=\(clampedCount)"
        return try await send(try makeRequest(path: path), as: ResultDiffContext.self)
    }

    public func fetchAgentsLive(usage: Bool = false) async throws -> LiveFleetResponse {
        try await renewingStaleSession {
            await self.renewAfterRestart()
            return try await self.send(try self.makeRequest(path: usage ? "/agents/live?usage=1" : "/agents/live"), as: LiveFleetResponse.self)
        }
    }

    public func saveRunComment(runId: Int, note: String, path filePath: String = "", line: Int? = nil, request: UUID = UUID()) async throws -> String {
        return try await sendFormAct(
            path: "/r/\(runId)/comment",
            fields: [
                ("note", note),
                ("request", request.uuidString.lowercased().replacingOccurrences(of: "-", with: "")),
                ("path", filePath),
                ("line", line.map(String.init) ?? ""),
            ],
            defaultDone: "Review note saved."
        )
    }

    public struct PrivateRepoReview: Decodable, Sendable {
        public let nonce, nameWithOwner, target: String
        public let passwordRequired: Bool
    }

    private func githubForm<T: Decodable>(_ step: String, fields: [(String, String)], as type: T.Type) async throws -> T {
        guard case .localSession(let local) = transport else { throw ToolrollClientError.unauthenticated }
        let form = [("csrf", local.csrf), ("create-private", "1")] + fields
        let request = try makeRequest(path: "/projects/onboard-\(step)?format=json", method: "POST",
                                      body: Data(Self.formEncoded(form).utf8), contentType: "application/x-www-form-urlencoded")
        return try await send(request, as: type, allowRedirects: false, fields: form)
    }

    public func reviewPrivateRepository(name: String) async throws -> PrivateRepoReview {
        try await githubForm("preview", fields: [("repo", name), ("root", "0")], as: PrivateRepoReview.self)
    }

    public func createPrivateRepository(_ review: PrivateRepoReview, password: String) async throws {
        struct Result: Decodable { let added: String }
        let result = try await githubForm("confirm", fields: [("nonce", review.nonce), ("token", password)], as: Result.self)
        guard result.added == review.target else { throw ToolrollClientError.refused("Check Projects before trying again.") }
    }

    public func openLocalProject(path folderPath: String) async throws -> String {
        return try await sendFormAct(
            path: "/projects/open",
            fields: [
                ("path", folderPath),
                ("via", "path"),
                ("return", "/work"),
            ],
            defaultDone: "Added project \((folderPath as NSString).lastPathComponent)."
        )
    }

    public func approveProjectWorktreeSetup(
        repo: String,
        provider: String,
        model: String,
        command: String,
        timeoutSeconds: Int = 300,
        password: String
    ) async throws -> String {
        guard case .localSession(let creds) = transport else {
            throw ToolrollClientError.refused("Project worktree setup requires a local Toolroll session.")
        }
        let previewFields: [(String, String)] = [
            ("csrf", creds.csrf),
            ("repo", repo),
            ("provider", provider),
            ("model", model),
            ("command", command),
            ("seconds", String(timeoutSeconds)),
        ]
        var comps = URLComponents()
        comps.queryItems = previewFields.map { URLQueryItem(name: $0.0, value: $0.1) }
        let formBody = comps.percentEncodedQuery ?? ""
        let previewReq = try makeRequest(
            path: "/control/setup-preview",
            method: "POST",
            body: Data(formBody.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "text/html",
            includeMutationKey: true
        )
        let (previewData, previewResp) = try await session.data(for: previewReq)
        let previewHTML = String(data: previewData, encoding: .utf8) ?? ""
        let status = (previewResp as? HTTPURLResponse)?.statusCode ?? 0
        guard status >= 200 && status < 300 else {
            throw ToolrollClientError.refused("Could not preview worktree setup (HTTP \(status)).")
        }

        func extractHidden(_ name: String) -> String? {
            let pattern1 = #"name=""# + name + #""[^>]*value="([^"]+)""#
            let pattern2 = #"value="([^"]+)"[^>]*name=""# + name + #"""#
            for pat in [pattern1, pattern2] {
                if let re = try? NSRegularExpression(pattern: pat),
                   let m = re.firstMatch(in: previewHTML, range: NSRange(previewHTML.startIndex..., in: previewHTML)),
                   m.numberOfRanges > 1,
                   let r = Range(m.range(at: 1), in: previewHTML) {
                    return String(previewHTML[r])
                }
            }
            return nil
        }

        guard let nonce = extractHidden("nonce"), let fingerprint = extractHidden("fingerprint") else {
            throw ToolrollClientError.refused("Setup preview did not return an approval nonce — check your model selection and try again.")
        }

        return try await sendFormAct(
            path: "/control/setup-approve",
            fields: [
                ("repo", repo),
                ("nonce", nonce),
                ("fingerprint", fingerprint),
                ("provider", provider),
                ("model", model),
                ("command", command),
                ("seconds", String(timeoutSeconds)),
                ("token", password),
            ],
            defaultDone: "Approved worktree setup (`\(command)`) for \((repo as NSString).lastPathComponent)."
        )
    }

    // MARK: - Native In-App Project Settings (Live View, Network, Concurrency)

    public struct ProjectSettingsSnapshot: Sendable, Equatable {
        public let repoPath: String
        public let projectName: String
        public let turbo: TurboSettings?
        public let liveCommandsShown: Bool
        public let liveViewNonce: String?
        public let commandChoice: CommandChoice?
        public let commandDefaultOn: Bool
        public let commandResetNonce: String?
        public let networkOpen: Bool
        public let networkLocalAny: Bool
        public let networkHosts: String
        public let canEditNetwork: Bool
        public let concurrency: Int?
        public let suggestedSetupCommand: String
        /// Pending agent network requests with the server's own terms (never the request file's words).
        public let networkRequests: [AgentNetworkRequestTerms]

        public init(
            repoPath: String,
            projectName: String,
            liveCommandsShown: Bool,
            liveViewNonce: String?,
            commandChoice: CommandChoice? = nil,
            commandDefaultOn: Bool = false,
            commandResetNonce: String? = nil,
            networkOpen: Bool,
            networkLocalAny: Bool,
            networkHosts: String,
            canEditNetwork: Bool = false,
            concurrency: Int?,
            suggestedSetupCommand: String,
            turbo: TurboSettings? = nil,
            networkRequests: [AgentNetworkRequestTerms] = []
        ) {
            self.repoPath = repoPath
            self.projectName = projectName
            self.turbo = turbo
            self.liveCommandsShown = liveCommandsShown
            self.liveViewNonce = liveViewNonce
            self.commandChoice = commandChoice
            self.commandDefaultOn = commandDefaultOn
            self.commandResetNonce = commandResetNonce
            self.networkOpen = networkOpen
            self.networkLocalAny = networkLocalAny
            self.networkHosts = networkHosts
            self.canEditNetwork = canEditNetwork
            self.concurrency = concurrency
            self.suggestedSetupCommand = suggestedSetupCommand
            self.networkRequests = networkRequests
        }
    }

    public struct StandingDirectionDTO: Codable, Identifiable, Equatable, Sendable {
        public let id: String
        public let scope: String
        public let text: String
        public let enabled: Bool
        public let source: String
        /// Who wrote it: "person", "lead" or "program" (a token). Missing on one saved before this was kept.
        public let by: String?
        /// Stands for the words and scope shown here. Sent back with a change, so the change is about these words.
        public let digest: String?
        public let createdAt: String
        public let updatedAt: String

        public init(
            id: String,
            scope: String,
            text: String,
            enabled: Bool,
            source: String,
            by: String? = nil,
            digest: String? = nil,
            createdAt: String,
            updatedAt: String
        ) {
            self.id = id
            self.scope = scope
            self.text = text
            self.enabled = enabled
            self.source = source
            self.by = by
            self.digest = digest
            self.createdAt = createdAt
            self.updatedAt = updatedAt
        }
    }

    private struct StandingDirectionsListResponse: Decodable {
        let directions: [StandingDirectionDTO]
        let scopes: [String]?
    }

    public func directionSettings() async throws -> (directions: [StandingDirectionDTO], scopes: [String]?) {
        let request = try makeRequest(path: "/engine/directions?options=1")
        let response = try await send(request, as: StandingDirectionsListResponse.self)
        return (response.directions, response.scopes)
    }

    private struct StandingDirectionSingleResponse: Decodable {
        let direction: StandingDirectionDTO
    }

    private struct StandingDirectionRemovedResponse: Decodable {
        let removed: Bool
        let id: String
    }

    public func fetchStandingDirections(project: String? = nil) async throws -> [StandingDirectionDTO] {
        let path: String
        if let project, !project.isEmpty,
           let enc = project.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            path = "/engine/directions?project=\(enc)"
        } else {
            path = "/engine/directions"
        }
        let resp = try await send(try makeRequest(path: path), as: StandingDirectionsListResponse.self)
        return resp.directions
    }

    public func addStandingDirection(scope: String, text: String) async throws -> StandingDirectionDTO {
        var payload: [String: Any] = ["scope": scope, "text": text]
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/directions",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        let resp = try await send(req, as: StandingDirectionSingleResponse.self)
        return resp.direction
    }

    public func updateStandingDirection(id: String, enabled: Bool? = nil, text: String? = nil, scope: String? = nil, keep: Bool = false, saw: String? = nil) async throws -> StandingDirectionDTO {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var payload: [String: Any] = [:]
        if let enabled { payload["enabled"] = enabled }
        if let text { payload["text"] = text }
        if let scope { payload["scope"] = scope }
        if keep { payload["keep"] = true }
        if let saw { payload["saw"] = saw }
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/directions/\(enc)",
            method: "PATCH",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        let resp = try await send(req, as: StandingDirectionSingleResponse.self)
        return resp.direction
    }

    public func removeStandingDirection(id: String) async throws {
        let enc = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var payload: [String: Any] = [:]
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/directions/\(enc)",
            method: "DELETE",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        _ = try await send(req, as: StandingDirectionRemovedResponse.self)
    }

    public struct SharedBrowserSessionDTO: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let profile: String
        public let url: String
        public let origin: String
        public let title: String
        public let width: Int
        public let height: Int
        public let takeover: Bool
        public let takeoverReason: String?
        public let updatedAt: String
    }

    public struct SharedBrowserProfileDTO: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let label: String
        public let allowedOrigins: [String]
        public let activeSession: SharedBrowserSessionDTO?

        public init(
            id: String,
            label: String,
            allowedOrigins: [String],
            activeSession: SharedBrowserSessionDTO?
        ) {
            self.id = id
            self.label = label
            self.allowedOrigins = allowedOrigins
            self.activeSession = activeSession
        }
    }

    public struct SharedBrowserFrameMetaDTO: Codable, Sendable, Equatable {
        public let url: String
        public let mime: String
        public let width: Int
        public let height: Int
        public let updatedAt: String
    }

    public struct SharedBrowserStateDTO: Codable, Sendable, Equatable {
        public let profiles: [SharedBrowserProfileDTO]
        public let activeSession: SharedBrowserSessionDTO?
        public let takeoverOwner: String?
        public let onePasswordAvailable: Bool
        public let latestFrame: SharedBrowserFrameMetaDTO?
    }

    public struct SharedBrowserCredentialItemDTO: Codable, Sendable, Equatable, Identifiable {
        public let id: String
        public let title: String
        public let vault: String
        public let domains: [String]
        public let hasOtp: Bool
    }

    public struct SharedBrowserCredentialsDTO: Codable, Sendable, Equatable {
        public let sessionId: String?
        public let origin: String
        public let available: Bool
        public let items: [SharedBrowserCredentialItemDTO]
    }

    public struct SharedBrowserFillResponseDTO: Codable, Sendable, Equatable {
        public let ok: Bool
        public let filled: String
        public let origin: String
    }

    public struct SharedBrowserCloseResponseDTO: Codable, Sendable, Equatable {
        public let closed: Bool
        public let sessionId: String?
    }

    private struct SharedBrowserSessionResponse: Decodable {
        let session: SharedBrowserSessionDTO
    }

    public func fetchSharedBrowserState(session: String? = nil) async throws -> SharedBrowserStateDTO {
        let path: String
        if let session, !session.isEmpty,
           let enc = session.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            path = "/engine/browser/state?session=\(enc)"
        } else {
            path = "/engine/browser/state"
        }
        return try await send(try makeRequest(path: path), as: SharedBrowserStateDTO.self)
    }

    public func fetchSharedBrowserFrame(session: String? = nil, quality: Int = 68) async throws -> Data {
        var query: [String] = ["quality=\(quality)"]
        if let session, !session.isEmpty,
           let enc = session.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) {
            query.append("session=\(enc)")
        }
        let path = "/engine/browser/frame?\(query.joined(separator: "&"))"
        let req = try makeRequest(path: path, method: "GET", accept: "image/jpeg")
        let (data, resp) = try await self.session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status >= 200 && status < 300 else {
            throw ToolrollClientError.refused("Could not load browser frame (HTTP \(status)).")
        }
        return data
    }

    public func openSharedBrowser(profile: String = "default", url: String, takeover: Bool = true) async throws -> SharedBrowserSessionDTO {
        var payload: [String: Any] = ["profile": profile, "url": url, "takeover": takeover]
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/browser/open",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        let resp = try await send(req, as: SharedBrowserSessionResponse.self)
        return resp.session
    }

    public func setSharedBrowserTakeover(session: String, active: Bool, reason: String? = nil) async throws -> SharedBrowserSessionDTO {
        var payload: [String: Any] = ["session": session, "active": active]
        if let reason, !reason.isEmpty {
            payload["reason"] = reason
        }
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/browser/takeover",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        let resp = try await send(req, as: SharedBrowserSessionResponse.self)
        return resp.session
    }

    public func sendSharedBrowserInput(
        session: String,
        kind: String,
        x: Double? = nil,
        y: Double? = nil,
        deltaY: Double? = nil,
        text: String? = nil,
        secure: Bool = false,
        key: String? = nil,
        url: String? = nil
    ) async throws -> SharedBrowserSessionDTO {
        var payload: [String: Any] = ["session": session, "kind": kind]
        if let x { payload["x"] = x }
        if let y { payload["y"] = y }
        if let deltaY { payload["deltaY"] = deltaY }
        if let text { payload["text"] = text }
        if secure { payload["secure"] = true }
        if let key { payload["key"] = key }
        if let url { payload["url"] = url }
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/browser/takeover",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        let resp = try await send(req, as: SharedBrowserSessionResponse.self)
        return resp.session
    }

    public func fetchSharedBrowserCredentials(session: String) async throws -> SharedBrowserCredentialsDTO {
        let enc = session.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? session
        return try await send(try makeRequest(path: "/engine/browser/credentials?session=\(enc)"), as: SharedBrowserCredentialsDTO.self)
    }

    public func fillSharedBrowserCredential(session: String, itemId: String, field: String) async throws -> SharedBrowserFillResponseDTO {
        var payload: [String: Any] = ["session": session, "itemId": itemId, "field": field]
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/browser/fill",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        return try await send(req, as: SharedBrowserFillResponseDTO.self)
    }

    public func closeSharedBrowser(session: String? = nil) async throws -> SharedBrowserCloseResponseDTO {
        var payload: [String: Any] = [:]
        if let session, !session.isEmpty {
            payload["session"] = session
        }
        if case .localSession(let s) = transport {
            payload["csrf"] = s.csrf
        }
        let body = try JSONSerialization.data(withJSONObject: payload)
        let req = try makeRequest(
            path: "/engine/browser/close",
            method: "POST",
            body: body,
            contentType: "application/json",
            accept: "application/json",
            includeMutationKey: true
        )
        return try await send(req, as: SharedBrowserCloseResponseDTO.self)
    }

    public func fetchProjectSettings(repo: String) async throws -> ProjectSettingsSnapshot {
        let req = try makeRequest(path: "/settings/project?commands=1&" + Self.formEncoded([("repo", repo)]), method: "GET", accept: "text/html")
        let (data, resp) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status >= 200 && status < 300 else {
            throw ToolrollClientError.refused("Could not load project settings (HTTP \(status)).")
        }
        let html = String(data: data, encoding: .utf8) ?? ""
        return Self.parseProjectSettingsHTML(html, repo: repo, nativeTurbo: canEditTurboHere)
    }

    private var canEditTurboHere: Bool { canConfirmWorkflow }

    public func workflowList(project: String?, offset: Int) async throws -> WorkflowList {
        let query = Self.formEncoded([("offset", String(offset))] + (project.map { [("project", $0)] } ?? []))
        return try await send(try makeRequest(path: "/engine/workflows?" + query), as: WorkflowList.self, allowRedirects: false)
    }

    public func supportsWorkflowEditing() async -> Bool {
        guard case .localSession = transport else { return false }
        struct Hello: Decodable { let features, responses: [String]? }
        let hello = try? await send(makeRequest(path: "/engine/hello"), as: Hello.self, allowRedirects: false)
        if let features = hello?.features { return features.contains("workflows.v2") }
        if hello?.responses?.contains("workflowEdit") == true { return true }
        guard let list = try? await workflowList(project: nil, offset: 0), !list.project.isEmpty else { return false }
        return (try? await workflowOpen(project: list.project, id: "t-coding")) != nil
    }

    public func workflowOpen(project: String, id: String) async throws -> WorkflowEdit {
        let query = Self.formEncoded([("project", project), ("id", id)])
        return try await send(makeRequest(path: "/engine/workflows/edit?" + query), as: WorkflowEdit.self, allowRedirects: false)
    }

    public func workflowPresets(project: String?, before: Int? = nil) async throws -> WorkflowPresetsResponse {
        var fields = [("newTask", "1")]
        if let project { fields.append(("project", project)) }
        if let before { fields.append(("before", String(before))) }
        let query = "?" + Self.formEncoded(fields)
        return try await send(makeRequest(path: "/engine/workflows/presets" + query), as: WorkflowPresetsResponse.self, allowRedirects: false)
    }

    public func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse {
        let query = Self.formEncoded([("flow", String(flow)), ("card", String(card))])
        return try await renewingStaleSession {
            try await send(makeRequest(path: "/engine/workflows/skill-step?" + query), as: SkillStepReadResponse.self, allowRedirects: false)
        }
    }

    public func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse {
        try await renewingStaleSession { try await workflowSkillActOnce(flow: flow, card: card, action: action) }
    }

    private func workflowSkillActOnce(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse {
        guard canConfirmWorkflow, case .localSession(let session) = transport else {
            throw ToolrollClientError.fullSignInNeeded("Sign in locally to interact with skill steps.")
        }
        let encoded = String(decoding: try JSONEncoder().encode(action), as: UTF8.self)
        let fields = [("csrf", session.csrf), ("act", "skill-step"), ("flow", String(flow)), ("card", String(card)), ("action", encoded)]
        let request = try makeRequest(path: "/engine/workflows", method: "POST",
                                      body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded")
        return try await send(request, as: SkillStepActionResponse.self, allowRedirects: false, fields: fields)
    }

    public func workflowSave(_ input: WorkflowInput) async throws -> WorkflowResult {
        guard input.edit != nil else { throw ToolrollClientError.refused("Choose a workflow to edit.") }
        return try await workflowPost(input, nil, WorkflowResult.self, saving: true)
    }

    public func workflowReview(_ input: WorkflowInput) async throws -> WorkflowReview {
        try await workflowPost(input, nil, WorkflowReview.self)
    }

    public func workflowConfirm(_ input: WorkflowInput, review: WorkflowReview) async throws -> WorkflowResult {
        try await workflowPost(input, review, WorkflowResult.self)
    }

    public func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid { try await workflowSay(any: ask) }

    public func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid { try await workflowSay(any: read) }

    private func workflowSay(any sent: some Encodable) async throws -> WorkflowSaid {
        guard canConfirmWorkflow else { throw WorkflowEditError(said: "Sign in to have Toolroll make the step.") }
        return try await workflowPost([("act", "say")], sent, WorkflowSaid.self)
    }

    private func workflowPost<T: Decodable>(_ input: WorkflowInput, _ review: WorkflowReview?, _ type: T.Type,
                                             saving: Bool = false) async throws -> T {
        guard saving == (input.edit != nil) else { throw ToolrollClientError.refused("Choose a workflow action.") }
        let action = saving ? ("act", "save") : ("step", review == nil ? "preview" : "confirm")
        let bound = review.map { [("nonce", $0.nonce), ("digest", $0.digest)] } ?? []
        return try await workflowPost([action] + bound, input, type)
    }

    private func workflowPost<T: Decodable>(_ action: [(String, String)], _ workflow: some Encodable, _ type: T.Type) async throws -> T {
        guard canConfirmWorkflow, case .localSession(let session) = transport else {
            throw ToolrollClientError.fullSignInNeeded("Sign in locally to use workflows.")
        }
        let chosen = String(decoding: try JSONEncoder().encode(workflow), as: UTF8.self)
        let fields = [("csrf", session.csrf)] + action + [("workflow", chosen)]
        let request = try makeRequest(path: "/engine/workflows", method: "POST",
                                      body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded")
        return try await send(request, as: type, allowRedirects: false, fields: fields)
    }

    public var canConfirmWorkflow: Bool {
        guard case .localSession(let local) = transport else { return false }
        return local.authMethod != .localOwnerProver
    }

    public static func parseProjectSettingsHTML(_ html: String, repo: String, nativeTurbo: Bool = true) -> ProjectSettingsSnapshot {
        let liveCommandsShown = html.contains(#"data-live-view-setting="commands""#)

        let commandChoice = CommandChoice.allCases.first { html.contains("data-command-choice=\"\($0.rawValue)\"") }
        func commandNonce(_ id: String) -> String? {
            guard let start = html.range(of: "id=\"\(id)\"")?.upperBound,
                  let end = html[start...].range(of: "</form>")?.lowerBound else { return nil }
            let form = html[start..<end]
            for pattern in [#"name="nonce"[^>]*value="([^"]+)""#, #"value="([^"]+)"[^>]*name="nonce""#] {
                if let match = try? NSRegularExpression(pattern: pattern).firstMatch(in: html, range: NSRange(form.startIndex..<form.endIndex, in: html)),
                   let range = Range(match.range(at: 1), in: html) { return String(html[range]) }
            }
            return nil
        }

        let network = html.matches(of: #/<form\b[^>]*\saction="/settings/project/network"[^>]*>([\s\S]*?)</form>/#)
            .first { $0.1.contains(#"id="network-local""#) }?.1
        let local = network?.firstMatch(of: #/<input\b[^>]*\sid="network-local"[^>]*>/#)?.0
        let open = network?.firstMatch(of: #/<input\b[^>]*\sid="network-open"[^>]*>/#)?.0
        let hosts = network?.firstMatch(of: #/(<textarea\b[^>]*\sid="network-hosts"[^>]*>)([\s\S]*?)</textarea>/#)
        let canEditNetwork = [local, open, hosts?.1].allSatisfy { tag in
            guard let tag else { return false }
            return !tag.contains(#/\s(?:disabled|readonly)\b/#)
        }
        let networkHosts = String(hosts?.2 ?? "")
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let builds = html.firstMatch(of: #/<input\b[^>]*\sid="builds-at-once-n"[^>]*>/#)?.0
        let concurrency = builds?.firstMatch(of: #/\svalue="(\d+)"/#).flatMap { Int($0.1) }

        let projName = (repo as NSString).lastPathComponent
        let suggested = LocalWorkspaceDiscovery.suggestSetupCommand(forRepoPath: repo) ?? "pnpm install --frozen-lockfile"
        return ProjectSettingsSnapshot(
            repoPath: repo,
            projectName: projName,
            liveCommandsShown: liveCommandsShown,
            liveViewNonce: commandNonce("live-view-form"),
            commandChoice: commandChoice,
            commandDefaultOn: html.contains(#"data-command-default="on""#),
            commandResetNonce: commandNonce("live-reset-form"),
            networkOpen: open?.contains(#/\schecked\b/#) == true,
            networkLocalAny: local?.contains(#/\schecked\b/#) == true,
            networkHosts: networkHosts,
            canEditNetwork: canEditNetwork,
            concurrency: concurrency,
            suggestedSetupCommand: suggested,
            turbo: nativeTurbo ? TurboSettings.parse(html, repo: repo) : nil,
            networkRequests: AgentNetworkRequestTerms.parse(projectSettingsHTML: html)
        )
    }

    public struct CommandDefault: Decodable, Sendable {
        public let canEnable: Bool?
        public let notice: String?
        public let on: Bool
        public let nonce: String
    }

    public func commandDefault() async throws -> CommandDefault? {
        struct Reply: Decodable { let commands: CommandDefault? }
        do {
            return try await send(makeRequest(path: "/settings/general?commands=1"), as: Reply.self).commands
        } catch ToolrollClientError.decoding {
            return nil
        }
    }

    public func dismissCommandNotice(_ notice: String) async throws {
        _ = try await sendFormAct(path: "/settings/project/live-view", fields: [("repo", ""), ("act", "dismiss"), ("nonce", notice)], defaultDone: "Dismissed.")
    }

    public func changeCommandDefault(_ previous: CommandDefault, password: String) async throws {
        var fields = [("repo", ""), ("act", previous.on ? "all-off" : "all-on")]
        if !previous.on { fields += [("nonce", previous.nonce), ("password", password)] }
        _ = try await sendFormAct(path: "/settings/project/live-view", fields: fields, defaultDone: "Saved.")
    }

    public func setProjectLiveCommands(
        repo: String,
        show: Bool,
        inherit: Bool = false,
        nonce: String?,
        password: String
    ) async throws -> String {
        var fields: [(String, String)] = [
            ("repo", repo),
            ("act", (inherit ? "inherit-" : "") + (show ? "on" : "off")),
        ]
        if show {
            fields.append(("nonce", nonce ?? ""))
            fields.append(("password", password))
        }
        return try await sendFormAct(
            path: "/settings/project/live-view",
            fields: fields,
            defaultDone: show ? "Commands will show in the live view from the next run." : "Commands are now hidden in the live view."
        )
    }

    public func setProjectNetwork(
        repo: String,
        open: Bool,
        localAny: Bool,
        hosts: String,
        password: String
    ) async throws -> String {
        return try await sendFormAct(
            path: "/settings/project/network",
            fields: [
                ("repo", repo),
                ("mode", open ? "open" : "allowlist"),
                ("local", localAny ? "any" : "proxy-only"),
                ("hosts", hosts),
                ("password", password),
            ],
            defaultDone: "Saved project network settings."
        )
    }

    /// Approves an agent's network request exactly as the server showed it: only its id and the digest of the terms the
    /// person saw are sent; the server re-derives the terms and refuses when they no longer match.
    public func approveNetworkRequest(repo: String, id: String, digest: String, password: String) async throws -> String {
        return try await sendFormAct(
            path: "/settings/project/network",
            fields: [
                ("repo", repo),
                ("request", id),
                ("digest", digest),
                ("password", password),
            ],
            defaultDone: "Approved the agent's request."
        )
    }

    public func setProjectConcurrency(repo: String, concurrency: Int) async throws -> String {
        return try await sendFormAct(
            path: "/settings/project/concurrency",
            fields: [
                ("repo", repo),
                ("concurrency", String(max(1, min(64, concurrency)))),
            ],
            defaultDone: "Saved. Up to \(concurrency) at once."
        )
    }

    /// The server takes a request id of exactly 32 hex characters (a retry of the same id never sends twice).
    static func leadRequestId() -> String {
        UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
    }

    /// Sends to the Lead. `session` is the conversation the person was looking at (as the web's form sends it), so a
    /// message never lands in a conversation that changed underneath; nil when none had started.
    public struct LeadImageUpload: Encodable, Sendable, Equatable {
        public let filename: String
        public let mediaType: String
        public let dataBase64: String

        public init(filename: String, mediaType: String, dataBase64: String) {
            self.filename = filename
            self.mediaType = mediaType
            self.dataBase64 = dataBase64
        }
    }

    public func uploadLeadAttachment(filename: String, mime: String, data: Data) async throws -> LeadAttachmentUploadResponse {
        struct Payload: Encodable {
            let filename: String
            let mime: String
            let dataBase64: String
        }
        let body = try JSONEncoder().encode(
            Payload(filename: filename, mime: mime, dataBase64: data.base64EncodedString())
        )
        let req = try makeRequest(
            path: "/chat/attachments",
            method: "POST",
            body: body,
            contentType: "application/json",
            includeMutationKey: true
        )
        let reply = try await send(req, as: LeadAttachmentUploadResponse.self)
        guard reply.ok, reply.attachment?.id.isEmpty == false else {
            throw ToolrollClientError.refused(reply.problem ?? reply.error ?? "Toolroll didn’t confirm the attachment.")
        }
        return reply
    }

    public func sendLeadMessage(
        message: String,
        setup: JobSetup? = nil,
        project: String? = nil,
        session: Int? = nil,
        images: [LeadImageUpload] = [],
        attachmentIds: [String] = [],
        crew: Int? = nil,
        requestId: String = DirectChatDateParser.makeHex32RequestId()
    ) async throws -> String {
        let imagesJson: String? = {
            guard !images.isEmpty, let data = try? JSONEncoder().encode(images) else { return nil }
            return String(data: data, encoding: .utf8)
        }()
        let attachmentIdsJson: String? = {
            guard !attachmentIds.isEmpty, let data = try? JSONEncoder().encode(attachmentIds) else { return nil }
            return String(data: data, encoding: .utf8)
        }()
        if case .localSession(let s) = transport {
            var fields = [
                ("message", message),
                ("request", requestId),
                ("instant", "1"),
            ]
            if let setup { fields += [("planning", setup.planning), ("communication", setup.communication)] }
            if let session { fields.append(("request-session", String(session))) }
            if let crew { fields.append(("crew", String(crew))) }
            if let project, !project.isEmpty { fields.append(("project", project)) }
            if let imagesJson { fields.append(("images", imagesJson)) }
            if let attachmentIdsJson { fields.append(("attachmentIds", attachmentIdsJson)) }
            _ = s
            return try await sendFormAct(path: "/chat", fields: fields, defaultDone: "Sent to Lead.")
        }
        guard setup == nil else { throw ToolrollClientError.refused("Sign in locally to choose a setup.") }
        guard crew == nil else { throw ToolrollClientError.refused("Sign in locally to message everyone.") }
        struct ChatReply: Codable { let ok: Bool?; let message: String?; let problem: String?; let error: String? }
        var items = [
            URLQueryItem(name: "message", value: message),
            URLQueryItem(name: "request", value: requestId),
        ]
        if let session { items.append(URLQueryItem(name: "request-session", value: String(session))) }
        if let project, !project.isEmpty {
            items.append(URLQueryItem(name: "project", value: project))
        }
        if let imagesJson {
            items.append(URLQueryItem(name: "images", value: imagesJson))
        }
        if let attachmentIdsJson {
            items.append(URLQueryItem(name: "attachmentIds", value: attachmentIdsJson))
        }
        var comps = URLComponents()
        comps.queryItems = items
        let form = comps.percentEncodedQuery ?? ""
        let req = try makeRequest(path: "/chat", method: "POST", body: Data(form.utf8), contentType: "application/x-www-form-urlencoded")
        let reply = try await send(req, as: ChatReply.self)
        if let problem = reply.problem ?? reply.error, !problem.isEmpty {
            throw ToolrollClientError.refused(problem)
        }
        guard reply.ok == true else { throw ToolrollClientError.refused(reply.message ?? "Lead didn’t confirm delivery.") }
        return reply.message ?? "Sent to Lead."
    }

    public func confirmLeadProposal(id: Int, irreversible: Bool = false) async throws -> String {
        var fields: [(String, String)] = [("return", "/chat")]
        if irreversible {
            fields.append(("confirm", "yes"))
        }
        return try await sendFormAct(
            path: "/chat/proposal/\(id)/confirm",
            fields: fields,
            defaultDone: "Confirmed."
        )
    }

    public func dismissLeadProposal(id: Int) async throws -> String {
        return try await sendFormAct(
            path: "/chat/proposal/\(id)/dismiss",
            fields: [("return", "/chat")],
            defaultDone: "Dismissed."
        )
    }

    public func dismissHarnessProblem(id: Int) async throws -> String {
        return try await sendFormAct(
            path: "/harness-problems/\(id)/dismiss",
            fields: [("return", "/")],
            defaultDone: "Dismissed."
        )
    }

    public func stopLeadTurn(turnId: Int?) async throws -> String {
        var fields: [(String, String)] = [("return", "/chat")]
        if let turnId {
            fields.append(("turn", String(turnId)))
        }
        return try await sendFormAct(
            path: "/chat/mate/stop",
            fields: fields,
            defaultDone: "Stopped."
        )
    }

    public func reorderLead(expected: [Int], order: [Int], project: String?) async throws {
        struct Reply: Decodable, Sendable { let ok: Bool }
        var fields = ["expected": expected.map(String.init).joined(separator: ","),
                      "order": order.map(String.init).joined(separator: ",")]
        fields["project"] = project
        let request = try makeRequest(path: "/engine/chat/reorder", method: "POST",
                                      body: JSONEncoder().encode(fields), contentType: "application/json", includeMutationKey: true)
        let reply = try await send(request, as: Reply.self)
        guard reply.ok else { throw ToolrollClientError.refused("Check the queue and try again.") }
    }

    public func removeQueuedLead(message: Int) async throws {
        struct Reply: Decodable, Sendable { let ok: Bool }
        let request = try makeRequest(path: "/engine/chat/queued-remove", method: "POST",
                                      body: JSONEncoder().encode(["message": String(message)]), contentType: "application/json", includeMutationKey: true)
        let reply = try await send(request, as: Reply.self)
        guard reply.ok else { throw ToolrollClientError.refused("That message isn't waiting.") }
    }

    public func takeBackLeadMessage(
        messageId: Int? = nil,
        project: String? = nil
    ) async throws -> LeadTakeBackResponse {
        struct Payload: Encodable {
            let messageId: String?
            let project: String?
        }
        let encoded = try JSONEncoder().encode(
            Payload(
                messageId: messageId.map(String.init),
                project: (project?.isEmpty == false) ? project : nil
            )
        )
        let req = try makeRequest(
            path: "/engine/chat/take-back",
            method: "POST",
            body: encoded,
            contentType: "application/json",
            includeMutationKey: true
        )
        let reply = try await send(req, as: LeadTakeBackResponse.self)
        if !reply.ok {
            let msg = reply.said ?? reply.error ?? "That message can no longer be taken back."
            throw ToolrollClientError.refused(msg)
        }
        return reply
    }

    // MARK: - Native In-App Approvals, Reviews, Questions & Task Lifecycle

    public func approveTask(taskId: String, digest: String, nonce: String, password: String = "") async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        do {
            return try await sendFormAct(path: "/t/\(enc)/approve",
                fields: [("digest", digest), ("nonce", nonce), ("token", password)],
                defaultDone: "Plan approved.")
        } catch let error as ToolrollClientError where password.hasPrefix(SavedLogin.prefix)
                && error.localizedDescription.localizedCaseInsensitiveContains("stale") {
            throw ToolrollClientError.passwordRequired("Confirm again to approve this plan.")
        }
    }

    public func acceptResult(taskId: String, runId: Int, receipt: String) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "complete", taskId, "--digest", receipt], defaultDone: "Accepted. Task complete.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/complete",
            fields: [
                ("receipt", receipt),
                ("run", String(runId)),
            ],
            defaultDone: "Accepted. Task complete."
        )
    }

    public struct RevisionComment: Decodable, Identifiable, Sendable, Equatable {
        public let id: Int
        public let path: String?
        public let line: Int?
        public let note: String
        public let author: String
        public struct Image: Decodable, Sendable, Equatable {
            public let artifact: Int
            public let caption: String?
        }
        public let image: Image?
    }

    public func revisionComments(taskId: String, review: TaskReview) async throws -> [RevisionComment] {
        guard transport.isLocalSession else { return [] }
        let request = try makeRequest(path: "/r/\(review.run)?record=1", accept: "text/html")
        let (data, response) = try await session.data(for: request, delegate: NoRedirectSessionDelegate.shared)
        guard (response as? HTTPURLResponse)?.statusCode == 200, let html = String(data: data, encoding: .utf8) else {
            throw ToolrollClientError.refused("Couldn’t load saved comments.")
        }
        return try Self.revisionComments(html, taskId: taskId, review: review)
    }

    static func revisionComments(_ html: String, taskId: String, review: TaskReview) throws -> [RevisionComment] {
        struct Record: Decodable {
            struct Seal: Decodable { let source, batch: String }
            struct Panel: Decodable {
                struct Request: Decodable { let comments: [RevisionComment] }
                let request: Request?
            }
            struct Result: Decodable { let panel: Panel? }
            let kind, taskId: String
            let runId: Int
            let comments: [RevisionComment]
            let revisionSeal: Seal?
            let selectedResult: Result?
        }
        struct Workspace: Decodable { let view: Record }
        let changed = ToolrollClientError.refused("Couldn’t verify saved comments. Reopen this result.")
        guard let tag = html.range(of: #"<script type="application/json" id="standing-orders-workspace-data""#),
              let start = html[tag.upperBound...].firstIndex(of: ">"),
              let end = html[start...].range(of: "</script>"),
              let record = try? JSONDecoder().decode(Workspace.self, from: Data(html[html.index(after: start)..<end.lowerBound].utf8)).view,
              record.kind == "run", record.taskId == taskId, record.runId == review.run else { throw changed }
        let comments = record.selectedResult?.panel?.request?.comments ?? record.comments
        let ids = comments.map(\.id)
        if ids.isEmpty, record.comments.isEmpty, record.revisionSeal == nil { return [] }
        guard !ids.isEmpty, ids.allSatisfy({ $0 > 0 }), Set(ids).count == ids.count,
              ids == record.comments.map(\.id), let seal = record.revisionSeal, seal.source == review.source,
              seal.batch == ids.map(String.init).joined(separator: ",") else { throw changed }
        return comments
    }

    public func sendBackResult(taskId: String, runId: Int, source: String, note: String, batch: [Int] = [], request: UUID = UUID()) async throws -> String {
        let key = request.uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        if !transport.isLocalSession {
            guard batch.isEmpty else { throw ToolrollClientError.refused("Open the result on your Mac to send saved comments.") }
            return try await runRemoteCli(argv: ["task", "revise", taskId, "--run", String(runId), "--source", source,
                                                 "--feedback", note, "--key", key], defaultDone: "Sent back for revision.")
        }
        return try await sendFormAct(
            path: "/r/\(runId)/comment",
            fields: [
                ("approve", "0"),
                ("intent", "revise"),
                ("note", note),
                ("request", key),
                ("batch", batch.map(String.init).joined(separator: ",")),
                ("source", source),
            ],
            defaultDone: "Sent back. Revision filed."
        )
    }

    public func answerQuestion(questionId: Int, optionId: String, note: String = "", confirmed: Bool = true) async throws -> String {
        var fields = [("choice", optionId), ("return", "next")]
        if confirmed { fields.insert(("confirm", "yes"), at: 1) }
        let note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !note.isEmpty { fields.append(("note", note)) }
        return try await sendFormAct(
            path: "/d/\(questionId)/answer",
            fields: fields,
            defaultDone: "Answer recorded."
        )
    }

    public func planTask(taskId: String, source: String, incident: Int? = nil) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        var fields = [("source", source)]
        if let incident {
            fields.append(("incident", String(incident)))
        }
        return try await sendFormAct(
            path: "/t/\(enc)/plan",
            fields: fields,
            defaultDone: "Planning started. You'll approve the plan in-app before it builds."
        )
    }

    public func recoverTask(_ edit: TaskRecovery) async throws -> String {
        let request = edit.request
        let enc = request.task.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? request.task
        if let shown = request.digest {
            let fields = [("shown", shown)]
            switch request.kind {
            case "place":
                if let project = edit.selection {
                    return try await sendFormAct(path: "/t/\(enc)/place", fields: fields + [("project", project)], defaultDone: request.confirmation)
                }
            case "route":
                if let agent = edit.selection, let source = request.source {
                    return try await sendFormAct(path: "/t/\(enc)/route", fields: fields + [("phase", "build"), ("agent", agent), ("sawDigest", source)], defaultDone: request.confirmation)
                }
            case "retry":
                return try await sendFormAct(path: "/t/\(enc)/requeue", fields: fields, defaultDone: request.confirmation)
            case "recheck":
                if let run = request.run {
                    return try await sendFormAct(path: "/t/\(enc)/recheck-stopped", fields: [("run", String(run))], defaultDone: request.confirmation)
                }
            case "unlink":
                if let target = request.target {
                    return try await sendFormAct(path: "/t/\(enc)/repair-dependency", fields: fields + [("operation", "unlink"), ("blocker", target)], defaultDone: request.confirmation)
                }
            case "resume":
                if let provider = request.target, provider.wholeMatch(of: /[a-z]+/) != nil {
                    return try await sendFormAct(path: "/providers/\(provider)/resume", fields: fields + [("task", request.task)], defaultDone: request.confirmation)
                }
            case "reply":
                if let question = request.target, let note = edit.note {
                    return try await sendFormAct(path: "/t/\(enc)/reply", fields: fields + [("question", question), ("answer", note)], defaultDone: request.confirmation)
                }
            case "unhold":
                if let hold = request.target {
                    return try await sendFormAct(path: "/t/\(enc)/unhold", fields: fields + [("hold", hold)], defaultDone: request.confirmation)
                }
            default: break
            }
        }
        switch request.kind {
        case "plan", "initial":
            if let source = request.source { return try await planTask(taskId: request.task, source: source) }
        case "archive":
            if let version = request.version {
                return try await sendFormAct(path: "/t/\(enc)/archive", fields: [("version", version)], defaultDone: "Archived.")
            }
        case "scope":
            if let source = request.source, let requirements = edit.requirements, let budget = request.budget {
                let fields = [("sawDigest", source), ("goal", edit.goal ?? ""), ("not", edit.exclusions ?? ""),
                              ("touches", edit.paths ?? ""), ("budget-microusd", budget), ("requirement-new", "")]
                return try await sendFormAct(path: "/t/\(enc)/scope", fields: fields + requirements.map { ("requirement", $0) },
                                             defaultDone: "Request saved.")
            }
        case "finding":
            if let finding = request.finding, let round = request.round, let note = edit.note {
                var fields = [("act", "close"), ("finding", String(finding)), ("round", String(round)), ("note", note)]
                if let run = request.run, let head = request.head, let digest = request.digest {
                    fields += [("run", String(run)), ("head", head), ("scope_digest", digest)]
                }
                return try await sendFormAct(path: "/t/\(enc)/follow-through", fields: fields, defaultDone: "Finding closed.")
            }
        default: break
        }
        throw ToolrollClientError.refused("Refresh the task and try again.")
    }

    public func retryTask(taskId: String, runId: Int, digest: String) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "requeue", taskId], defaultDone: "Queued retry.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/requeue",
            fields: [
                ("run", String(runId)),
                ("digest", digest),
                ("return", "task"),
            ],
            defaultDone: "Retrying — new attempt queued."
        )
    }

    public func holdTask(taskId: String) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "hold", taskId], defaultDone: "Task paused.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/hold",
            fields: [("reason", "Paused from Toolroll Mac")],
            defaultDone: "Paused until you resume it."
        )
    }

    public func resumeHold(taskId: String, holdId: Int) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "unhold", taskId], defaultDone: "Task resumed.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/unhold",
            fields: [("hold", String(holdId))],
            defaultDone: "Resumed."
        )
    }

    public func pauseTask(taskId: String, runId: Int, note: String? = nil) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "hold", taskId], defaultDone: "Build paused.")
        }
        var fields: [(String, String)] = [
            ("run", String(runId)),
            ("request", "mac-\(UUID().uuidString.lowercased())"),
            ("return", "task"),
        ]
        if let note {
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                fields.append(("note", trimmed))
            }
        }
        return try await sendFormAct(
            path: "/t/\(enc)/pause",
            fields: fields,
            defaultDone: "Pausing active build."
        )
    }

    public func resumeTask(taskId: String, runId: Int) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "unhold", taskId], defaultDone: "Build resumed.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/pause",
            fields: [
                ("run", String(runId)),
                ("mode", "resume"),
                ("request", "mac-\(UUID().uuidString.lowercased())"),
                ("return", "task"),
            ],
            defaultDone: "Resuming build."
        )
    }

    public func stopTask(taskId: String, runId: Int) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        if !transport.isLocalSession {
            return try await runRemoteCli(argv: ["task", "stop", taskId], defaultDone: "Stop requested.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/stop",
            fields: [("run", String(runId)), ("return", "task")],
            defaultDone: "Stopping active run."
        )
    }

    public func cancelTask(taskId: String, state: String, runId: Int?) async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        // The remote CLI has no cancel (and `task stop` there needs a run and a password): never pretend.
        guard transport.isLocalSession else {
            throw ToolrollClientError.refused("Cancel this task from the web view on a remote workspace.")
        }
        return try await sendFormAct(
            path: "/t/\(enc)/cancel",
            fields: [
                ("state", state),
                ("run", runId.map(String.init) ?? "none"),
            ],
            defaultDone: "Task cancelled."
        )
    }

    /// Every automation the person can see, as the web /flows list shows them.
    public func fetchProjects() async throws -> ProjectsResponse {
        try await send(try makeRequest(path: "/engine/projects"), as: ProjectsResponse.self)
    }

    public func fetchAutomations() async throws -> AutomationsResponse {
        try await send(try makeRequest(path: "/engine/automations"), as: AutomationsResponse.self)
    }

    /// One trigger act on an automation: "pause", "resume", "check" (run a scheduled or polled trigger now) or "press"
    /// (start a button trigger). The server keeps every rule the web form has.
    public func automationTrigger(flowId: Int, triggerId: Int, act: String) async throws -> String {
        guard ["pause", "resume", "check", "press"].contains(act) else { throw ToolrollClientError.refused("Unknown automation action.") }
        return try await sendFormAct(path: "/flows/\(flowId)/triggers/\(triggerId)/\(act)", fields: [], defaultDone: "Done.")
    }

    /// Whether archive and restore can run here: they are a signed-in person's act, which a remote CLI bridge can't make.
    public var canArchive: Bool { transport.isLocalSession }

    public func archiveTask(taskId: String, reason: String) async throws -> String {
        guard canArchive else { throw ToolrollClientError.refused("Archive this task from the web view on a remote workspace.") }
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        return try await sendFormAct(path: "/t/\(enc)/archive", fields: [("reason", reason), ("return", "/")], defaultDone: "Archived.")
    }

    /// Sets one step's agent for this task only (POST /t/<id>/route). `agent` is `provider|model`. If the task's plan
    /// was approved, the server marks that approval out of date and the task asks for approval again.
    /// `when`: "now" (no run going), "next-run" (the server keeps it until the live run ends) or "restart" (the server
    /// stops the run, applies it, and starts the task again). `sawDigest` binds it to the scope the person was shown.
    public func routeTask(taskId: String, phase: String, agent: String, sawDigest: String, when: String = "now") async throws -> String {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        return try await sendFormAct(
            path: "/t/\(enc)/route",
            fields: [("phase", phase), ("agent", agent), ("sawDigest", sawDigest), ("when", when)],
            defaultDone: "Models changed for this task."
        )
    }

    public func restoreTask(taskId: String) async throws -> String {
        guard canArchive else { throw ToolrollClientError.refused("Restore this task from the web view on a remote workspace.") }
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        return try await sendFormAct(path: "/t/\(enc)/restore", fields: [("return", "/")], defaultDone: "Restored.")
    }

    public func createTask(title: String, project: String?, body: String, planFirst: Bool) async throws -> String {
        try await fileTask(title: title, project: project, body: body, planFirst: planFirst).message
    }

    public static func validFiledTaskId(_ id: String) -> Bool {
        id.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"#, options: .regularExpression) != nil
    }

    /// The task id a filing landed on: the console answers a filing with its new task's page, `…/t/<id>`.
    static func leadProject(_ landed: URL?) -> String? {
        guard landed?.path == "/chat", let landed else { return nil }
        let project = URLComponents(url: landed, resolvingAgainstBaseURL: true)?.queryItems?.first { $0.name == "project" }?.value
        return project?.isEmpty == false ? project : nil
    }

    public static func filedTaskId(landedAt: URL?, location: String?) -> String? {
        let candidates: [URL] = [location.flatMap { URL(string: $0, relativeTo: landedAt) }, landedAt].compactMap { $0 }
        for url in candidates {
            let parts = url.path.split(separator: "/", omittingEmptySubsequences: true)
            guard parts.count >= 2, parts[parts.count - 2] == "t" else { continue }
            let id = String(parts[parts.count - 1])
            if validFiledTaskId(id) { return id }
        }
        return nil
    }

    /// The task ID comes from the local redirect or the remote CLI’s task add envelope.
    /// A local filing always sends `plain`: without it the console may answer a Just code filing with its in-place
    /// Build-this offer, which the Mac can't show, so nothing would be filed. With it the task is filed and keeps the
    /// person's choice (`plan-first` only for Plan first; its absence means planning is skipped), as the remote CLI does.
    public func fileTask(title: String, project: String?, body: String, planFirst: Bool, key: String = DirectChatDateParser.makeHex32RequestId(), canvasKey: String? = nil, preset: String? = nil, setup: JobSetup? = nil) async throws -> (message: String, taskId: String?, flowHref: String?, leadProject: String?) {
        if !transport.isLocalSession {
            guard setup == nil else { throw ToolrollClientError.refused("Sign in locally to choose a setup.") }
            guard preset == nil else { throw ToolrollClientError.refused("Start a workflow on the Mac running Toolroll.") }
            var argv = ["task", "add", title]
            if let project, !project.isEmpty { argv += ["--repo", project] }
            if !body.isEmpty { argv += ["--goal", body] }
            argv.append(planFirst ? "--plan" : "--just-code")
            let output = try await runRemoteCli(argv: argv + ["--key", canvasKey ?? key, "--json"], defaultDone: "")
            struct Filing: Decodable {
                struct FiledTask: Decodable { let id: String }
                let ok: Bool
                let command: String
                let task: FiledTask?
                let message: String?
            }
            let reply = try? decoder.decode(Filing.self, from: Data(output.utf8))
            guard let reply, reply.ok, reply.command == "task add",
                  let id = reply.task?.id, Self.validFiledTaskId(id) else {
                throw ToolrollClientError.refused(reply?.message ?? "Task creation wasn’t confirmed. Check Tasks before retrying.")
            }
            return ("Task filed.", id, nil, nil)
        }
        var fields = [
            ("title", title),
            ("planning-policy", "choice"),
            ("plain", "1"),
        ]
        if let setup { fields += [("planning", setup.planning), ("communication", setup.communication)] }
        if let canvasKey {
            // Canvas replays by batch ID and exact proposal. Other drafts use the console filing key.
            fields.append(("id", canvasKey))
            fields.append(("acceptance", "Requested UI change from the Canvas pin is applied and verified. | manual-review"))
        } else {
            fields.append(("filing-key", key))
        }
        if planFirst {
            fields.append(("plan-first", "1"))
        }
        if let project, !project.isEmpty {
            fields.append(("repo", project))
        }
        if !body.isEmpty {
            fields.append(("goal", body))
            if canvasKey == nil && setup == nil {
                fields.append(("acceptance", "What the description asks for is done. | manual-review"))
            }
        }
        if let preset, !preset.isEmpty {
            fields.append(("preset", preset))
        }
        let reply = try await renewingStaleSession {
            try await sendFormActReply(path: "/tasks/add", fields: fields, defaultDone: planFirst ? "Filed. A plan comes first." : "Filed.")
        }
        let target = reply.location.flatMap { URL(string: $0, relativeTo: reply.landedAt) } ?? reply.landedAt
        let path = target.map { $0.path + "?" + ($0.query ?? "") }
        let lead = Self.leadProject(target)
        return (lead != nil ? "Sent to the Lead." : reply.words, Self.filedTaskId(landedAt: reply.landedAt, location: reply.location),
                flowCardRef(href: path) == nil ? nil : path, lead)
    }

    private static let secretNote = "That looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again."

    public func steerTask(taskId: String, note: String, liveRun: Int? = nil, key: String = DirectChatDateParser.makeHex32RequestId()) async throws -> String {
        guard !SecretText.mayHoldKey(note) else { throw ToolrollClientError.refused(Self.secretNote) }
        if transport.isLocalSession {
            let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
            guard let runId = liveRun else {
                return try await sendFormAct(path: "/t/\(enc)/steer", fields: [("note", note)], defaultDone: "Note saved.")
            }
            return try await sendFormAct(
                path: "/t/\(enc)/steer",
                fields: [
                    ("note", note),
                    ("return", "task"),
                    ("run", String(runId)),
                    ("key", key),
                ],
                defaultDone: "Note saved. The agent can read it when it next checks for notes."
            )
        }
        return try await runRemoteCli(argv: ["task", "steer", taskId, "--note", note, "--key", key], defaultDone: "Note saved. The agent can read it when it next checks for notes.")
    }

    private func runRemoteCli(argv: [String], defaultDone: String) async throws -> String {
        struct CliReply: Decodable { let exitCode: Int; let stdout: String; let stderr: String }
        let payload = try JSONSerialization.data(withJSONObject: ["argv": argv, "files": [String: String]()])
        let res = try await send(try makeRequest(path: "/api/cli", method: "POST", body: payload), as: CliReply.self)
        let output = res.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        guard res.exitCode == 0 else {
            let error = res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
            let envelope = try? JSONSerialization.jsonObject(with: Data(output.utf8)) as? [String: Any]
            let reason = envelope?["message"] as? String ?? (error.isEmpty ? output : error)
            throw ToolrollClientError.refused(reason.isEmpty ? "Command failed." : reason)
        }
        return output.isEmpty ? defaultDone : output
    }

    // MARK: - Multiplayer & Candidate Mutations

    public func assignTaskPerson(taskId: String, person: String, why: String = "") async throws -> AssignPersonResponse {
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let payload = try JSONSerialization.data(withJSONObject: ["person": person, "why": why])
        return try await send(
            try makeRequest(path: "/api/handoff/task/\(enc)/assign-person", method: "POST", body: payload),
            as: AssignPersonResponse.self
        )
    }

    public func promoteCandidate(taskId: String, candidateId: String) async throws -> PromoteCandidateResponse {
        let encT = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let encC = candidateId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? candidateId
        return try await send(
            try makeRequest(path: "/api/handoff/task/\(encT)/candidate/\(encC)/promote", method: "POST", body: Data("{}".utf8)),
            as: PromoteCandidateResponse.self
        )
    }

    public func openCandidatePr(taskId: String, candidateId: String) async throws -> OpenCandidatePrResponse {
        let encT = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let encC = candidateId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? candidateId
        return try await send(
            try makeRequest(path: "/api/handoff/task/\(encT)/candidate/\(encC)/open-pr", method: "POST", body: Data("{}".utf8)),
            as: OpenCandidatePrResponse.self
        )
    }

    /// Local reuse requires the selected ID. Without it, request a fresh terminal.
    /// `excluding` names terminals that must never be handed back for reuse, such as the ones split panes own.
    public func startOrReuseTerminal(
        taskId: String,
        project: String? = nil,
        runId: Int? = nil,
        program: String = "shell",
        password: String? = nil,
        existingId: String? = nil,
        excluding: Set<String> = []
    ) async throws -> StartRemoteTerminalResponse {
        try await renewingStaleSession {
            try await startOrReuseTerminalOnce(
                taskId: taskId,
                project: project,
                runId: runId,
                program: program,
                password: password,
                reuseExisting: true,
                existingId: existingId,
                excluding: excluding
            )
        }
    }

    public func startNewTerminal(
        project: String? = nil,
        taskId: String? = nil,
        runId: Int? = nil,
        program: String = "shell",
        password: String? = nil
    ) async throws -> StartRemoteTerminalResponse {
        try await renewingStaleSession {
            try await startOrReuseTerminalOnce(
                taskId: taskId ?? "",
                project: project,
                runId: runId,
                program: program,
                password: password,
                reuseExisting: false
            )
        }
    }

    public enum DirectChatTerminalStartResult: Equatable, Sendable {
        case started(id: String, sessionView: SessionView?)
        case waiting(message: String, sessionView: SessionView?)
    }

    public func startDirectChatTerminal(
        threadId: String,
        waitForTurn: Bool = false,
        password: String? = nil
    ) async throws -> DirectChatTerminalStartResult {
        guard Self.isHex32ThreadId(threadId) else {
            throw ToolrollClientError.refused("Invalid chat id.")
        }
        return try await renewingStaleSession {
            guard case .localSession(let current) = transport else {
                throw ToolrollClientError.refused("Starting a Direct Chat terminal requires a local Toolroll session on this Mac.")
            }
            let auth = try await requireFreshPasswordForLocalTerminalStart(password: password)
            try Task.checkCancellation()
            let submittedPassword = auth.1
            if !current.canProveTerminalStartWithoutPassword && submittedPassword.isEmpty {
                throw ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")
            }
            let fields: [(String, String)] = [
                ("csrf", auth.0.csrf),
                ("thread", threadId),
                ("wait", waitForTurn ? "1" : "0"),
                ("password", submittedPassword),
            ]
            let formBody = Self.formEncoded(fields)
            let req = try makeRequest(
                path: "/term/start",
                method: "POST",
                body: Data(formBody.utf8),
                contentType: "application/x-www-form-urlencoded",
                accept: "application/json",
                includeMutationKey: true
            )
            let base = try Self.normalizedOrigin(transport.origin)
            let (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
            if let http = response as? HTTPURLResponse {
                if (300...399).contains(http.statusCode) {
                    throw ToolrollClientError.refused("Refused unexpected redirect while starting Direct Chat terminal.")
                }
                guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
                    throw ToolrollClientError.refused("Refused response from unexpected host.")
                }
            }
            let reply = try? JSONDecoder().decode(TermStartedResponse.self, from: data)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if (200...299).contains(status), reply?.ok == true, let id = reply?.id {
                try Self.validateTerminalId(id)
                if let returnedThread = reply?.threadId, returnedThread != threadId {
                    throw ToolrollClientError.refused("The server returned a terminal for a different chat.")
                }
                return .started(id: id, sessionView: reply?.sessionView)
            }
            if reply?.waiting == true {
                return .waiting(
                    message: reply?.error ?? SessionViewWords.waitingToSwitchLabel,
                    sessionView: reply?.sessionView
                )
            }
            if let message = reply?.error, !message.isEmpty {
                throw Self.refusal(message)
            }
            if status == 401 {
                throw ToolrollClientError.unauthenticated
            }
            throw ToolrollClientError.refused("Could not start Direct Chat terminal (HTTP \(status)).")
        }
    }

    public func cancelDirectChatTerminalSwitch(threadId: String) async throws {
        guard Self.isHex32ThreadId(threadId) else {
            throw ToolrollClientError.refused("Invalid chat id.")
        }
        try await renewingStaleSession {
            guard case .localSession(let current) = transport else {
                throw ToolrollClientError.refused("Direct Chat terminals require a local Toolroll session on this Mac.")
            }
            let formBody = Self.formEncoded([
                ("csrf", current.csrf),
                ("thread", threadId),
            ])
            let req = try makeRequest(
                path: "/term/cancel-switch",
                method: "POST",
                body: Data(formBody.utf8),
                contentType: "application/x-www-form-urlencoded",
                accept: "application/json",
                includeMutationKey: true
            )
            let base = try Self.normalizedOrigin(transport.origin)
            let (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
            if let http = response as? HTTPURLResponse {
                if (300...399).contains(http.statusCode) {
                    throw ToolrollClientError.refused("Refused unexpected redirect while cancelling terminal switch.")
                }
                guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
                    throw ToolrollClientError.refused("Refused response from unexpected host.")
                }
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401 {
                throw ToolrollClientError.unauthenticated
            }
            struct CancelReply: Decodable { let ok: Bool; let error: String? }
            let reply = try? JSONDecoder().decode(CancelReply.self, from: data)
            guard (200...299).contains(status), reply?.ok == true else {
                throw ToolrollClientError.refused(reply?.error ?? "Could not cancel opening the terminal.")
            }
        }
    }

    public func closeTerminal(terminalId: String) async throws {
        try await renewingStaleSession {
            try await postLocalTermAction(terminalId: terminalId, verb: "close")
        }
    }

    public func removeTerminal(terminalId: String) async throws {
        try await renewingStaleSession {
            try await postLocalTermAction(terminalId: terminalId, verb: "remove")
        }
    }

    private func startOrReuseTerminalOnce(
        taskId: String,
        project: String?,
        runId: Int?,
        program: String,
        password: String?,
        reuseExisting: Bool,
        existingId: String? = nil,
        excluding: Set<String> = []
    ) async throws -> StartRemoteTerminalResponse {
        switch transport {
        case .localSession:
            let state = try await fetchTerminals()
            if !state.available {
                throw ToolrollClientError.refused(state.problem ?? "Terminals aren't available on this install.")
            }
            let scope: LocalTerminalScope
            if !taskId.isEmpty {
                guard let runId, runId > 0 else {
                    throw ToolrollClientError.refused("Choose a build for this task or start a separate project terminal.")
                }
                scope = .task(taskId, runId)
            } else {
                guard runId == nil, let project, !project.isEmpty else {
                    throw ToolrollClientError.refused("Choose a project for this terminal.")
                }
                let matches = state.projects.filter { $0.path == project || (!project.contains("/") && $0.name == project) }
                guard matches.count == 1, let repo = matches.first?.path else {
                    throw ToolrollClientError.refused("Choose a registered project by its full path.")
                }
                scope = .project(repo)
            }

            if let existingId {
                guard let match = state.sessions.first(where: { $0.id == existingId }),
                      !excluding.contains(existingId), match.endedAt == nil, match.program == program,
                      scope.matches(match) else {
                    throw ToolrollClientError.refused("This terminal is no longer available for that selection.")
                }
                return StartRemoteTerminalResponse(ok: true, id: match.id, branch: match.branch,
                                                   program: match.program, reused: true, scratch: match.task == nil)
            }

            try TerminalSessionStore.validateTerminalCap(summaries: state.sessions)
            let auth = try await requireFreshPasswordForLocalTerminalStart(password: password)
            try Task.checkCancellation()
            let id = try await postLocalTermStart(csrf: auth.0.csrf, program: program, scope: scope, password: auth.1)
            guard !state.sessions.contains(where: { $0.id == id }), !excluding.contains(id) else {
                throw ToolrollClientError.refused("The server returned an existing terminal for a new session.")
            }
            let summary = try? await fetchTerminals().sessions.first { $0.id == id }
            if let summary, !scope.matches(summary) || summary.program != program {
                throw ToolrollClientError.refused("The server started a different terminal than requested.")
            }
            if case .project(let repo) = scope { terminalRepositories[id] = repo }
            return StartRemoteTerminalResponse(ok: true, id: id, branch: summary?.branch ?? "",
                                               program: program, reused: false, scratch: taskId.isEmpty)

        case .remoteBearer:
            // The remote route only opens a task's terminal: there is no project or pane terminal on a remote server.
            guard !taskId.isEmpty else {
                throw ToolrollClientError.refused("A remote workspace opens terminals from a task. Open the task, or use Toolroll on this Mac for a project terminal.")
            }
            guard reuseExisting, existingId == nil else {
                throw ToolrollClientError.refused("A remote workspace reuses the task's own terminal. Use Toolroll on this Mac for a separate terminal.")
            }
            guard let typedPassword = password, !typedPassword.isEmpty else {
                throw ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")
            }
            guard taskId != ".", taskId != "..", !taskId.contains("/"),
                  let enc = taskId.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else {
                throw ToolrollClientError.refused("Choose a valid task.")
            }
            let bodyObj: [String: Any] = ["program": program, "password": typedPassword]
            let payload = try JSONSerialization.data(withJSONObject: bodyObj)
            let result = try await send(
                try makeRequest(path: "/api/handoff/task/\(enc)/terminal", method: "POST", body: payload),
                as: StartRemoteTerminalResponse.self, allowRedirects: false
            )
            try Self.validateTerminalId(result.id)
            guard result.ok, !excluding.contains(result.id) else {
                throw ToolrollClientError.refused("This task terminal is unavailable.")
            }
            return result
        }
    }

    private enum LocalTerminalScope {
        case project(String)
        case task(String, Int)

        func matches(_ terminal: TerminalSummary) -> Bool {
            switch self {
            case .project(let repo): terminal.task == nil && terminal.repo == repo
            case .task(let task, let run): terminal.task == task && terminal.run == run
            }
        }
    }

    private func postLocalTermStart(
        csrf: String,
        program: String,
        scope: LocalTerminalScope,
        password: String?
    ) async throws -> String {
        guard case .localSession(let current) = transport else {
            throw ToolrollClientError.refused("Starting terminals requires a local Toolroll session on this Mac.")
        }
        let submittedPassword = password ?? ""
        if !current.canProveTerminalStartWithoutPassword && submittedPassword.isEmpty {
            throw ToolrollClientError.passwordRequired("Enter your Toolroll password to start a terminal.")
        }
        var fields = [("csrf", csrf), ("program", program), ("password", submittedPassword)]
        switch scope {
        case .task(let task, let run):
            fields += [("task", task), ("run", String(run))]
        case .project(let repo):
            fields.append(("repo", repo))
        }
        let formBody = Self.formEncoded(fields)
        let req = try makeRequest(
            path: "/term/start",
            method: "POST",
            body: Data(formBody.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json",
            includeMutationKey: true
        )
        let base = try Self.normalizedOrigin(transport.origin)
        let (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        if let http = response as? HTTPURLResponse {
            if (300...399).contains(http.statusCode) {
                throw ToolrollClientError.refused("Refused unexpected redirect while starting \(program) terminal.")
            }
            guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
                throw ToolrollClientError.refused("Refused response from unexpected host.")
            }
        }
        struct LocalTermReply: Codable {
            let ok: Bool?
            let id: String?
            let error: String?
        }
        let reply = try? JSONDecoder().decode(LocalTermReply.self, from: data)
        if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
           reply?.ok == true, let id = reply?.id {
            try Self.validateTerminalId(id)
            return id
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let message = reply?.error, !message.isEmpty {
            throw Self.refusal(message)
        }
        if status == 401 {
            throw ToolrollClientError.unauthenticated
        }
        throw ToolrollClientError.refused("Could not start \(program) terminal (HTTP \(status)).")
    }

    private func postLocalTermAction(terminalId: String, verb: String) async throws {
        try Self.validateTerminalId(terminalId)
        guard case .localSession(let s) = transport else {
            throw ToolrollClientError.refused("Closing terminals is only available on a local Toolroll console.")
        }
        let enc = terminalId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? terminalId
        let formBody = Self.formEncoded([("csrf", s.csrf)])
        let req = try makeRequest(
            path: "/term/\(enc)/\(verb)",
            method: "POST",
            body: Data(formBody.utf8),
            contentType: "application/x-www-form-urlencoded",
            accept: "application/json",
            includeMutationKey: true
        )
        let base = try Self.normalizedOrigin(transport.origin)
        let (data, response) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        if let http = response as? HTTPURLResponse {
            if (300...399).contains(http.statusCode) {
                throw ToolrollClientError.refused("Refused unexpected redirect while changing a terminal.")
            }
            guard LocalConsoleConnector.matchesOrigin(http.url, expected: base) else {
                throw ToolrollClientError.refused("Refused response from unexpected host.")
            }
        }
        struct ActionReply: Codable {
            let ok: Bool?
            let error: String?
        }
        let reply = try? JSONDecoder().decode(ActionReply.self, from: data)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 200, reply?.ok == true {
            return
        }
        if let message = reply?.error, !message.isEmpty {
            throw Self.refusal(message)
        }
        if status == 401 {
            throw ToolrollClientError.unauthenticated
        }
        throw ToolrollClientError.refused("Could not \(verb) terminal (HTTP \(status)).")
    }

    public func pingApproval(taskId: String) async throws -> String {
        struct PingReply: Codable { let ok: Bool; let channels: [String]?; let url: String?; let path: String? }
        let enc = taskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? taskId
        let res = try await send(
            try makeRequest(path: "/api/handoff/task/\(enc)/approval-ping", method: "POST", body: Data("{}".utf8)),
            as: PingReply.self
        )
        let ch = (res.channels ?? []).joined(separator: ", ")
        return ch.isEmpty ? "Approval link ready (\(res.url ?? res.path ?? "/t/\(taskId)"))." : "Sent approval ping via \(ch)."
    }

    // MARK: - Browser-Assisted Device Pairing (Static, Pre-Auth)

    public static func startDevicePairing(origin rawOrigin: String, label: String = "Toolroll Mac", session: URLSession = .shared) async throws -> DevicePairStartResponse {
        let base = try normalizedOrigin(rawOrigin)
        guard let url = URL(string: "/api/connect/pair/start", relativeTo: base) else {
            throw ToolrollClientError.invalidOrigin(rawOrigin)
        }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["label": label])
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            throw ToolrollClientError.httpStatus(code, "Could not start browser pairing.")
        }
        return try JSONDecoder().decode(DevicePairStartResponse.self, from: data)
    }

    public static func pollDevicePairing(origin rawOrigin: String, pairId: String, pollSecret: String, session: URLSession = .shared) async throws -> DevicePairPollResponse {
        let base = try normalizedOrigin(rawOrigin)
        guard let url = URL(string: "/api/connect/pair/poll", relativeTo: base) else {
            throw ToolrollClientError.invalidOrigin(rawOrigin)
        }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["pairId": pairId, "pollSecret": pollSecret])
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            throw ToolrollClientError.httpStatus(code, "Pairing poll failed.")
        }
        return try JSONDecoder().decode(DevicePairPollResponse.self, from: data)
    }

    // MARK: - Real-Time SSE Stream (GET /live?room=...)

    func renewAfterRestart() async {
        if let renewal { _ = await renewal.value }
        else if let savedLogin, case .localSession(let current) = transport, await savedLogin.restarted(current) {
            _ = await reconnectLocalSession()
        }
    }

    private func liveBytes(rooms: [String]) async throws -> URLSession.AsyncBytes {
        var comps = URLComponents()
        comps.queryItems = rooms.map { URLQueryItem(name: "room", value: $0) }
        let query = comps.percentEncodedQuery.map { "?\($0)" } ?? ""
        return try await renewingStaleSession(renewOnStatus: 401) {
            try Task.checkCancellation()
            var request = try makeRequest(path: "/live\(query)", accept: "text/event-stream")
            request.timeoutInterval = LiveStreamPolicy.tickTimeout
            request.setValue("1", forHTTPHeaderField: "x-toolroll-live")
            let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirectSessionDelegate.shared)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else {
                bytes.task.cancel()
                throw ToolrollClientError.httpStatus(status, "")
            }
            return bytes
        }
    }

    public struct LiveFrames: AsyncSequence, Sendable {
        public typealias Element = LiveSignal
        fileprivate let bytes: URLSession.AsyncBytes?
        fileprivate let received: @Sendable () -> Void

        public struct AsyncIterator: AsyncIteratorProtocol {
            fileprivate var input: URLSession.AsyncBytes.AsyncIterator?
            fileprivate let received: @Sendable () -> Void
            fileprivate var finished = false
            fileprivate var line: [UInt8] = []

            public mutating func next() async -> LiveSignal? {
                guard !finished else { return nil }
                var event = ""
                var data: [String] = []
                while !Task.isCancelled {
                    let byte = try? await input?.next()
                    if let byte, byte != 0x0A {
                        line.append(byte)
                        continue
                    }
                    if line.last == 0x0D { line.removeLast() }
                    let text = String(decoding: line, as: UTF8.self)
                    line.removeAll(keepingCapacity: true)
                    if text.hasPrefix("event:") {
                        event = text.dropFirst(6).trimmingCharacters(in: .whitespaces)
                    } else if text.hasPrefix("data:") {
                        var value = String(text.dropFirst(5))
                        if value.hasPrefix(" ") { value.removeFirst() }
                        data.append(value)
                    }
                    if text.isEmpty || byte == nil {
                        if !event.isEmpty || !data.isEmpty {
                            received()
                            if let signal = SSEParser.parseFrame(event: event, data: data.joined(separator: "\n")) {
                                finished = signal == .ended
                                return signal
                            }
                            event = ""
                            data.removeAll(keepingCapacity: true)
                        }
                        if byte == nil { finished = true; return .ended }
                    }
                }
                return nil
            }
        }

        public func makeAsyncIterator() -> AsyncIterator {
            AsyncIterator(input: bytes?.makeAsyncIterator(), received: received)
        }

        public func cancel() { bytes?.task.cancel() }
    }

    public func streamLive(rooms: [String], received: @escaping @Sendable () -> Void = {}) async -> LiveFrames {
        await renewAfterRestart()
        return LiveFrames(bytes: try? await liveBytes(rooms: rooms), received: received)
    }

    nonisolated static func validateTerminalId(_ id: String) throws {
        guard id.utf8.count == 32, id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
            throw ToolrollClientError.refused("Invalid terminal ID.")
        }
    }

    struct TerminalAdmission: Sendable {
        let request: URLRequest
        let setup: Bool
        let repo: String?
        let account: String
    }

    func terminalAdmission(_ id: String) throws -> TerminalAdmission {
        let request = try webSocketRequest(terminalId: id)
        guard setupTerminals[id] != .consumed else {
            throw ToolrollClientError.refused("Start setup again to open a new terminal.")
        }
        let setup = setupTerminals[id] == .pending
        if setup { setupTerminals[id] = .consumed }
        return TerminalAdmission(request: request, setup: setup, repo: terminalRepositories[id], account: transport.account)
    }

    public func webSocketRequest(terminalId: String) throws -> URLRequest {
        try Self.validateTerminalId(terminalId)
        let base = try Self.normalizedOrigin(transport.origin)
        var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        comps.scheme = (base.scheme == "https") ? "wss" : "ws"
        comps.path = "/term/\(terminalId)/socket"
        guard let url = comps.url else {
            throw ToolrollClientError.invalidOrigin(terminalId)
        }
        var req = URLRequest(url: url, timeoutInterval: 30)
        req.httpShouldHandleCookies = false
        switch transport {
        case .localSession(let s):
            if s.key.isEmpty {
                req.setValue("toolroll", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            } else {
                req.setValue("toolroll, toolroll.key.\(s.key)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
                req.setValue(s.key, forHTTPHeaderField: "x-toolroll-key")
            }
            req.setValue("terminal", forHTTPHeaderField: "x-toolroll-client")
            req.setValue(s.cookieHeader, forHTTPHeaderField: "Cookie")
            req.setValue(s.origin, forHTTPHeaderField: "Origin")
        case .remoteBearer(let p):
            req.setValue("toolroll", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            req.setValue("terminal-remote", forHTTPHeaderField: "x-toolroll-client")
            if !p.token.isEmpty {
                req.setValue("Bearer \(p.token)", forHTTPHeaderField: "Authorization")
            }
            if let ws = p.workspaceId, !ws.isEmpty {
                req.setValue(ws, forHTTPHeaderField: "x-toolroll-workspace")
            }
            if let rec = p.recoveryGeneration, !rec.isEmpty {
                req.setValue(rec, forHTTPHeaderField: "x-toolroll-recovery")
            }
        }
        return req
    }

    public func fetchPhoneChannelStatus(channel: PhoneChannel) async throws -> PhoneChannelStatus {
        guard let path = channel.settingsPath else {
            return PhoneChannelStatus(channel: channel, botConnected: true, isPaired: false)
        }
        return try await renewingStaleSession {
            let req = try makeRequest(path: path, accept: "text/html")
            let (data, response): (Data, URLResponse)
            do {
                (data, response) = try await session.data(for: req)
            } catch {
                throw ToolrollClientError.unreachable(error.localizedDescription)
            }
            guard let http = response as? HTTPURLResponse else {
                throw ToolrollClientError.unreachable("No HTTP response")
            }
            if http.statusCode == 401 { throw ToolrollClientError.unauthenticated }
            let html = String(data: data, encoding: .utf8) ?? ""
            if http.statusCode >= 400 {
                let parsed = PhonePairingParser.parse(html: html, channel: channel)
                if let problem = parsed.problem {
                    throw Self.refusal(problem)
                }
                throw ToolrollClientError.httpStatus(http.statusCode, "Could not load \(channel.title) settings.")
            }
            return PhonePairingParser.parse(html: html, channel: channel)
        }
    }

    private func postPhoneSettingsForm(
        path: String,
        fields: [(String, String)],
        channel: PhoneChannel
    ) async throws -> PhoneChannelStatus {
        try await renewingStaleSession {
            guard case .localSession(let s) = transport else {
                throw ToolrollClientError.refused("Sign in locally to change \(channel.title) phone pairing.")
            }
            let formBody = Self.formEncoded([("csrf", s.csrf)] + fields)
            let req = try makeRequest(
                path: path,
                method: "POST",
                body: Data(formBody.utf8),
                contentType: "application/x-www-form-urlencoded",
                accept: "text/html",
                includeMutationKey: true
            )
            let (data, response) = try await formResponse(req, fields: [("csrf", s.csrf)] + fields)
            guard let http = response as? HTTPURLResponse else {
                throw ToolrollClientError.unreachable("No HTTP response")
            }
            if http.statusCode == 401 { throw ToolrollClientError.unauthenticated }
            let redirectOutcome = Self.parseRedirectFeedback(
                finalURL: http.url,
                locationHeader: http.value(forHTTPHeaderField: "Location")
            )
            if let problem = redirectOutcome.problem {
                throw Self.refusal(problem)
            }
            let html = String(data: data, encoding: .utf8) ?? ""
            if http.statusCode >= 400 {
                let parsed = PhonePairingParser.parse(html: html, channel: channel)
                if let problem = parsed.problem {
                    throw Self.refusal(problem)
                }
                throw ToolrollClientError.httpStatus(http.statusCode, "Could not update \(channel.title) pairing.")
            }
            let parsed = PhonePairingParser.parse(html: html, channel: channel)
            if let problem = parsed.problem {
                throw Self.refusal(problem)
            }
            if parsed.pairingCode != nil {
                return parsed
            }
            return try await fetchPhoneChannelStatus(channel: channel)
        }
    }

    public func saveTelegramBotToken(token: String, password: String) async throws -> PhoneChannelStatus {
        try await postPhoneSettingsForm(
            path: "/settings/telegram-token",
            fields: [("token", token), ("password", password)],
            channel: .telegram
        )
    }

    public func connectSlackApp(appToken: String, botToken: String, password: String) async throws -> PhoneChannelStatus {
        try await postPhoneSettingsForm(
            path: "/settings/slack/connect",
            fields: [("app-token", appToken), ("bot-token", botToken), ("password", password)],
            channel: .slack
        )
    }

    public func connectDiscordBot(botToken: String, password: String) async throws -> PhoneChannelStatus {
        try await postPhoneSettingsForm(
            path: "/settings/discord/connect",
            fields: [("bot-token", botToken), ("password", password)],
            channel: .discord
        )
    }

    public func connectTeamsApp(appId: String, tenant: String, secret: String, password: String) async throws -> PhoneChannelStatus {
        try await postPhoneSettingsForm(
            path: "/settings/teams/connect",
            fields: [("app-id", appId), ("tenant", tenant), ("secret", secret), ("password", password)],
            channel: .teams
        )
    }

    public func mintPhonePairingCode(channel: PhoneChannel, password: String) async throws -> PhoneChannelStatus {
        guard let endpoint = channel.pairEndpoint else {
            throw ToolrollClientError.refused("\(channel.title) does not use a pairing code.")
        }
        return try await postPhoneSettingsForm(
            path: endpoint,
            fields: [("password", password)],
            channel: channel
        )
    }

    public func unpairPhoneChannel(channel: PhoneChannel, password: String) async throws -> PhoneChannelStatus {
        guard let endpoint = channel.unpairEndpoint else {
            throw ToolrollClientError.refused("\(channel.title) cannot be unpaired here.")
        }
        return try await postPhoneSettingsForm(
            path: endpoint,
            fields: [("password", password)],
            channel: channel
        )
    }
}

public enum SSEParser {
    public static func parseFrame(event: String, data: String) -> LiveSignal? {
        if event == "reload" { return .reload }
        if event == "hello" { return .hello }
        if event == "tick" { return .tick }
        // A room's proof failed and it was the stream's last: the server says so before it closes.
        if event == "ended" { return .ended }
        guard let jsonData = data.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any]
        else {
            return nil
        }
        let room = obj["room"] as? String ?? "home"
        if event == "change" { return .change(room: room) }
        if event == "gone" { return .gone(room: room) }
        if event == "turn" {
            if let live = parseLiveLeadTurn(room: room, obj: obj) {
                return .leadTurn(room: room, turn: live)
            }
            return .turn(room: room)
        }
        return nil
    }

    private static func parseLiveLeadTurn(room: String, obj: [String: Any]) -> LiveLeadTurn? {
        guard let rawSteps = obj["steps"] as? [[String: Any]] else { return nil }
        var tools: [LiveLeadToolCall] = []
        for (stepIndex, step) in rawSteps.enumerated() {
            let labels = step["tools"] as? [String] ?? []
            let calls = step["toolCalls"] as? [[String: Any]] ?? []
            for (toolIndex, label) in labels.enumerated() {
                if toolIndex < calls.count,
                   let id = calls[toolIndex]["id"] as? String,
                   let callLabel = calls[toolIndex]["label"] as? String,
                   callLabel == label,
                   let state = calls[toolIndex]["state"] as? String {
                    let reason = calls[toolIndex]["reason"] as? String
                    tools.append(LiveLeadToolCall(id: id, label: label, state: state, reason: reason))
                } else {
                    tools.append(LiveLeadToolCall(id: "step:\(stepIndex):\(toolIndex)", label: label, state: "unknown"))
                }
            }
        }
        let turnId: Int? = (obj["turn"] as? Int) ?? (obj["turnId"] as? Int)
        let status = obj["status"] as? String ?? ""
        let text = obj["text"] as? String ?? ""
        let done = obj["done"] as? Bool ?? false
        let ok = done && (obj["ok"] as? Bool ?? false)
        return LiveLeadTurn(room: room, turnId: turnId, stepStartedAt: obj["stepStartedAt"] as? Double, startedAt: obj["startedAt"] as? Double,
                            status: status, text: text, tools: tools, work: LeadWork.live(obj["work"]), done: done, ok: ok)
    }
}

public struct PhoneTerminalAccess: Decodable, Sendable {
    public struct Unlocked: Decodable, Sendable {
        public let device, name, account, session: String
        public let unlocked, end: Double
        public init(device: String, name: String, account: String, session: String, unlocked: Double, end: Double) {
            self.device = device
            self.name = name
            self.account = account
            self.session = session
            self.unlocked = unlocked
            self.end = end
        }
    }
    public let unlocked: [Unlocked]?
    public enum Level: String, CaseIterable, Decodable, Sendable {
        case off, watch, control
        public var label: String {
            switch self {
            case .off: "Off"
            case .watch: "Watch"
            case .control: "Watch and type"
            }
        }
    }
    public struct Row: Decodable, Identifiable, Sendable {
        public let account, device, deviceName, name, project, principal: String
        public let revision: Int
        public let before: Level
        public let inherited: Bool
        public let connection: String
        public var isDefault: Bool { project == "all projects" }
        public func widens(to level: Level, relay: String?) -> Bool {
            (before == .off && level != .off) || (before == .watch && level == .control) ||
            (relay != nil && relay != previousRelay)
        }
        public let previousRelay, approvedRelay: String?
        public var id: String { "\(principal):\(revision):\(deviceName):\(approvedRelay ?? "")" }
    }
    public let enabled: Bool
    public let rows: [Row]
}

extension ToolrollClient {
    public func endPhoneSession(_ phone: PhoneTerminalAccess.Unlocked) async throws {
        guard case .localSession(let local) = transport else { throw ToolrollClientError.unauthenticated }
        let fields = [("csrf", local.csrf), ("device", phone.device), ("session", phone.session)]
        let request = try makeRequest(path: "/settings/phone/lock", method: "POST",
            body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded")
        struct Result: Decodable { let saved: Bool }
        guard try await send(request, as: Result.self, allowRedirects: false, fields: fields).saved else {
            throw ToolrollClientError.refused("Check the session again.")
        }
    }

    public func phoneTerminalAccess() async throws -> PhoneTerminalAccess {
        guard transport.isLocalSession else { throw ToolrollClientError.fullSignInNeeded("Open Settings on your Mac.") }
        return try await send(makeRequest(path: "/settings/phone?terminals=1"), as: PhoneTerminalAccess.self, allowRedirects: false)
    }

    public func changePhoneTerminalAccess(_ row: PhoneTerminalAccess.Row, level: PhoneTerminalAccess.Level,
                                          relay: Bool, exceptions: [String: String], password: String) async throws {
        guard case .localSession(let local) = transport, local.account == row.account, row.isDefault else {
            throw ToolrollClientError.unauthenticated
        }
        let choices = String(decoding: try JSONEncoder().encode(exceptions), as: UTF8.self)
        let fields = [("csrf", local.csrf), ("account", row.account), ("device", row.device), ("deviceName", row.deviceName),
            ("project", row.project), ("revision", String(row.revision)), ("principal", row.principal),
            ("before", row.before.rawValue), ("previousRelay", row.previousRelay ?? ""), ("level", level.rawValue),
            ("relay", relay && level != .off ? row.approvedRelay ?? "" : ""), ("exceptions", choices), ("password", password)]
        let request = try makeRequest(path: "/settings/phone/terminals", method: "POST",
            body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded")
        struct Result: Decodable { let saved: Bool }
        guard try await send(request, as: Result.self, allowRedirects: false, fields: fields).saved else {
            throw ToolrollClientError.refused("Review terminal access again.")
        }
    }
}

extension ToolrollClient {
    public struct MoveReview: Decodable, Sendable {
        public let digest, snapshot, project, base, provider, model: String
        public let files: [String]
        public let commits, turns: Int
        public let sealed: Bool
    }

    public struct HeldMove: Decodable, Equatable, Sendable {
        public struct File: Decodable, Equatable, Sendable, Identifiable {
            public let path, kind: String
            public var id: String { path }
            public init(path: String, kind: String) { self.path = path; self.kind = kind }
        }
        public let digest, patch: String
        public let files: [File]
        public init(digest: String, patch: String, files: [File]) { self.digest = digest; self.patch = patch; self.files = files }
    }

    public func heldMove(thread: String) async throws -> HeldMove {
        guard Self.isHex32ThreadId(thread) else { throw ToolrollClientError.refused("Reopen the chat.") }
        return try await sendDirectChatForm(path: "/engine/direct-chats/\(thread)/handoff", fields: [("macMove", "held")], as: HeldMove.self)
    }

    public func startHeldMove(thread: String, digest: String) async throws {
        struct Started: Decodable { let started: Bool }
        guard Self.isHex32ThreadId(thread) else { throw ToolrollClientError.refused("Reopen the chat.") }
        let reply = try await sendDirectChatForm(path: "/engine/direct-chats/\(thread)/handoff",
            fields: [("macMove", "start"), ("digest", digest)], as: Started.self)
        guard reply.started else { throw ToolrollClientError.refused("The agent didn’t start. Try again.") }
    }

    public func reviewMacMove(thread: String, receiver: String, destination: String) async throws -> MoveReview {
        guard Self.isHex32ThreadId(thread) else { throw ToolrollClientError.refused("Reopen the chat.") }
        return try await sendDirectChatForm(path: "/engine/direct-chats/\(thread)/handoff",
            fields: [("macMove", "preview"), ("destination", destination), ("receiver", receiver)], as: MoveReview.self)
    }

    public func sealMacMove(thread: String, receiver: String, destination: String, digest: String) async throws -> String {
        struct Packet: Decodable { let data: String }
        guard Self.isHex32ThreadId(thread), case .localSession(let local) = transport else { throw ToolrollClientError.unauthenticated }
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(local.origin)
        let fields = [("csrf", local.csrf), ("macMove", "seal"), ("destination", destination), ("receiver", receiver), ("digest", digest)]
        var request = try makeRequest(path: "/engine/direct-chats/\(thread)/handoff", method: "POST",
            body: Data(Self.formEncoded(fields).utf8), contentType: "application/x-www-form-urlencoded", accept: "application/json", includeMutationKey: true)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (data, response) = try await formResponse(request, fields: fields, delegate: NoRedirectSessionDelegate.shared)
        guard let http = response as? HTTPURLResponse, LocalConsoleConnector.matchesOrigin(http.url, expected: base),
              http.statusCode == 200, let reply = try? decoder.decode(Packet.self, from: data) else {
            throw ToolrollClientError.refused("Couldn’t confirm the saved move. Review the original chat again.")
        }
        return reply.data
    }
}

public struct ServiceUpdate: Decodable, Sendable, Equatable {
    public let version: Int
    public let state: String
    public let id: String?
    public let kind: String?
    public let from: String
    public let to: String?
    public let primary: String
    public let secondary: String
    public let running: Bool
    public let rollbackTo: String?
    public let rollbackAttemptId: String?
}

extension ToolrollClient {
    public func serviceUpdate(check: Bool = false) async throws -> ServiceUpdate {
        struct Reply: Decodable {
            let ok: Bool
            let message: String
            let status: ServiceUpdate
        }
        let status: ServiceUpdate
        if check {
            guard transport.isLocalSession else { throw ToolrollClientError.refused("Check for updates locally.") }
            let request = try makeRequest(path: "/engine/update/check", method: "POST", body: Data("{}".utf8))
            let reply = try await send(request, as: Reply.self, allowRedirects: false)
            guard reply.ok else { throw ToolrollClientError.refused(reply.message) }
            status = reply.status
        } else {
            status = try await send(makeRequest(path: "/engine/update"), as: ServiceUpdate.self, allowRedirects: false)
        }
        guard status.version == 1 else { throw ToolrollClientError.refused("Unknown update status format.") }
        return status
    }
}

extension ToolrollClient {
    public struct PhoneCode: Decodable, Sendable {
        public let payload: String
    }

    public struct PhoneProgress: Decodable, Sendable {
        public let pairSessionId, status: String
        public let confirmCode, deviceName: String?
        public let macMove: Bool?
    }

    private func phoneRequest(_ path: String, session expected: ClientTransport,
                              form: [(String, String)]? = nil) async throws -> Data {
        guard case .localSession(let local) = expected, transport == expected else {
            throw ToolrollClientError.unauthenticated
        }
        let base = try LocalConsoleConnector.validatedLoopbackOrigin(local.origin)
        let fields = [("csrf", local.csrf)] + (form ?? [])
        var request = try makeRequest(path: "/settings/phone/" + path, method: form == nil ? "GET" : "POST",
                                      body: form == nil ? nil : Data(Self.formEncoded(fields).utf8),
                                      contentType: "application/x-www-form-urlencoded",
                                      accept: path == "pair" ? "application/vnd.toolroll.pair+json" : "application/json")
        request.setValue(nil, forHTTPHeaderField: "x-toolroll-act")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        let (data, response) = try await formResponse(request, fields: fields, delegate: NoRedirectSessionDelegate.shared)
        guard transport == expected, let http = response as? HTTPURLResponse,
              LocalConsoleConnector.matchesOrigin(http.url, expected: base) else { throw ToolrollClientError.unauthenticated }
        if path == "confirm" || path == "cancel" {
            guard http.statusCode == 303, http.value(forHTTPHeaderField: "Location") == "/settings/phone#phone-pair" else {
                throw ToolrollClientError.refused("Pairing stopped. Check Devices before trying again.")
            }
        } else if http.statusCode != 200 {
            if path == "pair", http.statusCode == 403, http.mimeType == "text/html" {
                throw ToolrollClientError.passwordRequired("Check your Toolroll password and try again.")
            }
            throw ToolrollClientError.refused(http.statusCode == 403 ? "Sign in to Toolroll on this Mac first." :
                "Check that phone access is on, then try again.")
        }
        return data
    }

    public func phoneCode(password: String, session: ClientTransport) async throws -> PhoneCode {
        let data = try await phoneRequest("pair", session: session, form: [("password", password)])
        return try decoder.decode(PhoneCode.self, from: data)
    }

    public func phoneProgress(id: String, session: ClientTransport) async throws -> PhoneProgress {
        guard id.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil else { throw ToolrollClientError.unauthenticated }
        let data = try await phoneRequest("pairings/" + id, session: session)
        let state = try decoder.decode(PhoneProgress.self, from: data)
        guard state.pairSessionId == id else { throw ToolrollClientError.unauthenticated }
        return state
    }

    public func finishPhonePairing(id: String, session: ClientTransport, confirm: Bool) async throws {
        let form = [("pairing", id)]
        _ = try await phoneRequest(confirm ? "confirm" : "cancel", session: session, form: form)
    }
}
