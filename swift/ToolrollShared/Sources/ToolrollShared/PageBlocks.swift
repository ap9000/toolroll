import Foundation
import Observation

/// The line and index are those of the saved Page, before option selection.
/// See contracts/page-blocks.ts and the common examples in test/fixtures/page-blocks.json.
public struct PageBlock: Decodable, Equatable, Sendable {
    public enum Source: String, Decodable, Sendable { case tasks, roadmap, prCI = "pr-ci", spend, memory }
    public let line: Int
    public let source: Source
    public let limit: Int
    public let board: String?

    public var emptyMessage: String {
        switch source {
        case .tasks: "No recent tasks in this project."
        case .roadmap: "Nothing on the Roadmap yet."
        case .prCI: "No pull request checks yet."
        case .memory: "No active decisions yet."
        case .spend: "No spending recorded this month."
        }
    }

    fileprivate static func selection(_ parsed: [Self], _ indexes: [Int]) -> String {
        let dashboard = parsed.contains { $0.source != .tasks && $0.source != .roadmap }
        return (dashboard ? "dashboard:" : "") + indexes.map(String.init).joined(separator: ",")
    }

    private static let indent = try! NSRegularExpression(pattern: #"^(?: {4}| {0,3}\t)"#)
    private static let tokens = try! NSRegularExpression(pattern:
        #"\\[^\u2028\u2029]|`+|\[\[([^\[\]]{1,200})\]\]|\]\(|[\[\]()]"#)

    public static func parse(_ body: String) -> [Self] {
        guard body.contains("[["), body.utf8.count <= 256 * 1024 else { return [] }
        var blocks: [Self] = []
        var fence: PageCitations.Fence?
        var ticks = 0, brackets = 0, destination = 0
        let lines = body.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        for (line, raw) in lines.components(separatedBy: "\n").enumerated() {
            let ns = raw as NSString
            let range = NSRange(location: 0, length: ns.length)
            let marker = PageCitations.Fence(raw)
            if let open = fence {
                if marker?.closes(open) == true { fence = nil }
                continue
            }
            let trimmed = raw.trimmingCharacters(in: PageCitations.spaces)
            if marker != nil || trimmed.isEmpty {
                fence = marker
                ticks = 0; brackets = 0; destination = 0
                continue
            }
            if indent.firstMatch(in: raw, range: range) != nil { continue }
            for match in tokens.matches(in: raw, range: range) {
                let token = ns.substring(with: match.range)
                if token.hasPrefix("`") {
                    if ticks == 0 { ticks = token.count } else if ticks == token.count { ticks = 0 }
                } else if ticks == 0 {
                    if destination > 0 {
                        if token == "(" { destination += 1 }
                        if token == ")" { destination -= 1 }
                    } else if token == "[" { brackets += 1 }
                    else if token.hasPrefix("]") {
                        if brackets > 0 { brackets -= 1 }
                        if token == "](" { destination += 1 }
                    } else if brackets == 0, trimmed == token, match.range(at: 1).location != NSNotFound,
                              match.range(at: 1).length <= 200,
                              let block = reference(ns.substring(with: match.range(at: 1)), line: line) {
                        blocks.append(block)
                        if blocks.count == 6 { return blocks }
                    }
                }
            }
        }
        return blocks
    }

    private static func reference(_ content: String, line: Int) -> Self? {
        if let match = content.wholeMatch(of: /live:(tasks|pr-ci|memory|spend period=month) limit=([1-9]|1[0-9]|20)/),
           let limit = Int(match.2), let source = Source(rawValue: match.1 == "spend period=month" ? "spend" : String(match.1)) {
            return Self(line: line, source: source, limit: limit, board: nil)
        }
        let text = content.trimmingCharacters(in: PageCitations.spaces)
        guard text.hasPrefix("roadmap:") else { return nil }
        var board: String?, list = false
        for field in String(text.dropFirst(8)).components(separatedBy: PageCitations.spaces) where !field.isEmpty {
            if field == "view=list", !list { list = true }
            else if board == nil, let match = field.wholeMatch(of: /board=(proj:[a-f0-9]{16}|[a-z0-9][a-z0-9_-]{0,79})/) {
                board = String(match.1)
            } else { return nil }
        }
        return list ? Self(line: line, source: .roadmap, limit: 20, board: board ?? "global") : nil
    }
}

public struct PageBlocksReply: Decodable, Sendable {
    public struct Row: Decodable, Sendable {
        public let id, title, status: String
        public init(id: String, title: String, status: String) {
            self.id = id
            self.title = title
            self.status = status
        }
    }

    public struct Block: Decodable, Sendable {
        public let index, line: Int
        public let source: PageBlock.Source
        public let state: String
        public let rows: [Row]
        public let truncated: Bool
        public let restricted: Bool?

        public init(index: Int, block: PageBlock, rows: [Row]) {
            self.index = index
            line = block.line
            source = block.source
            state = "ok"
            self.rows = rows
            truncated = false
            restricted = nil
        }
    }

    // Older engines may ignore the query and return the original Page, whose project is an object.
    private enum CodingKeys: String, CodingKey { case state, sources, dashboard, project, slug, digest, requested, readAt, blocks }
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        if !fields.contains(.requested) {
            state = try fields.decodeIfPresent(String.self, forKey: .state)
            dashboard = try fields.decodeIfPresent(Bool.self, forKey: .dashboard)
            sources = try fields.decodeIfPresent([String].self, forKey: .sources)
            return
        }
        project = try fields.decode(String.self, forKey: .project)
        slug = try fields.decode(String.self, forKey: .slug)
        digest = try fields.decode(String.self, forKey: .digest)
        requested = try fields.decode(String.self, forKey: .requested)
        readAt = try fields.decode(String.self, forKey: .readAt)
        blocks = try fields.decode([Block].self, forKey: .blocks)
    }

    private var state, project, slug, digest, requested, readAt: String?
    fileprivate var unsupported: Bool { state == "unsupported" }
    fileprivate var dashboard: Bool?
    private var sources: [String]?
    private var blocks: [Block]?
    public var supported: Bool { state == "supported" && sources == ["tasks", "roadmap"] }

    public init(supported: Bool) {
        state = supported ? "supported" : "unsupported"
        if supported { sources = ["tasks", "roadmap"] }
    }

    public init(detail: CanvasPageDetail, requested: String, at: Date, blocks: [Block]) {
        project = detail.project.id
        slug = detail.page.slug
        digest = detail.page.digest
        self.requested = requested
        readAt = at.ISO8601Format(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
        self.blocks = blocks
    }

    public func checked(_ detail: CanvasPageDetail, indexes: [Int], parsed: [PageBlock]) throws -> (Date, [Block]) {
        guard project == detail.project.id, slug == detail.page.slug, digest == detail.page.digest,
              requested == PageBlock.selection(parsed, indexes),
              let readAt, let date = try? Date(readAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)),
              let blocks, blocks.count == indexes.count else { throw Failure.invalid }
        for (i, block) in zip(indexes, blocks) {
            guard parsed.indices.contains(i), block.index == i, block.line == parsed[i].line,
                  block.source == parsed[i].source, ["ok", "unavailable"].contains(block.state),
                  block.restricted == nil || (block.restricted == true && block.source == .spend && block.rows.isEmpty && !block.truncated),
                  block.rows.count <= parsed[i].limit,
                  block.rows.allSatisfy({ $0.id.wholeMatch(of: /[A-Za-z0-9][A-Za-z0-9._:-]{0,199}/) != nil })
            else { throw Failure.invalid }
        }
        return (date, blocks)
    }

    public enum Failure: Error { case invalid }
}

/// Collect visibility changes while a batch is in flight. A closed reader never accepts a late reply.
@MainActor @Observable
public final class PageBlockReader {
    public enum Reason { case first, foreground, refresh }
    public var visible = Set<Int>()
    public private(set) var supported: Bool?
    public private(set) var saved: [Int: (date: Date, block: PageBlocksReply.Block)] = [:]
    public private(set) var failed = Set<Int>()
    public var busy: Bool { pending != nil }
    private var pending: Task<Void, Never>?

    public init() {}

    public func stop() {
        pending?.cancel()
        pending = nil
    }

    @discardableResult
    public func load(_ reason: Reason, detail: CanvasPageDetail, parsed: [PageBlock], now: Date = .now,
                     read: @escaping @MainActor (String) async throws -> PageBlocksReply) -> Task<Void, Never>? {
        guard !busy, supported != false else { return nil }
        let indexes = visible.sorted().filter { i in
            switch reason {
            case .first: saved[i] == nil && !failed.contains(i)
            case .foreground: saved[i].map { now.timeIntervalSince($0.date) > 60 } ?? true
            case .refresh: true
            }
        }
        guard !indexes.isEmpty else { return nil }
        pending = Task {
            defer {
                if !Task.isCancelled {
                    pending = nil
                    load(.first, detail: detail, parsed: parsed, read: read)
                }
            }
            do {
                try Task.checkCancellation()
                if supported == nil {
                    let probe = try await read("capabilities")
                    try Task.checkCancellation()
                    supported = probe.supported && (probe.dashboard == true || parsed.allSatisfy { $0.source == .tasks || $0.source == .roadmap })
                    guard supported == true else { return }
                }
                let indexes = indexes.filter { visible.contains($0) }
                guard !indexes.isEmpty else { return }
                let reply = try await read(PageBlock.selection(parsed, indexes))
                try Task.checkCancellation()
                if reply.unsupported {
                    supported = false
                    saved.removeAll()
                    return
                }
                let (date, blocks) = try reply.checked(detail, indexes: indexes, parsed: parsed)
                for block in blocks {
                    if block.state == "ok" && (!block.rows.isEmpty || !block.truncated) {
                        saved[block.index] = (date, block)
                        failed.remove(block.index)
                    } else {
                        if block.source == .spend { saved[block.index] = nil }
                        failed.insert(block.index)
                    }
                }
            } catch {
                if !Task.isCancelled {
                    for i in indexes where parsed.indices.contains(i) && parsed[i].source == .spend { saved[i] = nil }
                    failed.formUnion(indexes)
                }
            }
        }
        return pending
    }
}
