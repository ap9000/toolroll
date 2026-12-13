import Darwin
import Foundation
import SQLite3

struct ComputerUseConsole: Equatable, Sendable {
    let database: String
    let path: String
    let pid: pid_t
    let port: Int
    let secret: String
    let incarnation: String
    let demo: Bool
    let epoch: String

    static func query(_ database: String, _ sql: String, _ parameter: String? = nil) throws -> [String] {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        guard sqlite3_open_v2(database, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK
        else { throw BridgeError.unavailable }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw BridgeError.unavailable }
        defer { sqlite3_finalize(statement) }
        if let parameter {
            guard sqlite3_bind_text(statement, 1, parameter, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK
            else { throw BridgeError.unavailable }
        }
        let step = sqlite3_step(statement)
        if step == SQLITE_DONE { return [] }
        guard step == SQLITE_ROW else { throw BridgeError.unavailable }
        return try (0..<sqlite3_column_count(statement)).map { i in
            guard let value = sqlite3_column_text(statement, i),
                  let string = String(validatingCString: UnsafeRawPointer(value).assumingMemoryBound(to: CChar.self)),
                  string.utf8.count == sqlite3_column_bytes(statement, i) else { throw BridgeError.refused }
            return string
        }
    }

    static func owned(_ path: String, _ type: mode_t, _ mask: mode_t) -> Bool {
        guard let canonical = realpath(path, nil) else { return false }
        defer { free(canonical) }
        var info = stat()
        return String(cString: canonical).utf8.elementsEqual(path.utf8) && lstat(path, &info) == 0 &&
            info.st_uid == geteuid() && info.st_mode & S_IFMT == type && info.st_mode & mask == 0
    }

    static func read(_ database: String) throws -> Self {
        let directory = URL(fileURLWithPath: database).deletingLastPathComponent()
        let run = directory.appendingPathComponent(".toolroll-run")
        guard owned(database, S_IFREG, 0o022), owned(directory.path, S_IFDIR, 0o022),
              owned(run.path, S_IFDIR, 0o077) else { throw BridgeError.refused }
        let row = try query(database, """
            SELECT secret,pid,port,socket,cu_socket,started_at,EXISTS(SELECT 1 FROM installation_fact WHERE key='demo'),key_epoch
            FROM console_instance WHERE id=1
            """)
        guard row.count == 8, row[7].wholeMatch(of: /[0-9a-f]{32}/) != nil,
              row[0].wholeMatch(of: /[0-9a-f]{64}/) != nil,
              let pid = pid_t(row[1]), pid > 1, let port = Int(row[2]), (1...65535).contains(port),
              row[3] != row[4], row[3].wholeMatch(of: /[0-9a-f]{16}\.sock/) != nil,
              row[4].wholeMatch(of: /[0-9a-f]{16}\.sock/) != nil,
              row[5].wholeMatch(of: /[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z/) != nil
        else { throw BridgeError.unavailable }
        let path = run.appendingPathComponent(row[4]).path
        guard path.utf8.count <= 103, owned(path, S_IFSOCK, 0) else { throw BridgeError.refused }
        return Self(database: database, path: path, pid: pid, port: port, secret: row[0],
                    incarnation: row[5], demo: row[6] == "1", epoch: row[7])
    }

    func verify(_ session: LocalSessionCredentials) throws {
        guard session.databasePath == database, session.epoch == epoch,
              session.origin == "http://127.0.0.1:\(port)" else { throw BridgeError.changed }
    }

    func verify(peer: pid_t, current: Self) throws {
        guard peer == pid, self == current else { throw BridgeError.changed }
    }

    func verify(_ fd: Int32) throws {
        var peer: pid_t = 0
        var size = socklen_t(MemoryLayout.size(ofValue: peer))
        guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer, &size) == 0,
              size == MemoryLayout.size(ofValue: peer) else { throw BridgeError.refused }
        try verify(peer: peer, current: Self.read(database))
    }
}
