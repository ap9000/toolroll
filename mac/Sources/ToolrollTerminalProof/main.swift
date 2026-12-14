import AppKit
import CoreImage
import Darwin
import Foundation
import GhosttyTerminal
import IOSurface
import SwiftTerm
import ToolrollCore
import UniformTypeIdentifiers

private struct ProofConfig {
    let outDir: URL
    let engine: String
    let mode: String
    let tag: String

    static func parse() -> ProofConfig {
        let args = CommandLine.arguments
        func value(for flag: String) -> String? {
            guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
            return args[i + 1]
        }
        let defaultOut = ProcessInfo.processInfo.environment["TOOLROLL_PROOF_OUT"]
            ?? FileManager.default.temporaryDirectory
                .appendingPathComponent("toolroll-terminal-proof-\(UUID().uuidString)", isDirectory: true)
                .path
        return ProofConfig(
            outDir: URL(fileURLWithPath: value(for: "--out") ?? defaultOut, isDirectory: true),
            engine: value(for: "--engine") ?? "both",
            mode: value(for: "--mode") ?? "all",
            tag: value(for: "--tag") ?? ""
        )
    }
}

private final class LoopbackPTY: @unchecked Sendable {
    let masterFd: Int32
    let slaveFd: Int32
    private let lock = NSLock()
    private var closed = false
    private var _bytesIn = 0
    private var _bytesOut = 0

    var bytesIn: Int { lock.withLock { _bytesIn } }
    var bytesOut: Int { lock.withLock { _bytesOut } }

    init?() {
        var m: Int32 = -1
        var s: Int32 = -1
        guard openpty(&m, &s, nil, nil, nil) == 0 else { return nil }
        var tio = termios()
        if tcgetattr(s, &tio) == 0 {
            cfmakeraw(&tio)
            tcsetattr(s, TCSANOW, &tio)
        }
        masterFd = m
        slaveFd = s
    }

    func start(onEcho: @escaping @Sendable (Data, Double) -> Void) {
        let s = slaveFd
        let m = masterFd
        Thread {
            var buf = [UInt8](repeating: 0, count: 4096)
            var pfd = pollfd(fd: s, events: Int16(POLLIN), revents: 0)
            while !self.isClosed {
                pfd.revents = 0
                let pr = poll(&pfd, 1, 20)
                if pr <= 0 { continue }
                if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 { break }
                let n = Darwin.read(s, &buf, buf.count)
                if n <= 0 { break }
                var off = 0
                while off < n {
                    let w = buf.withUnsafeBytes { raw in
                        Darwin.write(s, raw.baseAddress!.advanced(by: off), n - off)
                    }
                    if w <= 0 { break }
                    off += w
                }
            }
        }.start()

        Thread {
            var buf = [UInt8](repeating: 0, count: 65536)
            var pfd = pollfd(fd: m, events: Int16(POLLIN), revents: 0)
            while !self.isClosed {
                pfd.revents = 0
                let pr = poll(&pfd, 1, 20)
                if pr <= 0 { continue }
                if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 { break }
                let n = Darwin.read(m, &buf, buf.count)
                if n <= 0 { break }
                let now = CACurrentMediaTime()
                let data = Data(buf[0..<n])
                self.lock.withLock { self._bytesIn += n }
                onEcho(data, now)
            }
        }.start()
    }

    var isClosed: Bool { lock.withLock { closed } }

    func write(_ text: String) {
        let bytes = Array(text.utf8)
        lock.withLock { _bytesOut += bytes.count }
        bytes.withUnsafeBytes { raw in
            var off = 0
            while off < raw.count {
                let w = Darwin.write(masterFd, raw.baseAddress!.advanced(by: off), raw.count - off)
                if w <= 0 { break }
                off += w
            }
        }
    }

    func close() {
        let shouldClose = lock.withLock { () -> Bool in
            if closed { return false }
            closed = true
            return true
        }
        if shouldClose {
            usleep(30_000)
            Darwin.close(masterFd)
            Darwin.close(slaveFd)
        }
    }

    deinit { close() }
}

private enum SystemMetrics {
    static func loadAverages() -> [Double] {
        var loads = [Double](repeating: 0, count: 3)
        let count = getloadavg(&loads, 3)
        return count > 0 ? Array(loads.prefix(Int(count))) : []
    }

    static func cpuSeconds() -> Double {
        var u = rusage()
        getrusage(RUSAGE_SELF, &u)
        return Double(u.ru_utime.tv_sec) + Double(u.ru_utime.tv_usec) / 1e6
            + Double(u.ru_stime.tv_sec) + Double(u.ru_stime.tv_usec) / 1e6
    }

    static func footprintMB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576.0 : -1
    }

    static func percentile(_ sorted: [Double], _ p: Double) -> Double {
        guard !sorted.isEmpty else { return 0 }
        let idx = min(sorted.count - 1, max(0, Int((Double(sorted.count - 1) * p).rounded())))
        return sorted[idx]
    }
}

private struct SurfaceKey: Equatable {
    let ptr: UInt
    let seed: UInt32
    static let empty = SurfaceKey(ptr: 0, seed: 0)
}

@MainActor
private func findIOSurface(_ layer: CALayer?) -> IOSurface? {
    guard let layer else { return nil }
    if let contents = layer.contents, CFGetTypeID(contents as CFTypeRef) == IOSurfaceGetTypeID() {
        return (contents as! IOSurface)
    }
    for sub in layer.sublayers ?? [] {
        if let found = findIOSurface(sub) { return found }
    }
    return nil
}

@MainActor
private func surfaceKey(for layer: CALayer?) -> SurfaceKey {
    guard let surf = findIOSurface(layer) else { return .empty }
    let ptr = UInt(bitPattern: Unmanaged.passUnretained(surf).toOpaque())
    let seed = IOSurfaceGetSeed(unsafeBitCast(surf, to: IOSurfaceRef.self))
    return SurfaceKey(ptr: ptr, seed: seed)
}

private func isUniform(_ rep: NSBitmapImageRep) -> Bool {
    guard let pixels = rep.bitmapData, rep.bitsPerPixel == 32, rep.pixelsWide > 0, rep.pixelsHigh > 0 else {
        return true
    }
    let words = UnsafeRawPointer(pixels).assumingMemoryBound(to: UInt32.self)
    let first = words[0]
    let strideWords = rep.bytesPerRow / 4
    for y in 0..<rep.pixelsHigh {
        let row = words.advanced(by: y * strideWords)
        for x in 0..<rep.pixelsWide where row[x] != first {
            return false
        }
    }
    return true
}

private func buildLsOutput() -> String {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/bin/ls")
    proc.arguments = ["-laG", "/usr/bin"]
    var env = ProcessInfo.processInfo.environment
    env["CLICOLOR_FORCE"] = "1"
    env["TERM"] = "xterm-256color"
    proc.environment = env
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = Pipe()
    var lines: [String] = []
    if (try? proc.run()) != nil {
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        let raw = String(decoding: data, as: UTF8.self)
        lines = raw.split(separator: "\n").prefix(14).map(String.init)
    }
    var out = "\u{1b}[2J\u{1b}[H"
    out += "\u{1b}[1;34m~/project\u{1b}[0m \u{1b}[32m(main)\u{1b}[0m $ ls --color=always -la\r\n"
    if lines.isEmpty {
        out += "\u{1b}[1;34mSources\u{1b}[0m  \u{1b}[1;34mTests\u{1b}[0m  \u{1b}[32mbuild-app.sh\u{1b}[0m  Package.swift  README.md\r\n"
    } else {
        for line in lines {
            out += line + "\r\n"
        }
    }
    out += "\r\n\u{1b}[32m✓\u{1b}[0m UTF-8: café · 日本語 · 界 · ┌──┬──┐ │OK│ └──┴──┘\r\n"
    out += "ANSI 16: "
    for i in 0..<8 { out += "\u{1b}[\(40 + i)m  \u{1b}[0m" }
    out += " "
    for i in 0..<8 { out += "\u{1b}[\(100 + i)m  \u{1b}[0m" }
    out += "\r\nTruecolor: "
    for step in 0..<36 {
        let r = min(255, step * 7)
        let g = min(255, 255 - abs(step - 18) * 14)
        let b = min(255, 255 - step * 7)
        out += "\u{1b}[48;2;\(r);\(g);\(b)m \u{1b}[0m"
    }
    out += "\r\n\u{1b}[1m$\u{1b}[0m LS_PROOF_READY "
    return out
}

private func buildEditorScreen() -> String {
    let lines = [
        "\u{1b}[?1049h\u{1b}[2J\u{1b}[H",
        "\u{1b}[2;36m  1 \u{1b}[0m \u{1b}[35mimport\u{1b}[0m AppKit\r\n",
        "\u{1b}[2;36m  2 \u{1b}[0m \u{1b}[35mimport\u{1b}[0m GhosttyTerminal\r\n",
        "\u{1b}[2;36m  3 \u{1b}[0m \r\n",
        "\u{1b}[2;36m  4 \u{1b}[0m \u{1b}[35m@MainActor\u{1b}[0m\r\n",
        "\u{1b}[2;36m  5 \u{1b}[0m \u{1b}[35mpublic final class\u{1b}[0m \u{1b}[33mGhosttySurface\u{1b}[0m: \u{1b}[36mTerminalSurfaceProtocol\u{1b}[0m {\r\n",
        "\u{1b}[2;36m  6 \u{1b}[0m     \u{1b}[35mpublic var\u{1b}[0m rendersDirectly: \u{1b}[36mBool\u{1b}[0m { \u{1b}[32mtrue\u{1b}[0m }\r\n",
        "\u{1b}[2;36m  7 \u{1b}[0m     \u{1b}[35mpublic func\u{1b}[0m \u{1b}[34mreceiveReplay\u{1b}[0m(_ data: \u{1b}[36mData\u{1b}[0m) {\r\n",
        "\u{1b}[2;36m  8 \u{1b}[0m         session?.receiveReplay(output.filter(data))\r\n",
        "\u{1b}[2;36m  9 \u{1b}[0m     }\r\n",
        "\u{1b}[2;36m 10 \u{1b}[0m }\r\n",
        "\u{1b}[34m~\u{1b}[0m\r\n",
        "\u{1b}[34m~\u{1b}[0m\r\n",
        "\u{1b}[34m~\u{1b}[0m\r\n",
        "\u{1b}[20;1H\u{1b}[7m GhosttySurface.swift [+]                              utf-8  swift  5:24 \u{1b}[0m\r\n",
        "\u{1b}[1m-- INSERT --\u{1b}[0m\u{1b}[5;25H",
    ]
    return lines.joined()
}

private func buildTopFrame(tick: Int, cols: Int, rows: Int) -> String {
    let cpuUser = 8.4 + Double(tick % 17) * 0.7
    let cpuSys = 3.1 + Double(tick % 9) * 0.3
    let cpuIdle = max(0.0, 100.0 - cpuUser - cpuSys)
    var out = "\u{1b}[H\u{1b}[2J"
    out += String(format: "\u{1b}[1mProcesses:\u{1b}[0m 412 total, 3 running, 409 sleeping  |  Frame #%03d  |  Grid %dx%d\r\n", tick, cols, rows)
    out += String(format: "\u{1b}[1mCPU usage:\u{1b}[0m \u{1b}[32m%.1f%% user\u{1b}[0m, \u{1b}[31m%.1f%% sys\u{1b}[0m, \u{1b}[2m%.1f%% idle\u{1b}[0m\r\n", cpuUser, cpuSys, cpuIdle)
    out += "\u{1b}[1mPhysMem:\u{1b}[0m 34G used (2140M wired), 30G unused.\r\n\r\n"
    out += "\u{1b}[7m  PID  COMMAND              %CPU   TIME     MEM    STATE     BAR                  \u{1b}[0m\r\n"
    let procs = [
        (1042, "ToolrollApp", 14.2, "01:12.4", "142M", "running"),
        (1088, "node (toolroll)", 6.8, "00:44.1", "118M", "sleeping"),
        (1103, "GhosttyMetal", 4.5, "00:08.9", "64M", "running"),
        (1204, "swift-frontend", 22.1, "02:31.0", "512M", "running"),
        (1309, "WindowServer", 9.3, "45:19.2", "380M", "sleeping"),
        (1411, "git-status", 1.2, "00:01.3", "28M", "sleeping"),
        (1522, "claude-code", 3.9, "04:11.8", "210M", "sleeping"),
        (1601, "zsh", 0.2, "00:00.4", "12M", "sleeping"),
        (1715, "rg", 5.4, "00:02.1", "41M", "sleeping"),
        (1820, "vitest", 11.7, "00:18.6", "290M", "sleeping"),
    ]
    for (idx, p) in procs.enumerated() {
        let pct = max(0.1, p.2 + sin(Double(tick + idx * 3) * 0.4) * 3.5)
        let filled = min(20, max(1, Int(pct / 2.0)))
        let bar = "\u{1b}[32m" + String(repeating: "█", count: filled) + "\u{1b}[2m" + String(repeating: "░", count: 20 - filled) + "\u{1b}[0m"
        out += String(format: "%5d  %-19s %5.1f  %-8s %-6s %-9s %@\r\n",
                      p.0, (p.1 as NSString).utf8String!, pct,
                      (p.3 as NSString).utf8String!, (p.4 as NSString).utf8String!,
                      (p.5 as NSString).utf8String!, bar)
    }
    out += "\r\nTOP_FRAME_\(tick)"
    return out
}

private func build20MBPayload(run: Int) -> Data {
    let line = "\u{1b}[2m2026-12-14T00:40:00.123Z\u{1b}[0m [\u{1b}[32mINFO\u{1b}[0m] \u{1b}[36mworker.stream\u{1b}[0m chunk=0042 bytes=65536 latency=1.4ms status=ok payload=abcdefghijklmnopqrstuvwxyz0123456789\r\n"
    let lineBytes = Array(line.utf8)
    let targetBytes = 20_000_000
    var buf = Data()
    buf.reserveCapacity(targetBytes + 4096)
    while buf.count < targetBytes {
        buf.append(contentsOf: lineBytes)
    }
    buf.append(contentsOf: "\r\n\u{1b}[1;32mPROOF_CAT_END_\(run)\u{1b}[0m\r\n".utf8)
    return buf
}

@MainActor
private final class ProofWindow: NSWindow {
    var forceKey = false
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
    override var isKeyWindow: Bool { forceKey ? true : super.isKeyWindow }
}

@MainActor
private final class ProofRunner: NSObject, NSApplicationDelegate {
    let config: ProofConfig
    let ciContext = CIContext()
    var results: [String: Any] = [:]
    var shotRecords: [[String: Any]] = []
    private var activeFrameHandler: ((Double) -> Void)?

    init(config: ProofConfig) {
        self.config = config
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        try? FileManager.default.createDirectory(at: config.outDir, withIntermediateDirectories: true)
        results["timestamp"] = ISO8601DateFormatter().string(from: Date())
        results["osVersion"] = ProcessInfo.processInfo.operatingSystemVersionString
        results["loadAverageBefore"] = SystemMetrics.loadAverages()
        #if DEBUG
        results["buildConfig"] = "debug"
        #else
        results["buildConfig"] = "release"
        #endif
        results["engineFilter"] = config.engine
        results["mode"] = config.mode

        Task { @MainActor in
            await self.runAll()
            self.writeResults()
            fflush(stdout)
            Darwin.exit(0)
        }
    }

    private func writeResults() {
        results["shots"] = shotRecords
        results["loadAverageAfter"] = SystemMetrics.loadAverages()
        let filename = config.engine == "both"
            ? "\(config.tag)proof-results.json"
            : "\(config.tag)proof-results-\(config.engine).json"
        let url = config.outDir.appendingPathComponent(filename)
        if let data = try? JSONSerialization.data(withJSONObject: results, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: url, options: .atomic)
            print("Wrote results to \(url.path)")
        }
    }

    private func makeWindow(title: String, size: NSSize) -> ProofWindow {
        let win = ProofWindow(
            contentRect: NSRect(origin: NSPoint(x: 120, y: 120), size: size),
            styleMask: [.titled, .closable, .resizable],
            backing: .buffered,
            defer: false
        )
        win.isReleasedWhenClosed = false
        win.title = title
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        return win
    }

    private func mountView(_ view: NSView, in window: NSWindow) {
        let content = window.contentView!
        content.subviews.forEach { $0.removeFromSuperview() }
        view.frame = content.bounds
        view.autoresizingMask = [.width, .height]
        content.addSubview(view)
        window.layoutIfNeeded()
        window.displayIfNeeded()
        window.makeFirstResponder(view)
    }

    private func pumpRunLoop(_ seconds: Double) async {
        let ns = UInt64(max(1, (seconds * 1_000_000_000).rounded()))
        try? await Task.sleep(nanoseconds: ns)
    }

    private func waitUntil(timeout: Double = 8.0, _ condition: () -> Bool) async -> Bool {
        let deadline = CACurrentMediaTime() + timeout
        while !condition() {
            if CACurrentMediaTime() >= deadline { return false }
            try? await Task.sleep(nanoseconds: 2_000_000)
        }
        return true
    }

    private func saveCGImage(_ cg: CGImage, name: String, method: String, cols: Int, rows: Int) -> Bool {
        let rep = NSBitmapImageRep(cgImage: cg)
        guard !isUniform(rep), let png = rep.representation(using: .png, properties: [:]) else {
            print("FAIL shot \(name): uniform or invalid PNG")
            return false
        }
        let url = config.outDir.appendingPathComponent("\(config.tag)\(name).png")
        do {
            try png.write(to: url, options: .atomic)
            shotRecords.append([
                "name": "\(config.tag)\(name).png",
                "width": cg.width,
                "height": cg.height,
                "method": method,
                "cols": cols,
                "rows": rows,
            ])
            print("SHOT \(config.tag)\(name).png \(cg.width)x\(cg.height) via \(method) grid=\(cols)x\(rows)")
            return true
        } catch {
            print("FAIL write \(name): \(error)")
            return false
        }
    }

    private func captureGhostty(_ surface: GhosttySurface, view: NSView, window: NSWindow, name: String, afterMarker marker: String?, previousKey: SurfaceKey?) async -> SurfaceKey {
        let drained = await waitUntil(timeout: 8.0) {
            surface.pendingOutputByteCount == 0 && (marker == nil || surface.plainText().contains(marker!))
        }
        if !drained {
            print("WARN \(name): drain/marker timeout marker=\(marker ?? "nil") pending=\(surface.pendingOutputByteCount)")
        }
        var capturedKey = surfaceKey(for: view.layer)
        let expectedWidth = Int((view.bounds.width * window.backingScaleFactor).rounded(.down))
        let ready = await waitUntil(timeout: 5.0) {
            let key = surfaceKey(for: view.layer)
            guard key != .empty, let surf = findIOSurface(view.layer) else { return false }
            let w = IOSurfaceGetWidth(unsafeBitCast(surf, to: IOSurfaceRef.self))
            if abs(w - expectedWidth) > 4 { return false }
            if let prev = previousKey, key == prev { return false }
            capturedKey = key
            return true
        }
        if !ready {
            await pumpRunLoop(0.15)
            capturedKey = surfaceKey(for: view.layer)
        }
        await pumpRunLoop(0.08)
        capturedKey = surfaceKey(for: view.layer)
        if let surf = findIOSurface(view.layer) {
            let ci = CIImage(ioSurface: surf)
            if let cg = ciContext.createCGImage(ci, from: ci.extent) {
                _ = saveCGImage(cg, name: name, method: "iosurface", cols: surface.cols, rows: surface.rows)
                return capturedKey
            }
        }
        print("FAIL \(name): no IOSurface available")
        return capturedKey
    }

    private func captureSwiftTerm(_ surface: SwiftTermSurface, view: NSView, window: NSWindow, name: String) async {
        window.layoutIfNeeded()
        view.needsDisplay = true
        view.displayIfNeeded()
        CATransaction.flush()
        await pumpRunLoop(0.1)
        view.displayIfNeeded()
        CATransaction.flush()
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            print("FAIL \(name): no bitmapImageRep")
            return
        }
        view.cacheDisplay(in: view.bounds, to: rep)
        guard let rawCG = rep.cgImage,
              let finalRep = NSBitmapImageRep(
                  bitmapDataPlanes: nil,
                  pixelsWide: rep.pixelsWide,
                  pixelsHigh: rep.pixelsHigh,
                  bitsPerSample: 8,
                  samplesPerPixel: 4,
                  hasAlpha: true,
                  isPlanar: false,
                  colorSpaceName: .deviceRGB,
                  bytesPerRow: 0,
                  bitsPerPixel: 0
              ),
              let ctx = NSGraphicsContext(bitmapImageRep: finalRep) else {
            print("FAIL \(name): no cgImage")
            return
        }
        let cg = ctx.cgContext
        let bgColor = (view as? ToolrollTerminalNSView)?.nativeBackgroundColor.cgColor
            ?? view.layer?.backgroundColor
            ?? NSColor.textBackgroundColor.cgColor
        let pixelRect = CGRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh)
        cg.setFillColor(bgColor)
        cg.fill(pixelRect)
        cg.draw(rawCG, in: pixelRect)
        guard let composed = finalRep.cgImage else {
            print("FAIL \(name): compose failed")
            return
        }
        _ = saveCGImage(composed, name: name, method: "cacheDisplay", cols: surface.cols, rows: surface.rows)
    }

    private func runAll() async {
        let runGhostty = config.engine == "both" || config.engine == "ghostty"
        let runSwiftTerm = config.engine == "both" || config.engine == "swiftterm"
        let doShots = config.mode == "all" || config.mode == "shots"
        let doBench = config.mode == "all" || config.mode == "bench"

        if runGhostty {
            var ghosttyData: [String: Any] = [:]
            if doShots {
                ghosttyData["visualProof"] = await runGhosttyVisualProof()
            }
            if doBench {
                ghosttyData["benchmarks"] = await runGhosttyBenchmarks()
            }
            results["ghostty"] = ghosttyData
        }

        if runSwiftTerm {
            var swiftTermData: [String: Any] = [:]
            if doShots {
                swiftTermData["visualProof"] = await runSwiftTermVisualProof()
            }
            if doBench {
                swiftTermData["benchmarks"] = await runSwiftTermBenchmarks()
            }
            results["swiftTerm"] = swiftTermData
        }
    }

    private func runGhosttyVisualProof() async -> [String: Any] {
        var report: [String: Any] = [:]
        let surface = GhosttySurface(theme: .defaultDark)
        let window = makeWindow(title: "Toolroll Ghostty Proof", size: NSSize(width: 960, height: 540))
        defer {
            surface.suspendRendering()
            window.orderOut(nil)
            window.close()
        }
        results["backingScaleFactor"] = window.backingScaleFactor
        guard let view = surface.hostView else {
            report["error"] = surface.configurationIssue ?? "Missing Ghostty view"
            return report
        }
        mountView(view, in: window)
        let attached = await waitUntil(timeout: 5.0) { surface.isReadyForOutput }
        report["attached"] = attached
        guard attached else {
            report["error"] = surface.configurationIssue ?? "Ghostty surface did not attach"
            return report
        }

        let lsOutput = buildLsOutput()
        let editorScreen = buildEditorScreen()
        var lastKey: SurfaceKey? = nil

        for (themeName, theme, appearance) in [
            ("dark", TerminalSurfaceTheme.defaultDark, NSAppearance.Name.darkAqua),
            ("light", TerminalSurfaceTheme.defaultLight, NSAppearance.Name.aqua),
        ] {
            window.appearance = NSAppearance(named: appearance)
            surface.applyTheme(theme)
            window.setContentSize(NSSize(width: 960, height: 540))
            _ = await waitUntil(timeout: 4.0) { surface.cols > 110 && surface.rows > 28 }
            let wideCols = surface.cols
            let wideRows = surface.rows

            surface.feed(Data(lsOutput.utf8))
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "01-ls-color-ghostty-\(themeName)",
                                           afterMarker: "LS_PROOF_READY", previousKey: lastKey)

            surface.feed(Data(editorScreen.utf8))
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "02-editor-ghostty-\(themeName)",
                                           afterMarker: "-- INSERT --", previousKey: lastKey)

            for tick in 1...10 {
                surface.feed(Data(buildTopFrame(tick: tick, cols: surface.cols, rows: surface.rows).utf8))
                await pumpRunLoop(0.03)
            }
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "03-top-ghostty-\(themeName)",
                                           afterMarker: "TOP_FRAME_10", previousKey: lastKey)

            surface.feed(Data("\u{1b}[?1049l".utf8))
            window.setContentSize(NSSize(width: 480, height: 300))
            let shrunk = await waitUntil(timeout: 4.0) { surface.cols < wideCols && surface.rows < wideRows }
            let narrowCols = surface.cols
            let narrowRows = surface.rows
            let resizeMsg = "\u{1b}[2J\u{1b}[H\u{1b}[1;36mResize Proof\u{1b}[0m\r\n"
                + "Before: \(wideCols) x \(wideRows)\r\n"
                + "After:  \(narrowCols) x \(narrowRows)\r\n"
                + String(repeating: "─", count: max(10, narrowCols - 2)) + "\r\n"
                + "Wrapping test: 0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\r\n"
                + "RESIZE_OK_\(narrowCols)x\(narrowRows)\r\n"
            surface.feed(Data(resizeMsg.utf8))
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "04-resize-narrow-ghostty-\(themeName)",
                                           afterMarker: "RESIZE_OK_", previousKey: lastKey)
            report["resize_\(themeName)"] = [
                "shrunk": shrunk, "wideCols": wideCols, "wideRows": wideRows,
                "narrowCols": narrowCols, "narrowRows": narrowRows,
            ]

            window.setContentSize(NSSize(width: 960, height: 540))
            _ = await waitUntil(timeout: 4.0) { surface.cols >= wideCols - 2 }

            surface.feed(Data("\u{1b}[2J\u{1b}[H".utf8))
            var history = ""
            for i in 1...120 {
                let tag = (i % 15 == 0) ? " \u{1b}[33mFIND_NEEDLE\u{1b}[0m" : ""
                history += String(format: "line %03d  build log output%@\r\n", i, tag)
            }
            history += "FIND_READY  FIND_NEEDLE\r\n"
            surface.feed(Data(history.utf8))
            _ = await waitUntil(timeout: 4.0) {
                surface.pendingOutputByteCount == 0 && surface.plainText().contains("FIND_READY")
            }
            surface.showFindBar()
            await pumpRunLoop(0.1)
            let findStarted = (view as? AppTerminalView)?.performBindingAction("search:FIND_NEEDLE") ?? false
            await pumpRunLoop(0.15)
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "05-find-ghostty-\(themeName)",
                                           afterMarker: "FIND_READY", previousKey: nil)
            _ = (view as? AppTerminalView)?.performBindingAction("end_search")
            report["find_\(themeName)"] = ["started": findStarted, "scrollbackCount": surface.scrollbackCount]

            var leakedInputs: [String] = []
            var leakedReplies: [String] = []
            surface.onUserInput = { leakedInputs.append($0) }
            surface.onProtocolResponse = { leakedReplies.append($0) }
            surface.isControlling = true
            let clipboardBefore = NSPasteboard.general.changeCount
            surface.clear()
            let replayPayload = "\u{1b}[c\u{1b}[>c\u{1b}[5n\u{1b}[6n\u{1b}[21t\u{1b}]10;?\u{7}\u{1b}]11;?\u{7}"
                + "\u{1b}]52;c;cHduZWQ=\u{7}\u{1b}]52;c;?\u{7}\u{1b}]5522;type=write;cHduZWQ=\u{1b}\\"
                + "\u{1b}[2J\u{1b}[H\u{1b}[1;32mReattach Replay Verified (\(themeName))\u{1b}[0m\r\n"
                + "Restored snapshot after detach:\r\n"
                + "  \u{1b}[32m✓\u{1b}[0m DA / DSR / OSC 10 / OSC 11 queries suppressed\r\n"
                + "  \u{1b}[32m✓\u{1b}[0m OSC 52 & OSC 5522 clipboard denied\r\n"
                + "  \u{1b}[34m●\u{1b}[0m Session ready: REPLAY_OK_\(themeName)\r\n$ "
            surface.receiveReplay(Data(replayPayload.utf8))
            lastKey = await captureGhostty(surface, view: view, window: window,
                                           name: "06-reattach-replay-ghostty-\(themeName)",
                                           afterMarker: "REPLAY_OK_\(themeName)", previousKey: lastKey)
            await pumpRunLoop(0.1)
            let clipboardAfter = NSPasteboard.general.changeCount
            report["reattachSecurity_\(themeName)"] = [
                "leakedInputs": leakedInputs.count,
                "leakedReplies": leakedReplies.count,
                "clipboardBlocked": clipboardBefore == clipboardAfter,
                "pasteLeakedToScreen": surface.plainText().contains("cHduZWQ"),
            ]
            surface.onUserInput = nil
            surface.onProtocolResponse = nil
        }

        return report
    }

    private func runSwiftTermVisualProof() async -> [String: Any] {
        var report: [String: Any] = [:]
        let surface = SwiftTermSurface(cols: 110, rows: 32, theme: .defaultDark)
        let window = makeWindow(title: "Toolroll SwiftTerm Proof", size: NSSize(width: 960, height: 540))
        defer {
            surface.suspendRendering()
            window.orderOut(nil)
            window.close()
        }
        guard let view = surface.hostView else {
            report["error"] = "Missing SwiftTerm view"
            return report
        }
        mountView(view, in: window)
        await pumpRunLoop(0.2)

        let lsOutput = buildLsOutput()
        let editorScreen = buildEditorScreen()

        for (themeName, theme, appearance) in [
            ("dark", TerminalSurfaceTheme.defaultDark, NSAppearance.Name.darkAqua),
            ("light", TerminalSurfaceTheme.defaultLight, NSAppearance.Name.aqua),
        ] {
            window.appearance = NSAppearance(named: appearance)
            surface.applyTheme(theme)
            surface.clear()
            surface.feed(Data(lsOutput.utf8))
            await captureSwiftTerm(surface, view: view, window: window, name: "01-ls-color-swiftterm-\(themeName)")

            surface.feed(Data(editorScreen.utf8))
            await captureSwiftTerm(surface, view: view, window: window, name: "02-editor-swiftterm-\(themeName)")

            surface.feed(Data(buildTopFrame(tick: 10, cols: surface.cols, rows: surface.rows).utf8))
            await captureSwiftTerm(surface, view: view, window: window, name: "03-top-swiftterm-\(themeName)")
            surface.feed(Data("\u{1b}[?1049l".utf8))
        }
        report["ok"] = true
        return report
    }

    private func runGhosttyBenchmarks() async -> [String: Any] {
        var bench: [String: Any] = [:]
        let surface = GhosttySurface(theme: .defaultDark)
        let window = makeWindow(title: "Toolroll Ghostty Benchmark", size: NSSize(width: 960, height: 540))
        defer {
            surface.suspendRendering()
            window.orderOut(nil)
            window.close()
        }
        guard let view = surface.hostView else {
            bench["error"] = surface.configurationIssue ?? "Missing Ghostty view"
            return bench
        }
        mountView(view, in: window)
        guard await waitUntil(timeout: 5.0, { surface.isReadyForOutput }) else {
            bench["error"] = "Ghostty surface did not attach"
            return bench
        }
        await pumpRunLoop(0.3)
        bench["idleFootprintMB"] = SystemMetrics.footprintMB()

        var frameTimes: [Double] = []
        var lastObservedKey = surfaceKey(for: view.layer)
        activeFrameHandler = nil
        let watcher = Timer(timeInterval: 0.001, repeats: true) { [weak self, weak view] _ in
            MainActor.assumeIsolated {
                guard let self, let view else { return }
                let key = surfaceKey(for: view.layer)
                if key != .empty && key != lastObservedKey {
                    lastObservedKey = key
                    let t = CACurrentMediaTime()
                    frameTimes.append(t)
                    self.activeFrameHandler?(t)
                }
            }
        }
        RunLoop.main.add(watcher, forMode: .common)
        defer {
            watcher.invalidate()
            activeFrameHandler = nil
        }

        var catRuns: [[String: Any]] = []
        for run in 1...3 {
            surface.clear()
            await pumpRunLoop(0.1)
            let payload = build20MBPayload(run: run)
            let marker = "PROOF_CAT_END_\(run)"
            let startKey = surfaceKey(for: view.layer)
            let f0 = frameTimes.count
            let cpu0 = SystemMetrics.cpuSeconds()
            var peakMem = SystemMetrics.footprintMB()
            let t0 = CACurrentMediaTime()

            let chunkSize = 65536
            var off = 0
            while off < payload.count {
                let end = min(payload.count, off + chunkSize)
                surface.feed(payload[off..<end])
                off = end
                if off % (chunkSize * 16) == 0 {
                    peakMem = max(peakMem, SystemMetrics.footprintMB())
                }
            }
            let tFed = CACurrentMediaTime()
            let drained = await waitUntil(timeout: 30.0) {
                peakMem = max(peakMem, SystemMetrics.footprintMB())
                return surface.pendingOutputByteCount == 0
            }
            let tParsed = CACurrentMediaTime()
            let markerVisible = await waitUntil(timeout: 5.0) {
                surface.plainText().contains(marker)
            }
            let presented = await waitUntil(timeout: 2.0) {
                surfaceKey(for: view.layer) != startKey
            }
            let tPresented = CACurrentMediaTime()
            let cpuDelta = SystemMetrics.cpuSeconds() - cpu0
            let wallParsed = max(0.0001, tParsed - t0)
            let wallPresented = max(0.0001, tPresented - t0)
            let frames = frameTimes.count - f0
            catRuns.append([
                "run": run,
                "bytes": payload.count,
                "feedSeconds": tFed - t0,
                "parsedSeconds": wallParsed,
                "presentedSeconds": wallPresented,
                "MBpsParsed": Double(payload.count) / wallParsed / 1e6,
                "MBpsPresented": Double(payload.count) / wallPresented / 1e6,
                "cpuSeconds": cpuDelta,
                "cpuPercent": (cpuDelta / wallPresented) * 100.0,
                "peakFootprintMB": max(peakMem, SystemMetrics.footprintMB()),
                "framesPresented": frames,
                "drained": drained,
                "presented": presented,
                "endMarkerVisible": markerVisible,
            ])
            print(String(format: "Ghostty cat20MB run %d: %.1f MB/s parsed, %.1f MB/s presented, CPU=%.1f%%, peak=%.1fMB, marker=%@",
                         run, Double(payload.count) / wallParsed / 1e6,
                         Double(payload.count) / wallPresented / 1e6,
                         (cpuDelta / wallPresented) * 100.0,
                         max(peakMem, SystemMetrics.footprintMB()),
                         markerVisible ? "ok" : "MISS"))
        }
        bench["cat20MB"] = catRuns

        surface.clear()
        await pumpRunLoop(0.1)
        let topDuration = 3.0
        let fTop0 = frameTimes.count
        let cpuTop0 = SystemMetrics.cpuSeconds()
        var topPeakMem = SystemMetrics.footprintMB()
        let topStart = CACurrentMediaTime()
        var topTick = 0
        while CACurrentMediaTime() - topStart < topDuration {
            topTick += 1
            surface.feed(Data(buildTopFrame(tick: topTick, cols: surface.cols, rows: surface.rows).utf8))
            topPeakMem = max(topPeakMem, SystemMetrics.footprintMB())
            await pumpRunLoop(1.0 / 60.0)
        }
        let topWall = CACurrentMediaTime() - topStart
        let topCpu = SystemMetrics.cpuSeconds() - cpuTop0
        let topFrames = Array(frameTimes[fTop0...])
        var intervals: [Double] = []
        if topFrames.count > 1 {
            for i in 1..<topFrames.count {
                intervals.append((topFrames[i] - topFrames[i - 1]) * 1000.0)
            }
            intervals.sort()
        }
        bench["topCadence"] = [
            "wallSeconds": topWall,
            "ticksFed": topTick,
            "framesPresented": topFrames.count,
            "fps": Double(topFrames.count) / topWall,
            "frameIntervalMs_p50": SystemMetrics.percentile(intervals, 0.50),
            "frameIntervalMs_p95": SystemMetrics.percentile(intervals, 0.95),
            "frameIntervalMs_max": intervals.last ?? 0,
            "cpuPercent": (topCpu / topWall) * 100.0,
            "peakFootprintMB": topPeakMem,
        ]
        print(String(format: "Ghostty top cadence: %.1f fps (%d frames / %.2fs), interval p50=%.1fms p95=%.1fms, CPU=%.1f%%",
                     Double(topFrames.count) / topWall, topFrames.count, topWall,
                     SystemMetrics.percentile(intervals, 0.50), SystemMetrics.percentile(intervals, 0.95),
                     (topCpu / topWall) * 100.0))

        surface.clear()
        await pumpRunLoop(0.15)
        let pty = LoopbackPTY()
        if let pty {
            defer { pty.close() }
            surface.isControlling = true
            window.forceKey = true
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            window.makeFirstResponder(view)
            await pumpRunLoop(0.15)
            _ = await waitUntil(timeout: 2.0) { surface.isReadyForOutput && surface.hasInputFocus }

            @MainActor final class LatencyBox {
                var echoLatencies: [Double] = []
                var frameLatencies: [Double] = []
                var currentT0 = 0.0
                var expectingEcho = false
                var echoArrived = false
                var frameArrived = false
            }
            let box = LatencyBox()

            surface.onUserInput = { text in
                pty.write(text)
            }
            pty.start { data, tEcho in
                Task { @MainActor in
                    surface.feed(data)
                    if box.expectingEcho && !box.echoArrived {
                        box.echoArrived = true
                        box.echoLatencies.append((tEcho - box.currentT0) * 1000.0)
                    }
                }
            }
            activeFrameHandler = { tFrame in
                if box.expectingEcho && box.echoArrived && !box.frameArrived && surface.pendingOutputByteCount == 0 {
                    box.frameArrived = true
                    box.frameLatencies.append((tFrame - box.currentT0) * 1000.0)
                }
            }

            let sampleCount = 200
            var consecutiveTimeouts = 0
            for i in 0..<sampleCount {
                if i % 50 == 0 {
                    surface.feed(Data("\u{1b}[2J\u{1b}[H$ ".utf8))
                    await pumpRunLoop(0.04)
                }
                box.expectingEcho = false
                box.echoArrived = false
                box.frameArrived = false
                let ch = String(UnicodeScalar(97 + (i % 26))!)
                guard let ev = NSEvent.keyEvent(
                    with: .keyDown,
                    location: .zero,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber,
                    context: nil,
                    characters: ch,
                    charactersIgnoringModifiers: ch,
                    isARepeat: false,
                    keyCode: 0
                ) else { continue }
                box.currentT0 = CACurrentMediaTime()
                box.expectingEcho = true
                view.keyDown(with: ev)
                let ok = await waitUntil(timeout: 0.3) { box.frameArrived }
                box.expectingEcho = false
                if ok {
                    consecutiveTimeouts = 0
                } else {
                    consecutiveTimeouts += 1
                    if consecutiveTimeouts >= 5 {
                        print("WARN Ghostty latency aborted after 5 timeouts: hasFocus=\(surface.hasInputFocus) ready=\(surface.isReadyForOutput) echoArrived=\(box.echoArrived) bytesOut=\(pty.bytesOut) bytesIn=\(pty.bytesIn)")
                        break
                    }
                }
                await pumpRunLoop(0.012)
            }
            activeFrameHandler = nil
            surface.onUserInput = nil
            box.echoLatencies.sort()
            box.frameLatencies.sort()
            bench["keyLatencyMs"] = [
                "requested": sampleCount,
                "samples": box.frameLatencies.count,
                "min": box.frameLatencies.first ?? 0,
                "p50": SystemMetrics.percentile(box.frameLatencies, 0.50),
                "p95": SystemMetrics.percentile(box.frameLatencies, 0.95),
                "p99": SystemMetrics.percentile(box.frameLatencies, 0.99),
                "max": box.frameLatencies.last ?? 0,
                "echoP50": SystemMetrics.percentile(box.echoLatencies, 0.50),
                "echoP95": SystemMetrics.percentile(box.echoLatencies, 0.95),
            ]
            print(String(format: "Ghostty key->frame (%d samples): min=%.2fms p50=%.2fms p95=%.2fms p99=%.2fms max=%.2fms",
                         box.frameLatencies.count,
                         box.frameLatencies.first ?? 0,
                         SystemMetrics.percentile(box.frameLatencies, 0.50),
                         SystemMetrics.percentile(box.frameLatencies, 0.95),
                         SystemMetrics.percentile(box.frameLatencies, 0.99),
                         box.frameLatencies.last ?? 0))
        }

        return bench
    }

    private func runSwiftTermBenchmarks() async -> [String: Any] {
        var bench: [String: Any] = [:]
        let surface = SwiftTermSurface(cols: 110, rows: 32, theme: .defaultDark)
        let window = makeWindow(title: "Toolroll SwiftTerm Benchmark", size: NSSize(width: 960, height: 540))
        defer {
            surface.suspendRendering()
            window.orderOut(nil)
            window.close()
        }
        guard let tv = surface.swiftTermView else {
            bench["error"] = "Missing SwiftTerm view"
            return bench
        }
        mountView(tv, in: window)
        await pumpRunLoop(0.3)
        bench["idleFootprintMB"] = SystemMetrics.footprintMB()

        var catRuns: [[String: Any]] = []
        for run in 1...3 {
            surface.clear()
            await pumpRunLoop(0.1)
            let payload = build20MBPayload(run: run)
            let marker = "PROOF_CAT_END_\(run)"
            let cpu0 = SystemMetrics.cpuSeconds()
            var peakMem = SystemMetrics.footprintMB()
            let t0 = CACurrentMediaTime()

            let chunkSize = 65536
            var off = 0
            while off < payload.count {
                let end = min(payload.count, off + chunkSize)
                surface.feed(payload[off..<end])
                off = end
                if off % (chunkSize * 16) == 0 {
                    peakMem = max(peakMem, SystemMetrics.footprintMB())
                }
            }
            let tParsed = CACurrentMediaTime()
            tv.displayIfNeeded()
            CATransaction.flush()
            let tPresented = CACurrentMediaTime()
            let markerVisible = surface.plainText().contains(marker)
            let cpuDelta = SystemMetrics.cpuSeconds() - cpu0
            let wallParsed = max(0.0001, tParsed - t0)
            let wallPresented = max(0.0001, tPresented - t0)
            catRuns.append([
                "run": run,
                "bytes": payload.count,
                "parsedSeconds": wallParsed,
                "presentedSeconds": wallPresented,
                "MBpsParsed": Double(payload.count) / wallParsed / 1e6,
                "MBpsPresented": Double(payload.count) / wallPresented / 1e6,
                "cpuSeconds": cpuDelta,
                "cpuPercent": (cpuDelta / wallPresented) * 100.0,
                "peakFootprintMB": max(peakMem, SystemMetrics.footprintMB()),
                "endMarkerVisible": markerVisible,
            ])
            print(String(format: "SwiftTerm cat20MB run %d: %.1f MB/s parsed, %.1f MB/s presented, CPU=%.1f%%, peak=%.1fMB, marker=%@",
                         run, Double(payload.count) / wallParsed / 1e6,
                         Double(payload.count) / wallPresented / 1e6,
                         (cpuDelta / wallPresented) * 100.0,
                         max(peakMem, SystemMetrics.footprintMB()),
                         markerVisible ? "ok" : "MISS"))
        }
        bench["cat20MB"] = catRuns

        surface.clear()
        await pumpRunLoop(0.1)
        let topDuration = 3.0
        let cpuTop0 = SystemMetrics.cpuSeconds()
        var topPeakMem = SystemMetrics.footprintMB()
        let topStart = CACurrentMediaTime()
        var topTimes: [Double] = []
        var topTick = 0
        while CACurrentMediaTime() - topStart < topDuration {
            topTick += 1
            surface.feed(Data(buildTopFrame(tick: topTick, cols: surface.cols, rows: surface.rows).utf8))
            tv.displayIfNeeded()
            CATransaction.flush()
            topTimes.append(CACurrentMediaTime())
            topPeakMem = max(topPeakMem, SystemMetrics.footprintMB())
            await pumpRunLoop(1.0 / 60.0)
        }
        let topWall = CACurrentMediaTime() - topStart
        let topCpu = SystemMetrics.cpuSeconds() - cpuTop0
        var intervals: [Double] = []
        if topTimes.count > 1 {
            for i in 1..<topTimes.count {
                intervals.append((topTimes[i] - topTimes[i - 1]) * 1000.0)
            }
            intervals.sort()
        }
        bench["topCadence"] = [
            "wallSeconds": topWall,
            "ticksFed": topTick,
            "framesPresented": topTimes.count,
            "fps": Double(topTimes.count) / topWall,
            "frameIntervalMs_p50": SystemMetrics.percentile(intervals, 0.50),
            "frameIntervalMs_p95": SystemMetrics.percentile(intervals, 0.95),
            "frameIntervalMs_max": intervals.last ?? 0,
            "cpuPercent": (topCpu / topWall) * 100.0,
            "peakFootprintMB": topPeakMem,
        ]
        print(String(format: "SwiftTerm top cadence: %.1f fps (%d frames / %.2fs), interval p50=%.1fms p95=%.1fms, CPU=%.1f%%",
                     Double(topTimes.count) / topWall, topTimes.count, topWall,
                     SystemMetrics.percentile(intervals, 0.50), SystemMetrics.percentile(intervals, 0.95),
                     (topCpu / topWall) * 100.0))

        surface.clear()
        await pumpRunLoop(0.15)
        if let pty = LoopbackPTY() {
            defer { pty.close() }
            surface.isControlling = true
            window.forceKey = true
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            window.makeFirstResponder(tv)
            await pumpRunLoop(0.15)

            @MainActor final class SwiftTermLatencyBox {
                var echoLatencies: [Double] = []
                var frameLatencies: [Double] = []
                var currentT0 = 0.0
                var expectingEcho = false
                var doneSample = false
            }
            let box = SwiftTermLatencyBox()

            surface.onUserInput = { text in
                pty.write(text)
            }
            pty.start { data, tEcho in
                Task { @MainActor in
                    surface.feed(data)
                    if box.expectingEcho && !box.doneSample {
                        box.echoLatencies.append((tEcho - box.currentT0) * 1000.0)
                        tv.displayIfNeeded()
                        CATransaction.flush()
                        let tFrame = CACurrentMediaTime()
                        box.frameLatencies.append((tFrame - box.currentT0) * 1000.0)
                        box.doneSample = true
                    }
                }
            }

            let sampleCount = 200
            for i in 0..<sampleCount {
                if i % 50 == 0 {
                    surface.feed(Data("\u{1b}[2J\u{1b}[H$ ".utf8))
                    tv.displayIfNeeded()
                    await pumpRunLoop(0.02)
                }
                box.expectingEcho = false
                box.doneSample = false
                let ch = String(UnicodeScalar(97 + (i % 26))!)
                guard let ev = NSEvent.keyEvent(
                    with: .keyDown,
                    location: .zero,
                    modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: window.windowNumber,
                    context: nil,
                    characters: ch,
                    charactersIgnoringModifiers: ch,
                    isARepeat: false,
                    keyCode: 0
                ) else { continue }
                box.currentT0 = CACurrentMediaTime()
                box.expectingEcho = true
                tv.dispatchUserKeyDown(ev)
                _ = await waitUntil(timeout: 0.5) { box.doneSample }
                box.expectingEcho = false
                await pumpRunLoop(0.012)
            }
            surface.onUserInput = nil
            box.echoLatencies.sort()
            box.frameLatencies.sort()
            bench["keyLatencyMs"] = [
                "requested": sampleCount,
                "samples": box.frameLatencies.count,
                "min": box.frameLatencies.first ?? 0,
                "p50": SystemMetrics.percentile(box.frameLatencies, 0.50),
                "p95": SystemMetrics.percentile(box.frameLatencies, 0.95),
                "p99": SystemMetrics.percentile(box.frameLatencies, 0.99),
                "max": box.frameLatencies.last ?? 0,
                "echoP50": SystemMetrics.percentile(box.echoLatencies, 0.50),
                "echoP95": SystemMetrics.percentile(box.echoLatencies, 0.95),
            ]
            print(String(format: "SwiftTerm key->frame (%d samples): min=%.2fms p50=%.2fms p95=%.2fms p99=%.2fms max=%.2fms",
                         box.frameLatencies.count,
                         box.frameLatencies.first ?? 0,
                         SystemMetrics.percentile(box.frameLatencies, 0.50),
                         SystemMetrics.percentile(box.frameLatencies, 0.95),
                         SystemMetrics.percentile(box.frameLatencies, 0.99),
                         box.frameLatencies.last ?? 0))
        }

        return bench
    }
}

MainActor.assumeIsolated {
    let config = ProofConfig.parse()
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let runner = ProofRunner(config: config)
    app.delegate = runner
    app.run()
}
