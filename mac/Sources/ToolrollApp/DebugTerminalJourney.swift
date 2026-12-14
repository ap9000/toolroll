#if DEBUG
import AppKit
import CoreImage
import Darwin
import Foundation
import IOSurface
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.AppearancePreference
import UniformTypeIdentifiers

@MainActor
private final class JourneyWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    override var isKeyWindow: Bool { true }
    override var isVisible: Bool { true }
}

@MainActor
enum DebugTerminalJourney {
    private static var started = false

    static func runIfRequested(store: WorkbenchStore) {
        guard !started,
              let outPath = ProcessInfo.processInfo.environment["TOOLROLL_DEBUG_TERMINAL_JOURNEY"],
              !outPath.isEmpty else { return }
        started = true
        let tag = ProcessInfo.processInfo.environment["TOOLROLL_DEBUG_JOURNEY_TAG"] ?? ""
        Task { @MainActor in
            await execute(store: store, outDir: URL(fileURLWithPath: outPath, isDirectory: true), tag: tag)
        }
    }

    private static func sleepMs(_ ms: UInt64) async {
        try? await Task.sleep(nanoseconds: ms * 1_000_000)
    }

    private static func waitUntil(timeout: Double = 15.0, _ condition: () -> Bool) async -> Bool {
        let deadline = CACurrentMediaTime() + timeout
        while !condition() {
            if CACurrentMediaTime() >= deadline { return false }
            await sleepMs(25)
        }
        return true
    }

    private static func findIOSurface(_ layer: CALayer?) -> IOSurface? {
        guard let layer else { return nil }
        if let contents = layer.contents, CFGetTypeID(contents as CFTypeRef) == IOSurfaceGetTypeID() {
            return (contents as! IOSurface)
        }
        for sub in layer.sublayers ?? [] {
            if let found = findIOSurface(sub) { return found }
        }
        return nil
    }

    private static func captureWindow(
        _ window: NSWindow,
        sessions: [LiveTerminalSession],
        to url: URL,
        ciContext: CIContext
    ) -> [String: Any] {
        window.layoutIfNeeded()
        window.displayIfNeeded()
        CATransaction.flush()
        guard let root = window.contentView?.superview ?? window.contentView,
              let rep = root.bitmapImageRepForCachingDisplay(in: root.bounds),
              let ctx = NSGraphicsContext(bitmapImageRep: rep) else {
            return ["ok": false, "reason": "no-bitmap"]
        }
        let scale = CGFloat(rep.pixelsWide) / max(1, root.bounds.width)
        let cg = ctx.cgContext
        root.cacheDisplay(in: root.bounds, to: rep)

        var metalCount = 0
        cg.saveGState()
        cg.concatenate(cg.ctm.inverted())
        cg.scaleBy(x: scale, y: scale)
        for session in sessions {
            guard let host = session.hostView, host.window === window, !host.isHiddenOrHasHiddenAncestor else { continue }
            guard let surf = findIOSurface(host.layer) else { continue }
            let ci = CIImage(ioSurface: surf)
            guard let img = ciContext.createCGImage(ci, from: ci.extent) else { continue }
            let rect = host.convert(host.bounds, to: root)
            let y = root.isFlipped ? root.bounds.height - rect.maxY : rect.minY
            let box = CGRect(origin: CGPoint(x: rect.minX, y: y), size: rect.size)
            cg.draw(img, in: box)
            metalCount += 1
        }
        for child in window.childWindows ?? [] where child.isVisible {
            guard let childRoot = child.contentView?.superview ?? child.contentView,
                  let childRep = childRoot.bitmapImageRepForCachingDisplay(in: childRoot.bounds) else { continue }
            childRoot.cacheDisplay(in: childRoot.bounds, to: childRep)
            guard let childCG = childRep.cgImage else { continue }
            let ox = child.frame.minX - window.frame.minX
            let oy = child.frame.minY - window.frame.minY
            let box = CGRect(x: ox, y: oy, width: child.frame.width, height: child.frame.height)
            cg.draw(childCG, in: box)
        }
        cg.restoreGState()

        guard let png = rep.representation(using: .png, properties: [:]) else {
            return ["ok": false, "reason": "png-encode"]
        }
        do {
            try png.write(to: url, options: .atomic)
            print("APP_SHOT \(url.lastPathComponent) \(rep.pixelsWide)x\(rep.pixelsHigh) metalSurfaces=\(metalCount)")
            fflush(stdout)
            return [
                "ok": true,
                "name": url.lastPathComponent,
                "width": rep.pixelsWide,
                "height": rep.pixelsHigh,
                "metalSurfaces": metalCount,
            ]
        } catch {
            return ["ok": false, "reason": error.localizedDescription]
        }
    }

    private static func typeString(_ text: String, into view: NSView, in window: NSWindow) async {
        window.orderFrontRegardless()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(view)
        _ = await waitUntil(timeout: 2.0) { window.isKeyWindow && window.firstResponder === view }
        await sleepMs(60)
        for ch in text {
            let isEnter = ch == "\r" || ch == "\n"
            let chars = isEnter ? "\r" : String(ch)
            let keyCode: UInt16 = isEnter ? 36 : 0
            if let ev = NSEvent.keyEvent(
                with: .keyDown,
                location: .zero,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                characters: chars,
                charactersIgnoringModifiers: chars,
                isARepeat: false,
                keyCode: keyCode
            ) {
                view.keyDown(with: ev)
            }
            await sleepMs(8)
        }
    }

    private static func confirmStepUpIfNeeded(store: WorkbenchStore, count: inout Int) async {
        guard let pending = store.pendingTerminalStart,
              let pw = ProcessInfo.processInfo.environment["TOOLROLL_DEBUG_LOGIN_PASSWORD"],
              !pw.isEmpty else { return }
        count += 1
        _ = await store.submitPendingTerminalStart(password: pw, request: pending.id)
    }

    private static func execute(store: WorkbenchStore, outDir: URL, tag: String) async {
        try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
        UserDefaults.standard.removeObject(forKey: TerminalEngine.preferenceKey)
        let ciContext = CIContext()
        var report: [String: Any] = ["tag": tag]
        var shots: [[String: Any]] = []
        var stepUpCount = 0

        if store.isSetupOpen {
            store.completeSetup()
        }
        let discovered = await waitUntil(timeout: 15.0) {
            store.client != nil || store.pendingLocalConsole != nil
        }
        if store.client == nil, store.pendingLocalConsole != nil,
           let pw = ProcessInfo.processInfo.environment["TOOLROLL_DEBUG_LOGIN_PASSWORD"], !pw.isEmpty {
            _ = await store.signInWithPassword(pw, saveToTouchID: false)
        }
        if store.client != nil && store.terminalsResponse == nil {
            await store.refreshAll()
        }
        let connected = await waitUntil(timeout: 15.0) {
            store.client != nil && !store.isSetupOpen && store.terminalsResponse?.available == true
        }
        report["discovered"] = discovered
        report["hasClient"] = store.client != nil
        report["isSetupOpen"] = store.isSetupOpen
        report["hasPendingLocalConsole"] = store.pendingLocalConsole != nil
        report["terminalsAvailable"] = store.terminalsResponse?.available ?? false
        report["connected"] = connected
        report["projects"] = store.terminalsResponse?.projects.map(\.path) ?? []
        report["workRowCount"] = store.workRowsResponse.rows.count
        guard connected else {
            report["error"] = "App did not connect to throwaway server"
            report["stepUpCount"] = stepUpCount
            if let msg = store.notice?.message { report["lastNotice"] = msg }
            finish(report: report, shots: shots, outDir: outDir, tag: tag)
            return
        }

        let liveWindow = NSApp.windows.first(where: { $0.canBecomeMain && !($0 is NSPanel) })
        let window: NSWindow
        let ownsJourneyWindow: Bool
        if let liveWindow, liveWindow.isKeyWindow {
            window = liveWindow
            ownsJourneyWindow = false
        } else if let liveWindow, let content = liveWindow.contentView {
            liveWindow.contentView = nil
            liveWindow.orderOut(nil)
            let jw = JourneyWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1400, height: 860),
                styleMask: [.titled, .closable, .miniaturizable, .resizable],
                backing: .buffered,
                defer: false
            )
            jw.isReleasedWhenClosed = false
            jw.title = "Toolroll"
            content.frame = NSRect(x: 0, y: 0, width: 1400, height: 860)
            content.autoresizingMask = [.width, .height]
            jw.contentView = content
            window = jw
            ownsJourneyWindow = true
        } else {
            report["error"] = "Window missing"
            finish(report: report, shots: shots, outDir: outDir, tag: tag)
            return
        }
        defer {
            if ownsJourneyWindow {
                window.orderOut(nil)
                window.close()
            }
        }

        NSApp.setActivationPolicy(.regular)
        NSRunningApplication.current.activate(options: [.activateAllWindows])
        window.setContentSize(NSSize(width: 1400, height: 860))
        window.center()
        window.orderFrontRegardless()
        window.makeKeyAndOrderFront(nil)
        WorkspaceThemeEngine.shared.appearance.change(AppearancePreference(theme: "system", scheme: "dark", interface: "classic", accent: "auto"))
        window.appearance = NSAppearance(named: .darkAqua)
        _ = await waitUntil(timeout: 2.0) { window.isKeyWindow }
        report["windowIsKey"] = window.isKeyWindow
        report["usedJourneyWindow"] = ownsJourneyWindow
        await sleepMs(450)

        let project = store.terminalsResponse?.projects.first?.path ?? store.terminalProject
        report["defaultEngine"] = TerminalEngine.preferred.rawValue

        store.toggleInspector(tab: .terminal)
        await sleepMs(600)
        await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
        let drawerAutoStarted = await waitUntil(timeout: 8.0) { store.drawerSessionId != nil }
        report["drawerAutoStarted"] = drawerAutoStarted
        if !drawerAutoStarted {
            await store.startTerminalForCurrentContext(program: "shell", projectOverride: project, threadKey: "drawer")
            await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
        }
        let drawerReady = await waitUntil(timeout: 15.0) {
            guard let id = store.drawerSessionId,
                  let sd = store.terminalStore.session(for: id) else { return false }
            return sd.connectionState == .connected && sd.isControlling && sd.isRendering && sd.hostView?.window === window
        }
        report["drawerReady"] = drawerReady
        if drawerReady, let did = store.drawerSessionId, let sd = store.terminalStore.session(for: did), let vd = sd.hostView {
            report["drawerTerminalId"] = did
            await sleepMs(500)
            await typeString("echo DRAWER_CMDJ_OK && pwd\r", into: vd, in: window)
            let drawerEcho = await waitUntil(timeout: 8.0) { sd.plainText().contains("DRAWER_CMDJ_OK") }
            report["drawerEchoed"] = drawerEcho
            await sleepMs(300)
            shots.append(captureWindow(window, sessions: [sd], to: outDir.appendingPathComponent("\(tag)app-03-drawer-dark.png"), ciContext: ciContext))
        }
        store.toggleInspector(tab: .terminal)
        await sleepMs(300)

        store.openWorkHome()
        await sleepMs(200)
        store.toggleThreadTerminalMode()
        await sleepMs(600)
        await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
        let cmdTAutoStarted = await waitUntil(timeout: 8.0) { store.selectedTerminalId != nil }
        report["cmdTAutoStarted"] = cmdTAutoStarted
        if !cmdTAutoStarted {
            await store.startTerminalForCurrentContext(program: "shell", projectOverride: project)
            await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
        }
        let firstReady = await waitUntil(timeout: 15.0) {
            guard let id = store.selectedTerminalId,
                  let s = store.terminalStore.session(for: id) else { return false }
            return s.connectionState == .connected && s.isControlling && s.isRendering && s.hostView?.window === window
        }
        report["cmdTReady"] = firstReady
        if firstReady, let firstId = store.selectedTerminalId, let s1 = store.terminalStore.session(for: firstId), let v1 = s1.hostView {
            report["cmdTTerminalId"] = firstId
            report["cmdTSurfaceType"] = String(describing: type(of: s1.currentSurface))
            await sleepMs(500)
            await typeString("echo NEON_CMDT_OK && ls -la\r", into: v1, in: window)
            let cmdTEcho = await waitUntil(timeout: 8.0) { s1.plainText().contains("NEON_CMDT_OK") }
            report["cmdTEchoed"] = cmdTEcho
            await sleepMs(300)
            shots.append(captureWindow(window, sessions: [s1], to: outDir.appendingPathComponent("\(tag)app-01-cmd-t-dark.png"), ciContext: ciContext))

            store.splitPane(axis: .horizontal, content: .terminal(program: "shell", project: project))
            if let pane = store.paneWorkspace.focusedPane {
                store.autoStartPaneShellIfReady(paneId: pane.id)
                await sleepMs(600)
                await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
                let paneAutoStarted = await waitUntil(timeout: 8.0) { store.paneTerminalSession(for: pane) != nil }
                report["paneAutoStarted"] = paneAutoStarted
                if !paneAutoStarted {
                    await store.startPaneTerminal(paneId: pane.id)
                    await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
                }
                let paneReady = await waitUntil(timeout: 15.0) {
                    guard let s2 = store.paneTerminalSession(for: pane) else { return false }
                    return s2.connectionState == .connected && s2.isControlling && s2.isRendering && s2.hostView?.window === window
                }
                report["paneReady"] = paneReady
                if paneReady, let s2 = store.paneTerminalSession(for: pane), let v2 = s2.hostView {
                    report["paneTerminalId"] = s2.terminalId ?? ""
                    report["distinctPaneIds"] = (s1.terminalId != s2.terminalId)
                    await sleepMs(500)
                    await typeString("echo PANE_TWO_ONLY\r", into: v2, in: window)
                    let p2ok = await waitUntil(timeout: 8.0) { s2.plainText().contains("PANE_TWO_ONLY") }
                    let p1Clean = !s1.plainText().contains("PANE_TWO_ONLY")
                    store.paneWorkspace.focusPrimaryWork()
                    await sleepMs(200)
                    await typeString("echo PANE_ONE_ONLY\r", into: v1, in: window)
                    let p1ok = await waitUntil(timeout: 8.0) { s1.plainText().contains("PANE_ONE_ONLY") }
                    let p2Clean = !s2.plainText().contains("PANE_ONE_ONLY")
                    report["paneIsolation"] = [
                        "pane2Echoed": p2ok,
                        "pane1Unpolluted": p1Clean,
                        "pane1Echoed": p1ok,
                        "pane2Unpolluted": p2Clean,
                    ]
                    await sleepMs(300)
                    shots.append(captureWindow(window, sessions: [s1, s2], to: outDir.appendingPathComponent("\(tag)app-02-panes-dark.png"), ciContext: ciContext))
                    let pane2Id = s2.terminalId
                    store.closePane(id: pane.id)
                    await sleepMs(400)
                    report["closedPaneReturnedToSidebar"] = pane2Id.map { id in store.standaloneTerminalRows.contains { $0.id == id } } ?? false
                }
            }
        }

        store.leaveStandaloneTerminal()
        await sleepMs(300)

        if let taskRow = store.workRowsResponse.rows.first {
            await store.selectTask(taskRow.id)
            await sleepMs(500)
            store.setTaskViewMode(.split)
            await sleepMs(500)
            let taskKey = TerminalSessionStore.taskThreadKey(taskRow.id)
            if store.terminalSession(forTaskId: taskRow.id) == nil {
                await store.startTerminalForCurrentContext(program: "shell", threadKey: taskKey)
                await confirmStepUpIfNeeded(store: store, count: &stepUpCount)
            }
            let taskReady = await waitUntil(timeout: 15.0) {
                guard let st = store.terminalSession(forTaskId: taskRow.id) else { return false }
                return st.connectionState == .connected && st.isControlling && st.isRendering && st.hostView?.window === window
            }
            report["taskTerminalReady"] = taskReady
            if taskReady, let st = store.terminalSession(forTaskId: taskRow.id), let vt = st.hostView {
                report["taskTerminalId"] = st.terminalId ?? ""
                await sleepMs(500)
                await typeString("echo TASK_TERM_OK && git log -1 --oneline\r", into: vt, in: window)
                let taskEcho = await waitUntil(timeout: 8.0) { st.plainText().contains("TASK_TERM_OK") }
                report["taskEchoed"] = taskEcho
                await sleepMs(300)
                shots.append(captureWindow(window, sessions: [st], to: outDir.appendingPathComponent("\(tag)app-04-task-split-dark.png"), ciContext: ciContext))

                WorkspaceThemeEngine.shared.appearance.change(AppearancePreference(theme: "system", scheme: "light", interface: "classic", accent: "auto"))
                window.appearance = NSAppearance(named: .aqua)
                await sleepMs(400)
                shots.append(captureWindow(window, sessions: [st], to: outDir.appendingPathComponent("\(tag)app-05-task-split-light.png"), ciContext: ciContext))

                st.showFindBar()
                await sleepMs(300)
                shots.append(captureWindow(window, sessions: [st], to: outDir.appendingPathComponent("\(tag)app-06-find-light.png"), ciContext: ciContext))

                for child in window.childWindows ?? [] {
                    child.close()
                }
                await sleepMs(150)
                window.makeFirstResponder(vt)
                await sleepMs(150)
                await typeString("exit 42\r", into: vt, in: window)
                let exited = await waitUntil(timeout: 8.0) { st.isExited }
                report["taskExited"] = exited
                if case .exited(let code, let sig) = st.connectionState {
                    report["taskExitCode"] = code as Any
                    report["taskExitSignal"] = sig as Any
                }
                await sleepMs(300)
                shots.append(captureWindow(window, sessions: [st], to: outDir.appendingPathComponent("\(tag)app-07-exited-light.png"), ciContext: ciContext))
            }
        } else {
            report["taskTerminalReady"] = false
            report["taskNote"] = "No task row found in throwaway server"
        }

        report["stepUpCount"] = stepUpCount
        if let msg = store.notice?.message { report["lastNotice"] = msg }
        finish(report: report, shots: shots, outDir: outDir, tag: tag)
    }

    private static func finish(report: [String: Any], shots: [[String: Any]], outDir: URL, tag: String) {
        var finalReport = report
        finalReport["shots"] = shots
        let url = outDir.appendingPathComponent("\(tag)app-journey-results.json")
        if let data = try? JSONSerialization.data(withJSONObject: finalReport, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
            print("APP_JOURNEY_DONE \(url.path)")
            fflush(stdout)
        }
        Darwin.exit(0)
    }
}
#endif
