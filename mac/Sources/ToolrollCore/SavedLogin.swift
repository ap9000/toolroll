import Darwin
import Foundation

struct LoginFile {
    let id: String
    let password: String?

    static func privateFolder(_ info: stat) -> Bool {
        info.st_uid == geteuid() && info.st_mode & S_IFMT == S_IFDIR && info.st_mode & 0o077 == 0
    }

    static func identity(_ info: stat) -> String? {
        guard info.st_mode & S_IFMT == S_IFREG, info.st_uid == geteuid(), info.st_mode & 0o077 == 0,
              info.st_nlink == 1, (1..<8192).contains(info.st_size) else { return nil }
        return "\(info.st_dev)-\(info.st_ino)-\(info.st_mtimespec.tv_sec)-\(info.st_mtimespec.tv_nsec)"
    }

    static func inspect(_ target: LocalConsoleDescriptor, read: Bool = false) -> Self? {
        let dir = (target.databasePath as NSString).deletingLastPathComponent
        guard ComputerUseConsole.owned(dir, S_IFDIR, 0o022) else { return nil }
        let folder = open(dir + "/.toolroll-secrets", O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
        guard folder >= 0 else { return nil }
        defer { close(folder) }
        var info = stat()
        guard fstat(folder, &info) == 0, privateFolder(info) else { return nil }
        let name = "up-login.txt"
        guard fstatat(folder, name, &info, AT_SYMLINK_NOFOLLOW) == 0, let id = identity(info) else { return nil }
        if !read { return Self(id: id, password: nil) }
        let fd = openat(folder, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var bytes = [UInt8](repeating: 0, count: 8192)
        guard fstat(fd, &info) == 0, identity(info) == id,
              Darwin.read(fd, &bytes, 8192) == info.st_size,
              fstat(fd, &info) == 0, identity(info) == id,
              let raw = String(bytes: bytes.prefix(Int(info.st_size)), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
              let space = raw.firstIndex(of: " "), raw[..<space].utf8.elementsEqual(target.account.utf8),
              !raw.contains(where: \.isNewline), raw.index(after: space) != raw.endIndex else { return nil }
        return Self(id: id, password: String(raw[raw.index(after: space)...]))
    }
}

@MainActor public final class SavedLogin {
    private let authenticate: (String) async throws -> Void
    private let read: (LocalConsoleDescriptor) -> LoginFile?
    private let now: () -> Date
    private let record: (LocalConsoleDescriptor) -> LoginConsole?
    private let post: ((LoginConsole, URLRequest) async throws -> (Data, HTTPURLResponse))?
    private let defaults: UserDefaults?
    private let refusalKey = "toolroll.refusedLoginFileIDs"
    private var refused: Set<String>
    private var generation = 0
    private var busy = false
    private var held: (target: LocalConsoleDescriptor, file: LoginFile, epoch: String)?
    private var tried = Set<String>()
    private var pending: (ticket: String, console: LoginConsole, id: String, expires: Date)?
    public var onRefusal: (() -> Void)?
    public static let refusal = "The saved login no longer works. Enter your Toolroll password."

    public convenience init(preferences: UserDefaults) {
        self.init(authenticate: TouchIDVault.authenticate, defaults: preferences)
    }

    init(authenticate: @escaping (String) async throws -> Void,
         read: @escaping (LocalConsoleDescriptor) -> LoginFile? = { LoginFile.inspect($0, read: true) },
         now: @escaping () -> Date = Date.init, record: @escaping (LocalConsoleDescriptor) -> LoginConsole? = LoginConsole.read,
         post: ((LoginConsole, URLRequest) async throws -> (Data, HTTPURLResponse))? = nil, defaults: UserDefaults? = nil) {
        self.authenticate = authenticate
        self.read = read
        self.now = now
        self.record = record
        self.post = post
        self.defaults = defaults
        refused = Set(defaults?.stringArray(forKey: refusalKey) ?? [])
    }

    public func clear() {
        generation += 1
        pending = nil
        held = nil
        tried.removeAll()
    }

    public func wasRefused(_ target: LocalConsoleDescriptor) -> Bool {
        guard let file = LoginFile.inspect(target) else { return false }
        return refused.contains(file.id)
    }

    public func available(_ target: LocalConsoleDescriptor) -> Bool {
        guard record(target) != nil, let file = LoginFile.inspect(target) else { return false }
        return !refused.contains(file.id)
    }

    private func confirm(_ target: LocalConsoleDescriptor, reason: String) async throws -> (LoginConsole, String) {
        guard !busy, let console = record(target), let file = LoginFile.inspect(target),
              !refused.contains(file.id) else { throw LoginConsole.failed }
        busy = true
        defer { busy = false }
        let current = generation
        try await authenticate(reason)
        guard generation == current, !Task.isCancelled, record(target) == console,
              LoginFile.inspect(target)?.id == file.id else { throw LoginConsole.failed }
        return (console, file.id)
    }

    // Existing forms pass strings. Give them a single-use reference, never the file contents.
    nonisolated static let prefix = "toolroll-\(UUID().uuidString)-"
    public func authorize(_ target: LocalConsoleDescriptor, reason: String) async throws -> String {
        let (console, id) = try await confirm(target, reason: reason)
        let ticket = Self.prefix + UUID().uuidString
        pending = (ticket, console, id, now().addingTimeInterval(60))
        return ticket
    }

    func submit(_ request: URLRequest, fields: [(String, String)], ticket: String,
                session: LocalSessionCredentials) async throws -> (Data, URLResponse) {
        guard let proof = pending, ticket == proof.ticket else { throw LoginConsole.failed }
        pending = nil
        let target = proof.console.target
        guard proof.expires > now(), session.origin == target.origin, session.account == target.account,
              session.databasePath == target.databasePath, session.epoch == proof.console.epoch,
              record(target) == proof.console, !refused.contains(proof.id),
              let file = read(target), file.id == proof.id, let password = file.password,
              let index = fields.firstIndex(where: { ($0.0 == "password" || $0.0 == "token") && $0.1 == ticket })
        else { throw LoginConsole.failed }
        var form = fields
        form[index].1 = password
        return try await send(request, form, proof.console, file)
    }

    public func signIn(_ target: LocalConsoleDescriptor) async throws -> LocalSessionCredentials {
        let (console, id) = try await confirm(target, reason: "Sign in to Toolroll")
        guard let file = read(target), file.id == id else { throw LoginConsole.failed }
        return try await login(console, file, explicit: true)
    }

    var hasSession: Bool { held != nil }

    func signedOut(_ session: LocalSessionCredentials) {
        guard let held, held.target.account == session.account, held.target.databasePath == session.databasePath,
              held.epoch == session.epoch else { return }
        // An old request can return 401 while the next console is starting.
        if let current = record(held.target), current.epoch != session.epoch { return }
        clear()
    }

    func restarted(_ session: LocalSessionCredentials) -> Bool {
        guard let held, held.epoch == session.epoch, let console = record(held.target) else { return false }
        return console.epoch != session.epoch && !tried.contains(console.epoch)
    }

    func renew(_ session: LocalSessionCredentials) async -> LocalSessionCredentials? {
        guard !busy, let held, session.epoch == held.epoch, session.account == held.target.account,
              session.databasePath == held.target.databasePath, session.origin == held.target.origin,
              let console = record(held.target), console.epoch != session.epoch, !tried.contains(console.epoch),
              LoginFile.inspect(held.target)?.id == held.file.id else { return nil }
        return try? await login(console, held.file, explicit: false)
    }

    private func login(_ console: LoginConsole, _ file: LoginFile, explicit: Bool) async throws -> LocalSessionCredentials {
        let target = console.target
        guard let password = file.password, let url = URL(string: target.origin + "/login") else { throw LoginConsole.failed }
        tried.insert(console.epoch)
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("terminal", forHTTPHeaderField: "X-Toolroll-Client")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let (data, response) = try await send(request, [("name", target.account), ("token", password)], console, file)
        guard response.statusCode == 200,
              let value = try? JSONDecoder().decode(LocalConsoleConnector.RedeemPayload.self, from: data),
              value.account == target.account, value.epoch == console.epoch else { throw LoginConsole.failed }
        held = (target, file, console.epoch)
        var session = LocalSessionCredentials(origin: target.origin, account: target.account,
            cookieHeader: "\(value.cookie.name)=\(value.cookie.value)", csrf: value.csrf, key: value.key, epoch: value.epoch,
            databasePath: target.databasePath, passwordSet: value.passwordSet)
        session.fullSignIn = explicit
        return session
    }

    /// Only a wrong password counts against the saved login. A lockout, a request for a newer confirmation or a
    /// "set a password first" says nothing about whether the saved one is right.
    static func saysWrongPassword(_ words: String) -> Bool {
        let said = ["&#39;", "&#x27;", "’"].reduce(words.lowercased()) { $0.replacingOccurrences(of: $1, with: "'") }
        return ["wrong username or password", "wrong password\"", "password didn't match", "password isn't right",
                "password didn't work", "check your toolroll password"].contains { said.contains($0) } || said == "wrong password"
    }

    private func send(_ request: URLRequest, _ fields: [(String, String)], _ console: LoginConsole,
                      _ file: LoginFile) async throws -> (Data, HTTPURLResponse) {
        guard !busy, !refused.contains(file.id), record(console.target) == console else { throw LoginConsole.failed }
        busy = true
        defer { busy = false }
        let current = generation
        var req = request
        req.httpBody = Data(ToolrollClient.formEncoded(fields).utf8)
        let result: (Data, HTTPURLResponse)
        if let post { result = try await post(console, req) }
        else {
            result = try await console.post(req) {
                self.generation == current && LoginFile.inspect(console.target)?.id == file.id
            }
        }
        let (data, response) = result
        let redirect = response.value(forHTTPHeaderField: "Location")
        let feedback = ToolrollClient.parseRedirectFeedback(finalURL: nil, locationHeader: redirect).problem
        let signingIn = request.url?.path == "/login"
        let words = feedback ?? (response.statusCode >= 400 ? String(decoding: data, as: UTF8.self) : "")
        if Self.saysWrongPassword(words) {
            refused.insert(file.id)
            // Only sign-in itself settles it for later launches. Another refusal holds until the app is reopened.
            if signingIn { defaults?.set(Array(refused), forKey: refusalKey) }
            if generation == current {
                clear()
                onRefusal?()
            }
            throw ToolrollClientError.refused(Self.refusal)
        }
        if signingIn, response.statusCode != 200, !(300...399).contains(response.statusCode) {
            let said = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
            throw ToolrollClientError.refused(said ?? "Couldn’t sign in. Try again.")
        }
        // Some settings return a 303 with feedback. Parse it locally, never follow it.
        let feedbackOnly = !signingIn && response.statusCode == 303 && redirect?.hasPrefix("/") == true && redirect?.hasPrefix("//") == false
        if response.statusCode == 401 && generation == current { clear() }
        guard generation == current, record(console.target) == console,
              !(300...399).contains(response.statusCode) || feedbackOnly,
              let password = file.password, data.range(of: Data(password.utf8)) == nil,
              redirect?.removingPercentEncoding?.contains(password) != true else { throw LoginConsole.failed }
        return result
    }
}
