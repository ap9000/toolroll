import CryptoKit
import Foundation
import SQLite3
import Testing
@testable import ToolrollCore

struct ComputerUseSessionTests {
    @Test("CU26 · Fast user switching revokes every lease and grant on this Mac",
          .disabled("CU-0d needs two graphical login sessions and a signed app on the Mac lane."))
    func switchUsers() {
        Issue.record("Verify the new login inherits no access and switching back cannot resume the old grants.")
    }
}

extension ComputerUseSessionTests {
    @Test func fullLocalSession() async throws {
        let server = StubServer { _, _ in
            .json(200, #"{"version":1,"account":"alice","cookie":{"name":"s","value":"new"},"csrf":"csrf","key":"new","epoch":"e"}"#)
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        #expect(await client.computerUseCredentials()?.fullSignIn == false)
        _ = try await client.signInWithPassword(account: "alice", password: "fixture")
        let request = try #require(server.requests.first)
        #expect(request.path == "/login" && request.header("X-Toolroll-Client") == "terminal")
        #expect(request.header("Origin") == nil && request.header("Cookie") == nil)
        #expect(request.header("x-toolroll-key") == nil && request.header("x-csrf-token") == nil)
        #expect(await client.computerUseCredentials()?.fullSignIn == true)
    }

    @Test func pairingRequiresThisInstallationAndAnExplicitSignIn() throws {
        let key = P256.Signing.PrivateKey()
        let publicKey = key.publicKey.derRepresentation.base64EncodedString()
        let memory = ComputerUseKey(spki: publicKey) { try key.signature(for: $0).derRepresentation }
        let secret = String(repeating: "ab", count: 32)
        let build = String(repeating: "cd", count: 20)
        let console = ComputerUseConsole(database: "/db", path: "/socket", pid: 123, port: 4123,
                                         secret: secret, incarnation: "start", demo: false, epoch: "e1")
        func pair(full: Bool, port: Int = 4123) throws -> Data {
            var credentials = LocalSessionCredentials.stub(port: port, key: secret, csrf: secret,
                cookie: "standing-orders_session=" + secret, databasePath: "/db")
            credentials.fullSignIn = full
            return try ComputerUsePairing(console: console, session: credentials, build: build,
                                          login: "44", key: memory, previous: "").body()
        }
        #expect(throws: BridgeError.self) { try pair(full: false) }
        #expect(throws: BridgeError.self) { try pair(full: true, port: 4124) }
        let data = try pair(full: true)
        var components = URLComponents()
        components.percentEncodedQuery = String(decoding: data, as: UTF8.self)
        let form = Dictionary(uniqueKeysWithValues: components.queryItems!.map { ($0.name, $0.value!) })
        #expect(form["spki"] == publicKey)
        let hex = try #require(form["signature"])
        let signature = try P256.Signing.ECDSASignature(derRepresentation: Data(cuHex: hex, count: hex.count / 2))
        let message = ["cu.v1/pair", "start", secret, "", "44", build, publicKey].joined(separator: "\n")
        let digest = HMAC<SHA256>.authenticationCode(for: Data(message.utf8),
            using: SymmetricKey(data: Data(repeating: 0xab, count: 32)))
        #expect(key.publicKey.isValidSignature(signature, for: Data(digest)))
    }
}

extension ComputerUseSessionTests {
    @MainActor @Test func settingsLifecycle() {
        let session = ComputerUseSession(development: false)
        #expect(session.status == .notSetUp)
        session.receive(.ready("first", true))
        #expect(session.status == .paused)
        session.receive(.connected)
        #expect(session.status == .connected && session.detail == nil)
        session.pause()
        #expect(session.status == .paused)
        session.receive(.connected)
        session.receive(.lost)
        #expect(session.status == .paused && session.detail != nil)
        session.receive(.connected)
        session.resigned()
        #expect(session.status == .revoked && session.inactive)
        session.becameActive()
        session.receive(.ready("first", true))
        #expect(session.status == .revoked)
        session.receive(.ready("second", true))
        #expect(session.status == .paused)
        session.receive(.ready("second", false))
        #expect(session.status == .revoked)
        session.reset()
        #expect(session.status == .notSetUp && session.detail == nil)
    }

    @MainActor @Test func demoIsTerminalAndCannotPair() {
        let session = ComputerUseSession(development: true)
        let client = ToolrollClient(localSession: .stub(port: 1234), session: StubURLProtocol.session())
        session.perform(client) { Issue.record("A development build cannot enroll") }
        #expect(!session.busy && !session.demoAvailable)
        func allowed(_ demo: Bool, _ development: Bool, _ view: String) -> Bool {
            let console = ComputerUseConsole(database: "/db", path: "/socket", pid: 42, port: 1234,
                                              secret: "key", incarnation: "start", demo: demo, epoch: "e1")
            let line = Data(#"{"type":"demo","incarnation":"start","view":"\#(view)"}"#.utf8)
            return ComputerUseConnection.demoFrame(line, console: console, development: development)
        }
        #expect(!allowed(false, true, "toolroll-demo-fixture"))
        #expect(!allowed(true, false, "toolroll-demo-fixture"))
        #expect(!allowed(true, true, "other"))
        #expect(allowed(true, true, "toolroll-demo-fixture"))
        session.receive(.demo)
        #expect(session.demoAvailable && session.status == .notSetUp)
        session.reset()
        #expect(!session.demoAvailable)
    }
}

extension ComputerUseSessionTests {
    @Test func registrationTracksAccountBuildAndLogin() throws {
        let temporary = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
        defer { free(temporary) }
        let directory = URL(fileURLWithPath: String(cString: temporary)).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let path = directory.appendingPathComponent("fixture.db").path
        var db: OpaquePointer?
        try #require(sqlite3_open(path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        #expect(ComputerUseConsole.owned(path, S_IFREG, 0o022))
        let alias = directory.appendingPathComponent("alias")
        try FileManager.default.createSymbolicLink(atPath: alias.path, withDestinationPath: directory.path)
        #expect(!ComputerUseConsole.owned(alias.appendingPathComponent("fixture.db").path, S_IFREG, 0o022))
        let id = UUID().uuidString
        let setup = """
            CREATE TABLE computer_use_peer(id,uid,session_id,team_id,bundle_id,code_directory_hash,registered_by,public_key);
            CREATE TABLE approver(name,role,revoked_at);
            INSERT INTO approver VALUES ('alex','approver',NULL);
            INSERT INTO computer_use_peer VALUES ('\(id)',\(geteuid()),'44','R2LSGQ532L','com.toolroll.mac','build','alex','test');
            """
        try #require(sqlite3_exec(db, setup, nil, nil, nil) == SQLITE_OK)
        let console = ComputerUseConsole(database: path, path: "/socket", pid: 42, port: 1234, secret: "key",
                                         incarnation: "start", demo: false, epoch: "new")
        let stale = LocalSessionCredentials.stub(port: 1234, databasePath: path)
        #expect(throws: BridgeError.self) { try console.verify(stale) }
        let key = ComputerUseKey(spki: "test") { _ in throw BridgeError.refused }
        func valid(_ login: String = "44", _ build: String = "build", _ account: String = "alex") throws -> Bool {
            let record = try ComputerUseRegistration.read(console, key: key, login: login, build: build, account: account)
            return record?.id == id && record?.valid == true
        }
        #expect(try valid())
        #expect(try !valid("45"))
        #expect(try !valid("44", "changed"))
        #expect(try !valid("44", "build", "someone"))
        try #require(sqlite3_exec(db, "UPDATE approver SET revoked_at='now'", nil, nil, nil) == SQLITE_OK)
        #expect(try !valid())
    }
}
