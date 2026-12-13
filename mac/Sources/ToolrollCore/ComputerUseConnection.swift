import Foundation
import os

struct ComputerUseRegistration {
    let id: String
    let valid: Bool

    static func read(_ console: ComputerUseConsole, key: ComputerUseKey, login: String,
                     build: String, account: String) throws -> Self? {
        let row = try ComputerUseConsole.query(console.database, """
            SELECT p.id,p.uid,p.session_id,p.team_id,p.bundle_id,p.code_directory_hash,p.registered_by,
                EXISTS(SELECT 1 FROM approver WHERE name=p.registered_by AND role='approver' AND revoked_at IS NULL)
            FROM computer_use_peer p WHERE p.public_key=?
            """, key.spki)
        if row.isEmpty { return nil }
        guard row.count == 8, UUID(uuidString: row[0]) != nil else { throw BridgeError.refused }
        return Self(id: row[0], valid: row.dropFirst().elementsEqual([
            String(geteuid()), login, ComputerUseCode.team, ComputerUseCode.bundle, build, account, "1"
        ]))
    }
}

final class ComputerUseConnection: Sendable {
    typealias Handler = @MainActor @Sendable (ComputerUseChannel, Int64, Data) -> Void
    private let handler: Handler?
    init(handler: Handler? = nil) { self.handler = handler }

    private let stopped = OSAllocatedUnfairLock(initialState: false)
    private static let challenges = OSAllocatedUnfairLock(initialState: [String: ContinuousClock.Instant]())

    func cancel() { stopped.withLock { $0 = true } }

    func check() throws {
        if stopped.withLock({ $0 }) { throw CancellationError() }
    }

    static func acceptNonce(_ nonce: String) -> Bool {
        challenges.withLock { seen in
            let now = ContinuousClock.now
            seen = seen.filter { $0.value > now }
            guard seen[nonce] == nil else { return false }
            seen[nonce] = now + .seconds(6)
            return true
        }
    }

    static func demoFrame(_ line: Data, console: ComputerUseConsole, development: Bool) -> Bool {
        let expected = #"{"type":"demo","incarnation":"\#(console.incarnation)","view":"toolroll-demo-fixture"}"#
        return development && console.demo && line == Data(expected.utf8)
    }

    func demo(_ console: ComputerUseConsole) throws {
        guard console.demo, ComputerUseCode.build() == nil else { throw BridgeError.refused }
        let allowed: Bool? = try LocalConsoleConnector.withSocket(socketPath: console.path) { fd in
            try console.verify(fd)
            var stream = try ComputerUseStream(fd)
            let line = try stream.line()
            try console.verify(fd)
            return Self.demoFrame(line, console: console, development: ComputerUseCode.build() == nil)
        }
        guard allowed == true else { throw BridgeError.refused }
    }

    func run(_ console: ComputerUseConsole, peer: String, login: String, build: String,
             account: String, key: ComputerUseKey, connected: () -> ComputerUseLeaseMirror?) throws {
        guard !console.demo, ComputerUseCode.build() == build else { throw BridgeError.refused }
        let _: Void? = try LocalConsoleConnector.withSocket(socketPath: console.path) { fd in
            try console.verify(fd)
            var stream = try ComputerUseStream(fd, checkCancellation: check)
            var bridge = try ComputerUseBridge(incarnation: console.incarnation, secret: console.secret,
                identity: .init(peerId: peer, sessionId: login, build: build, sign: key.sign))
            let channel = handler.map { ComputerUseChannel(login: login, person: account, receive: $0) }
            func verify() throws {
                try console.verify(fd)
                guard try ComputerUseCode.login() == login,
                      let current = try ComputerUseRegistration.read(console, key: key, login: login, build: build, account: account),
                      current.valid, current.id == peer, channel?.lifetime.valid != false else { throw BridgeError.changed }
            }
            func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
            var mirror: ComputerUseLeaseMirror?
            do {
                while true {
                    if bridge.connected, let channel {
                        guard channel.lifetime.valid else { throw BridgeError.refused }
                        if let packet = channel.take() {
                            try verify()
                            let data = try bridge.send(packet.bytes, replyingTo: packet.id, now: now())
                            // A partial line cannot be retracted. Close without its newline.
                            try stream.write(data) {
                                guard channel.lifetime.valid, packet.ticket?.valid != false else { throw BridgeError.changed }
                            }
                        }
                    }
                    guard let line = try bridge.connected ? stream.pollLine() : stream.line() else { continue }
                    try verify()
                    try stream.check()
                    let wasConnected = bridge.connected
                    let reply = try bridge.answer(line, now: Int64(Date().timeIntervalSince1970 * 1000),
                                                  acceptNonce: Self.acceptNonce)
                    if !wasConnected { try console.verify(fd) }
                    if let command = bridge.command {
                        guard let channel else { throw BridgeError.refused }
                        channel.dispatch(command.id, command.bytes)
                        continue
                    }
                    try stream.write(reply)
                    try stream.authenticated()
                    if !wasConnected && bridge.connected {
                        mirror = connected()
                        channel?.post(["type": "ready"])
                    }
                }
            } catch {
                channel?.lifetime.discard()
                try mirror?.heartbeatLost()
                throw error
            }
        }
        throw BridgeError.unavailable
    }

    func start(_ credentials: LocalSessionCredentials, previous: String?, allow: Bool, inspect: Bool,
               publish: (ComputerUseSession.Event, Bool) -> Void) {
        do {
            try check()
            let console = try ComputerUseConsole.read(credentials.databasePath)
            try console.verify(credentials)
            guard let build = ComputerUseCode.build() else {
                guard inspect else { throw BridgeError.refused }
                if console.demo {
                    try demo(console)
                    publish(.demo, true)
                } else { publish(.ready(nil, false), true) }
                return
            }
            guard !console.demo else { throw BridgeError.refused }
            let login = try ComputerUseCode.login()
            guard let key = try ComputerUseKey.load(create: allow) else {
                if !inspect { throw BridgeError.changed }
                publish(.ready(nil, false), true)
                return
            }
            func read() throws -> ComputerUseRegistration? {
                try ComputerUseRegistration.read(console, key: key, login: login, build: build, account: credentials.account)
            }
            var current = try read()
            if inspect {
                publish(.ready(current?.id, current?.valid == true), true)
                return
            }
            guard current?.id == previous else { throw BridgeError.changed }
            if allow {
                try check()
                try ComputerUsePairing(console: console, session: credentials, build: build, login: login,
                    key: key, previous: previous ?? "").submit(connection: self)
                current = try read()
            }
            guard let current, current.valid else { throw BridgeError.changed }
            publish(.ready(current.id, true), false)
            do {
                try run(console, peer: current.id, login: login, build: build, account: credentials.account,
                        key: key) { publish(.connected, false); return nil }
            } catch {
                do {
                    let saved = try read()
                    publish(saved?.valid == true && saved?.id == current.id ? .lost : .changed, true)
                } catch { publish(.lost, true) }
            }
        } catch BridgeError.keyUnavailable {
            publish(.failure("Unlock this Mac and check that Toolroll has Keychain access."), true)
        } catch BridgeError.signIn {
            publish(.failure("Sign in as an approver and try again."), true)
        } catch BridgeError.changed {
            publish(.failure("The connection changed. Reopen Settings."), true)
        } catch {
            publish(.failure("Reconnect to Toolroll on this Mac."), true)
        }
    }
}
