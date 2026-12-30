import CryptoKit
import Foundation

public extension PlanReading {
    var documentHash: String {
        guard let document else { return "" }
        return SHA256.hash(data: Data(document.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

public struct PlanReview: Sendable {
    public struct Group: Sendable {
        public let title: String
        public let symbol: String
        public let checks: [(name: String, statement: String)]
    }

    public let title: String
    public let builderAndLimit: String
    public let summary: String
    public let reading: PlanReading?
    public let groups: [Group]
    public let checkCount: Int
    public let steps: [(title: String, detail: String)]
    public let terms: [ApprovalTerm]
    public let usual: [ApprovalTerm]
    public let usualLabel: String?
    public let details: [ApprovalTerm]
    public let warnings: [ApprovalTerm]
    public let planningNotes: [ApprovalTerm]
    public let visible: [ApprovalTerm]
    public let access: [ApprovalTerm]
    public let cost: [ApprovalTerm]

    public static func changedLabels(from old: ApprovalCard, to new: ApprovalCard) -> Set<String> {
        guard old.task == new.task else { return [] }
        let before = Dictionary(grouping: old.terms, by: { $0.label.lowercased() })
        let after = Dictionary(grouping: new.terms, by: { $0.label.lowercased() })
        var changes = Set(before.keys).union(after.keys).filter { before[$0] != after[$0] }
        if old.reading?.documentHash != new.reading?.documentHash { changes.insert("full plan") }
        if old.reading?.protectedPaths != new.reading?.protectedPaths { changes.insert("protected files") }
        if old.reading?.risks != new.reading?.risks { changes.insert("risk") }
        return changes
    }

    public init(reading: PlanReading?, terms: [ApprovalTerm], usual: [ApprovalTerm] = [], usualLabel: String? = nil,
                fallbackSteps: [String] = [], changed: Set<String> = [], task: String? = nil, latestRun: Int? = nil,
                planner: String? = nil, execution: String? = nil, age: String? = nil, alerts: [ApprovalTerm] = []) {
        self.reading = reading
        self.terms = terms
        self.usual = usual
        self.usualLabel = usualLabel ?? reading?.usualLabel
        let goal = terms.first { ["goal", "change"].contains($0.label.lowercased()) && !$0.words.lowercased().hasPrefix("was ") }?.words ?? ""
        title = reading?.brief?.title ?? Self.short(goal, sentence: true, fallback: "Review this plan")
        summary = reading?.brief?.lead ?? goal
        let settings = terms + usual
        let agent = settings.first { $0.label.lowercased() == "agent" && !$0.words.lowercased().hasPrefix("was ") }?.words
        let builder = agent?.components(separatedBy: "; ").last(where: { $0.hasSuffix(" builds") }) ?? agent ?? execution
        let limit = settings.first { ["may cost", "budget", "cost"].contains($0.label.lowercased()) && !$0.words.lowercased().hasPrefix("was ") }?.words
        let amount = limit?.components(separatedBy: " · stops ").first?.components(separatedBy: "; the agent is stopped there").first
        builderAndLimit = [builder, amount].compactMap { $0 }.joined(separator: " · ")
        let kinds = [
            ("manual-review", "You check", "eye", "you review it"),
            ("screenshot", "Shown in pictures", "photo", "shown in a screenshot"),
            ("check", "Runs automatically", "bolt", "runs automatically"),
            ("changed-path", "Seen in the changed files", "doc", "seen in the changed files")
        ]
        var checks = reading?.checks ?? []
        if checks.isEmpty {
            checks = terms.filter { ["done when", "done", "verify"].contains($0.label.lowercased()) && !$0.words.lowercased().hasPrefix("was ") }
                .flatMap { $0.words.split(separator: "\n").map(String.init) }.map { line in
                    let suffix = line.lastIndex(of: "(").map { String(line[$0...]) } ?? ""
                    let evidence = kinds.filter { suffix.contains($0.3) }.map { $0.0 }
                    let words = String(line.dropLast(evidence.isEmpty ? 0 : suffix.count)).trimmingCharacters(in: .whitespaces)
                    return PlanCheck(id: "", statement: words, evidence: evidence)
                }
        }
        checkCount = checks.count
        groups = kinds.compactMap { key, title, symbol, _ in
            let rows = checks.filter { check in
                check.evidence.contains(key) || (key == "manual-review" && !check.evidence.contains { item in kinds.contains { $0.0 == item } })
            }.map { check in
                let name = reading?.brief?.checks.first { $0.id == check.id }?.name
                return (name ?? Self.short(check.statement, sentence: true, fallback: "Requirement"), check.statement)
            }
            return rows.isEmpty ? nil : Group(title: title, symbol: symbol, checks: rows)
        }
        let milestones = reading?.milestones ?? []
        let names = reading?.brief?.steps ?? []
        steps = (milestones.isEmpty ? fallbackSteps : milestones).enumerated().map { index, detail in
            let named = !milestones.isEmpty && names.count == milestones.count
            return (named ? names[index] : Self.short(detail, fallback: "Review step"), detail)
        }
        let accessLabels = ["files", "scope", "network", "tools", "writes", "reads", "access", "computer use", "project checks"]
        let costLabels = ["may cost", "cost", "budget", "time limit"]
        access = (terms + usual).filter { accessLabels.contains($0.label.lowercased()) }
        cost = (terms + usual).filter { costLabels.contains($0.label.lowercased()) }
        var urgent = alerts
        var remaining = changed.subtracting(["settings", "full plan"])
        var rows: [ApprovalTerm] = []
        let caution = ["note", "warning", "risk", "protected files", "protected work", "release", "access",
                       "computer use", "revision", "plan record", "plan changes", "changed", "sent back"]
        let secondary = ["goal", "change", "done when", "done", "verify", "why model", "sized by", "usual", "files"]
        for row in terms {
            let key = row.label.lowercased()
            remaining.remove(key)
            let differs = changed.contains(key) || reading?.differs?.contains(row.label) == true || row.words.lowercased().hasPrefix("was ")
            let broad = key == "files" && reading?.broadFiles != false
            let legacyAccess = reading?.risky == nil && (accessLabels.contains(key) || costLabels.contains(key)) && key != "files"
            if differs || broad || legacyAccess || caution.contains(key) || reading?.risky?.contains(row.label) == true {
                urgent.append(.init(label: differs ? "Changed · " + row.label : row.label, words: row.words))
            } else if !secondary.contains(key) {
                let words = accessLabels.contains(key) || costLabels.contains(key) ? row.words.prefix(1).uppercased() + row.words.dropFirst() : row.words
                rows.append(.init(label: row.label, words: words))
            }
        }
        for row in usual {
            let key = row.label.lowercased()
            remaining.remove(key)
            if changed.contains(key) || reading?.differs?.contains(row.label) == true || row.words.lowercased().hasPrefix("was ") {
                urgent.append(.init(label: "Changed · " + row.label, words: row.words))
            } else if caution.contains(key) || reading?.risky?.contains(row.label) == true {
                urgent.append(row)
            }
        }
        if let reading {
            if !reading.protectedPaths.isEmpty {
                let label = remaining.remove("protected files") == nil ? "Protected files" : "Changed · Protected files"
                urgent.append(.init(label: label, words: reading.protectedPaths.joined(separator: "\n")))
            }
            if !reading.changes.isEmpty { remaining.remove("changed") }
            for change in reading.changes where !terms.contains(where: { ["Plan changes", "Plan record"].contains($0.label) && $0.words.contains(change) }) {
                urgent.append(.init(label: "Changed", words: change))
            }
            if !reading.risks.isEmpty {
                let label = remaining.remove("risk") == nil ? "Risk" : "Changed · Risk"
                urgent += reading.risks.map { .init(label: label, words: $0) }
            }
        }
        for label in remaining.sorted() {
            urgent.append(.init(label: "Removed", words: label.prefix(1).uppercased() + label.dropFirst()))
        }
        if changed.contains("full plan") { urgent.append(.init(label: "Full plan changed", words: "Review the updated steps before approving.")) }
        if changed.contains("settings"), let usualLabel { urgent.append(.init(label: "Changed · Settings", words: usualLabel)) }
        if let execution { rows.append(.init(label: "Build and review", words: execution)) }
        else {
            if let reviewer = reading?.reviewer { rows.append(.init(label: "Reviewer", words: reviewer)) }
            if let minutes = reading?.estimateMinutes, minutes > 0 { rows.append(.init(label: "Estimated time", words: "~\(minutes) min")) }
        }
        let sizing = ApprovalTerm(label: "Note", words: "Planned first: task sizing is off (Settings → General)")
        let quiet = reading?.risky?.contains(sizing.label) != true && !alerts.contains(sizing)
        planningNotes = quiet ? urgent.filter { $0 == sizing } : []
        warnings = quiet ? urgent.filter { $0 != sizing } : urgent
        visible = rows
        var info: [ApprovalTerm] = []
        if let planner = planner ?? reading?.planner { info.append(.init(label: "Planner", words: planner)) }
        if let age { info.append(.init(label: "Planned", words: age)) }
        if let task { info.append(.init(label: "Task", words: task)) }
        if let run = latestRun ?? reading?.latestRun { info.append(.init(label: "Latest run", words: String(run))) }
        details = info
    }

    /// Keep the original terms in Full plan. Only shorten a limit repeated in the same disclosure.
    public var costRows: [ApprovalTerm] {
        let prefix = "No spend cap · stops at its time limit ("
        let limits = cost.filter { $0.label == "Time limit" && $0.words.hasPrefix("stops after ") }
        return cost.map { row in
            guard row.label == "May cost", row.words.hasPrefix(prefix), row.words.hasSuffix(")") else { return row }
            let time = String(row.words.dropFirst(prefix.count).dropLast())
            guard !time.isEmpty, limits.contains(where: {
                $0.words == "stops after " + time || $0.words.hasSuffix(" turns or " + time)
            }) else { return row }
            return ApprovalTerm(label: row.label, words: "No spend cap")
        }
    }

    private static func short(_ raw: String, sentence: Bool = false, fallback: String) -> String {
        let clean = raw.replacingOccurrences(of: #" — (?:apply the (?:note|\d+ notes) sent back on build #\d+|repair exactly the unmet criteria named below|Collect only the missing observations|Diagnose the saved failed project check)[\s\S]*"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"(?<!\S)(?:[./~\\]\S*/|/|\S+[/\\]\S*[/\\]|\S+[/\\]\S*\.)\S*|\b[\w.-]+\.[a-zA-Z]{1,8}\b"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let stop = sentence ? ".!?\n" : ".!?,;:\n—"
        let first = clean.prefix { !stop.contains($0) }.trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = sentence ? 60 : 40
        if first.isEmpty { return fallback }
        return first.count <= limit ? first : String(first.prefix(limit - 1)) + "…"
    }
}

/// Disclosures on the phone keep the limits and non-routine access on their closed face.
/// A changed term has its own warning, even when its new value is also in a disclosure.
public struct TaskPlanOverview: Sendable {
    public let request: String?
    public var risks: [(term: ApprovalTerm, high: Bool)] = []
    public var details: [ApprovalTerm] = []
    public let notices: [ApprovalTerm]
    public let visible: [ApprovalTerm]
    public let access: [String]
    public let cost: [String]

    public init(_ plan: PlanReview, request: String? = nil) {
        self.request = request
        func line(_ term: ApprovalTerm) -> String {
            switch term.label.lowercased() {
            case "access", "may cost", "cost": term.words
            default: term.label + " · " + term.words
            }
        }
        let onFace = plan.access.filter { plan.warnings.contains($0) }
        access = onFace.map(line)
        cost = plan.costRows.map(line)
        notices = plan.warnings.filter { !onFace.contains($0) && !plan.cost.contains($0) }
        let grouped = Set((plan.access + plan.cost).map(\.label))
        visible = plan.visible.filter { !grouped.contains($0.label) }
    }
}
