import CryptoKit
import Darwin
import Foundation
import Testing
@testable import ToolrollCore

@MainActor
struct SavedLoginTests {
    let root = URL(fileURLWithPath: "/private/tmp/tr-\(UUID().uuidString)")
    var folder: URL { root.appendingPathComponent(".toolroll-secrets") }
    var file: URL { folder.appendingPathComponent("up-login.txt") }
    var local: LocalConsoleDescriptor {
        .init(origin: "http://127.0.0.1:47088", databasePath: root.appendingPathComponent("orders.db").path, account: "alice")
    }

    func setup() throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try #require(chmod(root.path, 0o700) == 0)
        try "alice test pass\n".write(to: file, atomically: true, encoding: .utf8)
        try #require(chmod(file.path, 0o600) == 0)
    }

    @Test(arguments: ["symlink", "hardlink", "directory", "fifo", "group", "other", "large", "folderLink", "publicFolder"])
    func unsafe(_ shape: String) throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let other = root.appendingPathComponent("other")
        #expect(LoginFile.inspect(local) != nil)
        switch shape {
        case "symlink", "folderLink":
            let item = shape == "symlink" ? file : folder
            try FileManager.default.moveItem(at: item, to: other)
            try FileManager.default.createSymbolicLink(at: item, withDestinationURL: other)
        case "hardlink": try FileManager.default.linkItem(at: file, to: other)
        case "group": chmod(file.path, 0o640)
        case "other": chmod(file.path, 0o604)
        case "publicFolder": chmod(folder.path, 0o755)
        case "large": try Data(count: 8192).write(to: file)
        default:
            try FileManager.default.removeItem(at: file)
            if shape == "fifo" { mkfifo(file.path, 0o600) } else { mkdir(file.path, 0o700) }
        }
        #expect(LoginFile.inspect(local) == nil)
        #expect(LoginFile.inspect(local, read: true) == nil)
    }

    @Test func ownership() throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        var info = stat()
        try #require(lstat(file.path, &info) == 0)
        info.st_uid ^= 1
        #expect(LoginFile.identity(info) == nil)
        try #require(lstat(folder.path, &info) == 0)
        info.st_uid ^= 1
        #expect(!LoginFile.privateFolder(info))
    }

    @MainActor final class Fixture {
        var duringAuthentication: (() throws -> Void)?
        var prompts = 0, reads = 0, posts = 0, start = 1, status = 200
        var cancelled = false, error: String?
        var now = Date()
        func login(_ local: LocalConsoleDescriptor) -> SavedLogin {
            SavedLogin(authenticate: { _ in
                self.prompts += 1
                try self.duringAuthentication?()
                if self.cancelled { throw TouchIDVaultError.cancelled }
            }, read: { target in
                self.reads += 1
                return LoginFile.inspect(target, read: true)
            }, now: { self.now }, record: { target in
                guard target == local else { return nil }
                return LoginConsole(target: target, secret: String(self.start), pid: 42, port: 47088,
                                    socket: "fixture", build: "test", epoch: "e\(self.start)")
            }, post: { record, request in
                self.posts += 1
                let path = request.url!.path
                let body = String(decoding: request.httpBody!, as: UTF8.self)
                #expect(body.contains("test%20pass"))
                if path != "/login" { #expect(body.contains("revision=9") && body.contains("level=control")) }
                let json = self.error.map { #"{"error":"\#($0)"}"# } ?? (path == "/login" ?
                    #"{"version":1,"account":"alice","cookie":{"name":"s","value":"1"},"key":"k","csrf":"c","epoch":"\#(record.epoch)"}"# :
                    #"{"saved":true}"#)
                return (Data(json.utf8), HTTPURLResponse(url: request.url!, statusCode: self.status, httpVersion: nil, headerFields: nil)!)
            })
        }
    }

    @Test func cancellationAndMismatch() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        f.cancelled = true
        _ = try? await login.authorize(local, reason: "test")
        #expect(f.prompts == 1 && f.reads == 0 && f.posts == 0)
        f.cancelled = false
        for other in [LocalConsoleDescriptor(origin: "https://example.org", databasePath: local.databasePath, account: "alice"),
                      .init(origin: local.origin, databasePath: "/invalid/orders.db", account: "alice"),
                      .init(origin: local.origin, databasePath: local.databasePath, account: "bob")] {
            #expect(!login.available(other))
        }
        try "bob test pass".write(to: file, atomically: false, encoding: .utf8)
        _ = try? await login.signIn(local)
        #expect(f.posts == 0)
    }

    @Test func changedWhileConfirming() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        f.duringAuthentication = { try setup() }
        _ = try? await login.signIn(local)
        f.duringAuthentication = { [weak login] in login?.clear() }
        _ = try? await login.signIn(local)
        #expect(f.prompts == 2 && f.reads == 0 && f.posts == 0)
    }

    @Test func refusalUntilReplacement() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        f.status = 403
        f.error = "wrong username or password"
        _ = try? await login.signIn(local)
        login.clear()
        _ = try? await login.signIn(local)
        #expect(!login.available(local))
        #expect(f.posts == 1 && f.prompts == 1)
        try setup()
        #expect(login.available(local))
    }

    @Test(arguments: ["Too many wrong passwords. Try again in 15 minutes.", "Too many sign-in attempts. Try again in 1 minute.",
                      "Enter your password to approve.", "Set a Toolroll password first."])
    func otherRefusalsDoNotBlameTheSavedLogin(_ words: String) async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        f.status = 429
        f.error = words
        await #expect { try await login.signIn(local) } throws: { $0.localizedDescription == words }
        #expect(f.posts == 1 && login.available(local))
    }

    @Test func wrongPasswordWords() {
        for words in ["That password didn't match. Nothing changed.", "That password isn&#39;t right. Nothing was signed.",
                      "Check your Toolroll password and try again.", "wrong username or password"] {
            #expect(SavedLogin.saysWrongPassword(words))
        }
    }

    /// Terminal starts sign in with the typed password. A confirmation reference sent there would count as a wrong one.
    @Test func referenceIsNeverSentAsAPassword() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        let client = ToolrollClient(localSession: try await login.signIn(local), session: StubURLProtocol.session(), savedLogin: login)
        let proof = try await login.authorize(local, reason: "test")
        await #expect { try await client.signInWithPassword(account: "alice", password: proof) } throws: {
            $0.localizedDescription == LoginConsole.failed.localizedDescription
        }
        #expect(f.posts == 1)
    }

    @Test func restartAndClear() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        let first = try await login.signIn(local)
        #expect(await login.renew(first) == nil)
        f.start += 1
        async let a = login.renew(first)
        async let b = login.renew(first)
        let both = await [a, b]
        let renewed = try #require(both.compactMap { $0 }.first)
        #expect(renewed.epoch == "e2" && !renewed.fullSignIn)
        #expect(f.posts == 2 && f.reads == 1 && f.prompts == 1)
        login.clear()
        f.start += 1
        #expect(await login.renew(renewed) == nil)
        #expect(f.posts == 2)
    }

    @Test func clientRenewsTogetherAndStopsOnRefusal() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        let first = try await login.signIn(local)
        let client = ToolrollClient(localSession: first, session: StubURLProtocol.session(), savedLogin: login)
        f.start += 1
        async let a: Void = client.renewAfterRestart()
        async let b: Void = client.renewAfterRestart()
        _ = await (a, b)
        guard case .localSession(let fresh) = await client.transport else { Issue.record("lost local session"); return }
        #expect(fresh.epoch == "e2" && f.posts == 2 && f.prompts == 1)
        f.start += 1
        f.status = 403
        f.error = "wrong username or password"
        await client.renewAfterRestart()
        f.start += 1
        await client.renewAfterRestart()
        #expect(!login.hasSession && f.posts == 3 && !login.available(local))
    }

    @Test func freshPhoneConfirmation() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        let creds = try await login.signIn(local)
        let client = ToolrollClient(localSession: creds, savedLogin: login)
        let row = PhoneTerminalAccess.Row(account: "alice", device: "d", deviceName: "phone", name: "all",
            project: "all projects", principal: "p", revision: 9, before: .off, inherited: false,
            connection: "local", previousRelay: nil, approvedRelay: nil)
        let proof = try await login.authorize(local, reason: "phone")
        try await client.changePhoneTerminalAccess(row, level: .control, relay: false, exceptions: [:], password: proof)
        try? await client.changePhoneTerminalAccess(row, level: .control, relay: false, exceptions: [:], password: proof)
        #expect(f.posts == 2 && f.reads == 2 && f.prompts == 2)
        let expired = try await login.authorize(local, reason: "phone")
        f.now.addTimeInterval(300)
        try? await client.changePhoneTerminalAccess(row, level: .control, relay: false, exceptions: [:], password: expired)
        #expect(f.posts == 2)
    }
}


extension SavedLoginTests {
    @Test(arguments: ["valid", "replacement", "relay", "redirect", "changed"])
    func sameConnection(_ scenario: String) async throws {
        var pair = [Int32](repeating: -1, count: 2)
        try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &pair) == 0)
        let fd = pair[0], peer = pair[1]
        defer { close(fd) }
        var timeout = timeval(tv_sec: 3, tv_usec: 0)
        for socket in pair {
            try #require(setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0)
        }
        let console = LoginConsole(target: local, secret: "test", pid: getpid(), port: 47088,
                                   socket: "test", build: "test", epoch: "test")
        let server = Task.detached { () -> Bool in
            defer { close(peer) }
            func receive() -> String {
                var bytes = [UInt8](), byte: UInt8 = 0
                while bytes.count < 4096 && read(peer, &byte, 1) == 1 {
                    bytes.append(byte)
                    if bytes.suffix(4) == [13, 10, 13, 10] { break }
                }
                return String(decoding: bytes, as: UTF8.self)
            }
            func respond(_ status: Int, _ body: String) {
                let response = "HTTP/1.1 \(status) Response\r\nContent-Length: \(body.utf8.count)\r\n\r\n" + body
                _ = response.utf8CString.withUnsafeBytes { write(peer, $0.baseAddress, $0.count - 1) }
            }
            let probe = receive()
            guard probe.hasPrefix("GET /__instance?c="), !probe.contains("token=") else { return false }
            let c = probe.dropFirst("GET /__instance?c=".count).prefix(32)
            let key = SymmetricKey(data: Data((scenario == "replacement" ? "other" : "test").utf8))
            let address = scenario == "relay" ? "::1" : "127.0.0.1"
            let proof = HMAC<SHA256>.authenticationCode(for: Data("http:\(c) \(address) 47088".utf8), using: key)
                .map { String(format: "%02x", $0) }.joined()
            respond(scenario == "redirect" ? 307 : 200, #"{"proof":"\#(proof)"}"#)
            guard receive().hasPrefix("POST /login ") else { return false }
            var body = [UInt8](repeating: 0, count: 10)
            let count = read(peer, &body, body.count)
            respond(200, "{}")
            return count == 10 && String(decoding: body, as: UTF8.self) == "token=test"
        }
        var request = URLRequest(url: URL(string: local.origin + "/login")!)
        request.httpMethod = "POST"
        request.httpBody = Data("token=test".utf8)
        let result = try? await console.verifiedPost(fd, request) { scenario != "changed" }
        shutdown(fd, SHUT_WR)
        #expect((result != nil) == (scenario == "valid"))
        #expect(await server.value == (scenario == "valid"))
    }

    @Test func signedOutAndSwitched() async throws {
        try setup()
        defer { try? FileManager.default.removeItem(at: root) }
        let f = Fixture(), login = f.login(local)
        let creds = try await login.signIn(local)
        let proof = try await login.authorize(local, reason: "confirm")
        let other = ToolrollClient(profile: ConnectionProfile(name: "paired", origin: local.origin, account: local.account, token: "bearer"), session: StubURLProtocol.session())
        _ = try? await other.approveTask(taskId: "task", digest: "d", nonce: "n", password: proof)
        #expect(f.posts == 1)
        login.signedOut(creds)
        #expect(!login.hasSession)
        f.start += 1
        #expect(await login.renew(creds) == nil)
        let second = try await login.signIn(local)
        login.clear()
        f.start += 1
        #expect(await login.renew(second) == nil)
        #expect(f.posts == 2)
    }
}
