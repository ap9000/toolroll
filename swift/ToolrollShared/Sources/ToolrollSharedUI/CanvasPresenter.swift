import SwiftUI
import ToolrollShared

struct CanvasSlide {
    let content: String
    let notes: String?

    init(_ text: String) {
        let lines = text.components(separatedBy: "\n")
        var fence: PageCitations.Fence?
        for (index, line) in lines.enumerated() {
            let marker = PageCitations.Fence(line)
            if let open = fence {
                if marker?.closes(open) == true { fence = nil }
            } else if let marker {
                fence = marker
            } else if ["### presenter notes", "### speaker notes"].contains(line.lowercased()) {
                let tail = lines.dropFirst(index + 1).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !tail.isEmpty else { break }
                content = lines.prefix(index).joined(separator: "\n")
                notes = tail
                return
            }
        }
        content = text
        notes = nil
    }
}

public struct CanvasDeckPresentation<Content: View>: View {
    let title: String
    let deck: [CanvasSlide]
    let dismiss: () -> Void
    let markdown: (String) -> Content
    @Environment(\.toolrollThemeColors) private var colors
    @State private var index = 0
    @State private var showNotes = false

    public init(page: CanvasPageDetail.Page, dismiss: @escaping () -> Void, @ViewBuilder markdown: @escaping (String) -> Content) {
        title = page.frontmatter.title
        deck = CanvasSlides.split(title: page.frontmatter.title, body: page.body).map(CanvasSlide.init)
        self.dismiss = dismiss
        self.markdown = markdown
    }

    private func move(_ step: Int) {
        if deck.indices.contains(index + step) { index += step }
    }

    public var body: some View {
        let current = deck[index]
        VStack(spacing: 16) {
            ScrollView {
                markdown(current.content.isEmpty ? title : current.content)
                    .frame(maxWidth: 840, alignment: .leading)
            }
            .id(index)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            #if os(iOS)
            .simultaneousGesture(DragGesture(minimumDistance: 48).onEnded { gesture in
                let delta = gesture.translation
                if abs(delta.width) > max(48, abs(delta.height) * 1.5) { move(delta.width < 0 ? 1 : -1) }
            })
            #endif
            if showNotes {
                ScrollView {
                    Text(verbatim: current.notes ?? "No notes on this slide.")
                        .font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .id(index)
                .frame(maxWidth: 840, maxHeight: 140)
                .padding(12)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) { paging; actions }.fixedSize()
                VStack { paging; actions }
            }
        }
        .padding()
        .background(colors.surfaceContent.ignoresSafeArea())
    }

    private var paging: some View {
        HStack {
            Button { move(-1) } label: {
                Label("Previous", systemImage: "chevron.left").labelStyle(.iconOnly)
                    .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
            }.keyboardShortcut(.leftArrow, modifiers: []).disabled(index == 0)
            Text("\(index + 1) of \(deck.count)").monospacedDigit()
            Button { move(1) } label: {
                Label("Next", systemImage: "chevron.right").labelStyle(.iconOnly)
                    .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
            }.keyboardShortcut(.rightArrow, modifiers: []).disabled(index + 1 >= deck.count)
        }
    }

    private var actions: some View {
        HStack {
            if deck.contains(where: { $0.notes != nil }) {
                Button { showNotes.toggle() } label: {
                    Label(showNotes ? "Hide notes" : "Notes", systemImage: "note.text")
                        .frame(minHeight: DesignTokens.targetTouch)
                }
                .keyboardShortcut("n", modifiers: [])
                .accessibilityLabel(showNotes ? "Hide presenter notes" : "Show presenter notes")
            }
            Button(action: dismiss) { Text("Done").frame(minHeight: DesignTokens.targetTouch) }
                .keyboardShortcut(.cancelAction)
        }
    }
}

public struct CanvasPresenter<Content: View>: View {
    let page: CanvasPageDetail.Page
    let markdown: (String) -> Content
    @State private var showing = false

    public init(page: CanvasPageDetail.Page, @ViewBuilder markdown: @escaping (String) -> Content) {
        self.page = page
        self.markdown = markdown
    }

    public var body: some View {
        Button("Present", systemImage: "play") {
            showing = true
        }
        .frame(minHeight: DesignTokens.targetTouch)
        #if os(iOS)
        .fullScreenCover(isPresented: $showing) {
            CanvasDeckPresentation(page: page, dismiss: { showing = false }, markdown: markdown)
                .id(page.digest)
        }
        #else
        .sheet(isPresented: $showing) {
            CanvasDeckPresentation(page: page, dismiss: { showing = false }, markdown: markdown)
                .id(page.digest)
                .frame(minWidth: 640, idealWidth: 960, minHeight: 420, idealHeight: 600)
        }
        #endif
        .id(page.digest)
    }
}
