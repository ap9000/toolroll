import Foundation
import Security
import Testing
@testable import ToolrollCore

enum SignedComputerUse {
    static let enabled = ProcessInfo.processInfo.environment["TOOLROLL_SIGNED_MAC_TESTS"] == "1"
    private static let mac = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

    static func run(_ name: String) throws {
        let node = try #require(ProcessInfo.processInfo.environment["TOOLROLL_TEST_NODE"])
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: temporary) }
        let proc = Process()
        proc.environment = ["PATH": "/usr/bin:/bin", "HOME": temporary.path, "CFFIXED_USER_HOME": temporary.path,
                            "XDG_CONFIG_HOME": temporary.path, "TMPDIR": temporary.path]
        proc.executableURL = URL(fileURLWithPath: node)
        proc.arguments = [mac.appendingPathComponent("scripts/computer-use-test.mjs").path, name]
        try proc.run()
        proc.waitUntilExit()
        #expect(proc.terminationReason == .exit && proc.terminationStatus == 0)
    }

    static func checkReplacement() throws {
        let rule = try #require(ComputerUseCode.requirement())
        let flags = SecCSFlags(rawValue: 0)
        func check(_ name: String) throws -> OSStatus {
            let app = mac.appendingPathComponent("build/verification/\(name).app")
            let info = try Data(contentsOf: app.appendingPathComponent("Contents/Info.plist"))
            let plist = try PropertyListSerialization.propertyList(from: info, format: nil) as? [String: Any]
            try #require(plist?["CFBundleIdentifier"] as? String == ComputerUseCode.bundle)
            var code: SecStaticCode?
            try #require(SecStaticCodeCreateWithPath(app as CFURL, flags, &code) == errSecSuccess)
            let signed = try #require(code)
            try #require(SecStaticCodeCheckValidity(signed, flags, nil) == errSecSuccess)
            return SecStaticCodeCheckValidity(signed, flags, rule)
        }
        try #require(check("Toolroll") == errSecSuccess)
        #expect(try check("Replacement") == errSecCSReqFailed)
    }
}
