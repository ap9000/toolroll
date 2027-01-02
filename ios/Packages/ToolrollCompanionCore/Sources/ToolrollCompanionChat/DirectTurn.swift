import ToolrollShared

public struct DirectTurn: Decodable, Sendable, Identifiable {
    public let turnId: String?
    public let secretCard: DirectChatSecretCard?
    public let id: Int
    public let agent: String?
    public let origin: String?
    public let receipt: String?
    public let prompt: String
    public let reply: String
    public let failedPatch: String?
    public let problem: String?
    public let retryable: Bool?
    public let status: String
    public let truncated: Bool

    public init(
        id: Int,
        turnId: String? = nil,
        secretCard: DirectChatSecretCard? = nil,
        agent: String? = nil,
        origin: String? = nil,
        receipt: String? = nil,
        prompt: String,
        reply: String,
        failedPatch: String? = nil,
        problem: String? = nil,
        retryable: Bool? = nil,
        status: String = "completed",
        truncated: Bool = false
    ) {
        self.id = id
        self.turnId = turnId
        self.secretCard = secretCard
        self.agent = agent
        self.origin = origin
        self.receipt = receipt
        self.prompt = prompt
        self.reply = reply
        self.failedPatch = failedPatch
        self.problem = problem
        self.retryable = retryable
        self.status = status
        self.truncated = truncated
    }

    public var stoppedByUser: Bool {
        (receipt == "stopped" || status == "stopped") && (problem == nil || problem == "Stopped")
    }
}
