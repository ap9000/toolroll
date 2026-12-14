#if CU_SIGNED_VERIFICATION
import AppKit
import Security

@MainActor
private final class VerificationMac: ComputerUseMac {
    let requirement: SecRequirement
    let fixture: ComputerUseWindow
    let mode: String
    let replacement: pid_t
    var pid = getpid()
    var recording = true
    var accessible = true
    var subrole = ""
    var event: ((ComputerUseCause) -> Void)?
    var captures = 0
    var permitted: Bool { ComputerUseCapture.permitted(accessibility: accessible, recording: recording) }

    init(mode: String, replacement: pid_t) throws {
        self.mode = mode
        self.replacement = replacement
        guard let rule = ComputerUseCode.requirement(), ComputerUseCode.build() != nil else { throw BridgeError.refused }
        requirement = rule
        let (_, hash) = try ComputerUseCapture.guest(getpid(), requirement: rule)
        let selection = ComputerUseTarget(uid: geteuid(), sessionId: try ComputerUseCode.login(),
            bundleId: "com.figma.Desktop", codeRequirement: "T8RA8NE3B7:com.figma.Desktop", windowId: 7)
        fixture = ComputerUseWindow(target: selection, pid: getpid(), started: Date(), hash: hash, title: "Sample")
    }

    func validate(_ window: ComputerUseWindow, focus: Bool) throws {
        guard permitted else { throw ComputerUseCause.permissions }
        let (_, hash) = try ComputerUseCapture.guest(pid, requirement: requirement)
        try window.verify(code: fixture.target.codeRequirement, hash: hash)
        if focus && ComputerUseAX.secureSubrole(subrole) { throw ComputerUseCause.secure }
    }

    func validateSelection(_ window: ComputerUseWindow) throws { try validate(window, focus: false) }
    func windows(_ bundle: String) async throws -> [ComputerUseWindow] { [fixture] }
    func tree(_ window: ComputerUseWindow) async throws -> [[String: Any]] { throw BridgeError.refused }
    func watch(_ window: ComputerUseWindow, event: @escaping @MainActor (ComputerUseCause) -> Void) -> Bool {
        self.event = event
        return true
    }
    func end() { event = nil }

    func photo(_ window: ComputerUseWindow) async throws -> ComputerUsePhoto {
        captures += 1
        switch mode {
        case "CU7": pid = replacement
        case "CU8":
            subrole = NSAccessibility.Subrole.secureTextField.rawValue
            event?(.focus)
        case "CU13": recording = false
        case "CU13AX": accessible = false
        case "CU14": event?(ComputerUseInput.cause(type: .mouseMoved, key: 0, flags: []))
        default: throw BridgeError.refused
        }
        return ComputerUsePhoto(png: Data(repeating: 1, count: 48), width: 20, height: 20)
    }
}

@MainActor
public func verifyComputerUseView() async throws {
    let args = CommandLine.arguments
    guard let pid = pid_t(args[2]), pid > 1 else { throw BridgeError.refused }
    let modes: [String: ComputerUseCause] = [
        "CU7": .owner, "CU8": .secure, "CU13": .permissions, "CU13AX": .permissions, "CU14": .input
    ]
    guard let expected = modes[args[1]] else { throw BridgeError.refused }
    let mac = try VerificationMac(mode: args[1], replacement: pid)
    let view = ComputerUseView(mac: mac)
    defer { view.reset() }
    let link = ComputerUseChannel(login: mac.fixture.target.sessionId, person: "fixture") { _, _, _ in }
    let launch = UUID().uuidString
    func command(_ id: Int64, _ body: [String: Any]) throws {
        view.receive(link, id: id, data: try JSONSerialization.data(withJSONObject: body))
    }
    func answer(_ id: Int64, _ type: String) throws -> [String: Any] {
        guard let packet = link.take(), packet.id == id,
              let object = try JSONSerialization.jsonObject(with: packet.bytes) as? [String: Any],
              object["type"] as? String == type else { throw BridgeError.refused }
        return object
    }
    try command(3, ["type": "pick", "launchId": launch, "bundleId": mac.fixture.bundle,
                    "purpose": "Check the sample", "person": "fixture"])
    await view.finishPendingRead()
    view.select(mac.fixture)
    let selected = try answer(3, "selected")
    guard let window = selected["window"] else { throw BridgeError.refused }
    try command(4, ["type": "consent", "launchId": launch, "window": window, "decisionId": UUID().uuidString,
                    "heading": "Allow viewing?", "notice": "Sample", "exposure": "Visible text",
                    "allowed": "Allowed: view only.", "accept": "Allow viewing", "cancel": "Cancel",
                    "durations": ["launch": "Until this task ends", "15m": "For 15 minutes"]])
    guard case .consent(_, let sheet) = view.screen else { throw BridgeError.refused }
    view.allow(sheet, duration: "launch")
    _ = try answer(4, "allow")
    var target = mac.fixture.target
    target.launchId = launch
    target.grantId = UUID().uuidString
    let expires = Int64(Date().timeIntervalSince1970 * 1000) + 60_000
    try command(5, ["type": "active", "target": target.fields, "expiresAt": expires])
    guard case .viewing = view.screen else { throw BridgeError.refused }
    try command(6, ["type": "screenshot", "target": target.fields, "expiresAt": expires])
    await view.finishPendingRead()
    let signal = try answer(0, "interrupt")
    guard signal["cause"] as? String == expected.rawValue, mac.captures == 1, link.take() == nil,
          (mac.event == nil) == expected.revokes else { throw BridgeError.refused }
    switch view.screen {
    case .ended(let message) where expected.revokes && message == expected.message: break
    case .paused(_, true) where !expected.revokes: break
    default: throw BridgeError.refused
    }
}
#endif
