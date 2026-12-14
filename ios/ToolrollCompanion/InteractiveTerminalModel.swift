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

    var displayPrefix: String {
        switch self {
        case .shell: return "Shell"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
        }
    }

    var endedSubject: String {
        switch self {
        case .shell: return "Shell"
        case .claudeCode: return "Claude Code"
        case .codex: return "Codex"
        case .gemini: return "Gemini"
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
    let macName: String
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
    var isAlternateScreen: Bool
    var connectionState: TerminalConnectionState
    let initialANSI: String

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
            "\(invert)  PID USER    CPU% MEM%  TIME+  COMMAND         \(reset)",
            " 8412 alex    18.4  2.1  1:14.2 swift-frontend",
            "\(cyan)\(invert) 8409 alex     6.2  1.4  0:42.8 toolroll-worker \(reset)",
            " 8102 alex     2.8  0.9  2:09.1 ghostty-host",
            " 8088 alex     1.9  0.7  0:18.4 clangd",
            " 7944 alex     0.4  0.3  0:04.2 zsh -l",
            " 7811 alex     0.2  0.2  0:01.9 git-fsmonitor",
            " 7604 alex     0.1  0.4  0:12.6 node companion",
            " 7419 alex     0.0  0.1  0:00.4 ssh-agent",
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

/// Demo-only interactive terminal store. Production will back this view model with the companion bridge.
@MainActor
@Observable
final class DemoTerminalStore {
    static let shared = DemoTerminalStore()

    private static let fontOffsetStorageKey = "terminal.fontSizeOffset.v1"
    static let defaultFontSize: Int = 13
    static let minFontOffset: Int = -3
    static let maxFontOffset: Int = 11
    static let minFontSize: Int = 10

    var macName: String = "Studio"
    var showsMacSubtitle: Bool = true
    var projects: [TerminalProjectOption]
    var sessions: [InteractiveTerminalSession]
    var selectedProjectID: String? = nil
    var listUnreachable: Bool = false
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

    init() {
        let savedOffset = UserDefaults.standard.integer(forKey: Self.fontOffsetStorageKey)
        self.fontOffset = min(Self.maxFontOffset, max(Self.minFontOffset, savedOffset))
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
        listUnreachable = false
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

    func project(named name: String) -> TerminalProjectOption {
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
    func startNewShell(target: NewShellTarget) -> InteractiveTerminalSession {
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
        resetToDefault()
        switch scenario {
        case "empty":
            sessions = []
        case "unreachable":
            sessions = []
            listUnreachable = true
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

#if DEBUG
/// DEBUG/DEMO ONLY — local shell echo simulator so typing looks realistic in the design prototype.
/// Production never performs optimistic local echo (design.md §5.5).
@MainActor
final class DemoLocalEchoResponder {
    private let projectName: String
    private let isAlternateScreen: Bool
    private var lineBuffer: String = ""
    private var history: [String] = [
        "git status --short",
        "git diff --stat",
        "swift test --filter ExportRetry"
    ]
    private var historyIndex: Int?

    init(projectName: String, isAlternateScreen: Bool) {
        self.projectName = projectName
        self.isAlternateScreen = isAlternateScreen
    }

    private var prompt: String {
        "\u{1b}[34m~/\(projectName)\u{1b}[0m \u{1b}[2m%\u{1b}[0m "
    }

    func handleInput(_ bytes: String) -> Data {
        guard !isAlternateScreen else {
            return Data()
        }
        var out = ""
        for scalar in bytes.unicodeScalars {
            switch scalar.value {
            case 0x03: // Ctrl-C (ETX)
                lineBuffer = ""
                historyIndex = nil
                out += "^C\r\n\(prompt)"
            case 0x04: // Ctrl-D
                if lineBuffer.isEmpty {
                    out += "^D\r\n\(prompt)"
                }
            case 0x09: // Tab
                if lineBuffer.hasSuffix("Sources/") || lineBuffer.hasSuffix("Ex") {
                    let completion = lineBuffer.hasSuffix("Sources/") ? "Export.swift" : "port.swift"
                    lineBuffer += completion
                    out += completion
                } else if lineBuffer.isEmpty {
                    lineBuffer = "git status --short"
                    out += lineBuffer
                }
            case 0x0D, 0x0A: // Return
                let command = lineBuffer.trimmingCharacters(in: .whitespaces)
                lineBuffer = ""
                historyIndex = nil
                out += "\r\n"
                if !command.isEmpty {
                    history.append(command)
                    out += runDemoCommand(command)
                }
                out += prompt
            case 0x7F, 0x08: // Backspace
                if !lineBuffer.isEmpty {
                    lineBuffer.removeLast()
                    out += "\u{08} \u{08}"
                }
            case 0x1B: // ESC or escape sequence (handled below at string level)
                break
            default:
                if scalar.value >= 0x20 {
                    let ch = String(scalar)
                    lineBuffer += ch
                    out += ch
                }
            }
        }
        // Handle multi-byte CSI/SS3 arrow sequences and Alt-B cleanly.
        if bytes == "\u{1b}[A" || bytes == "\u{1b}OA" {
            let nextIdx: Int
            if let current = historyIndex {
                nextIdx = max(0, current - 1)
            } else {
                nextIdx = max(0, history.count - 1)
            }
            if nextIdx < history.count {
                historyIndex = nextIdx
                out = replaceCurrentLine(with: history[nextIdx])
            }
        } else if bytes == "\u{1b}[B" || bytes == "\u{1b}OB" {
            if let current = historyIndex {
                if current + 1 < history.count {
                    historyIndex = current + 1
                    out = replaceCurrentLine(with: history[current + 1])
                } else {
                    historyIndex = nil
                    out = replaceCurrentLine(with: "")
                }
            }
        } else if bytes == "\u{1b}b" {
            // Alt-B: jump cursor back one word visually.
            if !lineBuffer.isEmpty {
                out = "\u{1b}[D"
            }
        }
        return Data(out.utf8)
    }

    private func replaceCurrentLine(with replacement: String) -> String {
        let erase = String(repeating: "\u{08} \u{08}", count: lineBuffer.count)
        lineBuffer = replacement
        return erase + replacement
    }

    private func runDemoCommand(_ command: String) -> String {
        switch command {
        case "ls", "ls -la":
            return "\u{1b}[34mSources\u{1b}[0m   \u{1b}[34mTests\u{1b}[0m   Package.swift   README.md\r\n"
        case "pwd":
            return "/Users/alex/Developer/\(projectName)\r\n"
        case "git status", "git status --short":
            return " \u{1b}[31mM\u{1b}[0m Sources/Export.swift\r\n \u{1b}[31mM\u{1b}[0m Sources/RetryPolicy.swift\r\n\u{1b}[32m??\u{1b}[0m Tests/ExportRetryTests.swift\r\n"
        case "git diff --stat":
            return " Sources/Export.swift | 6 \u{1b}[32m++++\u{1b}[0m\u{1b}[31m--\u{1b}[0m\r\n 1 file changed, 4 insertions(+), 2 deletions(-)\r\n"
        default:
            return "\u{1b}[2m[demo]\u{1b}[0m \(command)\r\n"
        }
    }
}
#endif
