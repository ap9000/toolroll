import SwiftUI
import ToolrollShared
import ImageIO

public struct PagePicture: Identifiable {
    public let id = UUID()
    let source: String?
    let caption: String
    let bytes: @MainActor (Bool) async throws -> Data

    public init(_ caption: String, source: String? = nil, bytes: @escaping @MainActor (Bool) async throws -> Data) {
        self.source = source
        self.caption = caption.isEmpty ? "Screenshot" : caption
        self.bytes = bytes
    }
}

// A page can link both a task and a revision that open the same result.
extension Array where Element == PagePicture {
    mutating func appendScreens(_ pictures: [PagePicture]) {
        var seen = Set(compactMap(\.source))
        append(contentsOf: pictures.filter { picture in
            guard let source = picture.source else { return true }
            return seen.insert(source).inserted
        })
    }
}

public struct PageScreens: View {
    let detail: CanvasPageDetail
    let read: @MainActor (String?) async throws -> [PagePicture]
    @State private var expanded = false
    @State private var images = [PagePicture]()
    @State private var selected: PagePicture?
    @State private var loading = false
    @State private var failed = false
    @State private var retry = 0

    /// The nil source is the project's saved Canvas. Other sources are visible task ids.
    public init(detail: CanvasPageDetail, read: @escaping @MainActor (String?) async throws -> [PagePicture]) {
        self.detail = detail
        self.read = read
    }

    public var body: some View {
        if ["design", "spec", "user-journey"].contains(detail.page.frontmatter.genre) {
            DisclosureGroup("Screens", isExpanded: $expanded) {
                if expanded {
                    VStack(alignment: .leading) {
                        if !images.isEmpty {
                            ScrollView(.horizontal) {
                                LazyHStack(alignment: .top, spacing: 16) {
                                    ForEach(images) { picture in
                                        Picture(picture: picture, open: { selected = picture })
                                    }
                                }
                            }
                        }
                        if loading { ProgressView("Loading screens…") }
                        else if failed {
                            Text("Some screens are unavailable.")
                            Button("Try again") { retry += 1 }.frame(minHeight: 44)
                        } else if images.isEmpty { Text("No saved screens.") }
                    }
                    .task(id: retry) {
                        images = []
                        loading = true
                        failed = false
                        let tasks = detail.returns.filter { $0.kind == "task" && $0.visible }.map { Optional($0.id) }
                        for source in tasks + [nil] {
                            do {
                                let more = try await read(source)
                                try Task.checkCancellation()
                                images.appendScreens(more)
                            } catch {
                                if Task.isCancelled { return }
                                failed = true
                            }
                        }
                        loading = false
                    }
                }
            }
            .frame(minHeight: 44)
            .sheet(item: $selected) { picture in
                VStack {
                    Button("Done") { selected = nil }.keyboardShortcut(.cancelAction)
                    Picture(picture: picture)
                    Text(verbatim: picture.caption)
                }.padding()
                #if os(macOS)
                .frame(minWidth: 560, idealWidth: 860, minHeight: 440, idealHeight: 620)
                #endif
            }
        }
    }

    private struct Picture: View {
        let picture: PagePicture
        var open: (() -> Void)? = nil
        private var full: Bool { open == nil }
        @State private var image: CGImage?
        @State private var failed = false
        @State private var retry = 0

        @ViewBuilder private var preview: some View {
            if let image { Image(decorative: image, scale: 1).resizable().scaledToFit() }
            else if failed { Text("Image unavailable") }
            else { ProgressView().accessibilityLabel("Loading image") }
        }

        var body: some View {
            VStack {
                if let open {
                    Button(action: open) {
                        VStack(alignment: .leading) {
                            preview.frame(width: 200, height: 144)
                            Text(verbatim: picture.caption).lineLimit(2)
                        }.frame(width: 200)
                    }.buttonStyle(.plain)
                } else { preview }
                if failed {
                    Button { retry += 1 } label: { Text("Try again").frame(minHeight: 44) }
                }
            }
            .task(id: retry) {
                failed = false
                do {
                    let data = try await picture.bytes(full)
                    try Task.checkCancellation()
                    guard CanvasImageData.isImage(data),
                          let source = CGImageSourceCreateWithData(data as CFData, nil) else { throw CanvasImageError.malformed }
                    image = full ? CGImageSourceCreateImageAtIndex(source, 0, nil) :
                        CGImageSourceCreateThumbnailAtIndex(source, 0, [
                            kCGImageSourceCreateThumbnailFromImageAlways: true,
                            kCGImageSourceThumbnailMaxPixelSize: 480
                        ] as CFDictionary)
                    failed = image == nil
                } catch { if !Task.isCancelled { failed = true } }
            }
        }
    }
}
