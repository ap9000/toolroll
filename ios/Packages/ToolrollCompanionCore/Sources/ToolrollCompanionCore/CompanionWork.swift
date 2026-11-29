import Foundation

/// Starting work and sending a result back from the phone (`work.v1`, src/companion/work.ts). Both end at a person's
/// approval on the Mac's terms: a new task waits for its plan's yes, and a send-back files one revision that plans
/// afresh. Nothing here approves.
public enum WorkFeature {
    public static let flag = "work.v1"
    public static let v2Flag = "work.v2"
}

public enum WorkLimits {
    /// The task's title (src/task-text.ts TASK_TEXT_LIMITS.title).
    public static let titleChars = 200
    /// The description (the goal; TEXT_LIMITS.goal).
    public static let descriptionChars = 8_000
    /// One comment or the overall note (TEXT_LIMITS.note).
    public static let noteChars = 4_000
    /// Comments one send-back carries.
    public static let comments = 50
    /// Lines one "show more" asks for (DIFF_CONTEXT_MAX).
    public static let contextLines = 100
}

public struct WorkProject: Codable, Equatable, Hashable, Sendable, Identifiable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// `task.projects`: where the account may file; `problem` says why it can't (a viewer, no projects).
public struct WorkProjects: Codable, Equatable, Sendable {
    public let canCreate: Bool
    public let problem: String?
    public let projects: [WorkProject]

    public init(canCreate: Bool, problem: String?, projects: [WorkProject]) {
        self.canCreate = canCreate
        self.problem = problem
        self.projects = projects
    }
}

/// `task.link.read`: an issue or pull request read through the Mac's own gh. Written outside Toolroll.
public struct LinkPreview: Codable, Equatable, Sendable {
    public let url: String
    public let kind: String
    public let number: Int
    public let title: String
    public let body: String
    public let bodyTruncated: Bool?
    public let author: String?
    /// The pull request's head as read; the filing names it, and a head that moved since is refused.
    public let head: String?

    public var isPull: Bool { kind == "pull" }
    public var label: String { "\(isPull ? "Pull request" : "Issue") #\(number)" }

    public init(url: String, kind: String, number: Int, title: String, body: String, bodyTruncated: Bool?, author: String?, head: String?) {
        self.url = url
        self.kind = kind
        self.number = number
        self.title = title
        self.body = body
        self.bodyTruncated = bodyTruncated
        self.author = author
        self.head = head
    }
}

/// What one New task tap sends. `idempotencyKey` is made on the tap and reused for every retry of that tap.
public struct TaskCreateRequest: Codable, Equatable, Sendable {
    public struct Link: Codable, Equatable, Sendable {
        public let url: String
        public let head: String?

        public init(url: String, head: String?) {
            self.url = url
            self.head = head
        }
    }

    public let project: String
    public let title: String?
    public let description: String?
    public let planFirst: Bool
    public let link: Link?
    public let idempotencyKey: String

    public init(project: String, title: String?, description: String?, planFirst: Bool, link: Link?, idempotencyKey: String) {
        self.project = project
        self.title = title
        self.description = description
        self.planFirst = planFirst
        self.link = link
        self.idempotencyKey = idempotencyKey
    }

    /// The same request with another key (only a new tap makes one).
    public func with(key: String) -> TaskCreateRequest {
        TaskCreateRequest(project: project, title: title, description: description, planFirst: planFirst, link: link, idempotencyKey: key)
    }

    /// Whether two requests ask for the same thing (the key aside): an unchanged retry reuses its key.
    public func sameAsk(_ other: TaskCreateRequest) -> Bool { with(key: "") == other.with(key: "") }
}

public struct TaskCreateResult: Codable, Equatable, Sendable {
    public let task: String
    public let title: String?
    public let planning: Bool
    public let replayed: Bool
}

/// One comment on a changed line. `side`: `new` for a line as the result left it (added or unchanged), `old` for a
/// removed line (its old line number).
public struct ReviseComment: Codable, Equatable, Hashable, Sendable {
    public let path: String
    public let line: Int
    public let side: String
    public let note: String

    public init(path: String, line: Int, side: String, note: String) {
        self.path = path
        self.line = line
        self.side = side
        self.note = note
    }
}

public struct TaskReviseRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    /// The terms the diff was read against (`ResultDiff.source`).
    public let source: String
    public let comments: [ReviseComment]
    public let note: String?
    public let idempotencyKey: String

    public init(task: String, run: Int, source: String, comments: [ReviseComment], note: String?, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.source = source
        self.comments = comments
        self.note = note
        self.idempotencyKey = idempotencyKey
    }

    public func with(key: String) -> TaskReviseRequest {
        TaskReviseRequest(task: task, run: run, source: source, comments: comments, note: note, idempotencyKey: key)
    }

    public func sameAsk(_ other: TaskReviseRequest) -> Bool { with(key: "") == other.with(key: "") }
}

public struct TaskReviseResult: Codable, Equatable, Sendable {
    /// The revision's task: it plans afresh and waits for its plan's approval.
    public let task: String
    public let planning: Bool
    public let notes: Int
    public let replayed: Bool
}

/// One part of a file's hunks (`task.diff {file, part}`). A hunk cut between parts appears in both under its header;
/// `continues` says this part's first hunk goes on from the last part's.
public struct ResultDiffFilePart: Codable, Equatable, Sendable {
    public let version: Int
    public let task: String
    public let run: Int
    public let file: ResultDiffFileBody
    public let linesTruncated: Bool
    public let part: Int?
    public let parts: Int?
    public let continues: Bool?

    public init(version: Int, task: String, run: Int, file: ResultDiffFileBody, linesTruncated: Bool, part: Int?, parts: Int?, continues: Bool?) {
        self.version = version
        self.task = task
        self.run = run
        self.file = file
        self.linesTruncated = linesTruncated
        self.part = part
        self.parts = parts
        self.continues = continues
    }

    public init(whole: ResultDiffFile) {
        self.init(version: whole.version, task: whole.task, run: whole.run, file: whole.file, linesTruncated: whole.linesTruncated, part: 0, parts: 1, continues: false)
    }
}

/// Lines a hunk hides (`task.diff {file, from, count}`), read by the Mac at the result's own commit.
public struct ResultDiffContext: Codable, Equatable, Sendable {
    public struct Line: Codable, Equatable, Sendable {
        /// The line's number in the file as the result left it (the Mac's `newLine`).
        public let line: Int
        public let text: String

        enum CodingKeys: String, CodingKey {
            case line = "newLine"
            case text
        }
    }

    public let version: Int
    public let task: String
    public let run: Int
    public let file: Int
    public let from: Int
    public let lines: [Line]
    public let lineCount: Int?
    public let problem: String?
}

/// A file's hunks joined from its parts, in order.
public struct DiffFileAssembly: Equatable, Sendable {
    public private(set) var body: ResultDiffFileBody?
    public private(set) var parts: Int?
    public private(set) var received: Int = 0
    public private(set) var linesTruncated = false

    public init() {}

    public var complete: Bool { parts.map { received >= $0 } ?? false }
    public var nextPart: Int? { complete || parts == nil && received > 0 ? nil : received }

    /// Adds the next part (parts arrive in order; anything else is ignored).
    public mutating func add(_ part: ResultDiffFilePart) {
        let index = part.part ?? 0
        guard index == received else { return }
        received += 1
        parts = part.parts ?? 1
        linesTruncated = linesTruncated || part.linesTruncated
        guard var joined = body else {
            body = part.file
            return
        }
        var hunks = joined.hunks
        var incoming = part.file.hunks
        if part.continues == true, let last = hunks.last, let first = incoming.first, first.header == last.header {
            hunks[hunks.count - 1] = DiffHunk(header: last.header, lines: last.lines + first.lines)
            incoming.removeFirst()
        }
        hunks.append(contentsOf: incoming)
        joined = ResultDiffFileBody(file: joined.file, path: joined.path, oldPath: joined.oldPath, meta: joined.meta, hunks: hunks, lineCount: joined.lineCount)
        body = joined
    }
}

/// Words from the Mac that were written for its terminal or browser ("Press w…", a key to press) never reach the phone
/// as they are: a key hint becomes where to look instead.
public enum DiffPhoneCopy {
    public static func problem(_ words: String) -> String {
        guard let range = words.range(of: #"\s*Press [^.]*\."#, options: .regularExpression) else { return words }
        return words.replacingCharacters(in: range, with: " Open it on your Mac to see the rest.").trimmingCharacters(in: .whitespaces)
    }
}

// MARK: - Wave 2 Task Controls (`work.v2`)

public struct DecisionAnswerRequest: Codable, Equatable, Sendable {
    public let decision: Int
    public let choice: String
    public let note: String?
    public let confirm: Bool?
    public let idempotencyKey: String

    public init(decision: Int, choice: String, note: String? = nil, confirm: Bool? = nil, idempotencyKey: String) {
        self.decision = decision
        self.choice = choice
        self.note = note
        self.confirm = confirm
        self.idempotencyKey = idempotencyKey
    }
}

public struct DecisionAnswerResult: Codable, Equatable, Sendable {
    public let decision: Int
    public let choice: String
    public let label: String?
    public let task: String?
    public let replayed: Bool?
}

public struct TaskUnholdRequest: Codable, Equatable, Sendable {
    public let task: String
    public let hold: Int?
    public let idempotencyKey: String

    public init(task: String, hold: Int? = nil, idempotencyKey: String) {
        self.task = task
        self.hold = hold
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskUnholdResult: Codable, Equatable, Sendable {
    public let task: String
    public let released: Bool
    public let replayed: Bool?
}

public struct TaskRequeueRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let digest: String?
    public let note: String?
    public let idempotencyKey: String

    public init(task: String, run: Int? = nil, digest: String? = nil, note: String? = nil, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.digest = digest
        self.note = note
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskRequeueResult: Codable, Equatable, Sendable {
    public let task: String
    public let requeued: Bool
    public let noteFiled: Bool?
    public let replayed: Bool?
}

public struct TaskPlanAgainRequest: Codable, Equatable, Sendable {
    public let task: String
    public let incident: Int
    public let idempotencyKey: String

    public init(task: String, incident: Int, idempotencyKey: String) {
        self.task = task
        self.incident = incident
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskPlanAgainResult: Codable, Equatable, Sendable {
    public let task: String
    public let planned: Bool
    public let replayed: Bool?
}

public struct TaskSteerRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let note: String
    public let idempotencyKey: String

    public init(task: String, run: Int? = nil, note: String, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.note = note
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskSteerResult: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int?
    public let noteId: Int?
    public let replayed: Bool?
}

public struct TaskStopRequest: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let idempotencyKey: String

    public init(task: String, run: Int, idempotencyKey: String) {
        self.task = task
        self.run = run
        self.idempotencyKey = idempotencyKey
    }
}

public struct TaskStopResult: Codable, Equatable, Sendable {
    public let task: String
    public let run: Int
    public let stopping: Bool
    public let repeated: Bool?
    public let replayed: Bool?
}
