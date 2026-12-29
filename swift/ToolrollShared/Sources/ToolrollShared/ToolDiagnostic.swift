public struct ToolDiagnostic: Codable, Equatable, Sendable, Identifiable {
    public let id: Int
    public let tool: String
    public let source: String
    public let error: String
    public let count: Int

    public init(id: Int, tool: String, source: String, error: String, count: Int) {
        self.id = id
        self.tool = tool
        self.source = source
        self.error = error
        self.count = count
    }
}
