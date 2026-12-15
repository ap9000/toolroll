import XCTest

/// Repeatable iOS Simulator performance benchmark for the interactive iPhone terminal.
/// Measures on Simulator (not physical device) over real Noise loopback + real Mac PTY + real Ghostty Metal surface:
///  - key -> echo latency (p50/p95/p99 over >= 200 independent keys)
///  - attach -> first frame latency (cold + 20 warm cycles)
///  - memory delta (`phys_footprint`) and view deallocation after 20 open/close cycles
@MainActor
final class PhoneTerminalBenchUITests: JourneyCase {
    private struct BenchReport: Decodable {
        struct Stats: Decodable {
            let count: Int
            let minMs, p50Ms, p95Ms, p99Ms, maxMs, meanMs: Double
        }
        let environment: String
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

    func test00PairForBench() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal bench") }
        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let payload = try onMac { try await console.signIn(); return try await console.startPairing() }
        launch(["--pair-payload", payload])
        waitFor("Check the code on your Mac", timeout: 30)
        let pairing = try onMac { try await console.waitingPairing() }
        try onMac { try await console.confirm(pairing.id) }
        waitFor("Turn on approvals", timeout: 30)
        tap("Turn on approvals")
        waitFor("How often should approvals ask?", timeout: 30)
        tap("Continue")
        waitFor("Needs you", timeout: 30)
    }

    func test01SimulatorPerformanceBench() throws {
        guard UIDevice.current.userInterfaceIdiom == .phone else { throw XCTSkip("iPhone terminal bench") }
        let mac = try E2EMac.named("a")
        let console = MacConsole(mac)
        let terminalID = try onMac {
            try await console.signIn()
            let access = try await console.terminalAccessRows()
            if access.rows.first?.before != "control" {
                let status = try await console.setTerminalAccess(level: "control", includePassword: true)
                XCTAssertEqual(status, 200)
            }
            return try await console.startShell()
        }
        let macSocket = console.attachTerminalSocket(terminalID)
        defer {
            macSocket.close()
            _ = try? onMac { try await console.closeTerminal(terminalID) }
        }
        try onMac {
            try await macSocket.waitForRole("controller")
            try await macSocket.waitForTranscript(containing: "%")
            try await macSocket.sendInput("export PS1='studio%% '; printf '\\033[3J\\033[2J\\033[H'; for i in 1 2 3 4 5 6 7 8 9 10; do echo \"TRBENCH_SEED_LINE_$i\"; done\n")
            try await macSocket.waitForTranscript(containing: "TRBENCH_SEED_LINE_10")
            try await macSocket.releaseControl()
            try await macSocket.waitForNoController()
        }

        launch(["-approvals.unlockOnOpen.v1", "<false/>", "--bench-terminal", terminalID, "--bench-keys", "220", "--bench-cycles", "20"])
        let done = app.descendants(matching: .any)["terminal.bench.done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 240), "Simulator benchmark did not finish within 240s")

        let resultElement = app.descendants(matching: .any)["terminal.bench.result"].firstMatch
        XCTAssertTrue(resultElement.waitForExistence(timeout: 10))
        let rawJSON = (resultElement.value as? String) ?? resultElement.label
        let attachment = XCTAttachment(string: rawJSON)
        attachment.name = "phone-terminal-bench.json"
        attachment.lifetime = .keepAlways
        add(attachment)
        if let out = ProcessInfo.processInfo.environment["E2E_OUT"] {
            try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            try? rawJSON.write(to: URL(fileURLWithPath: out).appendingPathComponent("bench-results.json"), atomically: true, encoding: .utf8)
        }

        let report = try JSONDecoder().decode(BenchReport.self, from: Data(rawJSON.utf8))
        XCTAssertNil(report.error, "Benchmark reported error: \(report.error ?? "")")
        XCTAssertGreaterThanOrEqual(report.keyToFrame.count, 200, "Must measure >= 200 keys")
        XCTAssertEqual(report.lostKeys, 0, "Zero lost keys expected")
        XCTAssertEqual(report.duplicateKeys, 0, "Zero duplicate keys expected")
        XCTAssertEqual(report.attachToFirstFrame.count, 20, "Must measure 20 warm attach cycles")
        XCTAssertEqual(report.deallocatedViews, 20, "All 20 closed InteractiveGhosttyView instances must deallocate (no leak)")
    }
}
