import Foundation

public struct WorkflowList: Codable, Sendable {
    public struct Project: Codable, Sendable, Identifiable {
        public let id, name: String
    }
    public struct Row: Codable, Sendable, Identifiable {
        public let id, name, summary, state: String
        public let revision: Int
        public let template: Bool
        public let questions, defaults: [String]
        public let detail: String?
        public var workflowID: String {
            let parts = id.split(separator: "-")
            return parts.count == 2 && parts.allSatisfy({ Int($0) != nil }) ? String(parts[0]) : id
        }
        public var answers: [String] { questions.indices.map { defaults.indices.contains($0) ? defaults[$0] : "" } }
    }
    public let projects: [Project]
    public let project: String
    public let rows: [Row]
    public let more: Bool
    public let offset: Int?
    public let canAct: Bool?

    public func appending(_ next: Self) -> Self {
        guard project == next.project else { return next }
        let ids = Set(rows.map(\.id))
        return Self(projects: next.projects, project: project, rows: rows + next.rows.filter { !ids.contains($0.id) },
                    more: next.more, offset: next.offset, canAct: next.canAct)
    }

    public static let example = WorkflowList(projects: [.init(id: "shop", name: "Shop")], project: "shop", rows: [
        Row(id: "returns", name: "Review returns", summary: "When you start it", state: "Ready", revision: 1,
            template: false, questions: ["Which order?"], defaults: [], detail: "Check the receipt → Approve a refund?"),
        Row(id: "t-returns", name: "Return requests", summary: "When you start it", state: "Template", revision: 1,
            template: true, questions: [], defaults: [], detail: nil),
        Row(id: "tour", name: "Understand this project", summary: "When you start it", state: "Template", revision: 1,
            template: true, questions: [], defaults: [], detail: "Read the project and write a report.")
    ], more: false, offset: nil, canAct: true)
}

/// A selection or an opaque Lead proposal. Display text is never interpreted as a request.
public struct WorkflowInput: Codable, Sendable, Equatable {
    public let project, id: String?
    public let revision: Int?
    public let answers: [String]?
    public let proposal: Int?
    public var cursor: ReviewCursor?
    public var replace: ProposalDrawing?
    public init(proposal: Int, stamp: String, replace: ProposalDrawing) {
        self.init(proposal: proposal)
        self.stamp = stamp
        self.replace = replace
    }
    public let edit: WorkflowEdit.Draft?
    /// What was on screen when the change was made, and the change.
    public private(set) var stamp: String?
    public private(set) var change: WorkflowPower?

    public init(_ source: WorkflowEdit, change: WorkflowPower) {
        project = source.project
        id = source.id
        revision = source.revision
        stamp = source.intent?.stamp
        self.change = change
        answers = nil
        proposal = nil
        edit = nil
    }

    public init(_ source: WorkflowEdit, draft: WorkflowEdit.Draft) {
        project = source.project
        id = source.id
        revision = source.revision
        edit = draft
        answers = nil
        proposal = nil
    }

    public init(project: String, row: WorkflowList.Row, answers: [String]) {
        edit = nil
        self.project = project
        id = row.id
        revision = row.revision
        self.answers = answers
        proposal = nil
    }

    public init(proposal: Int) {
        edit = nil
        self.proposal = proposal
        project = nil
        id = nil
        revision = nil
        answers = nil
    }
}

public struct WorkflowFieldError: Error, Decodable, Sendable {
    public let field: Int
    public let said: String
}

public struct WorkflowReview: Codable, Sendable {
    public var stamp, source: String?
    public var next: ReviewCursor?
    public var workflowDraft: LeadWorkflowDraft?
    public struct Route: Codable, Sendable {
        public let answer, destination: String
        public let meaning: String?
    }
    public struct Row: Codable, Sendable {
        public let kind, label, text: String
        public private(set) var routes: [Route]?
        public private(set) var after: String?
    }
    public let rows: [Row]?
    public let title, project, button, digest, nonce: String
    public let lines: [String]
    public static func example(_ input: WorkflowInput) -> Self {
        if let change = input.change {
            let row = switch change.act {
            case "schedule": Row(kind: "fact", label: "Runs", text: change.schedule.flatMap(WorkflowClock.init)?.words ?? "On its schedule")
            case "merge": Row(kind: "fact", label: "Merging", text: "Pull requests merge once a person approved them and their checks pass.")
            default: Row(kind: "fact", label: "Merging", text: "Off. Pull requests wait for you to merge.")
            }
            return Self(rows: [row], title: "Review returns", project: "Shop", button: change.act == "schedule" ? "Set schedule" : change.act == "merge" ? "Merge when checks pass" : "Stop merging",
                        digest: "demo", nonce: "demo", lines: [row.label + " · " + row.text])
        }
        if let edit = input.edit { return WorkflowEdit.exampleReview(input, draft: edit) }
        let create = input.proposal != nil
        let tour = input.id == "tour"
        let steps = tour ? ["Write a report on entry points and tests."] :
            ["1. Check the receipt", "2. Draft a reply", "3. Ask for approval before sending"]
        var rows = [Row(kind: "fact", label: "Starts", text: "When you start it")]
        if !tour { rows.append(Row(kind: "fact", label: "First step", text: "Check the receipt")) }
        let starts = rows.map { $0.label + " · " + $0.text }
        if let answer = input.answers?.first {
            rows.append(Row(kind: "fact", label: "Your request", text: answer))
        }
        rows += tour ? [Row(kind: "step", label: steps[0], text: "Then done")] : [
            Row(kind: "step", label: "Check the receipt", text: "Then → Draft a reply."),
            Row(kind: "step", label: "Draft a reply", text: "Then → Ask for approval before sending."),
            Row(kind: "step", label: "Ask for approval before sending", text: "Then done"),
        ]
        return Self(rows: rows, title: tour ? "Understand this project" : "Review returns", project: "Shop",
                    button: create ? "Create workflow" : "Start", digest: "demo", nonce: "demo",
                    lines: starts + (input.answers ?? []) + steps)
    }
}

public struct WorkflowResult: Codable, Sendable {
    public let said: String
    public let href: String?
    public init(said: String, href: String? = nil) {
        self.said = said
        self.href = href
    }
    public static func example(_ input: WorkflowInput) -> Self {
        if input.edit != nil || input.change != nil {
            return Self(said: input.id?.hasPrefix("t-") == true ? "Workflow created (demo)." : "Workflow saved (demo).", href: nil)
        }
        return Self(said: input.proposal == nil ? "Workflow started (demo)." : "Workflow created (demo).", href: input.proposal == nil ? "/flows/12?card=48" : nil)
    }
}

extension LeadPage {
    public static func workflow(_ id: Int, title: String) -> Self {
        Self(id: id, deleted: nil, latest: true, project: nil, slug: nil, title: title,
             action: "Review", actor: "Lead", at: nil, chosenOption: nil, options: nil)
    }
}
