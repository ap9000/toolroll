#if UPDATE_TRIAL
import AppKit
import ToolrollCore
import Vision

enum UpdateTrial {
    static let folder = Bundle.main.object(forInfoDictionaryKey: "ToolrollUpdateTrialFolder") as? String ?? ""

    static func isolate() {
        let home = folder + "/home"
        guard getenv("TOOLROLL_UPDATE_TRIAL_HOME") == nil, !folder.isEmpty, let path = Bundle.main.executablePath else { return }
        for name in ["TOOLROLL_UPDATE_TRIAL_HOME", "HOME", "CFFIXED_USER_HOME"] { setenv(name, home, 1) }
        setenv("XDG_CONFIG_HOME", home + "/.config", 1)
        let words: [String] = [path, "--demo", "-ApplePersistenceIgnoreState", "YES"]
        var arguments: [UnsafeMutablePointer<CChar>?] = words.map { strdup($0) }
        arguments.append(nil)
        execv(path, &arguments)
        exit(1)
    }

    @MainActor private static var timer: Timer?
    @MainActor private static var last = ""
    @MainActor private static var opened = false
    @MainActor private static var awake: (any NSObjectProtocol)?

    @MainActor static func begin() {
        log(["event": "launched"])
        awake = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Update trial")
        timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
            MainActor.assumeIsolated { tick() }
        }
    }

    @MainActor private static func tick() {
        for window in NSApp.windows where window.alphaValue > 0 {
            window.alphaValue = 0
            window.ignoresMouseEvents = true
        }
        if ToolrollWindowCoordinator.shared.workbench == nil, !opened { opened = openMainWindow() }
        let updates = AutoUpdater.shared
        let phase = String(describing: updates.phase)
        if phase != last {
            last = phase
            log(["event": "phase", "phase": phase, "status": updates.status ?? "", "notes": updates.notes.joined(separator: "\n")])
        }
        let file = folder + "/command"
        guard let command = try? String(contentsOfFile: file, encoding: .utf8) else { return }
        try? FileManager.default.removeItem(atPath: file)
        let parts = command.split(separator: "\n", maxSplits: 1).map(String.init)
        let value = parts.count > 1 ? parts[1] : ""
        let done: Bool = switch parts.first {
        case "menu": menu(value)
        case "press": press(value)
        case "picture": picture(value)
        case "quit": true
        default: false
        }
        log(["event": "command", "command": command, "done": done ? "yes" : "no"])
        if parts.first == "quit" { DispatchQueue.main.async { NSApp.terminate(nil) } }
    }

    @MainActor private static func log(_ entry: [String: String]) {
        var entry = entry
        entry["version"] = AutoUpdater.shared.installed
        entry["pid"] = String(ProcessInfo.processInfo.processIdentifier)
        guard var data = try? JSONSerialization.data(withJSONObject: entry, options: .sortedKeys) else { return }
        data.append(10)
        let path = folder + "/log"
        if !FileManager.default.fileExists(atPath: path) { FileManager.default.createFile(atPath: path, contents: nil) }
        guard let handle = FileHandle(forWritingAtPath: path) else { return }
        defer { try? handle.close() }
        _ = try? handle.seekToEnd()
        try? handle.write(contentsOf: data)
    }

    @MainActor private static func openMainWindow() -> Bool {
        for menu in (NSApp.mainMenu?.items ?? []).dropFirst().compactMap(\.submenu) {
            menu.update()
            guard let index = menu.items.firstIndex(where: { $0.title == "Toolroll" && $0.isEnabled && !$0.hasSubmenu }) else { continue }
            menu.performActionForItem(at: index)
            return true
        }
        return false
    }

    @MainActor private static func menu(_ title: String) -> Bool {
        guard let app = NSApp.mainMenu?.items.first?.submenu else { return false }
        app.delegate?.menuNeedsUpdate?(app)
        app.update()
        guard let index = app.items.firstIndex(where: { $0.title == title && $0.isEnabled }) else { return false }
        app.performActionForItem(at: index)
        return true
    }

    @MainActor private static var settings: [NSWindow] {
        let window = NSApp.windows.first { $0.identifier?.rawValue == "com_apple_SwiftUI_Settings_window" && $0.isVisible }
        return [window?.attachedSheet, window].compactMap(\.self)
    }

    @MainActor private static func press(_ label: String) -> Bool {
        guard let window = settings.first else { return false }
        if window.sheetParent != nil {
            guard let frame = window.contentView?.superview, let button = native(label, in: frame) else { return false }
            button.performClick(nil)
            return true
        }
        guard let card, let image = draw(card)?.cgImage else { return false }
        let request = VNRecognizeTextRequest()
        request.usesLanguageCorrection = false
        try? VNImageRequestHandler(cgImage: image).perform([request])
        guard let box = request.results?.first(where: { $0.topCandidates(1).first?.string == label })?.boundingBox else { return false }
        let y = card.isFlipped ? 1 - box.midY : box.midY
        let point = card.convert(NSPoint(x: box.midX * card.bounds.width, y: y * card.bounds.height), to: nil)
        let events = [NSEvent.EventType.leftMouseDown, .leftMouseUp].compactMap {
            NSEvent.mouseEvent(with: $0, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                               windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)
        }
        guard events.count == 2 else { return false }
        NSApp.postEvent(events[1], atStart: false)
        window.sendEvent(events[0])
        return true
    }

    @MainActor private static var card: NSView? {
        guard let content = settings.last?.contentView else { return nil }
        return views(in: content).compactMap { $0 as? NSScrollView }.last { $0.className.contains("HostingScrollView") }?.documentView
    }

    @MainActor private static func views(in view: NSView) -> [NSView] { [view] + view.subviews.flatMap(views) }

    @MainActor private static func native(_ label: String, in view: NSView) -> NSButton? {
        if let button = view as? NSButton, button.title == label, button.isEnabled { return button }
        return view.subviews.lazy.compactMap { native(label, in: $0) }.first
    }

    @MainActor private static func draw(_ view: NSView) -> NSBitmapImageRep? {
        guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds),
              let drawn = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.layoutSubtreeIfNeeded()
        NSGraphicsContext.saveGraphicsState()
        defer { NSGraphicsContext.restoreGraphicsState() }
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            view.cacheDisplay(in: view.bounds, to: drawn)
            NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
            NSColor.windowBackgroundColor.setFill()
            view.bounds.fill()
            drawn.draw(in: view.bounds, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: false, hints: nil)
        }
        return bitmap
    }

    @MainActor private static func picture(_ path: String) -> Bool {
        guard let card, let png = draw(card)?.representation(using: .png, properties: [:]) else { return false }
        return (try? png.write(to: URL(filePath: path))) != nil
    }
}
#endif
