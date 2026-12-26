import SwiftUI
import ToolrollShared

public struct CanvasPresenter<Content: View>: View {
    let page: CanvasPageDetail.Page
    let markdown: (String) -> Content
    @State private var showing = false
    @State private var slides = [String]()
    @State private var index = 0

    public init(page: CanvasPageDetail.Page, @ViewBuilder markdown: @escaping (String) -> Content) {
        self.page = page
        self.markdown = markdown
    }

    public var body: some View {
        Button("Present", systemImage: "play") {
            slides = CanvasSlides.split(title: page.frontmatter.title, body: page.body)
            index = 0
            showing = true
        }
        .frame(minHeight: 44)
        #if os(iOS)
        .fullScreenCover(isPresented: $showing) { presentation }
        #else
        .sheet(isPresented: $showing) { presentation.frame(minWidth: 640, idealWidth: 960, minHeight: 420, idealHeight: 600) }
        #endif
        .id(page.digest)
    }

    private func move(_ step: Int) {
        if slides.indices.contains(index + step) { index += step }
    }

    private var presentation: some View {
        VStack(spacing: 16) {
            ScrollView {
                if slides.indices.contains(index) {
                    markdown(slides[index].isEmpty ? page.frontmatter.title : slides[index])
                        .frame(maxWidth: 840, alignment: .leading)
                }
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
            HStack(spacing: 12) {
                Button { move(-1) } label: {
                    Label("Previous", systemImage: "chevron.left").labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                }.keyboardShortcut(.leftArrow, modifiers: []).disabled(index == 0)
                Text("\(index + 1) of \(slides.count)").monospacedDigit()
                Button { move(1) } label: {
                    Label("Next", systemImage: "chevron.right").labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                }.keyboardShortcut(.rightArrow, modifiers: []).disabled(index + 1 >= slides.count)
                Button("Done") { showing = false }.keyboardShortcut(.cancelAction)
            }
        }.padding()
    }
}
