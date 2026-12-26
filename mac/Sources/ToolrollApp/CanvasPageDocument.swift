import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

extension CanvasPageDetail {
    func preview(_ key: String?) -> String {
        CanvasPageParts.split(page.body.replacingOccurrences(of: "\r\n", with: "\n")).body(for: key)
    }
}

struct CanvasPageDocument: View {
    let detail: CanvasPageDetail
    let option: CanvasPageOption?
    var renderingImage = false

    var body: some View {
        let citations = renderingImage ? nil : PageCitations(detail.page.body.replacingOccurrences(of: "\r\n", with: "\n"))
        let text = citations.map { CanvasPageParts.split($0.markdown).body(for: option?.key) }
            ?? CanvasPageParts.forImage(detail.preview(option?.key)).text
        VStack(alignment: .leading, spacing: 16) {
            if renderingImage {
                Text(verbatim: detail.page.frontmatter.title).font(.title.bold())
            }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("Nothing written yet.").foregroundStyle(.secondary)
            } else {
                NativeMarkdownView(markdown: text, bodyFontSize: 15, canvasPage: true, renderingImage: renderingImage, citations: citations)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    func png() throws -> Data {
        let preview = CanvasPageDocument(detail: detail, option: option, renderingImage: true)
            .padding(24).frame(width: 720).fixedSize(horizontal: false, vertical: true)
        let measure = ImageRenderer(content: preview)
        var tall = false
        measure.render { size, _ in tall = size.height > 4000 }
        let shortened = tall || CanvasPageParts.forImage(detail.preview(option?.key)).cut
        let renderer = ImageRenderer(content: VStack(spacing: 0) {
            preview.frame(height: tall ? 3952 : nil, alignment: .top).clipped()
            if shortened { Text("Shortened").font(.callout).frame(height: 48) }
        }
        .background(DesignTokens.surfaceContent)
        .environment(\.colorScheme, .light))
        renderer.scale = 2
        guard let image = renderer.cgImage,
              let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        else { throw CocoaError(.fileWriteUnknown) }
        return data
    }
}

struct CanvasPageChanges: View {
    let detail: CanvasPageDetail
    let key: String?
    @State private var rows: [CanvasPageDiff.Line]?

    private struct Version: Hashable { let digest: String, base: String?, commit: String?, key: String? }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) { content }
        .task(id: Version(digest: detail.page.digest, base: detail.base?.state, commit: detail.base?.commit, key: key)) {
            rows = nil
            guard detail.base != nil else { return }
            let result = await Task.detached(priority: .userInitiated) { [detail, key] in
                let base = (detail.base?.body ?? "").replacingOccurrences(of: "\r\n", with: "\n")
                if detail.base?.state == "edit" { return CanvasPageDiff.lines(old: base, new: detail.fullText) }
                return CanvasPageDiff.lines(old: CanvasPageParts.split(base).body(for: key, earlier: true), new: detail.preview(key))
            }.value
            if !Task.isCancelled { rows = result }
        }
    }

    @ViewBuilder private var content: some View {
        switch detail.base?.state {
        case "ok" where detail.base?.body != nil:
            if rows?.isEmpty == true { Text("No changes since the last commit.") }
            else { changed }
        case "edit":
            if rows?.isEmpty == true { Text("The title and text are the same.") }
            else { changed }
        case "none":
            Text("Nothing saved in git yet, so everything here is new.")
            changed
        case nil:
            ProgressView("Loading changes")
        default:
            Text("Couldn’t read the last saved version.")
        }
    }

    private var changed: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            if let rows {
                ForEach(rows.indices, id: \.self) { index in
                    switch rows[index] {
                    case .added(let text): line(text, sign: "+", label: "Added", fill: DesignTokens.diffAddedFill)
                    case .removed(let text): line(text, sign: "−", label: "Removed", fill: DesignTokens.diffRemovedFill)
                    case .unchanged(let text): line(text, sign: " ", label: "", fill: .clear)
                    case .folded(let count):
                        Text("\(count) unchanged lines").foregroundStyle(.secondary).padding(8)
                    }
                }
            } else { ProgressView() }
        }
        .textSelection(.enabled)
    }

    private func line(_ text: String, sign: String, label: String, fill: Color) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(sign)
            Text(verbatim: text).fixedSize(horizontal: false, vertical: true)
        }
        .font(.body.monospaced())
        .padding(4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(fill)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: label + " " + text))
    }
}
