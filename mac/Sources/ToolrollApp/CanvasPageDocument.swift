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
        let text = detail.preview(option?.key)
        VStack(alignment: .leading, spacing: 16) {
            if renderingImage {
                Text(verbatim: detail.page.frontmatter.title).font(.title.bold())
            }
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("Nothing written yet.").foregroundStyle(.secondary)
            } else {
                NativeMarkdownView(markdown: text, bodyFontSize: 15, canvasPage: true, renderingImage: renderingImage)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    func png() throws -> Data {
        let preview = CanvasPageDocument(detail: detail, option: option, renderingImage: true)
            .padding(24).frame(width: 720).fixedSize(horizontal: false, vertical: true)
        let measure = ImageRenderer(content: preview)
        var shortened = false
        measure.render { size, _ in shortened = size.height > 4000 }
        let renderer = ImageRenderer(content: VStack(spacing: 0) {
            preview.frame(height: shortened ? 3952 : nil, alignment: .top).clipped()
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

    var body: some View {
        let preview = detail.preview(key)
        switch detail.base?.state {
        case "ok":
            if let body = detail.base?.body {
                let old = CanvasPageParts.split(body.replacingOccurrences(of: "\r\n", with: "\n")).body(for: key, earlier: true)
                if old == preview {
                    Text("No changes since the last commit.")
                } else {
                    lines(old: old, new: preview)
                }
            } else {
                Text("Couldn’t read the last saved version.")
            }
        case "none":
            Text("Nothing saved in git yet, so everything here is new.")
            lines(old: "", new: preview)
        case nil:
            ProgressView("Loading changes")
        default:
            Text("Couldn’t read the last saved version.")
        }
    }

    private func lines(old: String, new: String) -> some View {
        let rows = CanvasPageDiff.lines(old: old, new: new)
        return LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rows.indices, id: \.self) { index in
                switch rows[index] {
                case .added(let text): line(text, sign: "+", label: "Added", fill: DesignTokens.diffAddedFill)
                case .removed(let text): line(text, sign: "−", label: "Removed", fill: DesignTokens.diffRemovedFill)
                case .unchanged(let text): line(text, sign: " ", label: "", fill: .clear)
                case .folded(let count):
                    Text("\(count) unchanged lines").foregroundStyle(.secondary).padding(8)
                }
            }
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
