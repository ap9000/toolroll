import Foundation
import Testing
@testable import ToolrollCore

struct PermissionServiceTests {
    @Test("The guide cannot follow a retargeted local database or a remote profile")
    func installation() async throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let original = base.appendingPathComponent("one")
        let other = base.appendingPathComponent("two")
        let link = base.appendingPathComponent("db")
        try Data().write(to: original)
        try Data().write(to: other)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: original)
        let client = ToolrollClient(localSession: .stub(port: 1, databasePath: link.path))
        #expect(await client.permissionDatabase == original.resolvingSymlinksInPath().path)
        try FileManager.default.removeItem(at: link)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: other)
        #expect(await client.permissionDatabase == nil)
        #expect(await ToolrollClient(profile: ProfileStore.demoProfile()).permissionDatabase == nil)
    }

    @Test("A disk result belongs only to the live console and this request")
    func diskProof() {
        let challenge = String(repeating: "1", count: 64)
        let proof = "24ccd784ed4122a29e11946e1033a0f01b224c81d50a1ce01756a62c3922a979"
        func verify(_ status: String, pid: Int32 = 123, nonce: String? = nil, phone: Bool = true) -> Bool {
            LocalConsoleConnector.validPermissionAnswer(status: status, phone: phone, proof: proof, pid: pid,
                challenge: nonce ?? challenge, secret: String(repeating: "a", count: 64))
        }
        #expect(verify("granted"))
        #expect(!verify("granted", phone: false))
        #expect(!verify("denied"))
        #expect(!verify("granted", pid: 124))
        #expect(!verify("granted", nonce: String(repeating: "2", count: 64)))
    }

    @Test("The same Node executable can belong to Toolroll, a login item, or Terminal")
    func holder() {
        let app = URL(fileURLWithPath: "/Applications/Toolroll.app")
        let node = URL(fileURLWithPath: "/opt/homebrew/Cellar/node/26/bin/node")
        let terminal = URL(fileURLWithPath: "/System/Applications/Utilities/Terminal.app")
        func target(_ chain: [DiskAccessProcess]) -> URL? {
            DiskAccessProcess.holder(pid: 44, appPID: 42, bundle: app) { pid in
                chain.first { $0.pid == pid }
            }
        }
        let child = DiskAccessProcess(pid: 44, parent: 43, executable: node)
        #expect(target([child, .init(pid: 43, parent: 42, executable: node)]) == app)
        #expect(target([child, .init(pid: 43, parent: 1, executable: node)]) == node)
        #expect(target([child, .init(pid: 43, parent: 1, executable: terminal.appendingPathComponent("Contents/MacOS/Terminal"))]) == terminal)
        #expect(target([child]) == nil)
        #expect(target([child, .init(pid: 43, parent: 44, executable: node)]) == nil)
        #expect(target([.init(pid: 44, parent: 1, executable: URL(fileURLWithPath: "/tmp/unknown"))]) == nil)
    }
}
