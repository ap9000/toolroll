import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct CanvasPageSplit: ViewModifier {
    let store: WorkbenchStore
    let pages: CanvasPageSession
    let scope: CanvasPageScope
    let running: Bool
    let namespace: Namespace.ID
    let composer: FocusState<Bool>.Binding
    var hasComposer = true
    var minWidth: CGFloat = 380
    var reply = false
    var workflow: ToolrollCore.LeadChatCard? = nil
    var closeWorkflow: (() -> Void)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.controlActiveState) private var active

    func body(content: Content) -> some View {
        let still = reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
        let source = CanvasPageSession.Source(scope: scope, client: store.activeProfile.isDemo ? nil : store.client)
        let visible = workflow != nil || ((reply ? pages.source?.client === source.client : pages.source == source) && pages.open)
        GeometryReader { geometry in
            let compact = geometry.size.width < minWidth + (workflow == nil ? 421 : 481)
            let full = visible && (pages.presentation == .focus || compact)
            let paneMinimum = min(workflow == nil ? 420 : 480, geometry.size.width)
            HSplitView {
                content
                    .frame(width: full ? geometry.size.width : nil)
                    .opacity(full ? 0 : 1)
                    .disabled(full)
                    .accessibilityHidden(full)
                    .frame(minWidth: full ? 0 : (visible ? minWidth : 0), maxWidth: full ? 0 : .infinity)
                    .clipped()
                if visible {
                    Group {
                        if let workflow {
                            MacWorkflowSheet(store: store, card: workflow, close: closeWorkflow).id(workflow.id)
                        } else {
                            CanvasPagePane(store: store, pages: pages, hasComposer: hasComposer, canFocus: !compact)
                        }
                    }
                        .frame(minWidth: paneMinimum, idealWidth: max(paneMinimum, geometry.size.width / 2),
                               maxWidth: .infinity, maxHeight: .infinity)
                        .matchedGeometryEffect(id: workflow.map { "workflow-\($0.id)" } ?? pages.opener ?? "", in: namespace, properties: still ? [] : .position)
                        .transition(still ? .identity : .opacity)
                }
            }
            .animation(still ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1), value: pages.presentation)
            .animation(still ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1), value: workflow?.id)
            .onChange(of: pages.focusComposer) {
                if full && compact { pages.close(keepMessage: true) }
                composer.wrappedValue = true
            }
        }
        .task(id: source) { if !reply { await pages.connect(source) } }
        .onChange(of: running) { was, now in
            if was && !now { Task { await pages.refresh() } }
        }
        .onChange(of: active) { _, now in
            if now == .key { Task { await pages.refresh() } }
        }
        .onKeyPress(.escape) {
            guard visible, !pages.writing, !pages.showLibrary,
                  (NSApp.keyWindow?.firstResponder as? NSTextInputClient)?.hasMarkedText() != true,
                  pages.presentation.escape(menuOpen: NSApp.mainMenu?.highlightedItem != nil) else { return .ignored }
            if !pages.open { pages.close() }
            return .handled
        }
        .sheet(isPresented: Bindable(pages).showLibrary) {
            if let repo = pages.list?.repo {
                CanvasPageLibrary(store: store, repo: repo)
            }
        }
        .onChange(of: pages.showLibrary) { _, shown in
            if !shown { Task { await pages.refresh() } }
        }
    }
}

struct CanvasPageCards: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let store: WorkbenchStore
    let pages: CanvasPageSession
    let namespace: Namespace.ID
    var hasComposer = true
    @FocusState private var focused: String?

    var body: some View {
        if let list = pages.list, !list.pages.isEmpty, let client = store.client,
           pages.source?.client === client, !store.activeProfile.isDemo {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(list.pages.prefix(3)) { card in
                    cardView(card, editable: list.canEdit && hasComposer)
                }
                if list.total > 3, list.repo != nil {
                    Button("\(list.total - 3) more in Library") { pages.showLibrary = true }
                        .buttonStyle(.link)
                }
            }
            .onChange(of: pages.open) { _, open in
                if !open && pages.message == nil { focused = pages.opener }
            }
        }
    }

    private func cardView(_ card: CanvasPageSummary, editable: Bool) -> some View {
        let selected = pages.selection(card.slug, card.options, card.chosenOption)
        let preview = selected?.preview ?? card.preview
        return VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: card.title).font(DesignTokens.typeBody.weight(.semibold)).lineLimit(2)
                HStack {
                    Text(card.genre == "ab-decision" ? "Decision" : "Page")
                    if let date = DirectChatDateParser.parse(card.updatedAt) { Text(RelativeTime.ago(date)) }
                    if card.status == "archived" { Text("Archived") }
                    if let key = card.chosenOption {
                        Label("Chose \(key)", systemImage: "checkmark")
                    }
                }
                .font(DesignTokens.typeCallout).foregroundStyle(.secondary)
            }
            CanvasPageOptions(pages: pages, name: card.slug, options: card.options, chosen: card.chosenOption)
            VStack(alignment: .leading, spacing: 4) {
                if let selected, !selected.title.isEmpty {
                    Text(verbatim: selected.title).fontWeight(.medium).lineLimit(2)
                }
                if !preview.isEmpty {
                    Text(verbatim: preview).lineLimit(3)
                } else if selected == nil {
                    Text("Nothing written yet.").foregroundStyle(.secondary)
                }
            }
            HStack(spacing: 12) {
                Button("Open in Canvas") { pages.show(card.slug) }
                    .buttonStyle(.borderedProminent)
                    .focused($focused, equals: card.slug)
                    .accessibilityHint(Text(verbatim: card.title))
                if editable, let selected, selected.key != card.chosenOption, let destination = pages.scope?.destination {
                    Button("Apply \(selected.key) to \(destination)") {
                        Task { await pages.apply(store: store, card: card, to: pages.scope) }
                    }
                    .buttonStyle(.plain)
                }
            }
            .lineLimit(1)
            .disabled(pages.applying || pages.writing)
            if let message = pages.message, pages.receipt == card.slug, pages.name != card.slug {
                Text(message).font(.callout)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion || (pages.open && pages.opener == card.slug) {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard).fill(ToolrollPalette.field)
            } else {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard).fill(ToolrollPalette.field)
                    .matchedGeometryEffect(id: card.slug, in: namespace, properties: .position)
            }
        }
    }
}

struct CanvasPageOptions: View {
    let pages: CanvasPageSession
    let name: String
    let options: [CanvasPageOption]
    let chosen: String?

    var body: some View {
        if options.count >= 2 {
            let selected = pages.selection(name, options, chosen)
            let picker = Picker("Option", selection: Binding(
                get: { selected?.key ?? "" }, set: { pages.select($0, for: name) }
            )) {
                ForEach(options) { option in
                    Text(verbatim: option.key).tag(option.key)
                        .accessibilityLabel(Text(verbatim: "Option \(option.key) \(option.title)"))
                }
            }.labelsHidden().disabled(pages.applying)
            if options.count <= 5 {
                picker.pickerStyle(.segmented).fixedSize()
            } else {
                picker.pickerStyle(.menu).fixedSize()
            }
        }
    }
}
