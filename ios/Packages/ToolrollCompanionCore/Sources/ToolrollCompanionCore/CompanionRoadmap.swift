import Foundation
import ToolrollShared

/// What the Mac's `device.hello` advertises when it serves Roadmap Slice 3 RPCs (`roadmap.*`) and the `roadmap` live room.
public enum RoadmapFeature {
    public static let flag = "roadmap.v1"
}

// MARK: - Server-Side Grouping & Ordering (0.9.162 EngineAPI contract)

public enum RoadmapGroupBy: String, CaseIterable, Codable, Equatable, Hashable, Sendable, Identifiable {
    case column
    case priority
    case label
    case project
    case assignee
    case provenance
    case createdVia = "created_via"
    case none

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .column: return "Status"
        case .priority: return "Priority"
        case .label: return "Label"
        case .project: return "Project"
        case .assignee: return "Assignee"
        case .provenance: return "Source"
        case .createdVia: return "Created via"
        case .none: return "Flat list"
        }
    }
}

public enum RoadmapOrdering: String, CaseIterable, Codable, Equatable, Hashable, Sendable, Identifiable {
    case manual
    case priority
    case updated
    case created
    case due
    case title

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .manual: return "Manual"
        case .priority: return "Priority"
        case .updated: return "Updated"
        case .created: return "Created"
        case .due: return "Due date"
        case .title: return "Title"
        }
    }
}

// MARK: - RPC Request Models

public struct CompanionRoadmapBoardRequest: Encodable, Equatable, Sendable {
    public var boardId: String
    public var repo: String?
    public var q: String?
    public var columns: [String]?
    public var priorities: [Int]?
    public var whereLabels: [String]?
    public var provenance: [String]?
    public var createdVia: [String]?
    public var actor: String?
    public var schema: [String]?
    public var blocked: String?
    public var hasSubItems: Bool?
    public var due: String?
    public var hasLinks: String?
    public var includeArchived: Bool?
    public var groupBy: RoadmapGroupBy?
    public var groupLabelKey: String?
    public var sort: RoadmapOrdering?
    public var orderCompletedByRecency: Bool?
    public var showCompleted: Bool?
    public var showSubItems: Bool?
    public var showEmptyGroups: Bool?
    public var perColumnLimit: Int?

    public init(
        boardId: String = "global",
        repo: String? = nil,
        q: String? = nil,
        columns: [String]? = nil,
        priorities: [Int]? = nil,
        whereLabels: [String]? = nil,
        provenance: [String]? = nil,
        createdVia: [String]? = nil,
        actor: String? = nil,
        schema: [String]? = nil,
        blocked: String? = nil,
        hasSubItems: Bool? = nil,
        due: String? = nil,
        hasLinks: String? = nil,
        includeArchived: Bool? = nil,
        groupBy: RoadmapGroupBy? = nil,
        groupLabelKey: String? = nil,
        sort: RoadmapOrdering? = nil,
        orderCompletedByRecency: Bool? = nil,
        showCompleted: Bool? = nil,
        showSubItems: Bool? = nil,
        showEmptyGroups: Bool? = nil,
        perColumnLimit: Int? = nil
    ) {
        self.boardId = boardId
        self.repo = repo
        self.q = q
        self.columns = columns
        self.priorities = priorities
        self.whereLabels = whereLabels
        self.provenance = provenance
        self.createdVia = createdVia
        self.actor = actor
        self.schema = schema
        self.blocked = blocked
        self.hasSubItems = hasSubItems
        self.due = due
        self.hasLinks = hasLinks
        self.includeArchived = includeArchived
        self.groupBy = groupBy
        self.groupLabelKey = groupLabelKey
        self.sort = sort
        self.orderCompletedByRecency = orderCompletedByRecency
        self.showCompleted = showCompleted
        self.showSubItems = showSubItems
        self.showEmptyGroups = showEmptyGroups
        self.perColumnLimit = perColumnLimit
    }

    private enum CodingKeys: String, CodingKey {
        case boardId, repo, q, columns, priorities
        case whereLabels = "where"
        case provenance, createdVia, actor, schema, blocked, hasSubItems, due, hasLinks, includeArchived
        case groupBy, groupLabelKey, sort, orderCompletedByRecency
        case showCompleted, showSubItems, showEmptyGroups, perColumnLimit
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(boardId, forKey: .boardId)
        try c.encodeIfPresent(repo, forKey: .repo)
        try c.encodeIfPresent(q, forKey: .q)
        try c.encodeIfPresent(columns, forKey: .columns)
        try c.encodeIfPresent(priorities, forKey: .priorities)
        try c.encodeIfPresent(whereLabels, forKey: .whereLabels)
        try c.encodeIfPresent(provenance, forKey: .provenance)
        try c.encodeIfPresent(createdVia, forKey: .createdVia)
        try c.encodeIfPresent(actor, forKey: .actor)
        try c.encodeIfPresent(schema, forKey: .schema)
        try c.encodeIfPresent(blocked, forKey: .blocked)
        try c.encodeIfPresent(hasSubItems, forKey: .hasSubItems)
        try c.encodeIfPresent(due, forKey: .due)
        try c.encodeIfPresent(hasLinks, forKey: .hasLinks)
        try c.encodeIfPresent(includeArchived, forKey: .includeArchived)
        try c.encodeIfPresent(groupBy, forKey: .groupBy)
        try c.encodeIfPresent(groupLabelKey, forKey: .groupLabelKey)
        try c.encodeIfPresent(sort, forKey: .sort)
        try c.encodeIfPresent(orderCompletedByRecency, forKey: .orderCompletedByRecency)
        if let showCompleted {
            try c.encode(showCompleted ? "all" : "hide", forKey: .showCompleted)
        }
        try c.encodeIfPresent(showSubItems, forKey: .showSubItems)
        try c.encodeIfPresent(showEmptyGroups, forKey: .showEmptyGroups)
        try c.encodeIfPresent(perColumnLimit, forKey: .perColumnLimit)
    }
}

public struct CompanionRoadmapColumnRequest: Encodable, Equatable, Sendable {
    public var boardId: String
    public var columnId: String
    public var groupKey: String?
    public var cursor: String?
    public var limit: Int?
    public var repo: String?
    public var q: String?
    public var columns: [String]?
    public var priorities: [Int]?
    public var whereLabels: [String]?
    public var groupBy: RoadmapGroupBy?
    public var groupLabelKey: String?
    public var sort: RoadmapOrdering?
    public var orderCompletedByRecency: Bool?
    public var showCompleted: Bool?
    public var showSubItems: Bool?
    public var includeArchived: Bool?

    public init(
        boardId: String = "global",
        columnId: String,
        groupKey: String? = nil,
        cursor: String? = nil,
        limit: Int? = nil,
        repo: String? = nil,
        q: String? = nil,
        columns: [String]? = nil,
        priorities: [Int]? = nil,
        whereLabels: [String]? = nil,
        groupBy: RoadmapGroupBy? = nil,
        groupLabelKey: String? = nil,
        sort: RoadmapOrdering? = nil,
        orderCompletedByRecency: Bool? = nil,
        showCompleted: Bool? = nil,
        showSubItems: Bool? = nil,
        includeArchived: Bool? = nil
    ) {
        self.boardId = boardId
        self.columnId = columnId
        self.groupKey = groupKey
        self.cursor = cursor
        self.limit = limit
        self.repo = repo
        self.q = q
        self.columns = columns
        self.priorities = priorities
        self.whereLabels = whereLabels
        self.groupBy = groupBy
        self.groupLabelKey = groupLabelKey
        self.sort = sort
        self.orderCompletedByRecency = orderCompletedByRecency
        self.showCompleted = showCompleted
        self.showSubItems = showSubItems
        self.includeArchived = includeArchived
    }

    private enum CodingKeys: String, CodingKey {
        case boardId, columnId, groupKey, cursor, limit, repo, q, columns, priorities
        case whereLabels = "where"
        case groupBy, groupLabelKey, sort, orderCompletedByRecency, showCompleted, showSubItems, includeArchived
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(boardId, forKey: .boardId)
        try c.encode(columnId, forKey: .columnId)
        try c.encodeIfPresent(groupKey, forKey: .groupKey)
        try c.encodeIfPresent(cursor, forKey: .cursor)
        try c.encodeIfPresent(limit, forKey: .limit)
        try c.encodeIfPresent(repo, forKey: .repo)
        try c.encodeIfPresent(q, forKey: .q)
        try c.encodeIfPresent(columns, forKey: .columns)
        try c.encodeIfPresent(priorities, forKey: .priorities)
        try c.encodeIfPresent(whereLabels, forKey: .whereLabels)
        try c.encodeIfPresent(groupBy, forKey: .groupBy)
        try c.encodeIfPresent(groupLabelKey, forKey: .groupLabelKey)
        try c.encodeIfPresent(sort, forKey: .sort)
        try c.encodeIfPresent(orderCompletedByRecency, forKey: .orderCompletedByRecency)
        if let showCompleted {
            try c.encode(showCompleted ? "all" : "hide", forKey: .showCompleted)
        }
        try c.encodeIfPresent(showSubItems, forKey: .showSubItems)
        try c.encodeIfPresent(includeArchived, forKey: .includeArchived)
    }
}

public struct CompanionRoadmapCreateRequest: Encodable, Equatable, Sendable {
    public var boardId: String?
    public var columnId: String?
    public var parentItemId: String?
    public var repo: String?
    public var schemaId: String?
    public var title: String
    public var body: String?
    public var priority: Int?
    public var assignee: String?
    public var dueAt: String?
    public var labels: [String]?
    public var links: [RoadmapLink]?
    public var idempotencyKey: String

    public init(
        boardId: String? = nil,
        columnId: String? = nil,
        parentItemId: String? = nil,
        repo: String? = nil,
        schemaId: String? = nil,
        title: String,
        body: String? = nil,
        priority: Int? = nil,
        assignee: String? = nil,
        dueAt: String? = nil,
        labels: [String]? = nil,
        links: [RoadmapLink]? = nil,
        idempotencyKey: String
    ) {
        self.boardId = boardId
        self.columnId = columnId
        self.parentItemId = parentItemId
        self.repo = repo
        self.schemaId = schemaId
        self.title = title
        self.body = body
        self.priority = priority
        self.assignee = assignee
        self.dueAt = dueAt
        self.labels = labels
        self.links = links
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapUpdateRequest: Encodable, Equatable, Sendable {
    public var archived: Bool?
    public var itemId: String
    public var version: Int?
    public var title: String?
    public var body: String?
    public var priority: Int?
    public var repo: String?
    public var assignee: String?
    public var dueAt: String?
    public var links: [RoadmapLink]?
    public var idempotencyKey: String

    public init(
        itemId: String,
        version: Int? = nil,
        archived: Bool? = nil,
        title: String? = nil,
        body: String? = nil,
        priority: Int? = nil,
        repo: String? = nil,
        assignee: String? = nil,
        dueAt: String? = nil,
        links: [RoadmapLink]? = nil,
        idempotencyKey: String
    ) {
        self.archived = archived
        self.itemId = itemId
        self.version = version
        self.title = title
        self.body = body
        self.priority = priority
        self.repo = repo
        self.assignee = assignee
        self.dueAt = dueAt
        self.links = links
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapLabelRequest: Encodable, Equatable, Sendable {
    public var itemId: String
    public var add: [String]?
    public var remove: [String]?
    public var idempotencyKey: String

    public init(itemId: String, add: [String]? = nil, remove: [String]? = nil, idempotencyKey: String) {
        self.itemId = itemId
        self.add = add
        self.remove = remove
        self.idempotencyKey = idempotencyKey
    }
}

public struct CompanionRoadmapDepRequest: Encodable, Equatable, Sendable {
    public var itemId: String
    public var action: String
    public var otherItemId: String
    public var kind: String
    public var idempotencyKey: String

    public init(itemId: String, action: String, otherItemId: String, kind: String, idempotencyKey: String) {
        self.itemId = itemId
        self.action = action
        self.otherItemId = otherItemId
        self.kind = kind
        self.idempotencyKey = idempotencyKey
    }

    private enum CodingKeys: String, CodingKey {
        case itemId, action
        case otherItemId = "targetItemId"
        case kind, idempotencyKey
    }
}

public struct CompanionRoadmapCommentRequest: Encodable, Equatable, Sendable {
    public var itemId: String
    public var body: String
    public var idempotencyKey: String

    public init(itemId: String, body: String, idempotencyKey: String) {
        self.itemId = itemId
        self.body = body
        self.idempotencyKey = idempotencyKey
    }
}

// MARK: - Share Extension & App Intent Draft (never silent-submits)

public struct CompanionRoadmapDraft: Codable, Equatable, Sendable {
    public static let maxTitleCharacters = 200
    public static let maxBodyCharacters = 8_000
    public static let maxURLCharacters = 2_000

    public var title: String
    public var body: String
    public var url: String?
    public var repo: String?

    public init(title: String, body: String = "", url: String? = nil, repo: String? = nil) {
        self.title = title
        self.body = body
        self.url = url
        self.repo = repo
    }

    public enum Problem: Error, Equatable, Sendable {
        case emptyTitle
        case titleTooLong(Int)
        case bodyTooLong(Int)
        case invalidURL
        case looksLikeSecret

        public var message: String {
            switch self {
            case .emptyTitle: return "Give this roadmap item a title."
            case .titleTooLong(let n): return "That title is \(n) characters; keep it under \(maxTitleCharacters)."
            case .bodyTooLong(let n): return "That note is \(n) characters; keep it under \(maxBodyCharacters)."
            case .invalidURL: return "Only http and https links can be attached to a roadmap draft."
            case .looksLikeSecret: return "That looks like it contains a password or key, so it wasn't added."
            }
        }
    }

    public static func validate(title: String, body: String = "", url: String? = nil, repo: String? = nil) -> Result<CompanionRoadmapDraft, Problem> {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return .failure(.emptyTitle) }
        guard cleanTitle.count <= maxTitleCharacters else { return .failure(.titleTooLong(cleanTitle.count)) }

        let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleanBody.count <= maxBodyCharacters else { return .failure(.bodyTooLong(cleanBody.count)) }

        var cleanURL: String? = nil
        if let rawURL = url?.trimmingCharacters(in: .whitespacesAndNewlines), !rawURL.isEmpty {
            guard rawURL.count <= maxURLCharacters,
                  let parsed = URLComponents(string: rawURL),
                  let scheme = parsed.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = parsed.host, !host.isEmpty
            else {
                return .failure(.invalidURL)
            }
            cleanURL = rawURL
        }

        if CompanionSecretRedactor.containsSecret(cleanTitle)
            || (!cleanBody.isEmpty && CompanionSecretRedactor.containsSecret(cleanBody))
            || (cleanURL != nil && CompanionSecretRedactor.containsSecret(cleanURL!)) {
            return .failure(.looksLikeSecret)
        }

        return .success(CompanionRoadmapDraft(title: cleanTitle, body: cleanBody, url: cleanURL, repo: repo))
    }
}

/// Atomic single-consume handoff file in the App Group written by ToolrollShareExtension and read once by the app.
/// Never opens a network connection and never silent-submits.
public struct CompanionShareDraftStore: Sendable {
    public static let fileName = "share-roadmap-draft.json"
    public static let ttlSeconds: TimeInterval = 15 * 60

    private struct Envelope: Codable {
        let version: Int
        let savedAt: Date
        let draft: CompanionRoadmapDraft
    }

    public let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    public static func appGroup(_ identifier: String?) -> CompanionShareDraftStore? {
        guard let identifier, !identifier.isEmpty, !identifier.hasPrefix("$("),
              let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: identifier)
        else { return nil }
        return CompanionShareDraftStore(directory: url)
    }

    private var fileURL: URL { directory.appendingPathComponent(Self.fileName) }

    public func save(_ draft: CompanionRoadmapDraft, now: Date = Date()) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSinceEpoch
        let data = try encoder.encode(Envelope(version: 1, savedAt: now, draft: draft))
        try data.write(to: fileURL, options: .atomic)
    }

    /// Reads, validates, and removes any pending shared draft. Returns nil if absent, corrupt, secret-shaped, or expired.
    public func consume(now: Date = Date()) -> CompanionRoadmapDraft? {
        defer { try? FileManager.default.removeItem(at: fileURL) }
        guard let data = try? Data(contentsOf: fileURL) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSinceEpoch
        guard let envelope = try? decoder.decode(Envelope.self, from: data),
              envelope.version == 1,
              abs(now.timeIntervalSince(envelope.savedAt)) <= Self.ttlSeconds
        else { return nil }
        if case .success(let valid) = CompanionRoadmapDraft.validate(
            title: envelope.draft.title,
            body: envelope.draft.body,
            url: envelope.draft.url,
            repo: envelope.draft.repo
        ) {
            return valid
        }
        return nil
    }

    public func clear() {
        try? FileManager.default.removeItem(at: fileURL)
    }
}

private extension JSONEncoder.DateEncodingStrategy {
    static var millisecondsSinceEpoch: JSONEncoder.DateEncodingStrategy { .millisecondsSince1970 }
}

private extension JSONDecoder.DateDecodingStrategy {
    static var millisecondsSinceEpoch: JSONDecoder.DateDecodingStrategy { .millisecondsSince1970 }
}

// MARK: - iPad Hardware Keyboard Linear Shortcuts (matching Mac RoadmapKeymap.swift)

public enum CompanionRoadmapShortcutAction: String, Sendable, CaseIterable, Equatable {
    case moveDown = "move-down"
    case moveUp = "move-up"
    case open = "open"
    case escape = "escape"
    case toggleLayout = "toggle-layout"
    case toggleInspector = "toggle-inspector"
    case search = "search"
    case goInbox = "go-inbox"
    case goMine = "go-mine"
    case goNext = "go-next"
    case goDone = "go-done"
    case create = "create"
    case status = "status"
    case priority = "priority"
    case labelAdd = "label-add"
    case comment = "comment"
    case promote = "promote"
    case filter = "filter"
    case copyId = "copy-id"
}

public enum CompanionRoadmapKeyResolution: Sendable, Equatable {
    case action(CompanionRoadmapShortcutAction)
    case commandMenu
    case help
    case pendingChord(String)
    case unhandled
}

public struct CompanionRoadmapShortcutBinding: Sendable, Equatable, Identifiable {
    public var id: String { keys }
    public let keys: String
    public let displayKeys: String
    public let says: String
    public let resolution: CompanionRoadmapKeyResolution

    public init(keys: String, displayKeys: String, says: String, resolution: CompanionRoadmapKeyResolution) {
        self.keys = keys
        self.displayKeys = displayKeys
        self.says = says
        self.resolution = resolution
    }
}

public struct CompanionRoadmapKeyInput: Sendable, Equatable {
    public let key: String
    public let command: Bool
    public let shift: Bool
    public let option: Bool
    public let control: Bool

    public init(key: String, command: Bool = false, shift: Bool = false, option: Bool = false, control: Bool = false) {
        self.key = key
        self.command = command
        self.shift = shift
        self.option = option
        self.control = control
    }
}

public enum CompanionRoadmapKeymap {
    public static let chordWindowSeconds: TimeInterval = 0.8

    public static let allBindings: [CompanionRoadmapShortcutBinding] = [
        .init(keys: "j", displayKeys: "j", says: "Next item", resolution: .action(.moveDown)),
        .init(keys: "k", displayKeys: "k", says: "Previous item", resolution: .action(.moveUp)),
        .init(keys: "Enter", displayKeys: "⏎", says: "Open selected item", resolution: .action(.open)),
        .init(keys: "Escape", displayKeys: "Esc", says: "Close inspector or clear selection", resolution: .action(.escape)),
        .init(keys: "Cmd+B", displayKeys: "⌘B", says: "Switch List and Board", resolution: .action(.toggleLayout)),
        .init(keys: "Cmd+I", displayKeys: "⌘I", says: "Toggle item detail", resolution: .action(.toggleInspector)),
        .init(keys: "Cmd+K", displayKeys: "⌘K", says: "Jump to…", resolution: .commandMenu),
        .init(keys: "/", displayKeys: "/", says: "Search roadmap", resolution: .action(.search)),
        .init(keys: "g i", displayKeys: "g i", says: "Go to Inbox", resolution: .action(.goInbox)),
        .init(keys: "g b", displayKeys: "g b", says: "Go to Next up", resolution: .action(.goNext)),
        .init(keys: "g d", displayKeys: "g d", says: "Go to Done", resolution: .action(.goDone)),
        .init(keys: "g m", displayKeys: "g m", says: "Go to My items", resolution: .action(.goMine)),
        .init(keys: "c", displayKeys: "c", says: "New roadmap item", resolution: .action(.create)),
        .init(keys: "s", displayKeys: "s", says: "Move column", resolution: .action(.status)),
        .init(keys: "p", displayKeys: "p", says: "Change priority", resolution: .action(.priority)),
        .init(keys: "l", displayKeys: "l", says: "Add label", resolution: .action(.labelAdd)),
        .init(keys: "Cmd+M", displayKeys: "⌘M", says: "Add comment", resolution: .action(.comment)),
        .init(keys: "t", displayKeys: "t", says: "Turn into task", resolution: .action(.promote)),
        .init(keys: "f", displayKeys: "f", says: "Filter items", resolution: .action(.filter)),
        .init(keys: "Cmd+.", displayKeys: "⌘.", says: "Copy item ID", resolution: .action(.copyId)),
        .init(keys: "?", displayKeys: "?", says: "Keyboard shortcuts", resolution: .help),
    ]

    public static func canonicalKey(_ input: CompanionRoadmapKeyInput) -> String? {
        let lower = input.key.lowercased()
        if input.command && !input.option && !input.control && !input.shift {
            switch lower {
            case "b": return "Cmd+B"
            case "i": return "Cmd+I"
            case "k": return "Cmd+K"
            case "m": return "Cmd+M"
            case ".": return "Cmd+."
            default: return nil
            }
        }
        if input.command || input.control || input.option {
            return nil
        }
        switch input.key {
        case "\r", "\n", "Enter", "Return": return "Enter"
        case "\u{1B}", "Escape": return "Escape"
        case "ArrowDown": return "j"
        case "ArrowUp": return "k"
        default: break
        }
        if input.shift, input.key == "?" { return "?" }
        return input.key
    }

    private static let singleMap: [String: CompanionRoadmapKeyResolution] = {
        var map: [String: CompanionRoadmapKeyResolution] = [:]
        for b in allBindings where !b.keys.contains(" ") {
            map[b.keys] = b.resolution
        }
        return map
    }()

    private static let chordMap: [String: [String: CompanionRoadmapKeyResolution]] = {
        var map: [String: [String: CompanionRoadmapKeyResolution]] = [:]
        for b in allBindings {
            let parts = b.keys.split(separator: " ").map(String.init)
            guard parts.count == 2 else { continue }
            map[parts[0], default: [:]][parts[1]] = b.resolution
        }
        return map
    }()

    public struct State: Sendable, Equatable {
        public private(set) var pendingChord: String?
        private var pendingAt: Date?

        public init() {}

        public mutating func clearPending() {
            pendingChord = nil
            pendingAt = nil
        }

        public mutating func resolve(_ input: CompanionRoadmapKeyInput, now: Date = Date()) -> CompanionRoadmapKeyResolution {
            if let at = pendingAt, now.timeIntervalSince(at) > CompanionRoadmapKeymap.chordWindowSeconds {
                clearPending()
            }
            guard let key = CompanionRoadmapKeymap.canonicalKey(input) else {
                clearPending()
                return .unhandled
            }
            if key == "Escape" {
                clearPending()
                return .action(.escape)
            }
            if let prefix = pendingChord {
                clearPending()
                return CompanionRoadmapKeymap.chordMap[prefix]?[key.lowercased()] ?? .unhandled
            }
            if CompanionRoadmapKeymap.chordMap[key] != nil {
                pendingChord = key
                pendingAt = now
                return .pendingChord(key)
            }
            return CompanionRoadmapKeymap.singleMap[key] ?? .unhandled
        }
    }
}

// MARK: - Default CompanionDataSource Implementations

public extension CompanionDataSource {
    func roadmapBoard(_ request: CompanionRoadmapBoardRequest) async throws -> RoadmapBoardResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to use the Roadmap.")
    }
    func roadmapColumn(_ request: CompanionRoadmapColumnRequest) async throws -> RoadmapColumnPageResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to load more Roadmap items.")
    }
    func roadmapItem(id: String) async throws -> RoadmapItemDetailResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to view Roadmap items.")
    }
    func roadmapEvents(boardId: String, since: Int, limit: Int?) async throws -> RoadmapEventsResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for Roadmap events.")
    }
    func roadmapSchema(boardId: String) async throws -> RoadmapSchemaResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for Roadmap schemas.")
    }
    func roadmapViews(boardId: String) async throws -> RoadmapViewsResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac for Roadmap views.")
    }
    func roadmapCreate(_ request: CompanionRoadmapCreateRequest) async throws -> RoadmapMutatedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to add Roadmap items.")
    }
    func roadmapUpdate(_ request: CompanionRoadmapUpdateRequest) async throws -> RoadmapMutatedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to update Roadmap items.")
    }
    func roadmapLabel(_ request: CompanionRoadmapLabelRequest) async throws -> RoadmapMutatedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to edit Roadmap labels.")
    }
    func roadmapDep(_ request: CompanionRoadmapDepRequest) async throws -> RoadmapMutatedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to edit Roadmap dependencies.")
    }
    func roadmapComment(_ request: CompanionRoadmapCommentRequest) async throws -> RoadmapMutatedResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to comment on Roadmap items.")
    }
}

// MARK: - LiveCompanionSource Roadmap RPCs

extension LiveCompanionSource {
    private struct RoadmapItemIdParams: Encodable, Sendable { let itemId: String }
    private struct RoadmapBoardIdParams: Encodable, Sendable { let boardId: String }
    private struct RoadmapEventsParams: Encodable, Sendable {
        let boardId: String
        let since: Int
        let limit: Int?
    }

    public func roadmapBoard(_ request: CompanionRoadmapBoardRequest) async throws -> RoadmapBoardResponse {
        try await client.call("roadmap.board", params: request)
    }

    public func roadmapColumn(_ request: CompanionRoadmapColumnRequest) async throws -> RoadmapColumnPageResponse {
        try await client.call("roadmap.column", params: request)
    }

    public func roadmapItem(id: String) async throws -> RoadmapItemDetailResponse {
        try await client.call("roadmap.item", params: RoadmapItemIdParams(itemId: id))
    }

    public func roadmapEvents(boardId: String, since: Int, limit: Int?) async throws -> RoadmapEventsResponse {
        try await client.call("roadmap.events", params: RoadmapEventsParams(boardId: boardId, since: since, limit: limit))
    }

    public func roadmapSchema(boardId: String) async throws -> RoadmapSchemaResponse {
        try await client.call("roadmap.schema", params: RoadmapBoardIdParams(boardId: boardId))
    }

    public func roadmapViews(boardId: String) async throws -> RoadmapViewsResponse {
        try await client.call("roadmap.views", params: RoadmapBoardIdParams(boardId: boardId))
    }

    public func roadmapCreate(_ request: CompanionRoadmapCreateRequest) async throws -> RoadmapMutatedResponse {
        try await client.call("roadmap.item.create", params: request)
    }

    public func roadmapUpdate(_ request: CompanionRoadmapUpdateRequest) async throws -> RoadmapMutatedResponse {
        try await client.call("roadmap.item.update", params: request)
    }

    public func roadmapLabel(_ request: CompanionRoadmapLabelRequest) async throws -> RoadmapMutatedResponse {
        try await client.call("roadmap.label", params: request)
    }

    public func roadmapDep(_ request: CompanionRoadmapDepRequest) async throws -> RoadmapMutatedResponse {
        try await client.call("roadmap.dep", params: request)
    }

    public func roadmapComment(_ request: CompanionRoadmapCommentRequest) async throws -> RoadmapMutatedResponse {
        try await client.call("roadmap.comment", params: request)
    }
}

// MARK: - DemoCompanionSource Roadmap Fixtures

extension DemoCompanionSource {
    private static let demoBoardSummary = RoadmapBoardSummary(
        id: "global",
        repo: nil,
        name: "Roadmap",
        agentInboxColumnId: "inbox",
        statusSync: true
    )

    private static let demoColumns: [(id: String, name: String, role: String, position: Double)] = [
        ("inbox", "Inbox", "inbox", 1000),
        ("next_up", "Next up", "next_up", 2000),
        ("in_progress", "In progress", "in_progress", 3000),
        ("done", "Done", "done", 4000),
    ]

    private static let demoCards: [RoadmapCard] = [
        RoadmapCard(
            id: "rm_demo_1", version: 1, boardId: "global", columnId: "inbox",
            repo: "/demo/toolroll", projectName: "api-gateway", schemaId: "idea",
            title: "Show elapsed timer in Deck undo bar",
            priority: 1, assignee: nil, dueAt: nil,
            labels: [RoadmapLabel(k: "area", v: "ios")], extraLabelsCount: 0,
            linkedTasks: [], extraTasksCount: 0, needsYou: false,
            subItemsTotal: 0, subItemsDone: 0, blockedByCount: 0, commentsCount: 1,
            createdVia: "companion", contentProvenance: "person",
            actor: RoadmapActor(person: "demo"), position: 1000,
            createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-10T12:00:00.000Z"
        ),
        RoadmapCard(
            id: "rm_demo_2", version: 2, boardId: "global", columnId: "next_up",
            repo: "/demo/toolroll", projectName: "api-gateway", schemaId: "idea",
            title: "Tighten webhook signature replay window",
            priority: 3, assignee: "demo", dueAt: "2026-12-18T00:00:00.000Z",
            labels: [RoadmapLabel(k: "area", v: "security")], extraLabelsCount: 0,
            linkedTasks: [
                RoadmapLinkedTask(
                    taskId: CompanionDemoFixtures.decideTask,
                    title: "Plan ready for webhook replay check",
                    relation: "promotes",
                    state: "plan_ready",
                    statusWord: "Plan ready",
                    statusTone: "needs",
                    needsYou: true,
                    href: "/t/\(CompanionDemoFixtures.decideTask)"
                ),
            ],
            extraTasksCount: 0, needsYou: true,
            subItemsTotal: 2, subItemsDone: 1, blockedByCount: 0, commentsCount: 2,
            createdVia: "web", contentProvenance: "person",
            actor: RoadmapActor(person: "demo"), position: 1000,
            createdAt: "2026-12-09T14:00:00.000Z", updatedAt: "2026-12-10T15:00:00.000Z"
        ),
        RoadmapCard(
            id: "rm_demo_3", version: 1, boardId: "global", columnId: "next_up",
            repo: "/demo/toolroll", projectName: "companion", schemaId: "idea",
            title: "Add iPad multi-column board drag",
            priority: 2, assignee: nil, dueAt: nil,
            labels: [RoadmapLabel(k: "area", v: "ipad")], extraLabelsCount: 0,
            linkedTasks: [], extraTasksCount: 0, needsYou: false,
            subItemsTotal: 0, subItemsDone: 0, blockedByCount: 0, commentsCount: 0,
            createdVia: "companion", contentProvenance: "person",
            actor: RoadmapActor(person: "demo"), position: 2000,
            createdAt: "2026-12-09T18:00:00.000Z", updatedAt: "2026-12-10T11:00:00.000Z"
        ),
        RoadmapCard(
            id: "rm_demo_4", version: 1, boardId: "global", columnId: "in_progress",
            repo: "/demo/toolroll", projectName: "api-gateway", schemaId: "idea",
            title: "Stream subagent progress on one watch",
            priority: 2, assignee: "demo", dueAt: nil,
            labels: [RoadmapLabel(k: "area", v: "runtime")], extraLabelsCount: 0,
            linkedTasks: [
                RoadmapLinkedTask(
                    taskId: CompanionDemoFixtures.runningTask,
                    title: "Running stream migration",
                    relation: "promotes",
                    state: "running",
                    statusWord: "Building",
                    statusTone: "info",
                    needsYou: false,
                    href: "/t/\(CompanionDemoFixtures.runningTask)"
                ),
            ],
            extraTasksCount: 0, needsYou: false,
            subItemsTotal: 0, subItemsDone: 0, blockedByCount: 0, commentsCount: 0,
            createdVia: "web", contentProvenance: "person",
            actor: RoadmapActor(person: "demo"), position: 1000,
            createdAt: "2026-12-08T09:00:00.000Z", updatedAt: "2026-12-10T15:30:00.000Z"
        ),
        RoadmapCard(
            id: "rm_demo_5", version: 1, boardId: "global", columnId: "done",
            repo: "/demo/toolroll", projectName: "companion", schemaId: "idea",
            title: "Ship monochrome Signal palette on widgets",
            priority: 1, assignee: "demo", dueAt: nil,
            labels: [RoadmapLabel(k: "area", v: "design")], extraLabelsCount: 0,
            linkedTasks: [], extraTasksCount: 0, needsYou: false,
            subItemsTotal: 0, subItemsDone: 0, blockedByCount: 0, commentsCount: 0,
            createdVia: "web", contentProvenance: "person",
            actor: RoadmapActor(person: "demo"), position: 1000,
            createdAt: "2026-12-05T10:00:00.000Z", updatedAt: "2026-12-09T17:00:00.000Z",
            completedAt: "2026-12-09T17:00:00.000Z"
        ),
    ]

    public func roadmapBoard(_ request: CompanionRoadmapBoardRequest) async throws -> RoadmapBoardResponse {
        var filtered = Self.demoCards
        if let q = request.q?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
            filtered = filtered.filter { $0.title.localizedCaseInsensitiveContains(q) }
        }
        if let cols = request.columns, !cols.isEmpty {
            let set = Set(cols)
            filtered = filtered.filter { set.contains($0.columnId) }
        }
        if let priorities = request.priorities, !priorities.isEmpty {
            let set = Set(priorities)
            filtered = filtered.filter { set.contains($0.priority) }
        }
        if request.showCompleted == false {
            filtered = filtered.filter { $0.columnId != "done" }
        }
        if request.sort == .priority {
            filtered.sort { $0.priority > $1.priority }
        } else if request.sort == .updated {
            filtered.sort { $0.updatedAt > $1.updatedAt }
        } else if request.sort == .title {
            filtered.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
        }

        let columns: [RoadmapColumnView] = Self.demoColumns.map { col in
            let items = filtered.filter { $0.columnId == col.id }
            return RoadmapColumnView(
                id: col.id, name: col.name, role: col.role, wipLimit: nil, position: col.position,
                totalCount: items.count, shownCount: items.count, hasMore: false, nextCursor: nil, items: items
            )
        }

        let groups: [RoadmapGroupView]? = {
            switch request.groupBy ?? .column {
            case .priority:
                let buckets: [(Int, String)] = [(3, "Urgent"), (2, "High"), (1, "Medium"), (0, "No priority")]
                return buckets.compactMap { p, name in
                    let items = filtered.filter { $0.priority == p }
                    if items.isEmpty && request.showEmptyGroups != true { return nil }
                    return RoadmapGroupView(
                        id: "priority:\(p)", name: name, role: nil, wipLimit: nil, isColumn: false,
                        totalCount: items.count, shownCount: items.count, hasMore: false, nextCursor: nil, items: items
                    )
                }
            case .project:
                let grouped = Dictionary(grouping: filtered) { $0.projectName ?? "Workspace" }
                return grouped.keys.sorted().map { name in
                    let items = grouped[name] ?? []
                    return RoadmapGroupView(
                        id: "project:\(name)", name: name, role: nil, wipLimit: nil, isColumn: false,
                        totalCount: items.count, shownCount: items.count, hasMore: false, nextCursor: nil, items: items
                    )
                }
            case .none:
                return [
                    RoadmapGroupView(
                        id: "all", name: "All items", role: nil, wipLimit: nil, isColumn: false,
                        totalCount: filtered.count, shownCount: filtered.count, hasMore: false, nextCursor: nil, items: filtered
                    ),
                ]
            default:
                return columns.map { col in
                    RoadmapGroupView(
                        id: col.id, name: col.name, role: col.role, wipLimit: col.wipLimit, isColumn: true,
                        totalCount: col.totalCount, shownCount: col.shownCount, hasMore: col.hasMore, nextCursor: col.nextCursor, items: col.items
                    )
                }
            }
        }()

        return RoadmapBoardResponse(
            version: 1,
            board: Self.demoBoardSummary,
            columns: columns,
            groups: groups,
            projects: [
                RoadmapProjectOption(path: "/demo/toolroll", name: "api-gateway"),
                RoadmapProjectOption(path: "/demo/companion", name: "companion"),
            ],
            latestSeq: 5,
            canEdit: true,
            totalCount: filtered.count,
            shownCount: filtered.count
        )
    }

    public func roadmapColumn(_ request: CompanionRoadmapColumnRequest) async throws -> RoadmapColumnPageResponse {
        let items = Self.demoCards.filter { $0.columnId == request.columnId }
        return RoadmapColumnPageResponse(
            version: 1, boardId: request.boardId, columnId: request.columnId,
            items: items, totalCount: items.count, hasMore: false, nextCursor: nil, reset: false
        )
    }

    public func roadmapItem(id: String) async throws -> RoadmapItemDetailResponse {
        let card = Self.demoCards.first { $0.id == id } ?? Self.demoCards[0]
        let item = RoadmapItem(
            id: card.id, version: card.version, boardId: card.boardId, columnId: card.columnId,
            parentItemId: card.parentItemId, parentTitle: card.parentTitle, repo: card.repo,
            projectName: card.projectName, schemaId: card.schemaId, title: card.title,
            priority: card.priority, assignee: card.assignee, dueAt: card.dueAt,
            labels: card.labels, extraLabelsCount: card.extraLabelsCount,
            linkedTasks: card.linkedTasks, extraTasksCount: card.extraTasksCount,
            needsYou: card.needsYou, subItemsTotal: card.subItemsTotal, subItemsDone: card.subItemsDone,
            blockedByCount: card.blockedByCount, commentsCount: card.commentsCount,
            createdVia: card.createdVia, contentProvenance: card.contentProvenance,
            actor: card.actor, position: card.position, createdAt: card.createdAt,
            updatedAt: card.updatedAt, completedAt: card.completedAt, archivedAt: card.archivedAt,
            body: "Sample roadmap context for \(card.title).",
            bodyBlocks: [], links: [], allLabels: card.labels, allLinkedTasks: card.linkedTasks, fields: [:]
        )
        return RoadmapItemDetailResponse(
            version: 1,
            item: item,
            columns: Self.demoColumns.map { RoadmapColumnSummary(id: $0.id, name: $0.name, role: $0.role, wipLimit: nil, position: $0.position) },
            subItems: [],
            deps: [],
            comments: [
                RoadmapComment(
                    id: 1,
                    body: "Keep this aligned with Signal tokens and Dynamic Type.",
                    blocks: [],
                    actor: RoadmapActor(person: "demo"),
                    contentProvenance: "person",
                    createdAt: "2026-12-10T11:30:00.000Z"
                ),
            ],
            activity: [],
            projects: [RoadmapProjectOption(path: "/demo/toolroll", name: "api-gateway")],
            canEdit: true,
            canPromote: true
        )
    }

    public func roadmapEvents(boardId: String, since: Int, limit: Int?) async throws -> RoadmapEventsResponse {
        RoadmapEventsResponse(version: 1, boardId: boardId, events: [], latestSeq: max(since, 5))
    }

    public func roadmapSchema(boardId: String) async throws -> RoadmapSchemaResponse {
        RoadmapSchemaResponse(
            version: 1,
            board: Self.demoBoardSummary,
            columns: Self.demoColumns.map { RoadmapColumnSummary(id: $0.id, name: $0.name, role: $0.role, wipLimit: nil, position: $0.position) },
            allowedRepos: [RoadmapProjectOption(path: "/demo/toolroll", name: "api-gateway")],
            schemas: [RoadmapSchemaDef(id: "idea", title: "Idea", fields: [])],
            labelConvention: "key=value",
            limits: RoadmapLimits(title: 200, body: 8000, comment: 4000, maxLabelsPerItem: 16, maxDepsPerItem: 20, maxLinksPerItem: 10, maxBulkItems: 50)
        )
    }

    public func roadmapViews(boardId: String) async throws -> RoadmapViewsResponse {
        RoadmapViewsResponse(
            version: 1,
            boardId: boardId,
            views: [],
            defaultDisplay: nil,
            boards: [RoadmapBoardOption(id: "global", repo: nil, name: "Roadmap", itemCount: Self.demoCards.count)],
            schemas: [RoadmapSchemaDef(id: "idea", title: "Idea", fields: [])],
            ingestNotice: nil
        )
    }

    public func roadmapCreate(_ request: CompanionRoadmapCreateRequest) async throws -> RoadmapMutatedResponse {
        return RoadmapMutatedResponse(version: 1, ok: true, error: nil, message: nil, itemId: "rm_demo_new", itemVersion: 1, seq: 6, affected: 1, replayed: false)
    }

    public func roadmapUpdate(_ request: CompanionRoadmapUpdateRequest) async throws -> RoadmapMutatedResponse {
        return RoadmapMutatedResponse(version: 1, ok: true, error: nil, message: nil, itemId: request.itemId, itemVersion: (request.version ?? 1) + 1, seq: 7, affected: 1, replayed: false)
    }

    public func roadmapLabel(_ request: CompanionRoadmapLabelRequest) async throws -> RoadmapMutatedResponse {
        return RoadmapMutatedResponse(version: 1, ok: true, error: nil, message: nil, itemId: request.itemId, itemVersion: 2, seq: 8, affected: 1, replayed: false)
    }

    public func roadmapDep(_ request: CompanionRoadmapDepRequest) async throws -> RoadmapMutatedResponse {
        return RoadmapMutatedResponse(version: 1, ok: true, error: nil, message: nil, itemId: request.itemId, itemVersion: 2, seq: 9, affected: 1, replayed: false)
    }

    public func roadmapComment(_ request: CompanionRoadmapCommentRequest) async throws -> RoadmapMutatedResponse {
        return RoadmapMutatedResponse(version: 1, ok: true, error: nil, message: nil, itemId: request.itemId, itemVersion: 2, seq: 10, affected: 1, replayed: false)
    }
}

// MARK: - Session & Request-Generation Guard (prevents cross-Mac and cross-filter response bleed)

/// Tracks Roadmap session epoch and per-operation request generations so late successes or failures from a
/// previous Mac, an unpaired session, or a superseded filter/query are discarded before touching cache,
/// notices, or widget snapshots.
public struct RoadmapRequestGuard: Sendable {
    public struct BoardToken: Equatable, Sendable {
        public let sessionEpoch: Int
        public let boardGeneration: UInt64
        public let request: CompanionRoadmapBoardRequest
    }

    public struct ItemToken: Equatable, Sendable {
        public let sessionEpoch: Int
        public let itemId: String
        public let itemGeneration: UInt64
    }

    public struct SessionToken: Equatable, Sendable {
        public let sessionEpoch: Int
    }

    public private(set) var sessionEpoch: Int = 0
    public private(set) var boardGeneration: UInt64 = 0
    private var itemGenerations: [String: UInt64] = [:]
    public private(set) var activeBoardRequest: CompanionRoadmapBoardRequest?

    public init() {}

    /// Call on every Mac switch, unpair, terminal refusal, or demo mode toggle. Invalidates every in-flight
    /// board load, pagination call, item read, and mutation follow-up.
    public mutating func resetSession() {
        sessionEpoch += 1
        boardGeneration += 1
        itemGenerations.removeAll()
        activeBoardRequest = nil
    }

    /// Starts a board load for `request`, superseding any earlier board load or pagination in flight.
    public mutating func beginBoardLoad(_ request: CompanionRoadmapBoardRequest) -> BoardToken {
        boardGeneration += 1
        activeBoardRequest = request
        return BoardToken(sessionEpoch: sessionEpoch, boardGeneration: boardGeneration, request: request)
    }

    /// Binds a column/group pagination request to the current session, board generation, and active query.
    /// Returns nil when `request` no longer matches the board on screen.
    public func beginPagination(for request: CompanionRoadmapBoardRequest) -> BoardToken? {
        guard activeBoardRequest == nil || activeBoardRequest == request else { return nil }
        return BoardToken(sessionEpoch: sessionEpoch, boardGeneration: boardGeneration, request: request)
    }

    /// Starts an item detail read for `id`, superseding any earlier in-flight read for that item.
    public mutating func beginItemLoad(id: String) -> ItemToken {
        let next = (itemGenerations[id] ?? 0) + 1
        itemGenerations[id] = next
        return ItemToken(sessionEpoch: sessionEpoch, itemId: id, itemGeneration: next)
    }

    /// Captures the current session epoch for a Roadmap write or preview operation.
    public func beginSessionOperation() -> SessionToken {
        SessionToken(sessionEpoch: sessionEpoch)
    }

    public func isCurrent(_ token: BoardToken) -> Bool {
        token.sessionEpoch == sessionEpoch
            && token.boardGeneration == boardGeneration
            && activeBoardRequest == token.request
    }

    public func isCurrent(_ token: ItemToken) -> Bool {
        token.sessionEpoch == sessionEpoch
            && itemGenerations[token.itemId] == token.itemGeneration
    }

    public func isCurrent(_ token: SessionToken) -> Bool {
        token.sessionEpoch == sessionEpoch
    }
}

public extension RoadmapBoardResponse {
    /// Derives the Next-up widget snapshot only for an unfiltered board load.
    func nextUpSnapshot(for request: CompanionRoadmapBoardRequest) -> CompanionSnapshot.RoadmapNextUpSnapshot? {
        guard request.q == nil, request.repo == nil, request.columns == nil,
              request.priorities == nil, request.whereLabels == nil,
              let nextUp = columns.first(where: { $0.role == "next_up" }) else {
            return nil
        }
        return CompanionSnapshot.RoadmapNextUpSnapshot(
            count: nextUp.totalCount,
            items: nextUp.items.prefix(CompanionGlance.maxItems).map {
                .init(id: $0.id, title: $0.title, priority: $0.priority, project: $0.projectName, needsYou: $0.needsYou)
            }
        )
    }
}
