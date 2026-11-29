import Foundation

/// A source that predates work.v1 (a test double, an older build) says so instead of failing to build.
public extension CompanionDataSource {
    func workProjects() async throws -> WorkProjects { throw Self.workUnsupported }
    func readLink(project: String, url: String) async throws -> LinkPreview { throw Self.workUnsupported }
    func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult { throw Self.workUnsupported }
    func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult { throw Self.workUnsupported }
    func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        ResultDiffFilePart(whole: try await taskDiffFile(task: task, run: run, file: file))
    }
    func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext { throw Self.workUnsupported }

    static var workUnsupported: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to do this from your iPhone.")
    }
}

// MARK: - Live

extension LiveCompanionSource {
    private struct NoParams: Encodable, Sendable {}

    private struct LinkParams: Encodable, Sendable {
        let project: String
        let url: String
    }

    private struct PartParams: Encodable, Sendable {
        let task: String
        let run: String
        let file: Int
        let part: Int
    }

    private struct ContextParams: Encodable, Sendable {
        let task: String
        let run: String
        let file: Int
        let from: Int
        let count: Int
    }

    public func workProjects() async throws -> WorkProjects {
        try await client.call("task.projects", params: NoParams())
    }

    public func readLink(project: String, url: String) async throws -> LinkPreview {
        try await client.call("task.link.read", params: LinkParams(project: project, url: url))
    }

    public func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult {
        try await client.call("task.create", params: request)
    }

    public func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult {
        try await client.call("task.revise", params: request)
    }

    public func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        try await client.call("task.diff", params: PartParams(task: task, run: String(run), file: file, part: part))
    }

    public func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        try await client.call("task.diff", params: ContextParams(task: task, run: String(run), file: file, from: from, count: count))
    }
}

// MARK: - Demo (sample data: it reads, and says plainly that it can't file or send back)

extension DemoCompanionSource {
    static var demoCantWrite: CompanionRPCError {
        CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo can't file tasks or send work back. Pair with your Mac to try it.")
    }

    public func workProjects() async throws -> WorkProjects {
        WorkProjects(canCreate: true, problem: nil, projects: [WorkProject(id: "p0000000000000001", name: "toolroll"), WorkProject(id: "p0000000000000002", name: "payments-api")])
    }

    public func readLink(project: String, url: String) async throws -> LinkPreview { throw Self.demoCantWrite }
    public func createTask(_ request: TaskCreateRequest) async throws -> TaskCreateResult { throw Self.demoCantWrite }
    public func reviseTask(_ request: TaskReviseRequest) async throws -> TaskReviseResult { throw Self.demoCantWrite }

    public func taskDiffFilePart(task: String, run: Int, file: Int, part: Int) async throws -> ResultDiffFilePart {
        guard part == 0 else { throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such part of this file.") }
        return ResultDiffFilePart(whole: try await taskDiffFile(task: task, run: run, file: file))
    }

    public func taskDiffContext(task: String, run: Int, file: Int, from: Int, count: Int) async throws -> ResultDiffContext {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "The demo has only the changed lines.")
    }
}
