import Foundation

public struct CanvasWebStatus: Decodable, Sendable {
    public let state: String
    public let progress: String?
    public let error: String?
    public let digest: String?
}

extension ToolrollClient {
    public func canvasWebStatus(project: String, start digest: String? = nil, fullResolution: Bool = false) async throws -> CanvasWebStatus {
        guard case .localSession(let credentials) = transport else {
            throw ToolrollClientError.refused("Open this project on the Mac running Toolroll.")
        }
        if let digest {
            var fields = ["repo": project, "digest": digest, "csrf": credentials.csrf]
            if fullResolution { fields["fullResolution"] = "1" }
            let data = try JSONSerialization.data(withJSONObject: fields)
            let request = try makeRequest(path: "/engine/canvas/capture", method: "POST", body: data, includeMutationKey: true)
            return try await send(request, as: CanvasWebStatus.self)
        }
        var query = URLComponents()
        query.queryItems = [URLQueryItem(name: "repo", value: project)]
        let path = "/engine/canvas/status?" + (query.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
        return try await send(makeRequest(path: path), as: CanvasWebStatus.self)
    }
}
