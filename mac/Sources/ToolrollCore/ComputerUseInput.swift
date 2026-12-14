import AppKit
import ApplicationServices
import Combine

@MainActor
final class ComputerUseInput {
    isolated deinit { end() }

    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var observer: AXObserver?
    private var subscriptions = Set<AnyCancellable>()
    private var event: ((ComputerUseCause) -> Void)?
    private(set) var locked = false
    var watching: Bool { tap != nil }
    var enabled: Bool { tap.map { CGEvent.tapIsEnabled(tap: $0) } == true }

    static func cause(type: CGEventType, key: Int64, flags: CGEventFlags) -> ComputerUseCause {
        type == .keyDown && key == 53 && flags.contains(.maskCommand) ? .stopped : .input
    }

    func begin(_ window: ComputerUseWindow, event: @escaping @MainActor (ComputerUseCause) -> Void) -> Bool {
        end()
        self.event = event
        let events: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown,
            .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .flagsChanged]
        let mask = events.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        let context = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, type, input, context in
            if let context {
                let monitor = Unmanaged<ComputerUseInput>.fromOpaque(context).takeUnretainedValue()
                MainActor.assumeIsolated {
                    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                        monitor.rearm()
                    } else {
                        let key = type == .keyDown ? input.getIntegerValueField(.keyboardEventKeycode) : 0
                        monitor.event?(ComputerUseInput.cause(type: type, key: key, flags: input.flags))
                    }
                }
            }
            return Unmanaged.passUnretained(input)
        }
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
            options: .listenOnly, eventsOfInterest: mask, callback: callback, userInfo: context),
            let source = CFMachPortCreateRunLoopSource(nil, tap, 0) else { return false }
        self.tap = tap
        self.source = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        guard enabled else { end(); return false }

        let center = DistributedNotificationCenter.default()
        for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            center.publisher(for: Notification.Name(name)).receive(on: DispatchQueue.main).sink { [weak self] _ in
                self?.locked = name == "com.apple.screenIsLocked"
                if self?.locked == true { self?.event?(.locked) }
            }.store(in: &subscriptions)
        }
        NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didActivateApplicationNotification)
            .receive(on: DispatchQueue.main).sink { [weak self] note in
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
                if app?.processIdentifier != window.pid {
                    self?.event?(ComputerUseWindow.applications[app?.bundleIdentifier ?? ""] == nil ? .excluded : .focus)
                }
            }.store(in: &subscriptions)
        var observer: AXObserver?
        let changed: AXObserverCallback = { _, _, _, context in
            guard let context else { return }
            let monitor = Unmanaged<ComputerUseInput>.fromOpaque(context).takeUnretainedValue()
            MainActor.assumeIsolated { monitor.event?(.focus) }
        }
        if AXObserverCreate(window.pid, changed, &observer) == .success, let observer {
            self.observer = observer
            let app = AXUIElementCreateApplication(window.pid)
            for name in [kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification] {
                AXObserverAddNotification(observer, app, name as CFString, context)
            }
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes)
        }
        return true
    }

    private func rearm() {
        if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
        event?(enabled ? .input : .stopped)
    }

    func end() {
        event = nil
        subscriptions.removeAll()
        if let observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .commonModes) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap { CFMachPortInvalidate(tap) }
        tap = nil
        source = nil
        observer = nil
        locked = false
    }
}
