import Foundation
import struct ToolrollShared.EngineHello

extension ToolrollClient {
    public func serviceVersion() async throws -> String {
        try await engineHello().toolroll
    }

    public func engineHello() async throws -> EngineHello {
        try await send(makeRequest(path: "/engine/hello"), as: EngineHello.self,
                       allowRedirects: false, preserveForbidden: true)
    }
}
