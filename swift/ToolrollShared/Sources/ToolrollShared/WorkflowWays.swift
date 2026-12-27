import Foundation

/// One way a request can go on from a kind of step, as the engine takes it.
///
/// The table is `test/fixtures/workflow-ways.json`, which says what each part means. There the engine proves every row, and
/// a test holds this copy against it, so what the apps say about a chain is what will happen.
struct WorkflowWay: Decodable, Equatable, Sendable {
    enum Made: String, Decodable, Sendable { case own, why, maybe, none }
    enum Empty: String, Decodable, Sendable { case stays, closes, nothing, answer }
    struct When: Decodable, Equatable, Sendable {
        var path: String
        var `is`, not: [WorkflowValue]?

        func holds(for step: WorkflowValue) -> Bool {
            let now = step[path] ?? .null
            return `is`?.contains(now) ?? true && not?.contains(now) != true
        }
    }
    let event: String
    /// The setting that says where it leads. A list's answers each have their own. None where the request ends.
    let way: String?
    var when: When?
    let made: Made
    let rests: Bool
    let empty: Empty?
    /// A judgement, the only one here: it happens as a matter of course, so it is a way out of a round.
    let usual: Bool

    static let known: [String: [WorkflowWay]] = [
        "inbox": [
            .init(event: "a person moves it on", way: "next", made: .none, rests: true, empty: .stays, usual: true),
            .init(event: "its time limit passes first", way: "limit.to", made: .none, rests: true, empty: .nothing, usual: true),
        ],
        "task": [
            .init(event: "the work is done", way: "next", made: .own, rests: true, empty: .stays, usual: true),
            .init(event: "the project's checks fail on it", way: "onFail", made: .why, rests: true, empty: .stays, usual: false),
            .init(event: "the task fails or is cancelled", way: "onFail", made: .none, rests: true, empty: .stays, usual: false),
        ],
        "report": [
            .init(event: "the report is done", way: "next", made: .own, rests: true, empty: .stays, usual: true),
            .init(event: "the task fails or is cancelled", way: "onFail", made: .none, rests: true, empty: .stays, usual: false),
        ],
        "approval": [
            .init(event: "a person approves", way: "next", made: .none, rests: true, empty: .closes, usual: true),
            .init(event: "a subagent approves", way: "next", when: .init(path: "subagent", not: [.null, .string("")]), made: .none, rests: false, empty: .closes, usual: true),
            .init(event: "a person sends it back", way: "onFail", made: .none, rests: true, empty: .nothing, usual: false),
            .init(event: "a subagent sends it back", way: "onFail", when: .init(path: "subagent", not: [.null, .string("")]), made: .none, rests: false, empty: .nothing, usual: false),
            .init(event: "its time limit passes first", way: "limit.to", made: .none, rests: true, empty: .nothing, usual: true),
        ],
        "check": [
            .init(event: "it passes", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it picks an answer", way: "routes", made: .own, rests: false, empty: nil, usual: true),
            .init(event: "it fails", way: "onFail", made: .why, rests: false, empty: .stays, usual: true),
        ],
        "pull-request": [
            .init(event: "its checks pass", way: "next", made: .own, rests: true, empty: .stays, usual: true),
            .init(event: "its checks fail", way: "onFail", made: .why, rests: true, empty: .stays, usual: false),
            .init(event: "there is nothing to open one for", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "update": [
            .init(event: "it is posted", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it can't be posted", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "notify": [
            .init(event: "it is posted", way: "next", made: .none, rests: false, empty: .stays, usual: true),
        ],
        "sort": [
            .init(event: "it is sure", way: "sort.answers", made: .own, rests: false, empty: nil, usual: true),
            .init(event: "it isn't sure", way: "onFail", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it can't be asked", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "draft": [
            .init(event: "it is written", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it can't be written", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "request": [
            .init(event: "it is answered", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it is refused", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "email": [
            .init(event: "it is sent", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it can't be sent", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "tool": [
            .init(event: "it answers", way: "next", made: .own, rests: false, empty: .stays, usual: true),
            .init(event: "it fails", way: "onFail", made: .why, rests: false, empty: .stays, usual: false),
        ],
        "wait": [
            .init(event: "a reply comes", way: "next", when: .init(path: "wait.for", not: [.string("time"), .string("hours")]), made: .own, rests: true, empty: .nothing, usual: true),
            .init(event: "no reply comes in time", way: "onFail", when: .init(path: "wait.for", not: [.string("time"), .string("hours")]), made: .none, rests: true, empty: .stays, usual: true),
            .init(event: "the time is over", way: "next", when: .init(path: "wait.for", is: [.string("time")]), made: .none, rests: true, empty: .stays, usual: true),
            .init(event: "the clock is inside its hours", way: "next", when: .init(path: "wait.for", is: [.string("hours")]), made: .none, rests: false, empty: .stays, usual: true),
        ],
        "subagent": [
            .init(event: "it picks an answer", way: "routes", made: .maybe, rests: false, empty: nil, usual: true),
            .init(event: "it is done", way: "next", when: .init(path: "routes.0", is: [.null]), made: .maybe, rests: false, empty: .stays, usual: true),
            .init(event: "it can't handle it", way: "onFail", made: .none, rests: false, empty: .stays, usual: false),
        ],
        "send": [
            .init(event: "it is sent", way: "next", made: .own, rests: false, empty: .stays, usual: true),
        ],
        "choose": [
            .init(event: "a person picks", way: "options", made: .none, rests: true, empty: .closes, usual: true),
            .init(event: "a person replies instead", way: "onFail", made: .none, rests: true, empty: .answer, usual: true),
            .init(event: "its time limit passes first", way: "limit.to", made: .none, rests: true, empty: .nothing, usual: true),
        ],
        "skill": [
            .init(event: "a person finishes the step", way: "next", made: .own, rests: true, empty: .stays, usual: true),
            .init(event: "a person requests fixes", way: "onFail", made: .own, rests: true, empty: .stays, usual: false),
        ],
        "done": [
            .init(event: "a request gets here", way: nil, made: .none, rests: false, empty: .closes, usual: true),
        ],
    ]
}

/// Where a step's ways lead, as it is set now.
struct WorkflowWays: Equatable, Sendable {
    struct On: Equatable, Sendable {
        /// The setting that leads there.
        let path, to: String
        let made, rests, usual: Bool
    }
    private(set) var on: [On] = []
    /// A request can come to its end here, as a matter of course.
    private(set) var ends = false

    init(_ step: WorkflowValue, _ kind: WorkflowEdit.Kind?) {
        for way in WorkflowWay.known[step["kind"]?.text ?? ""] ?? Self.unknown(step, kind) where way.when?.holds(for: step) != false {
            guard let path = way.way else { ends = true; continue }
            let answers = step.branches.map(\.path).filter { $0.hasPrefix(path + ".") }
            for path in ["next", "onFail", "limit.to"].contains(path) ? [path] : answers {
                if let to = step.target(path) {
                    on.append(.init(path: path, to: to, made: way.made != .none, rests: way.rests, usual: way.usual))
                } else if way.usual, way.empty != .nothing, way.empty != .answer {
                    // It stays there for good unless a time limit then takes it on. An answer nobody has pointed anywhere
                    // yet can't be saved, so nothing is made of it.
                    ends = ends || way.empty != .stays || step.target("limit.to") == nil
                }
            }
        }
    }

    func has(_ path: String) -> Bool { on.contains { $0.path == path } }

    /// A kind from a newer Toolroll: what its settings say, and the best of what isn't known.
    private static func unknown(_ step: WorkflowValue, _ kind: WorkflowEdit.Kind?) -> [WorkflowWay] {
        func way(_ path: String, _ usual: Bool) -> WorkflowWay { .init(event: "", way: path, made: .own, rests: true, empty: .stays, usual: usual) }
        let fails = kind?.fields.contains { $0.path == "onFail" && $0.visible(in: step) } ?? true
        return (kind?.acceptsNext ?? step.branches.isEmpty ? [way("next", true)] : []) + ["options", "routes", "sort.answers"].map { way($0, true) }
            + (fails ? [way("onFail", false)] : [])
    }
}

extension WorkflowEdit {
    /// Whether steps of this sort go this way at all, as it is set now, wherever that leads.
    func takes(_ path: String, _ step: WorkflowValue) -> Bool {
        guard let ways = WorkflowWay.known[step["kind"]?.text ?? ""] else {
            return path == "next" ? kind(of: step)?.acceptsNext ?? step.branches.isEmpty : kind(of: step)?.fields.contains { $0.path == path && $0.visible(in: step) } ?? true
        }
        return ways.contains { $0.way == path && $0.when?.holds(for: step) != false }
    }

    /// Whether a request goes on from both in just the same way.
    public func leads(_ step: WorkflowValue, like other: WorkflowValue) -> Bool {
        WorkflowWays(step, kind(of: step)) == WorkflowWays(other, kind(of: other))
    }
}
