import CryptoKit
import Foundation
@testable import ToolrollCore
import Testing

struct ComputerUseBridgeTests {
    @Test("CU1 · The relay accepts the signed app and refuses its ad-hoc copy before any reads",
          .enabled(if: SignedComputerUse.enabled, "Requires the signed Mac lane and real relay."))
    func requireSignedPeer() throws {
        try SignedComputerUse.run("CU1")
    }

    @Test("CU7 · Reject a re-signed replacement with the same bundle ID",
          .enabled(if: SignedComputerUse.enabled, "Requires the signed app and re-signed copy on the Mac lane."))
    func rejectReplacement() throws {
        try SignedComputerUse.checkReplacement()
    }

    @Test("CU12 · Console death drops the lease within three seconds and preserves local Stop",
          .enabled(if: SignedComputerUse.enabled, "Requires the signed Mac lane and disposable console."))
    func loseConsole() throws {
        try SignedComputerUse.run("CU12")
    }

    @Test("CU13 · Either permission probe turning false revokes signed View",
          .enabled(if: SignedComputerUse.enabled, "Needs the signed verification app with fake permission probes."))
    func revokePermission() throws { try SignedComputerUse.run("CU13") }

    @Test("CU7 · A live re-signed replacement revokes View during a capture",
          .enabled(if: SignedComputerUse.enabled, "Requires both signed and re-signed running fixture processes."))
    func replaceOwnerDuringView() throws { try SignedComputerUse.run("CU7") }

    @Test("CU8 · A secure subrole change interrupts a signed View capture",
          .enabled(if: SignedComputerUse.enabled, "Needs the signed verification app with a synthetic focus change."))
    func secureFocusDuringView() throws { try SignedComputerUse.run("CU8") }

    @Test("CU14 · Mouse movement interrupts a signed View capture",
          .enabled(if: SignedComputerUse.enabled, "Needs the signed verification app with a synthetic mouse event."))
    func moveMouseDuringView() throws { try SignedComputerUse.run("CU14") }
}

private struct Vector {
    let fields: [String: Any]
    init() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("test/fixtures/computer-use-v1.json")
        fields = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
    }
    func frame(_ name: String) -> [String: Any] { fields[name] as! [String: Any] }
    func line(_ name: String, changing: [String: Any] = [:]) throws -> Data {
        try JSONSerialization.data(withJSONObject: frame(name).merging(changing) { _, new in new })
    }
    func time(_ name: String) -> Int64 { frame(name)["timestamp"] as! Int64 }
    func bridge() throws -> ComputerUseBridge {
        let hello = frame("hello")
        let publicKey = try P256.Signing.PublicKey(derRepresentation: Data(base64Encoded: fields["spki"] as! String)!)
        let hex = hello["signature"] as! String
        let der = try Data(cuHex: hex, count: hex.count / 2)
        return try ComputerUseBridge(incarnation: hello["incarnation"] as! String, secret: fields["secret"] as! String,
            identity: .init(peerId: "mac", sessionId: "44", build: hello["build"] as! String) { transcript in
                let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
                guard publicKey.isValidSignature(signature, for: transcript) else { throw BridgeError.refused }
                return der
            })
    }
}

extension ComputerUseBridgeTests {
    @Test func wireVector() throws {
        let v = try Vector()
        var bridge = try v.bridge()
        for (name, expected) in [("challenge", "hello"), ("connected", "pong"), ("ping", "")] {
            let reply = try bridge.answer(v.line(name), now: v.time(name)) { _ in true }
            #expect(reply.last == 10 && reply.count <= 2049)
            let body = try JSONSerialization.jsonObject(with: reply) as! NSDictionary
            if !expected.isEmpty { #expect(body == v.frame(expected) as NSDictionary) }
            else { #expect(body["replyId"] as? Int == 3 && body["id"] as? Int == 3) }
            #expect(bridge.connected == (name != "challenge"))
        }
    }

    @Test func replaySwapAndOrder() throws {
        let v = try Vector()
        var bridge = try v.bridge()
        let now = v.time("ping")
        let first = try v.line("challenge")
        #expect(throws: BridgeError.self) { try bridge.answer(first, now: now) { _ in false } }
        #expect(throws: BridgeError.self) { try bridge.answer(first, now: v.time("challenge") + 3000) { _ in true } }
        for mutation in [["mac": String(repeating: "0", count: 64)], ["incarnation": "stale"], ["extra": "field"]] {
            #expect(throws: BridgeError.self) { try bridge.answer(v.line("challenge", changing: mutation), now: now) { _ in true } }
        }
        _ = try bridge.answer(first, now: now) { _ in true }
        #expect(throws: BridgeError.self) { try bridge.answer(first, now: now) { _ in true } }
        _ = try bridge.answer(v.line("connected"), now: now) { _ in true }
        for name in ["connected", "wrongReply", "outOfOrder"] {
            #expect(throws: BridgeError.self) { try bridge.answer(v.line(name), now: now) { _ in true } }
        }
        let swapped = try v.line("ping", changing: ["mac": v.frame("wrongReply")["mac"]!])
        #expect(throws: BridgeError.self) { try bridge.answer(swapped, now: now) { _ in true } }
    }

    @Test func asciiFrames() throws {
        var lines = ComputerUseLines()
        let frames = try Data("one\ntwo\npar".utf8).compactMap { try lines.append($0) }
        #expect(frames == [Data("one".utf8), Data("two".utf8)])
        for _ in 3..<2048 { _ = try lines.append(65) }
        #expect(throws: BridgeError.self) { try lines.append(65) }
        #expect(try lines.append(10)?.count == 2048)
        #expect(throws: BridgeError.self) { try lines.append(128) }
        #expect(throws: BridgeError.self) { try lines.append(10) }
    }

    @Test func wrongPIDOrInstance() throws {
        func console(_ name: String) -> ComputerUseConsole {
            .init(database: "/db", path: "/socket", pid: 42, port: 1234, secret: "key", incarnation: name, demo: false, epoch: "e1")
        }
        let original = console("start")
        try original.verify(peer: 42, current: original)
        #expect(throws: BridgeError.self) { try original.verify(peer: 43, current: original) }
        #expect(throws: BridgeError.self) { try original.verify(peer: 42, current: console("other")) }
    }
}

extension ComputerUseBridgeTests {
    @Test func repeatedNonceAcrossConnections() throws {
        let v = try Vector()
        var first = try v.bridge()
        var second = try v.bridge()
        _ = try first.answer(v.line("challenge"), now: v.time("challenge"), acceptNonce: ComputerUseConnection.acceptNonce)
        #expect(throws: BridgeError.self) {
            try second.answer(v.line("challenge"), now: v.time("challenge"), acceptNonce: ComputerUseConnection.acceptNonce)
        }
    }

    @Test func fragmentedHeartbeatOnAnonymousStream() throws {
        var fds: [Int32] = [-1, -1]
        try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        defer { close(fds[0]); close(fds[1]) }
        let connection = ComputerUseConnection()
        var receiver = try ComputerUseStream(fds[0], checkCancellation: connection.check)
        let sender = try ComputerUseStream(fds[1])
        let v = try Vector()
        let challenge = try v.line("challenge")
        let connected = try v.line("connected")
        try sender.write(challenge.prefix(20))
        try sender.write(challenge.dropFirst(20) + Data([10]) + connected + Data([10]))
        #expect(try receiver.line() == challenge)
        #expect(try receiver.line() == connected)
        connection.cancel()
        #expect(throws: CancellationError.self) { try receiver.line() }
    }
}

extension ComputerUseBridgeTests {
    @Test func offlineStopAfterLostHeartbeat() throws {
        let temporary = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
        defer { free(temporary) }
        let root = URL(fileURLWithPath: String(cString: temporary)).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: root) }
        let log = root.appendingPathComponent("computer-use.log")
        let launch = UUID(), grant = UUID()
        let mirror = ComputerUseLeaseMirror(launchId: launch, grantId: grant, directory: root)
        try mirror.heartbeatLost()
        #expect(!mirror.held)
        try mirror.stop()
        try mirror.stop()
        let rows = try Data(contentsOf: log).split(separator: 10).map {
            try JSONDecoder().decode([String: String].self, from: Data($0))
        }
        #expect(rows.map { $0["cause"] } == ["heartbeat_lost", "stopped"])
        #expect(rows.allSatisfy { $0["launchId"] == launch.uuidString.lowercased() && $0["grantId"] == grant.uuidString.lowercased() })
        let target = root.appendingPathComponent("other")
        try FileManager.default.moveItem(at: log, to: target)
        try FileManager.default.createSymbolicLink(at: log, withDestinationURL: target)
        let second = ComputerUseLeaseMirror(launchId: launch, grantId: grant, directory: root)
        #expect(throws: POSIXError(.ELOOP)) { try second.heartbeatLost() }
        #expect(!second.held)
        #expect(try Data(contentsOf: target).split(separator: 10).count == 2)
    }
}

extension ComputerUseBridgeTests {
    @Test func signedCommandAcrossPing() throws {
        let vector = try Vector()
        var bridge = try vector.bridge()
        let now = vector.time("ping")
        for name in ["challenge", "connected"] {
            _ = try bridge.answer(vector.line(name), now: now) { _ in true }
        }
        let key = SymmetricKey(data: try Data(cuHex: vector.fields["sessionKey"] as! String, count: 32))
        let payload = Data(#"{"type":"pick"}"#.utf8).base64EncodedString()
        func signature(_ fields: [String: Any], _ direction: String) throws -> String {
            let names = ["type","incarnation","nonce","timestamp","id","replyId","payload"]
            let input = try JSONSerialization.data(withJSONObject: ["cu.v1", direction] + names.compactMap { fields[$0] },
                                                  options: [.withoutEscapingSlashes])
            return Data(HMAC<SHA256>.authenticationCode(for: input, using: key)).cuHex
        }
        let signal = try bridge.send(Data("{}".utf8), replyingTo: 0, now: now)
        #expect((try JSONSerialization.jsonObject(with: signal) as? [String: Any])?["id"] as? Int == 3)
        var request = vector.frame("ping")
        request["type"] = "command"
        request["payload"] = payload
        request["replyId"] = 3
        request["mac"] = try signature(request, "console")
        let altered = request.merging(["payload": "YWJj"]) { _, new in new }
        #expect(throws: BridgeError.self) {
            try bridge.answer(JSONSerialization.data(withJSONObject: altered), now: now) { _ in true }
        }
        _ = try bridge.answer(JSONSerialization.data(withJSONObject: request), now: now) { _ in true }
        let command = try #require(bridge.command)
        #expect(command.id == 3 && command.bytes.base64EncodedString() == payload)
        var ping = vector.frame("ping")
        ping["id"] = 4
        ping["replyId"] = 3
        ping["mac"] = try signature(ping, "console")
        _ = try bridge.answer(JSONSerialization.data(withJSONObject: ping), now: now) { _ in true }
        let reply = try bridge.send(Data([255,255,255]), replyingTo: command.id, now: now)
        let fields = try #require(JSONSerialization.jsonObject(with: reply) as? [String: Any])
        #expect(fields["id"] as? Int == 5 && fields["replyId"] as? Int == 3)
        let mac = try signature(fields, "app")
        #expect(fields["mac"] as? String == mac)
    }
}
