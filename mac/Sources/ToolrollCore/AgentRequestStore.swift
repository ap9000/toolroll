import Foundation

public enum AgentRequestKind: String, Codable, Sendable {
    case network
    case worktreeSetup = "worktree-setup"
    case liveView = "live-view"
}

public enum AgentRequestStatus: String, Codable, Sendable {
    case pending
    case approved
    case declined
}

public struct AgentRequestParams: Codable, Equatable, Sendable {
    public var local: String?
    public var mode: String?
    public var hosts: [String]?
    public var command: String?
    public var timeoutSeconds: Int?
    public var showCommands: Bool?

    public init(
        local: String? = nil,
        mode: String? = nil,
        hosts: [String]? = nil,
        command: String? = nil,
        timeoutSeconds: Int? = nil,
        showCommands: Bool? = nil
    ) {
        self.local = local
        self.mode = mode
        self.hosts = hosts
        self.command = command
        self.timeoutSeconds = timeoutSeconds
        self.showCommands = showCommands
    }
}

public struct AgentRequest: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let kind: AgentRequestKind
    public let repo: String
    public let projectName: String
    public let requester: String
    public let summary: String
    public let why: String
    public let params: AgentRequestParams
    public var status: AgentRequestStatus
    public let createdAt: String
    public var resolvedAt: String?
    public var resolutionNote: String?

    public init(
        id: String,
        kind: AgentRequestKind,
        repo: String,
        projectName: String,
        requester: String,
        summary: String,
        why: String,
        params: AgentRequestParams,
        status: AgentRequestStatus = .pending,
        createdAt: String = ISO8601DateFormatter().string(from: Date()),
        resolvedAt: String? = nil,
        resolutionNote: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.repo = repo
        self.projectName = projectName
        self.requester = requester
        self.summary = summary
        self.why = why
        self.params = params
        self.status = status
        self.createdAt = createdAt
        self.resolvedAt = resolvedAt
        self.resolutionNote = resolutionNote
    }
}

public enum AgentRequestStore {
    private struct FileEnvelope: Codable {
        var version: Int = 1
        var requests: [AgentRequest] = []
    }

    public static func requestsFilePath(databasePath: String) -> String {
        let dir = (databasePath as NSString).deletingLastPathComponent
        let runDir = (dir as NSString).appendingPathComponent(".toolroll-run")
        return (runDir as NSString).appendingPathComponent("agent-requests.json")
    }

    public static func load(databasePath: String) -> [AgentRequest] {
        let path = requestsFilePath(databasePath: databasePath)
        guard FileManager.default.fileExists(atPath: path),
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let decoded = try? JSONDecoder().decode(FileEnvelope.self, from: data)
        else {
            return []
        }
        return decoded.requests
    }

    public static func networkTerms(for request: AgentRequest, client: ToolrollClient) async -> AgentNetworkRequestTerms? {
        guard request.kind == .network, request.status == .pending,
              let page = try? await client.fetchProjectSettings(repo: request.repo) else { return nil }
        return page.networkRequests.first { request.appliedWords(terms: $0) != nil }
    }

    public static func loadPending(databasePath: String) -> [AgentRequest] {
        load(databasePath: databasePath).filter { $0.status == .pending }
    }

    @discardableResult
    public static func resolve(
        databasePath: String,
        id: String,
        status: AgentRequestStatus,
        note: String? = nil,
        now: Date = Date()
    ) -> AgentRequest? {
        let path = requestsFilePath(databasePath: databasePath)
        guard var updated = load(databasePath: databasePath).first(where: { $0.id == id }),
              let data = FileManager.default.contents(atPath: path),
              var file = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              var rows = file["requests"] as? [[String: Any]],
              let index = rows.firstIndex(where: { $0["id"] as? String == id }) else {
            return nil
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        updated.status = status
        updated.resolvedAt = formatter.string(from: now)
        if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            updated.resolutionNote = String(note.trimmingCharacters(in: .whitespacesAndNewlines).prefix(400))
        }
        rows[index]["status"] = status.rawValue
        rows[index]["resolvedAt"] = updated.resolvedAt
        rows[index]["resolutionNote"] = updated.resolutionNote
        file["requests"] = rows
        guard let changed = try? JSONSerialization.data(withJSONObject: file, options: [.prettyPrinted, .sortedKeys]) else { return nil }
        return write(changed, to: path) ? updated : nil
    }

    public static func appendForTesting(databasePath: String, request: AgentRequest) {
        let path = requestsFilePath(databasePath: databasePath)
        var envelope = FileEnvelope(version: 1, requests: load(databasePath: databasePath))
        envelope.requests.append(request)
        save(envelope: envelope, to: path)
    }

    private static func save(envelope: FileEnvelope, to path: String) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(envelope) else { return }
        _ = write(data, to: path)
    }

    private static func write(_ data: Data, to path: String) -> Bool {
        let dir = (path as NSString).deletingLastPathComponent
        try? FileManager.default.createDirectory(
            atPath: dir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let tmp = "\(path).\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString.prefix(8)).tmp"
        guard FileManager.default.createFile(atPath: tmp, contents: data + [0x0A], attributes: [.posixPermissions: 0o600]) else { return false }
        return (try? FileManager.default.replaceItemAt(URL(fileURLWithPath: path), withItemAt: URL(fileURLWithPath: tmp))) != nil
    }
}

extension AgentRequest {
    public var appliedWords: String? { appliedWords(terms: nil) }

    public func appliedWords(terms: AgentNetworkRequestTerms?) -> String? {
        switch kind {
        case .network:
            guard status == .pending, let terms, terms.id == id, terms.repo == repo,
                  AgentNetworkRequestTerms.isDigest(terms.digest), !terms.words.isEmpty else { return nil }
            return terms.words.joined(separator: "\n")
        case .worktreeSetup:
            let command = (params.command ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return command.isEmpty ? nil : "Run \(command) in \(repo) before each build"
        case .liveView:
            return (params.showCommands ?? true) ? "Show commands in the live view" : "Hide commands in the live view"
        }
    }
}
