import CFNetwork
import CryptoKit
import Darwin
import Foundation

struct LoginConsole: Equatable, Sendable {
    let target: LocalConsoleDescriptor
    let secret: String
    let pid: pid_t
    let port: Int
    let socket, build, epoch: String

    static func read(_ target: LocalConsoleDescriptor) -> Self? {
        guard !target.account.isEmpty,
              let console = local(database: target.databasePath, home: FileManager.default.homeDirectoryForCurrentUser.path),
              console.target == target else { return nil }
        return console
    }

    static func verifiedForRefresh(database: String, home: String) -> Self? {
        guard let console = local(database: database, home: home),
              LocalConsoleConnector.withSocket(socketPath: console.socket, body: {
                  LocalConsoleConnector.verifyHello($0, secret: console.secret, expectedPort: console.port, console: console)
              }) == true, local(database: database, home: home) == console else { return nil }
        return console
    }

    private static func local(database db: String, home: String) -> Self? {
        guard ["toolroll", "standing-orders", "nightorders"].contains(where: { db == "\(home)/.config/\($0)/orders.db" }) else { return nil }
        let dir = (db as NSString).deletingLastPathComponent
        let run = dir + "/.toolroll-run"
        var info = stat()
        guard ComputerUseConsole.owned(dir, S_IFDIR, 0o022), ComputerUseConsole.owned(db, S_IFREG, 0o022),
              ComputerUseConsole.owned(run, S_IFDIR, 0o077), lstat(run + "/.git", &info) != 0, errno == ENOENT,
              let row = try? ComputerUseConsole.query(db, """
                SELECT secret,pid,port,socket,build,key_epoch,coalesce(cu_socket,''),
                  coalesce((SELECT name FROM approver WHERE revoked_at IS NULL AND role='approver' ORDER BY added_at LIMIT 1),'')
                FROM console_instance WHERE id=1 AND NOT EXISTS(SELECT 1 FROM installation_fact WHERE key='demo')
                """), row.count == 8,
              row[0].wholeMatch(of: /[0-9a-f]{64}/) != nil, let pid = pid_t(row[1]), pid > 1,
              let port = Int(row[2]), (1...65535).contains(port),
              row[3].wholeMatch(of: /[0-9a-f]{16}\.sock/) != nil, row[6] != row[3],
              row[6].isEmpty || row[6].wholeMatch(of: /[0-9a-f]{16}\.sock/) != nil,
              !row[4].isEmpty,
              row[5].wholeMatch(of: /[0-9a-f]{32}/) != nil else { return nil }
        let path = run + "/" + row[3]
        guard path.utf8.count <= 103, ComputerUseConsole.owned(path, S_IFSOCK, 0) else { return nil }
        let target = LocalConsoleDescriptor(origin: "http://127.0.0.1:\(port)", databasePath: db, account: row[7])
        return Self(target: target, secret: row[0], pid: pid, port: port, socket: path, build: row[4], epoch: row[5])
    }

    static let failed = ToolrollClientError.refused("Couldn’t verify Toolroll on this Mac. Enter your Toolroll password.")

    func post(_ request: URLRequest, valid: @MainActor @Sendable () -> Bool) async throws -> (Data, HTTPURLResponse) {
        guard LocalConsoleConnector.withSocket(socketPath: socket, body: {
                  LocalConsoleConnector.verifyHello($0, secret: secret, expectedPort: port, console: self)
              }) == true else { throw Self.failed }
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Self.failed }
        defer { close(fd) }
        var timeout = timeval(tv_sec: 5, tv_usec: 0), noSignal: Int32 = 1
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(port).bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        guard setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, 4) == 0,
              setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0,
              withUnsafePointer(to: &addr, { ptr in
                  ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                      Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                  }
              }) == 0 else { throw Self.failed }
        return try await verifiedPost(fd, request) {
            valid() && Self.read(target) == self
        }
    }

    func verifiedPost(_ fd: Int32, _ request: URLRequest,
                      valid: @MainActor @Sendable () -> Bool) async throws -> (Data, HTTPURLResponse) {
        guard let url = request.url, url.absoluteString == target.origin + url.path(percentEncoded: true),
              request.httpMethod == "POST", let body = request.httpBody else { throw Self.failed }
        let host = "Host: 127.0.0.1:\(port)\r\n"
        let challenge = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        let probe = "GET /__instance?c=\(challenge) HTTP/1.1\r\n" + host + "\r\n"
        let (data, answer) = try Self.exchange(fd, url, Data(probe.utf8), probe: true)
        guard answer.statusCode == 200, let proof = try? JSONDecoder().decode([String:String].self, from: data)["proof"],
              let bytes = LocalConsoleConnector.decodeHex(proof),
              HMAC<SHA256>.isValidAuthenticationCode(bytes, authenticating: Data("http:\(challenge) 127.0.0.1 \(port)".utf8),
                                                     using: SymmetricKey(data: Data(secret.utf8))) else { throw Self.failed }
        var headers = "POST \(url.path(percentEncoded: true)) HTTP/1.0\r\n" + host
        for (key, value) in request.allHTTPHeaderFields ?? [:] {
            guard !value.contains("\r"), !value.contains("\n") else { throw Self.failed }
            headers += "\(key): \(value)\r\n"
        }
        headers += "Connection: close\r\nContent-Length: \(body.count)\r\n\r\n"
        guard await valid(), !Task.isCancelled else { throw Self.failed }
        var wait = timeval(tv_sec: Int(max(5, min(request.timeoutInterval, 120))), tv_usec: 0)
        guard setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size)) == 0 else { throw Self.failed }
        do { return try Self.exchange(fd, url, Data(headers.utf8) + body, probe: false) }
        catch { throw ToolrollClientError.unreachable("Toolroll didn’t answer. Check whether this went through before you try again.") }
    }

    private static func exchange(_ fd: Int32, _ url: URL, _ request: Data, probe: Bool) throws -> (Data, HTTPURLResponse) {
        try request.withUnsafeBytes { buffer in
            var offset = 0
            while offset < buffer.count {
                let n = write(fd, buffer.baseAddress!.advanced(by: offset), buffer.count - offset)
                guard n > 0 else { throw failed }
                offset += n
            }
        }
        let message = CFHTTPMessageCreateEmpty(nil, false).takeRetainedValue()
        var buffer = [UInt8](repeating: 0, count: 8192)
        var total = 0
        while total < (probe ? 32768 : 4_194_304) {
            let n = Darwin.read(fd, &buffer, buffer.count)
            guard n >= 0, n == 0 || CFHTTPMessageAppendBytes(message, buffer, n) else { throw failed }
            total += n
            guard CFHTTPMessageIsHeaderComplete(message) else {
                if n == 0 { throw failed }
                continue
            }
            let fields = CFHTTPMessageCopyAllHeaderFields(message)?.takeRetainedValue() as? [String:String]
            guard let response = HTTPURLResponse(url: url, statusCode: CFHTTPMessageGetResponseStatusCode(message),
                    httpVersion: nil, headerFields: fields), response.value(forHTTPHeaderField: "Transfer-Encoding") == nil else { throw failed }
            let data = (CFHTTPMessageCopyBody(message)?.takeRetainedValue() as Data?) ?? Data()
            if let length = response.value(forHTTPHeaderField: "Content-Length").flatMap(Int.init) {
                if data.count == length { return (data, response) }
            } else if !probe && n == 0 { return (data, response) }
            if n == 0 { throw failed }
        }
        throw failed
    }
}
