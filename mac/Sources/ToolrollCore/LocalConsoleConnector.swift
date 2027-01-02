import CryptoKit
import Darwin
import Foundation
import Security
import SQLite3

public enum LocalSessionAuthMethod: String, Sendable, Equatable {
    case localOwnerProver
    case passwordSignIn
    case keychainSignIn
}

public struct LocalSessionCredentials: Sendable, Equatable {
    public let origin: String
    public let account: String
    public let cookieHeader: String
    public let csrf: String
    public let key: String
    public let epoch: String
    public let databasePath: String
    public let passwordSet: Bool?
    var fullSignIn = false
    public let authMethod: LocalSessionAuthMethod

    public var canProveTerminalStartWithoutPassword: Bool {
        authMethod == .localOwnerProver
    }

    public init(
        origin: String,
        account: String,
        cookieHeader: String,
        csrf: String,
        key: String,
        epoch: String,
        databasePath: String,
        passwordSet: Bool? = nil,
        authMethod: LocalSessionAuthMethod = .passwordSignIn
    ) {
        self.origin = origin
        self.account = account
        self.cookieHeader = cookieHeader
        self.csrf = csrf
        self.key = key
        self.epoch = epoch
        self.databasePath = databasePath
        self.passwordSet = passwordSet
        self.authMethod = authMethod
    }
}

public struct LocalConsoleDescriptor: Sendable, Equatable {
    public let origin: String
    public let databasePath: String
    public let account: String

    public init(origin: String, databasePath: String, account: String) {
        self.origin = origin
        self.databasePath = databasePath
        self.account = account
    }
}

public final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    public static let shared = NoRedirectSessionDelegate()

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public final class SameOriginRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let expectedOrigin: URL
    private let requireLoopback: Bool

    public init(expectedOrigin: URL, requireLoopback: Bool) {
        self.expectedOrigin = expectedOrigin
        self.requireLoopback = requireLoopback
    }

    public func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let nextURL = request.url,
              LocalConsoleConnector.matchesOrigin(nextURL, expected: expectedOrigin)
        else {
            completionHandler(nil)
            return
        }
        if requireLoopback && !LocalConsoleConnector.isLoopbackHost(nextURL.host) {
            completionHandler(nil)
            return
        }
        completionHandler(request)
    }
}

public enum LocalConsoleConnector {
    struct InstanceRow {
        let secret: String
        let pid: Int
        let port: Int
        let socket: String
        let databasePath: String
    }

    struct RedeemPayload: Decodable {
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

    public static func isLoopbackHost(_ host: String?) -> Bool {
        guard let normalized = host?.lowercased() else { return false }
        return normalized == "127.0.0.1" || normalized == "localhost" || normalized == "::1"
    }

    public static func validatedLoopbackOrigin(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let stripped = trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
        guard !stripped.isEmpty,
              let comps = URLComponents(string: stripped),
              let scheme = comps.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              comps.user == nil,
              comps.password == nil,
              isLoopbackHost(comps.host),
              comps.path.isEmpty,
              comps.query == nil,
              comps.fragment == nil,
              let url = comps.url
        else {
            throw ToolrollClientError.invalidOrigin(raw)
        }
        return url
    }

    public static func matchesOrigin(_ url: URL?, expected: URL) -> Bool {
        guard let url,
              let scheme = url.scheme?.lowercased(),
              let expectedScheme = expected.scheme?.lowercased(),
              scheme == expectedScheme,
              let host = url.host?.lowercased(),
              let expectedHost = expected.host?.lowercased(),
              host == expectedHost
        else { return false }
        return effectivePort(url) == effectivePort(expected)
    }

    private static func effectivePort(_ url: URL) -> Int {
        if let port = url.port { return port }
        return url.scheme?.lowercased() == "https" ? 443 : 80
    }

    private static func isSafeSocketFilename(_ name: String) -> Bool {
        !name.isEmpty && !name.contains("/") && !name.contains("\\") && name != "." && name != ".."
    }

    public static func discoverAndConnect(session: URLSession = .shared) async -> LocalSessionCredentials? {
        for dbPath in candidateDatabasePaths() {
            guard FileManager.default.fileExists(atPath: dbPath),
                  let row = readConsoleInstance(databasePath: dbPath),
                  isSafeSocketFilename(row.socket)
            else { continue }

            let dir = (dbPath as NSString).deletingLastPathComponent
            let socketPath = ((dir as NSString).appendingPathComponent(".toolroll-run") as NSString)
                .appendingPathComponent(row.socket)
            guard FileManager.default.fileExists(atPath: socketPath),
                  let linkPath = requestOneTimeLink(socketPath: socketPath, secret: row.secret)
            else { continue }

            let prefix = "/login/once/"
            guard linkPath.hasPrefix(prefix) else { continue }
            let code = String(linkPath.dropFirst(prefix.count))
            let origin = "http://127.0.0.1:\(row.port)"
            if let creds = try? await redeemOneTimeCode(
                origin: origin,
                code: code,
                databasePath: dbPath,
                session: session
            ) {
                return creds
            }
        }
        return nil
    }

    public static func discoverPasswordProtectedConsoleAsync() async -> LocalConsoleDescriptor? {
        await Task.detached(priority: .userInitiated) {
            Self.discoverPasswordProtectedConsole()
        }.value
    }

    public static func discoverPasswordProtectedConsole() -> LocalConsoleDescriptor? {
        for dbPath in candidateDatabasePaths() {
            guard FileManager.default.fileExists(atPath: dbPath),
                  let row = readConsoleInstance(databasePath: dbPath),
                  isSafeSocketFilename(row.socket)
            else { continue }

            let dir = (dbPath as NSString).deletingLastPathComponent
            let socketPath = ((dir as NSString).appendingPathComponent(".toolroll-run") as NSString)
                .appendingPathComponent(row.socket)
            guard FileManager.default.fileExists(atPath: socketPath),
                  verifyConsoleHello(socketPath: socketPath, secret: row.secret, expectedPort: row.port),
                  let account = readPrimaryApproverAccount(databasePath: dbPath)
            else { continue }

            return LocalConsoleDescriptor(
                origin: "http://127.0.0.1:\(row.port)",
                databasePath: dbPath,
                account: account
            )
        }
        return nil
    }

    public static func signInWithPassword(
        origin: String,
        account: String,
        password: String,
        databasePath: String,
        session: URLSession = .shared,
        authMethod: LocalSessionAuthMethod = .passwordSignIn
    ) async throws -> LocalSessionCredentials {
        let base = try validatedLoopbackOrigin(origin)
        var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
        comps?.path = "/login"
        guard let url = comps?.url, matchesOrigin(url, expected: base) else {
            throw ToolrollClientError.invalidOrigin(origin)
        }
        let encoded = formEncode([("name", account), ("token", password)])
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("terminal", forHTTPHeaderField: "X-Toolroll-Client")
        req.httpBody = Data(encoded.utf8)

        let (data, resp) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        guard let http = resp as? HTTPURLResponse else {
            throw ToolrollClientError.unreachable("Non-HTTP response")
        }
        if (300...399).contains(http.statusCode) {
            throw ToolrollClientError.refused("Refused unexpected redirect during local sign-in.")
        }
        guard matchesOrigin(http.url, expected: base) else {
            throw ToolrollClientError.refused("Refused response from unexpected host during local sign-in.")
        }
        if http.statusCode != 200 {
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let msg = obj["error"] as? String, !msg.isEmpty {
                throw ToolrollClientError.refused(msg)
            }
            throw ToolrollClientError.httpStatus(http.statusCode, String(data: data, encoding: .utf8) ?? "")
        }
        let redeemed = try JSONDecoder().decode(RedeemPayload.self, from: data)
        let effectiveAuth: LocalSessionAuthMethod = authMethod == .keychainSignIn ? .keychainSignIn : .passwordSignIn
        var credentials = LocalSessionCredentials(
            origin: base.absoluteString,
            account: redeemed.account,
            cookieHeader: "\(redeemed.cookie.name)=\(redeemed.cookie.value)",
            csrf: redeemed.csrf,
            key: redeemed.key,
            epoch: redeemed.epoch,
            databasePath: databasePath,
            passwordSet: redeemed.passwordSet,
            authMethod: effectiveAuth
        )
        credentials.fullSignIn = true
        return credentials
    }

    public static func candidateDatabasePaths() -> [String] {
        var paths: [String] = []
        if let envDb = ProcessInfo.processInfo.environment["TOOLROLL_DB"], !envDb.isEmpty {
            paths.append(envDb)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let xdg = ProcessInfo.processInfo.environment["XDG_CONFIG_HOME"]
        let configRoot = (xdg != nil && !(xdg ?? "").isEmpty) ? xdg! : "\(home)/.config"
        paths.append("\(configRoot)/nightorders/orders.db")
        paths.append("\(configRoot)/toolroll/orders.db")
        paths.append("\(configRoot)/standing-orders/orders.db")
        return paths
    }

    static func readConsoleInstance(databasePath: String) -> InstanceRow? {
        var db: OpaquePointer?
        guard sqlite3_open_v2(databasePath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            if let db { sqlite3_close(db) }
            return nil
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 2_000)

        var stmt: OpaquePointer?
        let sql = "SELECT secret, pid, port, socket FROM console_instance WHERE id = 1"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }

        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        guard let cSecret = sqlite3_column_text(stmt, 0),
              let cSocket = sqlite3_column_text(stmt, 3)
        else { return nil }

        let secret = String(cString: cSecret)
        let pid = Int(sqlite3_column_int64(stmt, 1))
        let port = Int(sqlite3_column_int64(stmt, 2))
        let socket = String(cString: cSocket)
        guard port > 0 && port <= 65535 && !secret.isEmpty && !socket.isEmpty else { return nil }
        return InstanceRow(secret: secret, pid: pid, port: port, socket: socket, databasePath: databasePath)
    }

    static func readPrimaryApproverAccount(databasePath: String) -> String? {
        var db: OpaquePointer?
        guard sqlite3_open_v2(databasePath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            if let db { sqlite3_close(db) }
            return nil
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 2_000)

        var stmt: OpaquePointer?
        let sql = "SELECT name FROM approver WHERE revoked_at IS NULL AND role = 'approver' ORDER BY added_at ASC LIMIT 1"
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }

        guard sqlite3_step(stmt) == SQLITE_ROW, let cName = sqlite3_column_text(stmt, 0) else {
            return nil
        }
        let name = String(cString: cName)
        return name.isEmpty ? nil : name
    }

    private static func verifyConsoleHello(socketPath: String, secret: String, expectedPort: Int) -> Bool {
        withSocket(socketPath: socketPath) { fd in
            verifyHello(fd, secret: secret, expectedPort: expectedPort)
        } ?? false
    }

    static func verifyHello(_ fd: Int32, secret: String, expectedPort: Int, console: LoginConsole? = nil) -> Bool {
        if let console {
            var peer: pid_t = 0
            var size = socklen_t(MemoryLayout.size(ofValue: peer))
            guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &size) == 0,
                  size == MemoryLayout.size(ofValue: peer), peer == console.pid else { return false }
        }
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            return false
        }
        let challenge = bytes.map { String(format: "%02x", $0) }.joined()
        guard writeLine(fd: fd, line: #"{"verb":"hello","challenge":"\#(challenge)"}"#),
              let line = readLine(fd: fd),
              let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let proof = obj["proof"] as? String,
              let proofData = decodeHex(proof),
              let port = obj["port"] as? Int,
              port == expectedPort
        else { return false }

        if let console {
            guard obj["pid"] as? Int == Int(console.pid), obj["build"] as? String == console.build,
                  obj["database"] as? String == console.target.databasePath else { return false }
        }
        let key = SymmetricKey(data: Data(secret.utf8))
        return HMAC<SHA256>.isValidAuthenticationCode(proofData, authenticating: Data("socket:\(challenge)".utf8), using: key)
    }

    static func decodeHex(_ hex: String) -> Data? {
        guard hex.count == 64 else { return nil }
        var out = Data(capacity: 32)
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            guard let byte = UInt8(hex[idx..<next], radix: 16) else { return nil }
            out.append(byte)
            idx = next
        }
        return out
    }

    private static func formEncode(_ pairs: [(String, String)]) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return pairs.map { key, value in
            let k = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
            let v = value.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
            return "\(k)=\(v)"
        }.joined(separator: "&")
    }

    private static func signature(_ text: String, secret: String) -> String {
        let key = SymmetricKey(data: Data(secret.utf8))
        return HMAC<SHA256>.authenticationCode(for: Data(text.utf8), using: key).map { String(format: "%02x", $0) }.joined()
    }

    static func validPermissionAnswer(status: String, phone: Bool, proof: String, pid: pid_t, challenge: String, secret: String) -> Bool {
        signature("permissions-result:\(challenge):\(pid):\(status):\(phone ? 1 : 0)", secret: secret) == proof
    }

    static func servicePermissions(databasePath: String) -> ServicePermissions? {
        guard ToolrollClient.installPath(databasePath) == databasePath,
              let row = readConsoleInstance(databasePath: databasePath),
              row.secret.wholeMatch(of: #/[a-f0-9]{64}/#) != nil,
              let pid = pid_t(exactly: row.pid), pid > 1,
              row.socket.wholeMatch(of: #/[a-f0-9]{16}\.sock/#) != nil else { return nil }
        let directory = URL(fileURLWithPath: databasePath).deletingLastPathComponent()
        let socket = directory.appendingPathComponent(".toolroll-run").appendingPathComponent(row.socket)
        guard socket.resolvingSymlinksInPath() == socket else { return nil }
        return withSocket(socketPath: socket.path) { fd in
            var peer: pid_t = 0
            var size = socklen_t(MemoryLayout.size(ofValue: peer))
            guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &size) == 0, peer == pid else { return nil }
            let challenge = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            let query = signature("permissions:\(challenge)", secret: row.secret)
            let request = #"{"verb":"hello","challenge":"\#(challenge)","permissions":"\#(query)"}"#
            guard writeLine(fd: fd, line: request), let reply = readLine(fd: fd),
                  let result = try? JSONSerialization.jsonObject(with: Data(reply.utf8)) as? [String: Any],
                  let proof = result["proof"] as? String else { return nil }
            let granted: Bool?
            let phoneReached: Bool
            if let status = result["status"] as? String, let phone = result["phone"] as? Bool {
                guard validPermissionAnswer(status: status, phone: phone, proof: proof, pid: pid,
                                            challenge: challenge, secret: row.secret) else { return nil }
                granted = status == "granted" ? true : status == "denied" ? false : nil
                phoneReached = phone
            } else {
                guard proof == signature("socket:\(challenge)", secret: row.secret) else { return nil }
                granted = nil
                phoneReached = false
            }
            let item = DiskAccessProcess.holder(pid: pid, appPID: getpid(), bundle: Bundle.main.bundleURL,
                                               lookup: DiskAccessProcess.running)
            return ServicePermissions(item: item, granted: granted, phoneReached: phoneReached)
        }
    }

    static func withSocket<T>(socketPath: String, body: (Int32) throws -> T?) rethrows -> T? {
        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }

        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        guard pathBytes.count <= maxLen else { return nil }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: UInt8.self, capacity: maxLen + 1) { dst in
                for i in 0..<pathBytes.count { dst[i] = pathBytes[i] }
                dst[pathBytes.count] = 0
            }
        }

        let connectResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                Darwin.connect(fd, sa, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connectResult == 0 else { return nil }
        var noSignal: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
        return try body(fd)
    }

    private static func requestOneTimeLink(socketPath: String, secret: String) -> String? {
        withSocket(socketPath: socketPath) { fd in
            requestOneTimeLink(fd: fd, secret: secret)
        }
    }

    private static func requestOneTimeLink(fd: Int32, secret: String) -> String? {
        guard writeLine(fd: fd, line: #"{"verb":"link"}"#),
              let firstLine = readLine(fd: fd),
              let firstData = firstLine.data(using: .utf8),
              let firstObj = try? JSONSerialization.jsonObject(with: firstData) as? [String: Any],
              let challenge = firstObj["challenge"] as? String
        else { return nil }

        let proofHex = signature("link:\(challenge)", secret: secret)

        guard writeLine(fd: fd, line: #"{"verb":"link-proof","proof":"\#(proofHex)"}"#),
              let secondLine = readLine(fd: fd),
              let secondData = secondLine.data(using: .utf8),
              let secondObj = try? JSONSerialization.jsonObject(with: secondData) as? [String: Any],
              let link = secondObj["link"] as? String
        else { return nil }

        return link
    }

    private static func writeLine(fd: Int32, line: String) -> Bool {
        let bytes = Array((line + "\n").utf8)
        var offset = 0
        while offset < bytes.count {
            let written = bytes.withUnsafeBytes { raw in
                Darwin.write(fd, raw.baseAddress!.advanced(by: offset), bytes.count - offset)
            }
            if written <= 0 { return false }
            offset += written
        }
        return true
    }

    static func readLine(fd: Int32) -> String? {
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        while buffer.count < 4096 {
            let available = Darwin.recv(fd, &chunk, 4096 - buffer.count, MSG_PEEK)
            if available < 0 && errno == EINTR { continue }
            guard available > 0 else { return nil }
            let end = chunk[..<available].firstIndex(of: 0x0A)
            let count = Darwin.recv(fd, &chunk, end.map { $0 + 1 } ?? available, 0)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { return nil }
            if chunk[count - 1] == 0x0A {
                buffer.append(contentsOf: chunk[..<(count - 1)])
                return buffer.isEmpty ? nil : String(data: buffer, encoding: .utf8)
            }
            buffer.append(contentsOf: chunk[..<count])
        }
        return nil
    }

    private static func redeemOneTimeCode(
        origin: String,
        code: String,
        databasePath: String,
        session: URLSession
    ) async throws -> LocalSessionCredentials {
        let base = try validatedLoopbackOrigin(origin)
        var comps = URLComponents(url: base, resolvingAgainstBaseURL: false)
        comps?.path = "/login/once"
        guard let url = comps?.url, matchesOrigin(url, expected: base) else {
            throw ToolrollClientError.invalidOrigin(origin)
        }
        var req = URLRequest(url: url, timeoutInterval: 10)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("terminal", forHTTPHeaderField: "x-toolroll-client")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["code": code])

        let (data, resp) = try await session.data(for: req, delegate: NoRedirectSessionDelegate.shared)
        guard let http = resp as? HTTPURLResponse,
              !(300...399).contains(http.statusCode),
              matchesOrigin(http.url, expected: base),
              http.statusCode == 200
        else {
            throw ToolrollClientError.unauthenticated
        }
        let redeemed = try JSONDecoder().decode(RedeemPayload.self, from: data)
        return LocalSessionCredentials(
            origin: base.absoluteString,
            account: redeemed.account,
            cookieHeader: "\(redeemed.cookie.name)=\(redeemed.cookie.value)",
            csrf: redeemed.csrf,
            key: redeemed.key,
            epoch: redeemed.epoch,
            databasePath: databasePath,
            passwordSet: redeemed.passwordSet,
            authMethod: .localOwnerProver
        )
    }
}
