import Darwin
import Foundation
import SQLite3
import Testing
@testable import ToolrollCore

extension ToolrollCoreTests {
    static let serviceSchema = """
        CREATE TABLE builder_service(id, desired);
        INSERT INTO builder_service VALUES(1,'running');
        CREATE TABLE run(outcome);
        CREATE TABLE claim(released_at);
        CREATE TABLE run_stop(settled_at);
        CREATE TABLE mate_turn(state);
        CREATE TABLE chat_turn(state);
        CREATE TABLE thread_turn(status);
        CREATE TABLE direct_chat_turn(status);
        """

    @Test("A verified idle console refreshes with or without an approver", arguments: ["foreground", "background", "firstRun"])
    func bundledDaemonHandoff(_ mode: String) async throws {
        let home = "/private/tmp/tr-" + UUID().uuidString.prefix(12)
        let dir = home + "/.config/toolroll"
        let database = dir + "/orders.db"
        let run = dir + "/.toolroll-run"
        try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(atPath: home) }
        try FileManager.default.createDirectory(atPath: run, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let background = mode == "background"
        let old = try ConsoleProcess(home: home, background: background, build: "1.0.0")
        defer { old.close() }
        let node = try #require(DiskAccessProcess.running(old.controller)?.executable)
        #expect(DiskAccessProcess.running(old.controller)?.parent == (background ? 1 : getpid()))
        var db: OpaquePointer?
        try #require(sqlite3_open(database, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        func write(_ sql: String) throws {
            try #require(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
        }
        try write("""
            \(Self.serviceSchema)
            CREATE TABLE installation_fact(key);
            CREATE TABLE approver(name, revoked_at, role, added_at);
            CREATE TABLE console_instance(id,secret,pid,port,socket,build,key_epoch,cu_socket);
            INSERT INTO console_instance VALUES(1,'\(String(repeating: "a", count: 64))',\(old.console),9876,
                '0123456789abcdef.sock','1.0.0','\(String(repeating: "b", count: 32))',NULL);
            CREATE TABLE service_lifecycle(component,pid INTEGER,state,drain_until,beat_at);
            INSERT INTO service_lifecycle VALUES('console:9876',\(old.console),'started',NULL,1);
            """)
        if mode != "firstRun" { try write("INSERT INTO approver VALUES('alice',NULL,'approver',1)") }
        let verified = try #require(LoginConsole.verifiedForRefresh(database: database, home: home))
        #expect(verified.target.account == (mode == "firstRun" ? "" : "alice"))
        let item = home + "/login-pid"
        let publish: (pid_t) throws -> Void = { try String($0).write(toFile: item, atomically: true, encoding: .utf8) }
        if background { try publish(old.controller) }
        let refresh = BundledDaemonRefresh(home: home, databases: [home + "/invalid.db", database]) {
            (try? String(contentsOfFile: item, encoding: .utf8)).flatMap { pid_t($0) }
        }
        if mode == "firstRun" {
            #expect(LocalConsoleConnector.readPrimaryApproverAccount(databasePath: database) == nil)
            #expect(LoginConsole.read(verified.target) == nil)
            try #require(chmod(run, 0o755) == 0)
            #expect(LoginConsole.verifiedForRefresh(database: database, home: home) == nil)
            try #require(chmod(run, 0o700) == 0)
            for (change, restore) in [
                ("UPDATE console_instance SET pid=\(old.controller)", "UPDATE console_instance SET pid=\(old.console)"),
                ("UPDATE console_instance SET secret=lower(hex(randomblob(32)))", "UPDATE console_instance SET secret='\(verified.secret)'"),
                ("INSERT INTO installation_fact VALUES('demo')", "DELETE FROM installation_fact"),
                ("UPDATE console_instance SET cu_socket=socket", "UPDATE console_instance SET cu_socket=NULL")
            ] {
                try write(change)
                #expect(LoginConsole.verifiedForRefresh(database: database, home: home) == nil)
                #expect(await refresh.prepare(version: "1.1.0", node: node))
                #expect(await refresh.restarted == nil)
                #expect(await refresh.deferred == nil)
                try write(restore)
            }
            #expect(await refresh.prepare(version: "1.1.0", node: URL(fileURLWithPath: home + "/other/node")))
            #expect(await refresh.restarted == nil)
            try write("INSERT INTO run VALUES(NULL)")
            #expect(await refresh.prepare(version: "1.1.0", node: node))
            #expect(await refresh.deferred == database)
            #expect(kill(old.controller, 0) == 0)
            try write("DELETE FROM run")
        }
        if background {
            let handoff = Task.detached { await refresh.prepare(version: "1.1.0", node: node) }
            defer { handoff.cancel() }
            try old.expectStop()
            let next = try ConsoleProcess(home: home, background: true, build: "1.1.0")
            defer { next.close() }
            try write("""
                UPDATE console_instance SET pid=\(next.console),build='1.1.0';
                UPDATE service_lifecycle SET pid=\(next.console);
                """)
            try next.expectHello()
            #expect(await refresh.restarted == nil)
            try publish(next.controller)
            #expect(await handoff.value)
            #expect(kill(next.controller, 0) == 0)
        } else {
            #expect(await refresh.prepare(version: "1.1.0", node: node))
            try old.expectStop()
        }
        #expect(await refresh.restarted == database)
        #expect(await refresh.deferred == nil)
        #expect(kill(old.controller, 0) == -1 && errno == ESRCH)
        #expect(kill(old.console, 0) == -1 && errno == ESRCH)
    }
}

private final class ConsoleProcess {
    private let process = Process()
    private let control = Pipe()
    private let events = Pipe()
    let controller: pid_t
    let console: pid_t

    init(home: String, background: Bool, build: String) throws {
        process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
        process.currentDirectoryURL = URL(fileURLWithPath: home)
        process.environment = ["PATH": "/usr/bin:/bin", "HOME": home, "XDG_CONFIG_HOME": home + "/.config", "TMPDIR": home]
        process.standardInput = control
        process.standardOutput = events
        process.arguments = ["-I", "-S", "-c", Self.program, background ? "service" : "child", build]
        try process.run()
        if background { process.waitUntilExit() }
        let ids = try Self.event(events).split(separator: " ").compactMap { pid_t($0) }
        try #require(ids.count == 2)
        controller = ids[0]
        console = ids[1]
    }

    func close() {
        control.fileHandleForWriting.closeFile()
        process.waitUntilExit()
        _ = events.fileHandleForReading.readDataToEndOfFile()
    }

    private static func event(_ pipe: Pipe) throws -> String {
        let file = pipe.fileHandleForReading
        var descriptor = pollfd(fd: file.fileDescriptor, events: Int16(POLLIN), revents: 0)
        try #require(poll(&descriptor, 1, 5000) == 1)
        return String(decoding: file.availableData, as: UTF8.self).trimmingCharacters(in: .newlines)
    }

    func expectStop() throws {
        try #require(try Self.event(events) == "stopped")
    }

    func expectHello() throws {
        try #require(try Self.event(events) == "hello")
    }

    private static let program = #"""
    import hmac, json, os, signal, socket, sys
    if sys.argv[1] == "service" and os.fork():
        os._exit(0)
    db = os.getcwd() + "/.config/toolroll/orders.db"
    path = os.path.dirname(db) + "/.toolroll-run/0123456789abcdef.sock"
    child = os.fork()
    if child:
        def stop(sig, frame):
            os.kill(child, signal.SIGTERM)
            os.waitpid(child, 0)
            os.unlink(path)
            if sig:
                print("stopped", flush=True)
            os._exit(0)
        signal.signal(signal.SIGTERM, stop)
        os.read(0, 1)
        stop(None, None)
    server = socket.socket(socket.AF_UNIX)
    server.bind(path)
    server.listen()
    print(os.getppid(), os.getpid(), flush=True)
    report = sys.argv[2] == "1.1.0"
    while True:
        with server.accept()[0] as peer:
            request = peer.makefile().readline()
            if not request:
                continue
            query = json.loads(request)
            proof = hmac.digest(b"a"*64, ("socket:" + query["challenge"]).encode(), "sha256")
            answer = dict(proof=proof.hex(), pid=os.getpid(), port=9876, database=db, build=sys.argv[2])
            peer.sendall((json.dumps(answer) + "\n").encode())
            if report:
                print("hello", flush=True)
                report = False
    """#
}
