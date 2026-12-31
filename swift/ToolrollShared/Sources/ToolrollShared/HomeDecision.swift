import Foundation

/// A read-only excerpt. Home has no choice, approval or submission credentials.
public struct HomePreview: Sendable {
    public let summary: String?
    public let facts: [String]
    public let caveats: [String]
}

public extension NeedAction {
    /// The inbox may already name a newer build than the cached step cards.
    var homeRun: Int? {
        guard let value = URLComponents(string: href)?.queryItems?.first(where: { $0.name == "run" })?.value else { return nil }
        return Int(value)
    }
}

public extension ResultEvidenceSummary {
    func matches(task: String, run: Int, commit: String, receipt: String) -> Bool {
        self.task == task && self.run == run && self.commit == commit && self.receipt == receipt
    }
}

extension DecideCard: Identifiable {}

public extension DecideCard {
    var reviewEvidence: ResultEvidenceSummary? {
        guard kind == "result", !alreadyAnswered, let evidence, let choice = mainChoice,
              choice.actKind == "accept-result", taskId == evidence.task, choice.taskId == evidence.task,
              choice.runId == evidence.run, choice.digest == evidence.receipt else { return nil }
        return evidence
    }

    func homePreview(task: String, title: String, at waitingSince: String?, result: Bool, run: Int? = nil) -> HomePreview? {
        guard taskId == task, self.title == title, !alreadyAnswered,
              roadmapItemId == nil, waitingSince == nil || waitingSince == at,
              result ? kind == "result" : ["plan", "approve-plan", "release"].contains(kind),
              !result || run != nil || waitingSince != nil,
              run == nil || mainChoice?.runId == run else { return nil }
        return HomePreview(summary: HomeDecision.sentence(summary), facts: facts, caveats: caveats)
    }
}

/// One status per fact. A scope count or the absence of a blocker is never a passing check.
public struct HomeDecision: Sendable {
    public enum Kind: String, Sendable {
        case decision = "Decision"
        case attention = "Attention"
        case note = "Note"
    }

    public struct Fact: Sendable {
        public enum Level: Int, Sendable { case failed, warning, waiting, passed }
        public let label: String
        public let level: Level
    }

    public let kind: Kind
    public let summary: String?
    public let facts: [Fact]
    public let pr: Int?
    public let failedChecks: [String]

    public init(kind: Kind = .decision, summary: String?, facts: [String] = [], caveats: [String] = [],
                check: WorkCheck? = nil, passed: String? = nil, pr: Int? = nil, failures: [String] = []) {
        let answer = Self.sentence(summary)
        self.summary = answer
        var number = pr.flatMap { $0 > 0 ? $0 : nil }
        var marks: [Fact] = []
        var seen = Set<String>()
        func add(_ label: String, _ level: Fact.Level) {
            guard !label.isEmpty, seen.insert(label).inserted else { return }
            marks.append(Fact(label: label, level: level))
        }
        let failures = failures.filter { !$0.isEmpty }
        let failed = check == .failed || facts.contains("Checks failed") || !failures.isEmpty
        self.kind = failed ? .attention : kind
        if failed {
            add("Checks failed", .failed)
        } else if let check {
            switch check {
            case .stale: add("Checks are out of date", .warning)
            case .unreadable: add("Checks couldn’t be read", .warning)
            default: add("Check status unknown", .warning)
            }
        } else if let passed, let label = WorkCheck.passedLabel(passed) {
            add(label, .passed)
        }
        for warning in caveats { add(warning, .warning) }
        for fact in facts {
            if fact.hasPrefix("PR #"), let value = Int(fact.dropFirst(4)), value > 0 {
                if number == nil { number = value }
                continue
            }
            if WorkCheck.passedLabel(fact) != nil || fact == "Checks failed" { continue }
            if fact == "Protected work", caveats.contains("Protected work requires two approvers.") { continue }
            if fact == "API key (paid)", caveats.contains("Uses paid API-key billing.") { continue }
            if fact == "Ready to accept" && (self.kind == .attention || check != nil || !caveats.isEmpty) { continue }
            add(fact, fact == "Protected work" || fact == "API key (paid)" ? .warning : .waiting)
        }
        self.facts = marks.sorted { $0.level.rawValue < $1.level.rawValue }
        self.pr = number
        self.failedChecks = failures.filter { $0 != answer && seen.insert($0).inserted }
    }

    /// A paired comparison leads with the result. Keep the original order in the full review.
    public static func leadScreenshot<Shot>(_ shots: [Shot], caption: KeyPath<Shot, String>) -> Shot? {
        guard let first = shots.first else { return nil }
        if first[keyPath: caption].lowercased().hasPrefix("before:") {
            return shots.first { $0[keyPath: caption].lowercased().hasPrefix("after:") }
        }
        return first
    }

    static func sentence(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        var first = text
        text.enumerateSubstrings(in: text.startIndex..., options: .bySentences) { sentence, _, _, stop in
            first = sentence?.trimmingCharacters(in: .whitespacesAndNewlines) ?? text
            stop = true
        }
        return first
    }
}

public extension TaskResultResponse {
    /// Only use the engine's saved evidence for this build, never a report's external image link.
    func homeScreenshot(task: String, run: Int) -> TaskResultScreenshot? {
        guard self.task == task, self.run == run,
              let shot = HomeDecision.leadScreenshot(screenshots, caption: \.caption),
              let artifact = Int(shot.url.split(separator: "/").last ?? ""), artifact > 0,
              shot.url == "/r/\(run)/evidence/\(artifact)" else { return nil }
        return shot
    }
}
