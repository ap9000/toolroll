import AppKit
import Security
@preconcurrency import ScreenCaptureKit

@MainActor
final class ComputerUseCapture: ComputerUseMac {
    static func permitted(accessibility: Bool, recording: Bool) -> Bool { accessibility && recording }
    var permitted: Bool {
        Self.permitted(accessibility: AXIsProcessTrusted(), recording: CGPreflightScreenCaptureAccess())
    }
    let input = ComputerUseInput()

    static func identity(_ pid: pid_t, bundle: String) throws -> (String, Data) {
        let rule: String
        switch bundle {
        case "com.apple.iphonesimulator":
            rule = "anchor apple"
        case "com.figma.Desktop":
            rule = """
            anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and
            certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "T8RA8NE3B7"
            """
        default: throw ComputerUseCause.excluded
        }
        let flags = SecCSFlags(rawValue: 0)
        var requirement: SecRequirement?
        let text = "identifier \"\(bundle)\" and \(rule)"
        guard SecRequirementCreateWithString(text as CFString, flags, &requirement) == errSecSuccess, let requirement else {
            throw ComputerUseCause.owner
        }
        let (team, hash) = try guest(pid, requirement: requirement)
        return ("\(team):\(bundle)", hash)
    }

    static func guest(_ pid: pid_t, requirement: SecRequirement) throws -> (String, Data) {
        let flags = SecCSFlags(rawValue: 0)
        let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
        var guest: SecCode?
        var code: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopyGuestWithAttributes(nil, attributes, flags, &guest) == errSecSuccess, let guest,
              SecCodeCheckValidity(guest, flags, requirement) == errSecSuccess,
              SecCodeCopyStaticCode(guest, flags, &code) == errSecSuccess, let code,
              SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info) == errSecSuccess,
              let values = info as? [String: Any], let hash = values[kSecCodeInfoUnique as String] as? Data,
              hash.count == 20 else { throw ComputerUseCause.owner }
        guard let team = values[kSecCodeInfoTeamIdentifier as String] as? String,
              team.wholeMatch(of: /[A-Z0-9]{10}/) != nil else { throw ComputerUseCause.owner }
        return (team, hash)
    }

    private func resolve(_ sc: SCWindow, bundle: String) throws -> ComputerUseWindow {
        guard sc.isOnScreen, sc.windowLayer == 0, sc.windowID > 0,
              let owner = sc.owningApplication, owner.bundleIdentifier == bundle,
              let app = NSRunningApplication(processIdentifier: owner.processID),
              app.bundleIdentifier == bundle, let date = app.launchDate else { throw ComputerUseCause.gone }
        let (code, hash) = try Self.identity(owner.processID, bundle: bundle)
        let target = ComputerUseTarget(uid: geteuid(), sessionId: try ComputerUseCode.login(), bundleId: bundle,
                                       codeRequirement: code, windowId: sc.windowID)
        let title = sc.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return ComputerUseWindow(target: target, pid: owner.processID, started: date, hash: hash,
                                 title: title.isEmpty ? "Window \(sc.windowID)" : title)
    }

    func windows(_ bundle: String) async throws -> [ComputerUseWindow] {
        guard permitted, ComputerUseWindow.applications[bundle] != nil else { throw ComputerUseCause.permissions }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        var rows: [ComputerUseWindow] = []
        for sc in content.windows where sc.owningApplication?.bundleIdentifier == bundle {
            try Task.checkCancellation()
            guard var window = try? resolve(sc, bundle: bundle) else { continue }
            try validate(window, focus: false)
            window.thumbnail = try? await capture(sc, dimension: 200).png
            rows.append(window)
        }
        return rows
    }

    func validate(_ window: ComputerUseWindow, focus: Bool) throws {
        guard permitted else { throw ComputerUseCause.permissions }
        guard (try? ComputerUseCode.login()) == window.target.sessionId, window.target.uid == geteuid(),
              let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              session["kCGSSessionOnConsoleKey"] as? Bool == true,
              session["kCGSSessionUserIDKey"] as? UInt32 == geteuid() else { throw ComputerUseCause.session }
        guard let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, window.id) as? [[String: Any]],
              let row = windows.first, row[kCGWindowNumber as String] as? UInt32 == window.id else {
            throw ComputerUseCause.gone
        }
        guard row[kCGWindowOwnerPID as String] as? pid_t == window.pid,
              let app = NSRunningApplication(processIdentifier: window.pid),
              app.launchDate == window.started, app.bundleIdentifier == window.bundle else { throw ComputerUseCause.owner }
        let (code, hash) = try Self.identity(window.pid, bundle: window.bundle)
        try window.verify(code: code, hash: hash)
        if input.watching && !input.enabled { throw ComputerUseCause.stopped }
        guard focus else { return }
        guard session["CGSSessionScreenIsLocked"] as? Bool != true, !input.locked else { throw ComputerUseCause.locked }
        guard let front = NSWorkspace.shared.frontmostApplication, let id = front.bundleIdentifier,
              ComputerUseWindow.applications[id] != nil else { throw ComputerUseCause.excluded }
        guard front.processIdentifier == window.pid, row[kCGWindowIsOnscreen as String] as? Bool == true else {
            throw ComputerUseCause.focus
        }
        try ComputerUseAX.check(window)
    }

    func validateSelection(_ window: ComputerUseWindow) throws {
        try validate(window, focus: false)
        guard let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, window.id) as? [[String: Any]],
              let row = info.first, row[kCGWindowIsOnscreen as String] as? Bool == true,
              row[kCGWindowOwnerPID as String] as? pid_t == window.pid else { throw ComputerUseCause.gone }
        let title = (row[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard (title.isEmpty ? "Window \(window.id)" : title) == window.title else { throw ComputerUseCause.owner }
    }

    func photo(_ window: ComputerUseWindow) async throws -> ComputerUsePhoto {
        try validate(window, focus: true)
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        try Task.checkCancellation()
        guard let sc = content.windows.first(where: { $0.windowID == window.id }),
              sc.owningApplication?.processID == window.pid else { throw ComputerUseCause.gone }
        try validate(window, focus: true)
        return try await capture(sc, dimension: 1024)
    }

    private func capture(_ sc: SCWindow, dimension: CGFloat) async throws -> ComputerUsePhoto {
        let filter = SCContentFilter(desktopIndependentWindow: sc)
        let config = SCStreamConfiguration()
        let size = sc.frame.size
        guard size.width > 0, size.height > 0 else { throw ComputerUseCause.gone }
        let scale = min(1, dimension / max(size.width, size.height))
        config.width = max(1, Int(size.width * scale))
        config.height = max(1, Int(size.height * scale))
        config.showsCursor = false
        config.capturesAudio = false
        config.ignoreShadowsSingleWindow = true
        if #available(macOS 14.2, *) { config.includeChildWindows = false }
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        try Task.checkCancellation()
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]),
              png.count <= 3 * 1024 * 1024 else { throw ComputerUseCause.focus }
        return ComputerUsePhoto(png: png, width: image.width, height: image.height)
    }

    func tree(_ window: ComputerUseWindow) async throws -> [[String: Any]] {
        try await ComputerUseAX.tree(window) { try validate(window, focus: true) }
    }

    func watch(_ window: ComputerUseWindow, event: @escaping @MainActor (ComputerUseCause) -> Void) -> Bool {
        input.begin(window, event: event)
    }

    func end() { input.end() }
}
