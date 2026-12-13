import CryptoKit
import Darwin
import Foundation

extension ToolrollClient {
    func computerUseCredentials() -> LocalSessionCredentials? {
        guard case .localSession(let credentials) = transport, permissionDatabase == credentials.databasePath
        else { return nil }
        return credentials
    }
}

struct ComputerUsePairing {
    let console: ComputerUseConsole
    let session: LocalSessionCredentials
    let build: String
    let login: String
    let key: ComputerUseKey
    let previous: String

    func body() throws -> Data {
        guard session.fullSignIn, !console.demo, session.databasePath == console.database,
              session.origin == "http://127.0.0.1:\(console.port)",
              session.cookieHeader.wholeMatch(of: /standing-orders_session=[0-9a-f]{64}/) != nil,
              session.key.wholeMatch(of: /[0-9a-f]{64}/) != nil,
              session.csrf.wholeMatch(of: /[0-9a-f]{64}/) != nil else { throw BridgeError.signIn }
        let transcript = ["cu.v1/pair", console.incarnation, session.csrf, previous, login, build, key.spki].joined(separator: "\n")
        let secret = SymmetricKey(data: try Data(cuHex: console.secret, count: 32))
        let digest = HMAC<SHA256>.authenticationCode(for: Data(transcript.utf8), using: secret)
        let signature = try key.sign(Data(digest))
        return Data(ToolrollClient.formEncoded([
            ("csrf", session.csrf), ("previous", previous), ("sessionId", login),
            ("build", build), ("spki", key.spki), ("signature", signature.cuHex)
        ]).utf8)
    }

    func submit() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw BridgeError.unavailable }
        defer { close(fd) }
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = UInt16(console.port).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let result = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard result == 0 else { throw BridgeError.unavailable }
        var stream = try ComputerUseStream(fd)
        let host = "127.0.0.1:\(console.port)"
        let challenge = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
        let query = "GET /__instance?c=\(challenge) HTTP/1.1\r\nHost: \(host)\r\n\r\n"
        try stream.write(Data(query.utf8))
        let headers = try stream.headers()
        let proof = Data(HMAC<SHA256>.authenticationCode(
            for: Data("http:\(challenge) 127.0.0.1 \(console.port)".utf8),
            using: SymmetricKey(data: Data(console.secret.utf8)))).cuHex
        let expected = Data(#"{"proof":"\#(proof)"}"#.utf8)
        guard headers.first == "HTTP/1.1 200 OK",
              headers.contains(where: { $0.lowercased() == "content-length: \(expected.count)" }),
              try Data((0..<expected.count).map { _ in try stream.byte() }) == expected,
              try ComputerUseConsole.read(console.database) == console,
              try ComputerUseCode.login() == login, ComputerUseCode.build() == build
        else { throw BridgeError.changed }
        let form = try body()
        let post = [
            "POST /settings/computer-use/pair HTTP/1.1", "Host: \(host)", "Origin: \(session.origin)",
            "Cookie: \(session.cookieHeader)", "X-Toolroll-Key: \(session.key)", "X-Toolroll-Client: terminal",
            "Content-Type: application/x-www-form-urlencoded", "Content-Length: \(form.count)", "Connection: close", "", ""
        ].joined(separator: "\r\n")
        try stream.write(Data(post.utf8) + form)
        guard try stream.headers().first == "HTTP/1.1 204 No Content" else { throw BridgeError.signIn }
    }
}
