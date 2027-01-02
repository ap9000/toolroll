public struct WebAuthnAssertion: Codable, Equatable, Sendable {
    public static let session = Self(credentialId: "", clientDataJSON: "", authenticatorData: "", signature: "", userHandle: "")
    private enum SessionKey: CodingKey { case useFreshSession }

    public func encode(to encoder: Encoder) throws {
        if self == .session {
            var c = encoder.container(keyedBy: SessionKey.self)
            try c.encode(true, forKey: .useFreshSession)
            return
        }
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(credentialId, forKey: .credentialId)
        try c.encode(clientDataJSON, forKey: .clientDataJSON)
        try c.encode(authenticatorData, forKey: .authenticatorData)
        try c.encode(signature, forKey: .signature)
        try c.encode(userHandle, forKey: .userHandle)
    }

    public let credentialId: String
    public let clientDataJSON: String
    public let authenticatorData: String
    public let signature: String
    public let userHandle: String

    public init(
        credentialId: String,
        clientDataJSON: String,
        authenticatorData: String,
        signature: String,
        userHandle: String
    ) {
        self.credentialId = credentialId
        self.clientDataJSON = clientDataJSON
        self.authenticatorData = authenticatorData
        self.signature = signature
        self.userHandle = userHandle
    }
}
