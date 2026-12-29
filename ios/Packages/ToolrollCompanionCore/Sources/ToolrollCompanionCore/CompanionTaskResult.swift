import Foundation
import ToolrollShared

/// `task.result` readable content as the phone shows it (src/companion/reads.ts `taskResult`): a scout's report or a
/// build's handoff, decoded cleanly alongside proof screenshots and check output (`TaskResultEvidence`).
public struct PhoneTaskResult: Decodable, Equatable, Sendable {
    public let task: String
    /// `report` (a scout's investigation) or `code` (a build).
    public let deliverable: String
    public let run: Int?
    public let summary: String?
    public private(set) var evidence: ResultEvidenceSummary?
    public let report: TaskResultReport?
    public let handoff: TaskResultHandoff?
    public let screenshots: [Caption]

    public struct Caption: Decodable, Equatable, Sendable {
        public let caption: String

        public init(caption: String) { self.caption = caption }
    }

    public init(task: String, deliverable: String, run: Int?, summary: String?, report: TaskResultReport?, handoff: TaskResultHandoff?, screenshots: [Caption]) {
        self.task = task
        self.deliverable = deliverable
        self.run = run
        self.summary = summary
        self.report = report
        self.handoff = handoff
        self.screenshots = screenshots
    }

    private enum CodingKeys: String, CodingKey { case task, deliverable, run, summary, evidence, report, handoff, screenshots }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        task = try c.decode(String.self, forKey: .task)
        deliverable = try c.decodeIfPresent(String.self, forKey: .deliverable) ?? "code"
        run = try c.decodeIfPresent(Int.self, forKey: .run)
        summary = try c.decodeIfPresent(String.self, forKey: .summary)
        evidence = try c.decodeIfPresent(ResultEvidenceSummary.self, forKey: .evidence)
        report = try c.decodeIfPresent(TaskResultReport.self, forKey: .report)
        handoff = try c.decodeIfPresent(TaskResultHandoff.self, forKey: .handoff)
        screenshots = try c.decodeIfPresent([Caption].self, forKey: .screenshots) ?? []
    }

    /// The report's written body (its markdown `document`), trimmed: only for a readable report, never empty, and never
    /// when it only repeats the report's title or summary (say it once).
    public var reportBody: String? {
        guard let report, report.ok, let document = report.document else { return nil }
        let body = document.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return nil }
        let plain = Self.plainForm(body)
        for repeated in [report.title, report.summary].compactMap({ $0 }) where Self.plainForm(repeated) == plain { return nil }
        return body
    }

    /// The result's written summary from the Mac, trimmed: nil when blank, or when a readable report already shows its
    /// own summary in the Report card.
    public var writtenSummary: String? {
        if report?.ok == true { return nil }
        let text = summary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return text.isEmpty ? nil : text
    }

    /// The handoff's conclusion, trimmed: nil when blank, or when it says the same as `writtenSummary` (the Mac often
    /// copies the conclusion into the summary), so it is said once.
    public var handoffConclusionShown: String? {
        guard let conclusion = handoff?.conclusion.trimmingCharacters(in: .whitespacesAndNewlines), !conclusion.isEmpty else { return nil }
        if let writtenSummary, Self.plainForm(writtenSummary) == Self.plainForm(conclusion) { return nil }
        return conclusion
    }

    /// Whether there is anything written to show outside a report: a summary, a handoff conclusion or a handoff list.
    public var hasWrittenResult: Bool {
        writtenSummary != nil || handoffConclusionShown != nil || !handoffLists.isEmpty
    }

    public var handoffLists: [HandoffList] {
        guard let handoff else { return [] }
        return [
            HandoffList(label: "Changed", lines: handoff.changes, secondary: false),
            HandoffList(label: "Verification", lines: handoff.verification, secondary: false),
            HandoffList(label: "Risks", lines: handoff.risks, secondary: true),
            HandoffList(label: "Not done", lines: handoff.notDone, secondary: true),
            HandoffList(label: "Follow-ups", lines: handoff.followUps, secondary: true),
        ].compactMap { $0 }
    }

    public static func handoffDisclosureTitle(for more: [HandoffList]) -> String {
        if more.count == 1 { return more[0].label }
        return more.contains { $0.label == "Risks" } ? "Risks and notes" : "More from the agent"
    }

    public struct HandoffList: Equatable, Sendable {
        public let label: String
        public let lines: [String]
        public let secondary: Bool

        init?(label: String, lines: [String], secondary: Bool) {
            let kept = lines.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            guard !kept.isEmpty else { return nil }
            self.label = label
            self.lines = kept
            self.secondary = secondary
        }
    }

    private static func plainForm(_ text: String) -> String {
        text.components(separatedBy: .newlines)
            .map { $0.replacingOccurrences(of: #"^\s*#{1,6}\s+"#, with: "", options: .regularExpression) }
            .joined(separator: " ")
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
    }

    /// How many report-embedded shots have no phone image endpoint (proof screenshots render inline via ResultEvidenceSection).
    public var reportShotCount: Int {
        report?.ok == true ? (report?.shots.filter { $0.problem == nil }.count ?? 0) : 0
    }

    public var screenshotCount: Int {
        screenshots.count + reportShotCount
    }
}

/// The first part of a long report body, shown until the person asks for the full report.
public struct ReportBodyPreview: Equatable, Sendable {
    public let text: String
    public let clipped: Bool

    public init(_ body: String, lines: Int = 12, characters: Int = 720) {
        var kept: [String] = []
        var used = 0
        var clipped = false
        let all = body.components(separatedBy: "\n")
        for (index, line) in all.enumerated() {
            if kept.count >= lines || used >= characters { clipped = index < all.count; break }
            let room = characters - used
            if line.count > room {
                let head = line.prefix(room)
                let cut = head.lastIndex(where: \.isWhitespace).map { head[..<$0] } ?? head
                kept.append(cut.trimmingCharacters(in: .whitespaces) + "…")
                clipped = true
                break
            }
            kept.append(line)
            used += max(line.count, 1)
        }
        while let last = kept.last, last.trimmingCharacters(in: .whitespaces).isEmpty, clipped { kept.removeLast() }
        self.text = kept.joined(separator: "\n")
        self.clipped = clipped
    }
}
