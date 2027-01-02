import Darwin
import Foundation
import SQLite3

enum BundledDaemonAction: Equatable {
    case connect, wait, checkIdle, restart
}

extension LocalDaemonBootstrapper {
    static func bundledAction(
        running: String, bundled: String, managed: Bool, draining: Bool, active: Int?
    ) -> BundledDaemonAction {
        if draining { return .wait }
        guard running.wholeMatch(of: /[0-9]+\.[0-9]+\.[0-9]+/) != nil,
              bundled.wholeMatch(of: /[0-9]+\.[0-9]+\.[0-9]+/) != nil,
              shouldRefreshBundledDaemon(runningVersion: running, bundledVersion: bundled,
                                         activeWorkCount: active ?? 0, isManagedBundledService: managed)
        else { return .connect }
        return active == nil ? .checkIdle : .restart
    }

    public static func refreshPending(database: String) async -> Bool {
        await BundledDaemonRefresh.shared.deferred == database
    }

    public static func retryBundledRefresh(database: String) async -> Bool {
        let refresh = BundledDaemonRefresh.shared
        guard await refresh.deferred == database, await prepareLocalConnection() else { return false }
        return await refresh.restarted == database
    }

    public static func prepareLocalConnection() async -> Bool {
        guard hasBundledDaemon(), let version = bundledDaemonVersion(), let root = Bundle.main.resourceURL else { return true }
        return await BundledDaemonRefresh.shared.prepare(version: version, node: root.appendingPathComponent("daemon/node"))
    }
}

actor BundledDaemonRefresh {
    static let shared = BundledDaemonRefresh(home: FileManager.default.homeDirectoryForCurrentUser.path,
                                             databases: LocalConsoleConnector.candidateDatabasePaths(),
                                             loginItemPID: launchdPID)
    private let home: String
    private let databases: [String]
    private let loginItemPID: @Sendable () -> pid_t?

    init(home: String, databases: [String], loginItemPID: @escaping @Sendable () -> pid_t?) {
        self.home = home
        self.databases = databases
        self.loginItemPID = loginItemPID
    }

    private(set) var deferred: String?
    private(set) var restarted: String?
    private var inFlight: Task<Bool, Never>?
    private var pending: (pid: pid_t, background: Bool, database: String)?

    func prepare(version: String, node: URL) async -> Bool {
        if let inFlight { return await inFlight.value }
        let task = Task { await reconcile(version: version, node: node) }
        inFlight = task
        let ready = await task.value
        inFlight = nil
        return ready
    }

    private func discover() -> LoginConsole? {
        for database in databases {
            if let console = LoginConsole.verifiedForRefresh(database: database, home: home) { return console }
        }
        return nil
    }

    private func reconcile(version: String, node: URL) async -> Bool {
        if pending == nil {
            deferred = nil
            restarted = nil
            guard let verified = discover() else { return true }
            let target = verified.target
            let pid = verified.pid
            guard let console = DiskAccessProcess.running(pid),
                  let controller = DiskAccessProcess.running(console.parent) else { return true }
            let state = lifecycle(target.databasePath, pid: pid)
            let bundled = console.executable.path == node.path && controller.executable.path == node.path
            let background = controller.parent == 1 && loginItemPID() == controller.pid
            let orphan = bundled && controller.parent == 1 && !background
            let managed = bundled && (controller.parent == getpid() || background)
            switch LocalDaemonBootstrapper.bundledAction(
                running: verified.build, bundled: version, managed: managed && state == "started",
                draining: state == "draining" || orphan, active: nil
            ) {
            case .connect: return true
            case .wait: break
            case .checkIdle, .restart:
                let stopped = LocalDaemonBootstrapper.withIdleDaemon(verified, bundled: version, managed: managed) {
                    guard DiskAccessProcess.running(pid)?.parent == controller.pid,
                          let current = DiskAccessProcess.running(controller.pid),
                          current.parent == controller.parent, current.executable == controller.executable else { return false }
                    return kill(current.pid, SIGTERM) == 0
                }
                if !stopped && lifecycle(target.databasePath, pid: pid) != "draining" {
                    deferred = target.databasePath
                    return true
                }
            }
            pending = (controller.pid, background, target.databasePath)
        }
        guard let pending else { return true }
        let deadline = ContinuousClock.now + .seconds(60)
        while ContinuousClock.now < deadline {
            if kill(pending.pid, 0) != 0 && errno == ESRCH {
                if !pending.background || replacementRunning(pending.database, node: node) {
                    restarted = pending.database
                    self.pending = nil
                    return true
                }
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return false }
        }
        return false
    }

    private func replacementRunning(_ database: String, node: URL) -> Bool {
        guard let console = LoginConsole.verifiedForRefresh(database: database, home: home),
              let process = DiskAccessProcess.running(console.pid), process.executable.path == node.path,
              let controller = DiskAccessProcess.running(process.parent), controller.executable.path == node.path,
              controller.parent == 1, lifecycle(database, pid: console.pid) == "started" else { return false }
        return loginItemPID() == controller.pid
    }

    private func lifecycle(_ database: String, pid: pid_t) -> String? {
        try? ComputerUseConsole.query(database, """
            SELECT state FROM service_lifecycle WHERE component LIKE 'console:%' AND pid=?
            ORDER BY beat_at DESC LIMIT 1
            """, String(pid)).first
    }

    private static func launchdPID() -> pid_t? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = ["print", "gui/\(getuid())/com.toolroll.up"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
            let text = line.trimmingCharacters(in: .whitespaces)
            if text.hasPrefix("pid = ") { return pid_t(text.dropFirst(6)) }
        }
        return nil
    }
}

extension LocalDaemonBootstrapper {
    static func withIdleDaemon(_ console: LoginConsole, bundled: String, managed: Bool, stop: () -> Bool) -> Bool {
        let path = console.target.databasePath
        var handles = [OpaquePointer]()
        defer {
            for handle in handles.reversed() {
                sqlite3_exec(handle, "ROLLBACK", nil, nil, nil)
                sqlite3_close(handle)
            }
        }
        func lock(_ file: String) -> OpaquePointer? {
            var db: OpaquePointer?
            guard ComputerUseConsole.owned(file, S_IFREG, 0o022),
                  sqlite3_open_v2(file, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW, nil) == SQLITE_OK,
                  let db, sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK
            else { sqlite3_close(db); return nil }
            handles.append(db)
            return db
        }
        func empty(_ db: OpaquePointer, _ sql: String) -> Bool {
            var stmt: OpaquePointer?
            defer { sqlite3_finalize(stmt) }
            return sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK && sqlite3_step(stmt) == SQLITE_DONE
        }
        guard let db = lock(path) else { return false }
        let catalogs = [
            (".coding.sqlite", """
                SELECT 1 FROM coding_session WHERE json_extract(document,'$.status') IN
                    ('starting','working','needs-input','stopping','uncertain') OR json_extract(document,'$.turnId') IS NOT NULL
                UNION ALL SELECT 1 FROM coding_submission WHERE status IN ('preparing','pending','uncertain')
                """),
            (".terminals.sqlite", "SELECT 1 FROM live_terminal WHERE console_pid=\(console.pid)")
        ]
        for (suffix, query) in catalogs {
            var info = stat()
            if lstat(path + suffix, &info) != 0 {
                guard errno == ENOENT else { return false }
                continue
            }
            guard let catalog = lock(path + suffix), empty(catalog, query) else { return false }
        }
        guard console.epoch.wholeMatch(of: /[0-9a-f]{32}/) != nil,
              empty(db, """
                SELECT 1 WHERE NOT EXISTS (
                    SELECT 1 FROM console_instance c JOIN service_lifecycle l ON l.pid=c.pid
                    WHERE c.id=1 AND c.pid=\(console.pid) AND c.key_epoch='\(console.epoch)'
                      AND l.component LIKE 'console:%' AND l.state='started'
                ) OR NOT EXISTS (SELECT 1 FROM builder_service WHERE id=1 AND desired='running')
                OR EXISTS (SELECT 1 FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_desktop_update_*')
                OR EXISTS (SELECT 1 FROM service_lifecycle WHERE state='draining' AND julianday(drain_until)>julianday('now'))
                """) else { return false }
        let idle = empty(db, """
            SELECT 1 FROM run WHERE outcome IS NULL
            UNION ALL SELECT 1 FROM claim WHERE released_at IS NULL
            UNION ALL SELECT 1 FROM run_stop WHERE settled_at IS NULL
            UNION ALL SELECT 1 FROM mate_turn WHERE state IN ('queued','running')
            UNION ALL SELECT 1 FROM chat_turn WHERE state IN ('queued','running')
            UNION ALL SELECT 1 FROM thread_turn WHERE status IN ('admitted','running')
            UNION ALL SELECT 1 FROM direct_chat_turn WHERE status='running'
            """)
        guard bundledAction(running: console.build, bundled: bundled, managed: managed, draining: false,
                            active: idle ? 0 : 1) == .restart else { return false }
        return stop()
    }
}
