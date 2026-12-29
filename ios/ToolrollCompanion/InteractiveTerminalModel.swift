import ToolrollCompanionCore
import Foundation
import Observation

/// Visual layout direction for the terminal screen (Direction A is recommended; Direction B is retained for prototype comparison).
enum TerminalVisualDirection: String, Hashable, Sendable {
    case fullWidth
    case insetWorkspace
}

enum TerminalProgram: String, Hashable, Sendable {
    case shell
    case claudeCode
    case codex
    case gemini
    case antigravity

    var displayPrefix: String {
        switch self {
        case .shell: return "Shell"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
        case .antigravity: return "Gemini"
        }
    }

    var endedSubject: String {
        switch self {
        case .shell: return "Shell"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
        case .antigravity: return "Gemini"
        }
    }
}

enum TerminalControlOwner: Equatable, Hashable, Sendable {
    case thisDevice(locksAt: Date)
    case anotherDevice(name: String?)
    case none

    var isThisDevice: Bool {
        if case .thisDevice = self { return true }
        return false
    }

    var isAnotherDevice: Bool {
        if case .anotherDevice = self { return true }
        return false
    }

    var detailsLabel: String {
        switch self {
        case .thisDevice: return "This iPhone"
        case .anotherDevice(let name): return name ?? "Another device"
        case .none: return "No one"
        }
    }

    var locksAt: Date? {
        if case .thisDevice(let date) = self { return date }
        return nil
    }
}

enum TerminalConnectionState: Equatable, Hashable, Sendable {
    case connecting
    case connected
    case reconnecting
    case inputStopped(reconnecting: Bool)
    case inputLocked
    case ended(exitCode: Int?, signal: Int?)

    var isLiveConnected: Bool {
        self == .connected
    }

    var isEnded: Bool {
        if case .ended = self { return true }
        return false
    }

    var showsReconnectingSubtitle: Bool {
        switch self {
        case .reconnecting: return true
        case .inputStopped(let reconnecting): return reconnecting
        default: return false
        }
    }

    var showsConnectingSubtitle: Bool {
        self == .connecting
    }
}

struct TerminalProjectOption: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let commitShort: String
    let commitFull: String
}

struct InteractiveTerminalSession: Identifiable, Hashable, Sendable {
    let id: String
    let shortID: String
    let program: TerminalProgram
    var macName: String
    let projectID: String
    let projectName: String
    let branch: String
    let taskID: String?
    let taskTitle: String?
    let runNumber: Int?
    let commitShort: String
    let commitFull: String
    let commitIsResult: Bool
    var owner: TerminalControlOwner
    var canControl: Bool
    let startedAt: Date
    var shortened = false
    var isAlternateScreen: Bool
    var connectionState: TerminalConnectionState
    var initialANSI: String

    var title: String {
        "\(program.displayPrefix) \(shortID)"
    }

    var detailLine: String {
        if let taskTitle, let runNumber {
            return "\(taskTitle), run \(runNumber)"
        }
        return branch
    }

    var accessibilityOwnerSummary: String? {
        guard canControl else { return nil }
        switch owner {
        case .thisDevice: return "Controlled by this iPhone"
        case .anotherDevice: return "Another device has control"
        case .none: return "Available to control"
        }
    }

    func endedMessage() -> String? {
        guard case .ended(let code, let signal) = connectionState else { return nil }
        let subject = program.endedSubject
        if let signal {
            return "\(subject) ended by signal \(signal)."
        }
        if let code, code != 0 {
            return "\(subject) exited with code \(code)."
        }
        if program == .shell {
            return "Shell ended"
        }
        return "Terminal ended"
    }
}

struct NewShellTarget: Identifiable, Hashable, Sendable {
    let id: String
    let macName: String
    let project: TerminalProjectOption
    let taskID: String?
    let taskTitle: String?
    let runNumber: Int?
    let commitShort: String
    let commitFull: String
    let commitIsResult: Bool
    let isTaskStart: Bool

    var commitLabel: String {
        if !isTaskStart { return "Project commit" }
        return commitIsResult ? "Result commit" : "Starting commit"
    }

    var copyExplanation: String {
        isTaskStart ? "Opens a separate copy." : "Opens a new worktree."
    }

    static func project(_ project: TerminalProjectOption, macName: String) -> NewShellTarget {
        NewShellTarget(
            id: "project:\(project.id)",
            macName: macName,
            project: project,
            taskID: nil,
            taskTitle: nil,
            runNumber: nil,
            commitShort: project.commitShort,
            commitFull: project.commitFull,
            commitIsResult: false,
            isTaskStart: false
        )
    }

    static func task(
        macName: String,
        project: TerminalProjectOption,
        taskID: String,
        taskTitle: String,
        runNumber: Int,
        commitShort: String,
        commitFull: String,
        commitIsResult: Bool
    ) -> NewShellTarget {
        NewShellTarget(
            id: "task:\(taskID)#\(runNumber)",
            macName: macName,
            project: project,
            taskID: taskID,
            taskTitle: taskTitle,
            runNumber: runNumber,
            commitShort: commitShort,
            commitFull: commitFull,
            commitIsResult: commitIsResult,
            isTaskStart: true
        )
    }
}

// MARK: - Demo Fixtures & Store (DEMO MODE ONLY)

/// Canned ANSI fixtures for the iPhone terminal design prototype.
/// Uses standard 16 ANSI color codes so light and dark themes retain >= 4.5:1 contrast.
enum DemoTerminalFixtures {
    /// Only the standalone fixture grid receives this responder. It has no client or PTY.
    static func response(to key: String) -> Data {
        guard key.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { return Data() }
        return Data(key.utf8)
    }

    private static let reset = "\u{1b}[0m"
    private static let bold = "\u{1b}[1m"
    private static let dim = "\u{1b}[2m"
    private static let red = "\u{1b}[31m"
    private static let green = "\u{1b}[32m"
    private static let yellow = "\u{1b}[33m"
    private static let blue = "\u{1b}[34m"
    private static let magenta = "\u{1b}[35m"
    private static let cyan = "\u{1b}[36m"
    private static let invert = "\u{1b}[7m"

    private static func prompt(_ dir: String = "~/Atlas") -> String {
        "\(blue)\(dir)\(reset) \(dim)%\(reset) "
    }

    /// Primary Atlas shell: rich scrollback with colored git diff above, crisp git status + diff stat + prompt at live edge.
    /// Designed to stay clean at ~49 columns (Menlo / SF Mono 13 pt on iPhone 17 Pro) with zero awkward mid-word wraps.
    static var atlasShellANSI: String {
        let lines: [String] = [
            "\(prompt())git diff Export.swift",
            "\(bold)diff --git a/Export.swift b/Export.swift\(reset)",
            "\(dim)index 8b40f1a..e2a07bd 100644\(reset)",
            "\(dim)--- a/Sources/Export.swift\(reset)",
            "\(dim)+++ b/Sources/Export.swift\(reset)",
            "\(cyan)@@ -38,9 +38,14 @@ struct ExportJob {\(reset)",
            "     let originalFilename: String",
            "     func run(attempt: Int) async throws {",
            "\(red)-        let name = \"export-\\(attempt).csv\"\(reset)",
            "\(red)-        try await upload(name)\(reset)",
            "\(green)+        let name = originalFilename\(reset)",
            "\(green)+        let delay = RetryPolicy.delay(attempt)\(reset)",
            "\(green)+        if delay > 0 {\(reset)",
            "\(green)+            try await Task.sleep(for: delay)\(reset)",
            "\(green)+        }\(reset)",
            "\(green)+        try await upload(name)\(reset)",
            "     }",
            " }",
            "",
            "\(prompt())git diff Sources/RetryPolicy.swift",
            "\(cyan)@@ -12,4 +12,7 @@ enum RetryPolicy {\(reset)",
            "     static func delay(_ n: Int) -> Duration {",
            "\(red)-        .seconds(min(60, 1 << n))\(reset)",
            "\(green)+        guard n > 0 else { return .zero }\(reset)",
            "\(green)+        return .seconds(min(30, 1 << n))\(reset)",
            "     }",
            " }",
            "",
            "\(prompt())git log -3 --oneline",
            "\(yellow)e2a07bd\(reset) Keep export filename when retrying",
            "\(yellow)9c41f08\(reset) Bound retry backoff to 30 seconds",
            "\(yellow)4a28428\(reset) Add export task progress tracking",
            "",
            "\(prompt())git status --short",
            " \(red)M\(reset) Sources/Export.swift",
            " \(red)M\(reset) Sources/RetryPolicy.swift",
            "\(green)??\(reset) Tests/ExportRetryTests.swift",
            "",
            "\(prompt())git diff --stat",
            " Sources/Export.swift      | 10 \(green)++++++\(reset)\(red)----\(reset)",
            " Sources/RetryPolicy.swift |  4 \(green)+++\(reset)\(red)-\(reset)",
            " 2 files changed, 9(+), 5(-)",
            "",
            "\(prompt())swift test --filter ExportRetry",
            "\(green)Test 'ExportRetryTests' passed (4 tests)\(reset)",
            "",
            "\(prompt())"
        ]
        return lines.joined(separator: "\r\n")
    }

    /// Shorter Atlas view for writing / keyboard-up states so the live command output and prompt sit cleanly above the keyboard.
    static var atlasCompactWritingANSI: String {
        let lines: [String] = [
            "\(prompt())git diff Sources/Export.swift",
            "\(cyan)@@ -38,6 +38,10 @@ struct ExportJob {\(reset)",
            "\(red)-        let name = \"export-\\(attempt).csv\"\(reset)",
            "\(green)+        let name = originalFilename\(reset)",
            "\(green)+        let delay = RetryPolicy.delay(attempt)\(reset)",
            "         try await upload(name)",
            "",
            "\(prompt())git status --short",
            " \(red)M\(reset) Sources/Export.swift",
            " \(red)M\(reset) Sources/RetryPolicy.swift",
            "\(green)??\(reset) Tests/ExportRetryTests.swift",
            "",
            "\(prompt())git diff --stat",
            " Sources/Export.swift | 6 \(green)++++\(reset)\(red)--\(reset)",
            " 1 file changed, 4 insertions(+), 2 deletions(-)",
            "",
            "\(prompt())"
        ]
        return lines.joined(separator: "\r\n")
    }

    /// Codex session in Atlas: colored diff + test run, no active writer (Read-only, available to control).
    static var codexSessionANSI: String {
        let lines: [String] = [
            "\(prompt())codex --branch toolroll/live-56bd91afe3c4",
            "\(bold)Codex\(reset) \(dim)· Atlas · live-56bd91afe3c4\(reset)",
            "",
            "\(cyan)Inspecting\(reset) Sources/Export.swift",
            "  Checked retry filename preservation.",
            "  Verified backoff ceiling at 30 seconds.",
            "",
            "\(green)PASS\(reset) ExportRetryTests.testPreservesFilename",
            "\(green)PASS\(reset) ExportRetryTests.testBoundsBackoff",
            "\(green)PASS\(reset) ExportRetryTests.testZeroDelayFirstTry",
            "\(green)PASS\(reset) ExportRetryTests.testCancelsCleanly",
            "",
            "\(dim)4 passed, 0 failed in 0.14 s.\(reset)",
            "\(prompt())"
        ]
        return lines.joined(separator: "\r\n")
    }

    /// Orchard shell running an htop-like alternate screen TUI (`\e[?1049h`).
    static var orchardHtopAlternateScreenANSI: String {
        let header = "\u{1b}[?1049h\u{1b}[?25l\u{1b}[H\u{1b}[2J"
        let lines: [String] = [
            " \(cyan)CPU\(reset)[\(green)|||||||||||\(blue)|||\(reset)           \(bold)38.4%\(reset)] \(dim)Load 2.14\(reset)",
            " \(cyan)Mem\(reset)[\(green)||||||||||||||\(yellow)|||||\(reset)     \(bold)18.6G/32G\(reset)]",
            " \(cyan)Swp\(reset)[\(green)|\(reset)                        \(bold)0.4G/4G\(reset)]",
            " \(dim)Tasks: 64, 218 thr; 3 running · Up 4d 11:22\(reset)",
            "",
            "\(invert)  PID USER      CPU% MEM%  TIME+  COMMAND         \(reset)",
            " 8412 operator  18.4  2.1  1:14.2 swift-frontend",
            "\(cyan)\(invert) 8409 operator   6.2  1.4  0:42.8 toolroll-worker \(reset)",
            " 8102 operator   2.8  0.9  2:09.1 ghostty-host",
            " 8088 operator   1.9  0.7  0:18.4 clangd",
            " 7944 operator   0.4  0.3  0:04.2 zsh -l",
            " 7811 operator   0.2  0.2  0:01.9 git-fsmonitor",
            " 7604 operator   0.1  0.4  0:12.6 node companion",
            " 7419 operator   0.0  0.1  0:00.4 ssh-agent",
            "",
            "\(dim)Alternate screen · use arrows or q to quit\(reset)",
            "\(invert)F1\(reset)Help \(invert)F3\(reset)Search \(invert)F5\(reset)Tree \(invert)F9\(reset)Kill \(invert)F10\(reset)Quit"
        ]
        return header + lines.joined(separator: "\r\n")
    }

    /// Ended session with exit code 42 and hidden cursor (`\e[?25l`).
    static var endedExit42ANSI: String {
        let lines: [String] = [
            "\(prompt())git status --short",
            " \(red)M\(reset) Sources/Export.swift",
            " \(red)M\(reset) Sources/RetryPolicy.swift",
            "",
            "\(prompt())swift test --filter ExportRetry",
            "\(red)FAIL\(reset) ExportRetryTests.testPreservesFilename",
            "  \(dim)expected \"report.csv\", got \"retry-2.csv\"\(reset)",
            "",
            "\(prompt())exit 42",
            "\(dim)[Process exited with status 42]\(reset)\u{1b}[?25l"
        ]
        return lines.joined(separator: "\r\n")
    }

    /// Connection lost while user had typed input — unacknowledged command visible at prompt.
    static var inputStoppedANSI: String {
        let lines: [String] = [
            "\(prompt())git status --short",
            " \(red)M\(reset) Sources/Export.swift",
            " \(red)M\(reset) Sources/RetryPolicy.swift",
            "?? Tests/ExportRetryTests.swift",
            "",
            "\(prompt())git diff --stat",
            " Sources/Export.swift | 6 \(green)++++\(reset)\(red)--\(reset)",
            " 1 file changed, 4 insertions(+), 2 deletions(-)",
            "",
            "\(prompt())git push origin"
        ]
        return lines.joined(separator: "\r\n")
    }

    /// Fresh shell prompt for newly started demo shells.
    static func freshShellANSI(projectName: String, branch: String, isTaskCopy: Bool) -> String {
        let note = isTaskCopy ? "Separate task copy ready." : "New worktree ready."
        return [
            "\(dim)\(note) (\(branch))\(reset)",
            "\(prompt("~/\(projectName)"))"
        ].joined(separator: "\r\n")
    }
}

/// One live store per active Mac. Only the demo instance constructs local sessions.
@MainActor
@Observable
final class PhoneTerminalStore {
    static let demo = PhoneTerminalStore()
    @ObservationIgnored weak var app: CompanionAppState?
    @ObservationIgnored weak var activeSurface: TerminalSurfaceController?
    let demoMode: Bool
    var loaded = false
    var failure: String?
    var starting = false
    var pendingStart: PhoneTerminalReview.Binding? {
        didSet {
            guard let device else { return }
            app?.pendingTerminalStarts[device] = pendingStart
        }
    }
    private var device: String?
    var redemption: (id: String, operation: String, generation: UInt64)?
    var canStart = Set<String>()
    var startOnMac = Set<String>()
    private(set) var grantVersions: [String: Int] = [:]
    var startProjects: [TerminalProjectOption] { projects.filter { demoMode || canStart.contains($0.id) } }
    private var requestID = UUID()
    private var life = UUID()

    private static let fontOffsetStorageKey = "terminal.fontSizeOffset.v1"
    static let defaultFontSize: Int = 13
    static let minFontOffset: Int = -3
    static let maxFontOffset: Int = 11
    static let minFontSize: Int = 10

    var macName: String { app?.workspaceLabel ?? "Studio" }
    var showsMacSubtitle: Bool { app?.hasSeveralMacs ?? true }
    var projects: [TerminalProjectOption]
    var sessions: [InteractiveTerminalSession]
    var selectedProjectID: String? = nil
    var listState: TerminalListState = .sessions
    var listUnreachable: Bool { listState == .unreachable }
    var offersSettings: Bool {
        guard let app else { return demoMode && listState == .off }
        return !app.usesDemoData && app.macFeatures?.contains(TerminalSettings.feature) == true
    }
    var fontOffset: Int {
        didSet {
            let clamped = min(Self.maxFontOffset, max(Self.minFontOffset, fontOffset))
            if fontOffset != clamped {
                fontOffset = clamped
                return
            }
            UserDefaults.standard.set(clamped, forKey: Self.fontOffsetStorageKey)
        }
    }

    /// DEBUG-only scenario override driven by `--demo-terminal <scenario>`.
    var debugScenario: String?

    init(app: CompanionAppState? = nil) {
        self.app = app
        demoMode = app == nil
        let savedOffset = UserDefaults.standard.integer(forKey: Self.fontOffsetStorageKey)
        self.fontOffset = min(Self.maxFontOffset, max(Self.minFontOffset, savedOffset))
        if app != nil {
            self.projects = []
            self.sessions = []
            return
        }
        loaded = true
        self.projects = Self.makeProjects()
        self.sessions = Self.makeDefaultSessions()
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        if let idx = args.firstIndex(of: "--demo-terminal"), idx + 1 < args.count {
            let scenario = args[idx + 1]
            self.debugScenario = scenario
            applyScenario(scenario)
        }
        #endif
    }

    func resetToDefault() {
        guard demoMode else { return }
        listState = .sessions
        selectedProjectID = nil
        projects = Self.makeProjects()
        sessions = Self.makeDefaultSessions()
        fontOffset = 0
    }

    func effectivePointSize(scaledDefault: CGFloat) -> Int {
        let base = Int(scaledDefault.rounded())
        return max(Self.minFontSize, base + fontOffset)
    }

    func canDecreaseFont(scaledDefault: CGFloat) -> Bool {
        fontOffset > Self.minFontOffset && effectivePointSize(scaledDefault: scaledDefault) > Self.minFontSize
    }

    func canIncreaseFont() -> Bool {
        fontOffset < Self.maxFontOffset
    }

    func session(id: String) -> InteractiveTerminalSession? {
        sessions.first(where: { $0.id == id })
    }

    func sessions(for projectID: String?) -> [InteractiveTerminalSession] {
        let filtered = projectID == nil ? sessions : sessions.filter { $0.projectID == projectID }
        return filtered.sorted { $0.startedAt > $1.startedAt }
    }

    func groupedSessions(projectID: String?) -> [(project: String, projectID: String, sessions: [InteractiveTerminalSession])] {
        let list = sessions(for: projectID)
        var order: [String] = []
        var byProject: [String: (name: String, items: [InteractiveTerminalSession])] = [:]
        for item in list {
            if byProject[item.projectID] == nil {
                order.append(item.projectID)
                byProject[item.projectID] = (item.projectName, [])
            }
            byProject[item.projectID]?.items.append(item)
        }
        return order.compactMap { id in
            guard let entry = byProject[id] else { return nil }
            return (entry.name, id, entry.items)
        }
    }

    func sessions(forTask taskID: String) -> [InteractiveTerminalSession] {
        sessions.filter { $0.taskID == taskID }.sorted { $0.startedAt > $1.startedAt }
    }

    func demoProject(named name: String) -> TerminalProjectOption {
        precondition(demoMode)
        if let match = projects.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) {
            return match
        }
        return TerminalProjectOption(
            id: "proj-\(name.lowercased())",
            name: name,
            commitShort: "e2a07bd",
            commitFull: "e2a07bd41f089c41f084a284284ee25232b3b5e1"
        )
    }

    func takeControl(sessionID: String) {
        guard demoMode else { return }
        guard let idx = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        // Fixed 5-minute hard cap per design.md §6.5.
        let lockTime = Date().addingTimeInterval(5 * 60)
        sessions[idx].owner = .thisDevice(locksAt: lockTime)
        sessions[idx].connectionState = .connected
    }

    func releaseControl(sessionID: String) {
        guard let idx = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        if sessions[idx].owner.isThisDevice {
            sessions[idx].owner = .none
        }
    }

    func acknowledgeInputStopped(sessionID: String) {
        guard let idx = sessions.firstIndex(where: { $0.id == sessionID }) else { return }
        sessions[idx].connectionState = .connected
        if sessions[idx].owner.isThisDevice {
            sessions[idx].owner = .none
        }
    }

    @discardableResult
    func ensureDemoDirectChatSession(terminalId: String, projectName: String, branch: String = "toolroll/chat-discount") -> InteractiveTerminalSession {
        precondition(demoMode)
        if let idx = sessions.firstIndex(where: { $0.id == terminalId }) {
            if !sessions[idx].owner.isThisDevice {
                sessions[idx].owner = .thisDevice(locksAt: Date().addingTimeInterval(5 * 60))
            }
            return sessions[idx]
        }
        let lockTime = Date().addingTimeInterval(5 * 60)
        let session = InteractiveTerminalSession(
            id: terminalId,
            shortID: String(terminalId.prefix(4)).uppercased(),
            program: .claudeCode,
            macName: "Studio Mac",
            projectID: "proj-\(projectName.lowercased())",
            projectName: projectName,
            branch: branch,
            taskID: nil,
            taskTitle: nil,
            runNumber: nil,
            commitShort: "e2a07bd",
            commitFull: "e2a07bd41f089c41f084a284284ee25232b3b5e1",
            commitIsResult: false,
            owner: .thisDevice(locksAt: lockTime),
            canControl: true,
            startedAt: Date(),
            isAlternateScreen: false,
            connectionState: .connected,
            initialANSI: "Claude Code (fake) session demo-session\r\n────────────────────────\r\n❯ "
        )
        sessions.insert(session, at: 0)
        return session
    }

    func removeDemoDirectChatSession(terminalId: String) {
        guard demoMode else { return }
        sessions.removeAll { $0.id == terminalId }
    }

    func appendDemoTranscript(terminalId: String, data: Data) {
        guard demoMode, let text = String(data: data, encoding: .utf8), !text.isEmpty else { return }
        guard let idx = sessions.firstIndex(where: { $0.id == terminalId }) else { return }
        sessions[idx].initialANSI.append(text)
    }

    @discardableResult
    func startDemoShell(target: NewShellTarget) -> InteractiveTerminalSession {
        precondition(demoMode)
        let hexID = Self.nextDemoHexID(existing: Set(sessions.map(\.shortID)))
        let fullID = hexID.lowercased() + "9d4e21a8"
        let branch = "toolroll/live-\(fullID)"
        let lockTime = Date().addingTimeInterval(5 * 60)
        let session = InteractiveTerminalSession(
            id: fullID,
            shortID: hexID,
            program: .shell,
            macName: target.macName,
            projectID: target.project.id,
            projectName: target.project.name,
            branch: branch,
            taskID: target.taskID,
            taskTitle: target.taskTitle,
            runNumber: target.runNumber,
            commitShort: target.commitShort,
            commitFull: target.commitFull,
            commitIsResult: target.commitIsResult,
            owner: .thisDevice(locksAt: lockTime),
            canControl: true,
            startedAt: Date(),
            isAlternateScreen: false,
            connectionState: .connected,
            initialANSI: DemoTerminalFixtures.freshShellANSI(
                projectName: target.project.name,
                branch: branch,
                isTaskCopy: target.isTaskStart
            )
        )
        sessions.insert(session, at: 0)
        return session
    }

    private static func nextDemoHexID(existing: Set<String>) -> String {
        let candidates = ["C4E2", "B81F", "D904", "E3A7", "F12C"]
        for candidate in candidates where !existing.contains(candidate) {
            return candidate
        }
        return String(format: "%04X", Int.random(in: 0x1000...0xFFFF))
    }

    private static func makeProjects() -> [TerminalProjectOption] {
        [
            TerminalProjectOption(
                id: "proj-atlas",
                name: "Atlas",
                commitShort: "e2a07bd",
                commitFull: "e2a07bd41f089c41f084a284284ee25232b3b5e1"
            ),
            TerminalProjectOption(
                id: "proj-orchard",
                name: "Orchard",
                commitShort: "9fb24c0",
                commitFull: "9fb24c0106ed7a31c4e8a20156bd91afe3c41022"
            )
        ]
    }

    private static func makeDefaultSessions() -> [InteractiveTerminalSession] {
        let now = Date()
        return [
            InteractiveTerminalSession(
                id: "7a31c4e8a201",
                shortID: "7A31",
                program: .shell,
                macName: "Studio",
                projectID: "proj-atlas",
                projectName: "Atlas",
                branch: "toolroll/live-7a31c4e8a201",
                taskID: "t-frame-limits",
                taskTitle: "Fix export retry",
                runNumber: 18,
                commitShort: "e2a07bd",
                commitFull: "e2a07bd41f089c41f084a284284ee25232b3b5e1",
                commitIsResult: true,
                owner: .anotherDevice(name: nil),
                canControl: true,
                startedAt: now.addingTimeInterval(-120),
                isAlternateScreen: false,
                connectionState: .connected,
                initialANSI: DemoTerminalFixtures.atlasShellANSI
            ),
            InteractiveTerminalSession(
                id: "56bd91afe3c4",
                shortID: "56BD",
                program: .codex,
                macName: "Studio",
                projectID: "proj-atlas",
                projectName: "Atlas",
                branch: "toolroll/live-56bd91afe3c4",
                taskID: nil,
                taskTitle: nil,
                runNumber: nil,
                commitShort: "4a28428",
                commitFull: "4a284284ee25232b3b5e17685fac1b75ee8e44f7",
                commitIsResult: false,
                owner: .none,
                canControl: true,
                startedAt: now.addingTimeInterval(-360),
                isAlternateScreen: false,
                connectionState: .connected,
                initialANSI: DemoTerminalFixtures.codexSessionANSI
            ),
            InteractiveTerminalSession(
                id: "9fb24c0106ed",
                shortID: "9FB2",
                program: .shell,
                macName: "Studio",
                projectID: "proj-orchard",
                projectName: "Orchard",
                branch: "toolroll/live-9fb24c0106ed",
                taskID: "t-live-watch",
                taskTitle: nil,
                runNumber: nil,
                commitShort: "9fb24c0",
                commitFull: "9fb24c0106ed7a31c4e8a20156bd91afe3c41022",
                commitIsResult: false,
                owner: .anotherDevice(name: nil),
                canControl: true,
                startedAt: now.addingTimeInterval(-600),
                isAlternateScreen: true,
                connectionState: .connected,
                initialANSI: DemoTerminalFixtures.orchardHtopAlternateScreenANSI
            )
        ]
    }

    #if DEBUG
    func applyScenario(_ scenario: String) {
        guard demoMode else { return }
        resetToDefault()
        switch scenario {
        case "off":
            sessions = []
            projects = []
            listState = .off
        case "empty":
            sessions = []
            listState = .empty
        case "unreachable":
            sessions = []
            listState = .unreachable
        case "reconnecting":
            if let idx = sessions.firstIndex(where: { $0.id == "7a31c4e8a201" }) {
                sessions[idx].connectionState = .reconnecting
            }
        case "input-stopped":
            if let idx = sessions.firstIndex(where: { $0.id == "7a31c4e8a201" }) {
                let base = sessions[idx]
                sessions[idx] = InteractiveTerminalSession(
                    id: base.id,
                    shortID: base.shortID,
                    program: base.program,
                    macName: base.macName,
                    projectID: base.projectID,
                    projectName: base.projectName,
                    branch: base.branch,
                    taskID: base.taskID,
                    taskTitle: base.taskTitle,
                    runNumber: base.runNumber,
                    commitShort: base.commitShort,
                    commitFull: base.commitFull,
                    commitIsResult: base.commitIsResult,
                    owner: .none,
                    canControl: true,
                    startedAt: base.startedAt,
                    isAlternateScreen: false,
                    connectionState: .inputStopped(reconnecting: true),
                    initialANSI: DemoTerminalFixtures.inputStoppedANSI
                )
            }
        case "ended":
            if let idx = sessions.firstIndex(where: { $0.id == "7a31c4e8a201" }) {
                let base = sessions[idx]
                sessions[idx] = InteractiveTerminalSession(
                    id: base.id,
                    shortID: base.shortID,
                    program: base.program,
                    macName: base.macName,
                    projectID: base.projectID,
                    projectName: base.projectName,
                    branch: base.branch,
                    taskID: base.taskID,
                    taskTitle: base.taskTitle,
                    runNumber: base.runNumber,
                    commitShort: base.commitShort,
                    commitFull: base.commitFull,
                    commitIsResult: base.commitIsResult,
                    owner: .none,
                    canControl: true,
                    startedAt: base.startedAt,
                    isAlternateScreen: false,
                    connectionState: .ended(exitCode: 42, signal: nil),
                    initialANSI: DemoTerminalFixtures.endedExit42ANSI
                )
            }
        case "locked":
            if let idx = sessions.firstIndex(where: { $0.id == "7a31c4e8a201" }) {
                sessions[idx].owner = .none
                sessions[idx].connectionState = .inputLocked
            }
        case "writing":
            if let idx = sessions.firstIndex(where: { $0.id == "7a31c4e8a201" }) {
                let base = sessions[idx]
                sessions[idx] = InteractiveTerminalSession(
                    id: base.id,
                    shortID: base.shortID,
                    program: base.program,
                    macName: base.macName,
                    projectID: base.projectID,
                    projectName: base.projectName,
                    branch: base.branch,
                    taskID: base.taskID,
                    taskTitle: base.taskTitle,
                    runNumber: base.runNumber,
                    commitShort: base.commitShort,
                    commitFull: base.commitFull,
                    commitIsResult: base.commitIsResult,
                    owner: .thisDevice(locksAt: Date().addingTimeInterval(5 * 60)),
                    canControl: true,
                    startedAt: base.startedAt,
                    isAlternateScreen: false,
                    connectionState: .connected,
                    initialANSI: DemoTerminalFixtures.atlasCompactWritingANSI
                )
            }
        default:
            break
        }
    }
    #endif
}


enum ShellStartError: Error { case failed }

struct TerminalReviewContext {
    let client: CompanionRelayClient
    let generation: UInt64
    let life: UUID
    let review: PhoneTerminalReview
}

extension PhoneTerminalStore {
    func clear() {
        life = UUID()
        device = nil
        pendingStart = nil
        requestID = UUID()
        activeSurface?.detach(blank: true)
        activeSurface = nil
        redemption = nil
        sessions = []
        projects = []
        canStart = []
        startOnMac = []
        grantVersions = [:]
        loaded = false
        failure = nil
    }

    func connection() async throws -> (CompanionRelayClient, UInt64) {
        guard let app, app.phoneTerminals === self, app.appIsActive,
              let session = app.currentSession(app.sessionTicket()),
              await app.reconnect(quiet: true), app.currentSession(app.sessionTicket()) === session,
              app.phoneTerminals === self, app.appIsActive else { throw TerminalFailure.closed }
        return (session.client, try await session.client.terminalGeneration())
    }

    // Changes made in Mac terminal settings are independent of Work events.
    func observeList() async {
        guard !demoMode else { return }
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard app?.phoneTerminals === self else { return }
            if app?.canAutoRefresh == true, activeSurface == nil, !starting { await refresh() }
        }
    }

    func refresh() async {
        guard !demoMode, !Task.isCancelled else { return }
        let request = UUID()
        requestID = request
        do {
            let (client, generation) = try await connection()
            let list = try await client.terminalList(generation)
            guard request == requestID, !Task.isCancelled, let app, app.appIsActive else { return }
            device = app.pairedRecord?.deviceId
            pendingStart = device.flatMap { app.pendingTerminalStarts[$0] }
            projects = list.projects.map { .init(id: $0.project, name: $0.name, commitShort: "", commitFull: "") }
            canStart = Set(list.projects.filter(\.start).map(\.project))
            startOnMac = Set(list.projects.filter { $0.control && !$0.start }.map(\.project))
            grantVersions = Dictionary(uniqueKeysWithValues: list.projects.map { ($0.project, $0.revision) })
            let previous = activeSurface?.mountedID.flatMap { session(id: $0) }
            sessions = list.terminals.compactMap { item in
                guard let project = projects.first(where: { $0.id == item.project }),
                      let program = TerminalProgram(rawValue: item.program == "claude" ? "claudeCode" : item.program) else { return nil }
                if let surface = activeSurface, surface.mountedID == item.terminal,
                   let current = session(id: item.terminal), current.canControl == item.control { return current }
                var length = 4
                while length < 32, list.terminals.contains(where: {
                    $0.terminal != item.terminal && $0.terminal.prefix(length) == item.terminal.prefix(length)
                }) { length += 1 }
                return InteractiveTerminalSession(
                    id: item.terminal, shortID: item.terminal.prefix(length).uppercased(), program: program,
                    macName: macName, projectID: project.id, projectName: project.name, branch: item.branch,
                    taskID: item.task, taskTitle: item.taskTitle, runNumber: item.run,
                    commitShort: String((item.revision ?? "").prefix(12)), commitFull: item.revision ?? "",
                    commitIsResult: item.source == "result", owner: item.occupied == true ? .anotherDevice(name: nil) : .none,
                    canControl: item.control, startedAt: RelativeTime.date(item.startedAt) ?? .distantPast,
                    isAlternateScreen: false, connectionState: .connecting, initialANSI: "")
            }
            if let previous, case .ended = previous.connectionState,
               projects.contains(where: { $0.id == previous.projectID }), session(id: previous.id) == nil {
                sessions.append(previous)
            }
            listState = TerminalListState(list: list, supportsSettings: offersSettings)
            failure = listState == .macSettings ? "Turn on Terminals in Settings → Phone on \(macName)." : nil
        } catch {
            guard request == requestID, !Task.isCancelled else { return }
            sessions = []
            projects = []
            canStart = []
            startOnMac = []
            grantVersions = [:]
            failure = nil
            listState = .unreachable
            if (error as? CompanionRPCError)?.code == "not_found" {
                listState = .macSettings
                failure = "Turn on Terminals in Settings → Phone on \(macName)."
            } else if case TerminalFailure.unavailable = error {
                listState = .macSettings
                failure = "Update Toolroll on \(macName) to use terminals."
            }
        }
        loaded = true
    }

    func readAccess() async throws -> TerminalSettings {
        #if DEBUG
        if demoMode { return .example }
        #endif
        let current = life
        let (client, generation) = try await connection()
        let settings = try await client.terminalSettings(generation)
        guard current == life, app?.phoneTerminals === self, settings.device == app?.pairedRecord?.deviceId else {
            throw CancellationError()
        }
        return settings
    }

    func saveAccess(_ edit: TerminalSettings.Edit) async throws {
        #if DEBUG
        if demoMode {
            listState = edit.level == .off ? .off : .empty
            return
        }
        #endif
        let current = life
        let (client, generation) = try await connection()
        guard let app, current == life, app.pairedRecord?.deviceId == edit.device else { throw CancellationError() }
        if let approval = try await client.saveTerminalSettings(generation, edit: edit) {
            try Task.checkCancellation()
            guard current == life, app.phoneTerminals === self else { throw CancellationError() }
            _ = try await PhoneWriteGate.submit(approval, confirm: { try await app.signTerminal($0) }) { proof in
                try Task.checkCancellation()
                guard current == life, app.appIsActive, app.phoneTerminals === self,
                      app.currentSession(app.sessionTicket())?.client === client else { throw CancellationError() }
                return try await client.saveTerminalSettings(generation, edit: edit, challenge: approval.challenge, assertion: proof)
            }
        }
        guard current == life else { return }
        await refresh()
    }

    func change(_ id: String, _ update: (inout InteractiveTerminalSession) -> Void) {
        guard let index = sessions.firstIndex(where: { $0.id == id }) else { return }
        update(&sessions[index])
    }

    func prepare(_ target: NewShellTarget?, session: InteractiveTerminalSession?) async throws -> TerminalReviewContext {
        let current = life
        let (client, generation) = try await connection()
        let review: PhoneTerminalReview
        if let target {
            guard pendingStart == nil, !starting else { throw TerminalFailure.unknown }
            review = try await client.terminalChallenge(generation, project: target.project.id, task: target.taskID, run: target.runNumber)
            guard review.scope.name == target.project.name else { throw TerminalFailure.unavailable }
        } else if let session, let surface = activeSurface, surface.mountedID == session.id,
                  let attachment = surface.attachment, surface.generation == generation {
            review = try await client.terminalChallenge(generation, project: session.projectID, task: session.taskID,
                run: session.runNumber, terminal: session.id, attachment: attachment, epoch: surface.writerEpoch)
            let s = review.scope
            guard s.occupied == session.owner.isAnotherDevice, s.branch == session.branch,
                  s.taskTitle == session.taskTitle, s.name == session.projectName,
                  s.program == (session.program == .claudeCode ? "claude" : session.program.rawValue)
            else { throw TerminalFailure.controlChanged }
        } else { throw TerminalFailure.closed }
        guard current == life, !Task.isCancelled else { throw CancellationError() }
        return .init(client: client, generation: generation, life: current, review: review)
    }

    func approve(_ context: TerminalReviewContext) async throws -> InteractiveTerminalSession? {
        let review = context.review, scope = review.scope
        let start = scope.action == "start-and-control"
        guard let app, context.life == life, !starting, !start || pendingStart == nil else { throw TerminalFailure.unknown }
        starting = true
        defer { starting = false }
        guard try await context.client.terminalGeneration() == context.generation,
              context.life == life, start || (activeSurface?.writerEpoch == scope.epoch &&
              activeSurface?.attachment == scope.attachment && activeSurface?.mountedID == scope.terminal)
        else { throw TerminalFailure.controlChanged }
        let proof = try await app.signTerminal(review)
        try Task.checkCancellation()
        guard context.life == life, app.appIsActive, app.phoneTerminals === self,
              app.currentSession(app.sessionTicket())?.client === context.client else { throw CancellationError() }
        if start { pendingStart = review.binding }
        else {
            guard let surface = activeSurface, surface.mountedID == scope.terminal,
                  surface.attachment == scope.attachment, surface.writerEpoch == scope.epoch else { throw TerminalFailure.controlChanged }
            surface.expectedGrant = surface.writerEpoch + 1
        }
        let receipt: PhoneTerminalReceipt
        var direct = true
        do {
            do {
                receipt = try await context.client.terminalCommit(context.generation, review: review, assertion: proof)
            } catch let error as CompanionRPCError where proof == .session && error.code == ApprovalCopy.stepUpRequired {
                let live = try await app.signTerminal(review.approval.requiringLiveProof)
                guard context.life == life, app.appIsActive, app.currentSession(app.sessionTicket())?.client === context.client else { throw CancellationError() }
                receipt = try await context.client.terminalCommit(context.generation, review: review, assertion: live)
            }
        } catch {
            guard life == context.life else { throw CancellationError() }
            if let code = (error as? CompanionRPCError)?.code, ["passkey_failed","control_changed","commit_changed","local_confirmation"].contains(code) {
                if start { pendingStart = nil } else { activeSurface?.expectedGrant = nil }
                throw error
            }
            direct = false
            guard start else { activeSurface?.lockInput(); throw TerminalFailure.controlChanged }
            guard let (client, generation) = try? await connection(),
                  let result = try? await client.terminalOperation(generation, binding: review.binding) else {
                throw TerminalFailure.unknown
            }
            receipt = result
        }
        guard life == context.life else { throw CancellationError() }
        if !start {
            guard receipt.outcome == "controlled", receipt.epoch == scope.epoch.map({ $0 + 1 }) else {
                activeSurface?.expectedGrant = nil
                throw TerminalFailure.controlChanged
            }
            return nil
        }
        let created = try await resolveStart(receipt, for: context.life)
        if direct { redemption = (receipt.terminal, receipt.operation, context.generation) }
        return created
    }

    func reconcile() async throws -> InteractiveTerminalSession {
        let current = life
        guard let binding = pendingStart, !starting else { throw TerminalFailure.unknown }
        starting = true
        defer { starting = false }
        guard let (client, generation) = try? await connection(),
              let receipt = try? await client.terminalOperation(generation, binding: binding),
              current == life else { throw TerminalFailure.unknown }
        return try await resolveStart(receipt, for: current)
    }

    func forgetStart(_ operation: String) {
        guard !starting, pendingStart?.operation == operation, device == app?.pairedRecord?.deviceId else { return }
        pendingStart = nil
    }

    private func resolveStart(_ receipt: PhoneTerminalReceipt, for current: UUID) async throws -> InteractiveTerminalSession {
        guard life == current, pendingStart?.operation == receipt.operation else { throw CancellationError() }
        guard ["started", "failed"].contains(receipt.outcome) else { throw TerminalFailure.unknown }
        pendingStart = nil
        if receipt.outcome == "failed" { throw ShellStartError.failed }
        await refresh()
        guard current == life else { throw CancellationError() }
        guard let session = session(id: receipt.terminal) else { throw TerminalFailure.unavailable }
        return session
    }
}

extension NewShellTarget {
    func reviewed(_ scope: PhoneTerminalReview.Scope) -> Self {
        let sha = scope.revision ?? ""
        return Self(id: id, macName: scope.machine,
            project: .init(id: scope.project, name: scope.name, commitShort: String(sha.prefix(12)), commitFull: sha),
            taskID: scope.task, taskTitle: scope.taskTitle, runNumber: scope.run,
            commitShort: String(sha.prefix(12)), commitFull: sha, commitIsResult: scope.source == "result", isTaskStart: scope.task != nil)
    }
}
