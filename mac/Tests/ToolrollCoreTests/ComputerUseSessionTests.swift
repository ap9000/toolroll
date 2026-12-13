import Testing

struct ComputerUseSessionTests {
    @Test("CU26 · Fast user switching revokes every lease and grant on this Mac",
          .disabled("CU-0d needs two graphical login sessions and a signed app on the Mac lane."))
    func switchUsers() {
        Issue.record("Verify the new login inherits no access and switching back cannot resume the old grants.")
    }
}

import CryptoKit
import Foundation
@testable import ToolrollCore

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
                                         secret: secret, incarnation: "start", demo: false)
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
