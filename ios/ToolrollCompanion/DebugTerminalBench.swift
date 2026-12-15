#if DEBUG && targetEnvironment(simulator)
import Darwin
import Foundation
import QuartzCore
import SwiftUI
import ToolrollCompanionCore
import UIKit

/// DEBUG Simulator-only performance harness (`--bench-terminal <terminal-id>`).
/// Drives the real production InteractiveTerminalScreen, Ghostty Metal surface, CompanionRelayClient Noise link,
/// and Mac PTY to measure:
///  1. Attach -> first frame latency (cold + 20 warm cycles)
///  2. Physical memory footprint delta (`phys_footprint`) and view deallocation across 20 open/close cycles
///  3. Key -> echo latency (p50 / p95 / p99 / max) over >= 200 independent keys (grid parse + next display frame)
enum DebugTerminalBench {
    static var targetID: String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "--bench-terminal"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    static var keyCount: Int {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "--bench-keys"), i + 1 < args.count, let n = Int(args[i + 1]), n >= 200 else {
            return 220
        }
        return n
    }

    static var cycleCount: Int {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "--bench-cycles"), i + 1 < args.count, let n = Int(args[i + 1]), n >= 1 else {
            return 20
        }
        return n
    }

    static func physFootprintBytes() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return kr == KERN_SUCCESS ? info.phys_footprint : 0
    }
}

@MainActor
private final class DisplayFrameWaiter: NSObject {
    private var link: CADisplayLink?
    private var continuation: CheckedContinuation<Void, Never>?

    func waitNextFrame() async {
        await withCheckedContinuation { cont in
            self.continuation = cont
            let dl = CADisplayLink(target: self, selector: #selector(step))
            dl.add(to: .main, forMode: .common)
            self.link = dl
        }
    }

    @objc private func step() {
        link?.invalidate()
        link = nil
        let cont = continuation
        continuation = nil
        cont?.resume()
    }
}

private final class WeakViewBox {
    weak var view: InteractiveGhosttyView?
    init(_ view: InteractiveGhosttyView) { self.view = view }
}

private struct BenchSummary: Encodable {
    struct Stats: Encodable {
        let count: Int
        let minMs: Double
        let p50Ms: Double
        let p95Ms: Double
        let p99Ms: Double
        let maxMs: Double
        let meanMs: Double

        static func from(_ samples: [Double]) -> Stats {
            guard !samples.isEmpty else {
                return Stats(count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0)
            }
            let sorted = samples.sorted()
            func pct(_ p: Double) -> Double {
                let idx = min(sorted.count - 1, max(0, Int(ceil(p * Double(sorted.count))) - 1))
                return (sorted[idx] * 100).rounded() / 100
            }
            let mean = sorted.reduce(0, +) / Double(sorted.count)
            return Stats(
                count: sorted.count,
                minMs: (sorted.first! * 100).rounded() / 100,
                p50Ms: pct(0.50),
                p95Ms: pct(0.95),
                p99Ms: pct(0.99),
                maxMs: (sorted.last! * 100).rounded() / 100,
                meanMs: (mean * 100).rounded() / 100
            )
        }
    }

    let environment: String
    let osVersion: String
    let deviceModel: String
    let screenScale: Double
    let columns: Int
    let rows: Int
    let coldAttachFirstFrameMs: Double
    let attachToReady: Stats
    let attachToFirstFrame: Stats
    let keyToGrid: Stats
    let keyToFrame: Stats
    let lostKeys: Int
    let duplicateKeys: Int
    let cycles: Int
    let deallocatedViews: Int
    let baselineWarmMiB: Double
    let peakOpenMiB: Double
    let afterCyclesClosedMiB: Double
    let memoryDeltaMiB: Double
    let error: String?
}

@MainActor
struct DebugTerminalBenchView: View {
    @Bindable var appState: CompanionAppState
    let terminalID: String

    @State private var mountedCycle: Int? = nil
    @State private var statusText = "Preparing simulator benchmark…"
    @State private var resultJSON: String? = nil

    var body: some View {
        NavigationStack {
            ZStack {
                if let cycle = mountedCycle {
                    InteractiveTerminalScreen(
                        store: appState.phoneTerminals,
                        sessionID: terminalID,
                        direction: .fullWidth
                    )
                    .id(cycle)
                } else {
                    VStack(spacing: 12) {
                        Text(statusText)
                            .font(.headline)
                            .multilineTextAlignment(.center)
                        if let resultJSON {
                            Text("Benchmark complete")
                                .accessibilityIdentifier("terminal.bench.done")
                            ScrollView {
                                Text(resultJSON)
                                    .font(.caption.monospaced())
                                    .accessibilityIdentifier("terminal.bench.result")
                                    .accessibilityValue(resultJSON)
                            }
                        }
                    }
                    .padding()
                }
            }
        }
        .task {
            await runBench()
        }
    }

    private func elapsedMs(since start: ContinuousClock.Instant) -> Double {
        let d = start.duration(to: .now)
        return Double(d.components.seconds) * 1000.0 + Double(d.components.attoseconds) / 1e15
    }

    private func toMiB(_ bytes: UInt64) -> Double {
        ((Double(bytes) / (1024.0 * 1024.0)) * 100).rounded() / 100
    }

    private func waitUntil(timeoutSeconds: Double = 15, _ check: () -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(timeoutSeconds)
        while ContinuousClock.now < deadline {
            if check() { return true }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return check()
    }

    private func openAndMeasureAttach(cycle: Int, store: PhoneTerminalStore) async -> (readyMs: Double, frameMs: Double, view: InteractiveGhosttyView?)? {
        let t0 = ContinuousClock.now
        mountedCycle = cycle
        var readyAt: ContinuousClock.Instant?
        var mountedView: InteractiveGhosttyView?
        let attached = await waitUntil(timeoutSeconds: 20) {
            guard let surface = store.activeSurface, surface.mountedID == terminalID else { return false }
            if surface.onBenchAttachReady == nil {
                surface.onBenchAttachReady = { view in
                    if readyAt == nil {
                        readyAt = .now
                        mountedView = view
                    }
                }
            }
            if surface.attachment != nil, let view = surface.view, readyAt == nil {
                readyAt = .now
                mountedView = view
            }
            return readyAt != nil
        }
        guard attached, let readyAt, let view = mountedView else { return nil }
        _ = view.session.waitForPendingOutput()
        let readyMs = Double(t0.duration(to: readyAt).components.seconds) * 1000.0 + Double(t0.duration(to: readyAt).components.attoseconds) / 1e15
        let waiter = DisplayFrameWaiter()
        await waiter.waitNextFrame()
        let frameMs = elapsedMs(since: t0)
        return (readyMs, frameMs, view)
    }

    private func closeSurface(store: PhoneTerminalStore) async {
        mountedCycle = nil
        _ = await waitUntil(timeoutSeconds: 5) { store.activeSurface == nil }
        try? await Task.sleep(for: .milliseconds(120))
    }

    private func runBench() async {
        let store = appState.phoneTerminals
        let cycles = DebugTerminalBench.cycleCount
        let keyTarget = DebugTerminalBench.keyCount
        let scale = Double(UIScreen.main.nativeScale)
        var measuredCols = 0
        var measuredRows = 0
        var coldAttachMs = 0.0
        var attachReadySamples: [Double] = []
        var attachFrameSamples: [Double] = []
        var keyGridSamples: [Double] = []
        var keyFrameSamples: [Double] = []
        var lostKeys = 0
        var duplicateKeys = 0
        var weakViews: [WeakViewBox] = []
        var baselineWarmBytes: UInt64 = 0
        var peakOpenBytes: UInt64 = 0
        var afterCyclesClosedBytes: UInt64 = 0
        var failure: String? = nil

        do {
            statusText = "Connecting to fixture Mac…"
            if appState.connection != .connected {
                _ = await appState.reconnect(quiet: true)
            }
            let connected = await waitUntil(timeoutSeconds: 30) {
                appState.connection == .connected && appState.supportsPhoneTerminals
            }
            guard connected else { throw NSError(domain: "Bench", code: 1, userInfo: [NSLocalizedDescriptionKey: "App did not connect with terminals.v1"]) }

            await store.refresh()
            guard store.session(id: terminalID) != nil else {
                throw NSError(domain: "Bench", code: 2, userInfo: [NSLocalizedDescriptionKey: "Target terminal \(terminalID) not listed"])
            }

            // Phase 1: 2 warm-up cycles (cycle 0 captures cold connected attach) + 20 measured open/close cycles.
            statusText = "Warming up renderer…"
            for w in 0..<2 {
                guard let m = await openAndMeasureAttach(cycle: w + 1, store: store) else {
                    throw NSError(domain: "Bench", code: 3, userInfo: [NSLocalizedDescriptionKey: "Warm-up attach \(w) timed out"])
                }
                if w == 0 { coldAttachMs = (m.frameMs * 100).rounded() / 100 }
                await closeSurface(store: store)
            }
            try? await Task.sleep(for: .milliseconds(250))
            baselineWarmBytes = DebugTerminalBench.physFootprintBytes()
            peakOpenBytes = baselineWarmBytes

            statusText = "Running \(cycles) open/close cycles…"
            for c in 0..<cycles {
                guard let m = await openAndMeasureAttach(cycle: 100 + c, store: store), let view = m.view else {
                    throw NSError(domain: "Bench", code: 4, userInfo: [NSLocalizedDescriptionKey: "Attach cycle \(c) timed out"])
                }
                attachReadySamples.append(m.readyMs)
                attachFrameSamples.append(m.frameMs)
                peakOpenBytes = max(peakOpenBytes, DebugTerminalBench.physFootprintBytes())
                weakViews.append(WeakViewBox(view))
                await closeSurface(store: store)
            }
            try? await Task.sleep(for: .milliseconds(250))
            afterCyclesClosedBytes = DebugTerminalBench.physFootprintBytes()

            // Phase 2: Key -> echo latency over 20 warm-up + keyTarget (>= 200) independent keys.
            statusText = "Running key-to-echo latency benchmark…"
            guard let live = await openAndMeasureAttach(cycle: 999, store: store),
                  let view = live.view,
                  let surface = store.activeSurface,
                  let session = store.session(id: terminalID) else {
                throw NSError(domain: "Bench", code: 5, userInfo: [NSLocalizedDescriptionKey: "Failed to open terminal for echo bench"])
            }

            let review = try await store.prepare(nil, session: session)
            _ = try await store.approve(review)
            let becameWriter = await waitUntil(timeoutSeconds: 10) {
                store.session(id: terminalID)?.owner.isThisDevice == true
            }
            guard becameWriter else {
                throw NSError(domain: "Bench", code: 6, userInfo: [NSLocalizedDescriptionKey: "Did not become controller"])
            }
            surface.focusKeyboard()
            let gridReady = await waitUntil(timeoutSeconds: 10) { view.isFirstResponder && surface.isBenchWriterReady }
            guard gridReady else {
                throw NSError(domain: "Bench", code: 7, userInfo: [NSLocalizedDescriptionKey: "Writer grid never acknowledged"])
            }
            measuredCols = surface.columns
            measuredRows = surface.rows

            // Switch remote shell to raw echo (`cat`) so each single byte echoes immediately without shell line editing.
            var setupBuffer = ""
            surface.onBenchLiveOutput = { data in
                setupBuffer += String(decoding: data, as: UTF8.self)
            }
            view.insertText("printf 'TRBENCH_GO\\n'; stty raw -echo; exec cat")
            view.insertText("\r")
            let rawReady = await waitUntil(timeoutSeconds: 10) { setupBuffer.contains("TRBENCH_GO") }
            guard rawReady else {
                throw NSError(domain: "Bench", code: 8, userInfo: [NSLocalizedDescriptionKey: "Echo fixture did not start"])
            }
            // Wait until `cat` is actually echoing raw bytes (retry probe cleanly until echo matches).
            var probeReceived = false
            surface.onBenchLiveOutput = { data in
                if data.contains(UInt8(ascii: "!")) { probeReceived = true }
            }
            let probeDeadline = ContinuousClock.now + .seconds(5)
            while !probeReceived && ContinuousClock.now < probeDeadline {
                view.insertText("!")
                let got = await waitUntil(timeoutSeconds: 0.4) { probeReceived }
                if got { break }
            }
            guard probeReceived else {
                throw NSError(domain: "Bench", code: 9, userInfo: [NSLocalizedDescriptionKey: "Raw echo probe failed"])
            }

            let alphabet = Array("abcdefghijklmnopqrstuvwxyz0123456789")
            let warmKeys = 20
            let totalKeys = warmKeys + keyTarget
            let frameWaiter = DisplayFrameWaiter()

            for k in 0..<totalKeys {
                let ch = alphabet[k % alphabet.count]
                let expectedByte = ch.asciiValue!
                var countForKey = 0
                let t0 = ContinuousClock.now
                let gotEcho: Bool = await withCheckedContinuation { cont in
                    var resumed = false
                    let timeoutTask = Task { @MainActor in
                        try? await Task.sleep(for: .seconds(5))
                        guard !resumed else { return }
                        resumed = true
                        surface.onBenchLiveOutput = nil
                        cont.resume(returning: false)
                    }
                    surface.onBenchLiveOutput = { data in
                        for b in data where b == expectedByte {
                            countForKey += 1
                        }
                        if countForKey > 0, !resumed {
                            resumed = true
                            timeoutTask.cancel()
                            cont.resume(returning: true)
                        }
                    }
                    view.insertText(String(ch))
                }
                if !gotEcho {
                    lostKeys += 1
                    continue
                }
                _ = view.session.waitForPendingOutput()
                let tGrid = ContinuousClock.now
                await frameWaiter.waitNextFrame()
                let tFrame = ContinuousClock.now
                if countForKey > 1 { duplicateKeys += (countForKey - 1) }
                if k >= warmKeys {
                    let gridMs = Double(t0.duration(to: tGrid).components.seconds) * 1000.0 + Double(t0.duration(to: tGrid).components.attoseconds) / 1e15
                    let frameMs = Double(t0.duration(to: tFrame).components.seconds) * 1000.0 + Double(t0.duration(to: tFrame).components.attoseconds) / 1e15
                    keyGridSamples.append(gridMs)
                    keyFrameSamples.append(frameMs)
                }
            }

            surface.onBenchLiveOutput = nil
            surface.release()
            await closeSurface(store: store)
        } catch {
            failure = error.localizedDescription
            await closeSurface(store: store)
        }

        let deallocated = weakViews.filter { $0.view == nil }.count
        let deltaMiB = ((Double(Int64(afterCyclesClosedBytes) - Int64(baselineWarmBytes)) / (1024.0 * 1024.0)) * 100).rounded() / 100
        let summary = BenchSummary(
            environment: "iOS Simulator (not physical device)",
            osVersion: UIDevice.current.systemVersion,
            deviceModel: UIDevice.current.model,
            screenScale: scale,
            columns: measuredCols,
            rows: measuredRows,
            coldAttachFirstFrameMs: coldAttachMs,
            attachToReady: .from(attachReadySamples),
            attachToFirstFrame: .from(attachFrameSamples),
            keyToGrid: .from(keyGridSamples),
            keyToFrame: .from(keyFrameSamples),
            lostKeys: lostKeys,
            duplicateKeys: duplicateKeys,
            cycles: cycles,
            deallocatedViews: deallocated,
            baselineWarmMiB: toMiB(baselineWarmBytes),
            peakOpenMiB: toMiB(peakOpenBytes),
            afterCyclesClosedMiB: toMiB(afterCyclesClosedBytes),
            memoryDeltaMiB: deltaMiB,
            error: failure
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let json = (try? String(decoding: encoder.encode(summary), as: UTF8.self)) ?? "{}"
        statusText = failure == nil ? "Done" : "Failed: \(failure!)"
        resultJSON = json
    }
}
#endif
