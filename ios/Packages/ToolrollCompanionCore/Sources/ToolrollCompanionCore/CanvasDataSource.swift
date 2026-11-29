import Foundation

/// Where the Canvas comes from: the Mac (read-only RPCs, src/companion/canvas.ts) or the built-in demo.
public protocol CanvasDataSource: Sendable {
    func projects() async throws -> CanvasProjects
    func listing(project: String) async throws -> CanvasListing
    func pins(project: String, screen: String?) async throws -> CanvasPins
    /// A small image of the capture the listing named (`key`).
    func thumbnail(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData
    /// The whole capture, read in pieces and checked against the Mac's digest.
    func image(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData
}

// MARK: - Live

public struct LiveCanvasSource: CanvasDataSource {
    private let client: CompanionRelayClient

    public init(client: CompanionRelayClient) {
        self.client = client
    }

    private struct NoParams: Encodable, Sendable {}

    private struct ProjectParams: Encodable, Sendable {
        let project: String
    }

    private struct PinParams: Encodable, Sendable {
        let project: String
        let screen: String?
    }

    struct ScreenParams: Encodable, Sendable {
        let project: String
        let screen: String
        let variant: String
        let key: String?
    }

    struct PieceParams: Encodable, Sendable {
        let project: String
        let screen: String
        let variant: String
        let offset: Int
        let length: Int
        let key: String?
    }

    public func projects() async throws -> CanvasProjects {
        try await client.call("canvas.projects", params: NoParams())
    }

    public func listing(project: String) async throws -> CanvasListing {
        try await client.call("canvas.list", params: ProjectParams(project: project))
    }

    public func pins(project: String, screen: String?) async throws -> CanvasPins {
        try await client.call("canvas.pins", params: PinParams(project: project, screen: screen))
    }

    public func thumbnail(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        let thumb: CanvasThumb = try await client.call("canvas.screen.thumb", params: ScreenParams(project: project, screen: screen, variant: variant.rawValue, key: key))
        guard let data = Data(base64Encoded: thumb.data), CanvasImageData.isImage(data) else { throw CanvasImageError.malformed }
        return CanvasImageData(key: thumb.key, data: data)
    }

    public func image(project: String, screen: String, variant: CanvasVariant, key: String?) async throws -> CanvasImageData {
        try await Self.assemble(key: key) { offset, pieceKey in
            try await client.call(
                "canvas.screen.image",
                params: PieceParams(project: project, screen: screen, variant: variant.rawValue, offset: offset,
                                    length: CanvasImageAssembler.pieceBytes, key: pieceKey),
                as: CanvasImagePiece.self
            )
        }
    }

    /// Reads pieces one after another (one stream at a time, inside the phone's 1 MiB budget) until the capture is whole.
    /// Every piece after the first names the capture the first one started, so a newer capture is never spliced in.
    static func assemble(key: String?, read: (Int, String?) async throws -> CanvasImagePiece) async throws -> CanvasImageData {
        var assembler = CanvasImageAssembler()
        repeat {
            try Task.checkCancellation()
            let piece = try await read(assembler.nextOffset, assembler.key ?? key)
            try assembler.add(piece)
            if piece.length == 0 { break }
        } while !assembler.isComplete
        return try assembler.finish()
    }
}
