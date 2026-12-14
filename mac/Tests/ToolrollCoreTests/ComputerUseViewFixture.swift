import Foundation
import Testing
@testable import ToolrollCore

@MainActor
final class ViewMac: ComputerUseMac {
    var permitted = true
    var tapAvailable = true
    var changed: ComputerUseCause?
    var hash = Data([1])
    var event: ((ComputerUseCause) -> Void)?
    var duringRead: (() -> Void)?
    var pictures = 0
    var trees = 0
    var lists = 0
    var focusReads = 0
    let fixture = ComputerUseWindow(target: ComputerUseTarget(uid: geteuid(), sessionId: "44",
        bundleId: "com.figma.Desktop", codeRequirement: "T8RA8NE3B7:com.figma.Desktop", windowId: 7),
        pid: 44, started: Date(), hash: Data([1]), title: "Private checkout notes")

    func windows(_ bundle: String) async throws -> [ComputerUseWindow] {
        lists += 1
        return [fixture]
    }

    func validateSelection(_ window: ComputerUseWindow) throws { try validate(window, focus: false) }

    func validate(_ window: ComputerUseWindow, focus: Bool) throws {
        guard permitted else { throw ComputerUseCause.permissions }
        try window.verify(code: fixture.target.codeRequirement, hash: hash)
        if focus { focusReads += 1 }
        if let changed, focus || changed.revokes { throw changed }
    }

    func photo(_ window: ComputerUseWindow) async throws -> ComputerUsePhoto {
        pictures += 1
        duringRead?()
        return ComputerUsePhoto(png: Data(repeating: 42, count: 64), width: 20, height: 10)
    }

    func tree(_ window: ComputerUseWindow) async throws -> [[String: Any]] {
        trees += 1
        duringRead?()
        return [["role": "AXTextField", "value": "private", "parent": NSNull()]]
    }

    func watch(_ window: ComputerUseWindow, event: @escaping @MainActor (ComputerUseCause) -> Void) -> Bool {
        self.event = event
        return tapAvailable
    }

    func end() { event = nil }
}

@MainActor
final class ViewFixture {
    let mac = ViewMac()
    lazy var view = ComputerUseView(mac: mac)
    var channel = ComputerUseChannel(login: "44", person: "alex") { _, _, _ in }
    let launch = UUID().uuidString
    let grant = UUID().uuidString
    let decision = UUID().uuidString
    let end = Int64(Date().timeIntervalSince1970 * 1000) + 80_000
    var id: Int64 = 2
    var bound: [String: Any] {
        var target = mac.fixture.target
        target.launchId = launch
        target.grantId = grant
        return target.fields
    }

    func send(_ type: String, _ extra: [String: Any] = [:]) throws {
        var command: [String: Any] = ["type": type]
        if ["active", "restore", "preview", "screenshot", "ax_tree"].contains(type) {
            command["target"] = bound
            command["expiresAt"] = end
        } else { command["launchId"] = launch }
        command.merge(extra) { _, new in new }
        id += 1
        view.receive(channel, id: id, data: try JSONSerialization.data(withJSONObject: command))
    }

    func reply(_ type: String, signal: Bool = false) throws -> [String: Any] {
        let packet = try #require(channel.take(), "No reply for \(type) after command \(id)")
        #expect(packet.id == (signal ? 0 : id))
        let fields = try #require(JSONSerialization.jsonObject(with: packet.bytes) as? [String: Any])
        #expect(fields["type"] as? String == type)
        return fields
    }

    func pick(_ app: String = "com.figma.Desktop") async throws {
        try send("pick", ["bundleId": app, "person": "alex", "purpose": "Check the order summary"])
        await view.finishPendingRead()
    }

    func consent() async throws -> ComputerUseConsent {
        try await pick()
        #expect(channel.take() == nil)
        view.select(mac.fixture)
        let selected = try reply("selected")
        let window = try #require(selected["window"] as? [String: Any])
        #expect(window.count == 5 && window["title"] == nil && selected["title"] == nil)
        try send("consent", ["window": window, "decisionId": decision, "heading": "Allow Codex to view this window?",
            "notice": "Pictures and text will be sent to OpenAI.", "exposure": "Visible passwords are included.",
            "allowed": "Allowed: view only.", "accept": "Allow viewing", "cancel": "Cancel",
            "durations": ["launch": "Until this task ends", "15m": "For 15 minutes"]])
        guard case let .consent(_, sheet) = view.screen else { throw BridgeError.refused }
        return sheet
    }

    func start() async throws {
        let sheet = try await consent()
        view.allow(sheet, duration: "15m")
        let answer = try reply("allow")
        #expect(answer["duration"] as? String == "15m" && answer["decisionId"] as? String == decision)
        #expect(answer["title"] as? String == mac.fixture.title)
        try send("active")
        guard case .viewing = view.screen else { throw BridgeError.refused }
    }

    func interrupted(_ cause: ComputerUseCause) throws {
        let signal = try reply("interrupt", signal: true)
        #expect(signal["cause"] as? String == cause.rawValue)
        #expect(channel.take() == nil)
    }
}
