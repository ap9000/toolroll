import SwiftUI
import ToolrollShared

public struct LeadPageLabel: View {
    let page: LeadPage
    @Environment(\.dynamicTypeSize) private var typeSize

    private var items: AnyLayout {
        typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 6))
    }
    @Environment(\.toolrollThemeColors) private var colors
    public init(_ page: LeadPage) { self.page = page }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: page.title ?? "Page").font(.body.weight(.semibold)).lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            if page.latest == true {
                items {
                    Text(verbatim: page.action ?? "").lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    Text(verbatim: (typeSize.isAccessibilitySize ? "" : "· ") + (page.actor ?? "Lead"))
                    if let stamp = page.at, let time = try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true)) {
                        Text(time, style: .time)
                    }
                }.font(.footnote).foregroundStyle(.secondary)
                if let options = page.options, !options.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(options) { option in
                            let picked = option.key == page.chosenOption
                            Text(verbatim: option.key + " · " + option.title + (picked ? " ✓" : ""))
                                .fontWeight(picked ? .semibold : .regular)
                                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                        }
                    }.font(.subheadline)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: page.latest == true ? 52 : 44, alignment: .leading)
        .padding(.vertical, page.latest == true ? 10 : 0)
        .padding(.horizontal, page.latest == true ? 14 : 0)
        // Standalone workflow buttons supply their own surface. Page rows share one with Undo.
        .background(page.slug == nil && page.latest == true ? colors.surfaceField : Color.clear, in: RoundedRectangle(cornerRadius: 16))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

public struct LeadPageWindow: Sendable {
    public var cards: [LeadPage] = []
    fileprivate var read: Set<Int> = []
    fileprivate var visible: Set<Int> = []

    public func requested(_ refs: [LeadPageRef]) -> [LeadPageRef] {
        if refs.count <= 48 { return refs }
        return Array(refs.filter { visible.contains($0.id) }.suffix(48))
    }
    public var failed = false
    public var canEdit = false
    public var revision = 0
    public init() {}

    @MainActor public static func load(_ refs: [LeadPageRef], into window: Binding<Self>,
        disconnected: (Error) -> Bool = { _ in false },
        fetch: ([Int]) async throws -> LeadPageBatch) async {
        let ids = refs.map(\.id)
        guard !ids.isEmpty else { return }
        do {
            await Task.yield()
            try Task.checkCancellation()
            let batch = try await fetch(ids)
            try Task.checkCancellation()
            window.wrappedValue.cards = batch.cards
            window.wrappedValue.read = Set(ids)
            window.wrappedValue.failed = false
            window.wrappedValue.canEdit = batch.canEdit == true
        } catch {
            guard !Task.isCancelled else { return }
            window.wrappedValue.failed = true
            window.wrappedValue.canEdit = false
            if !(error is URLError) && !disconnected(error) { window.wrappedValue.cards = [] }
        }
    }
}

public struct LeadPageRows<Row: View>: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let refs: [LeadPageRef]
    @Binding var window: LeadPageWindow
    let row: (LeadPage) -> Row
    let inactive: Bool
    let undo: (@MainActor (LeadPage) async throws -> Void)?
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.self) private var env
    @State private var pending: Int?
    @State private var failure: String?
    @State private var expanded = false

    public init(_ refs: [LeadPageRef], window: Binding<LeadPageWindow>, inactive: Bool = false,
                undo: (@MainActor (LeadPage) async throws -> Void)? = nil, @ViewBuilder row: @escaping (LeadPage) -> Row) {
        self.refs = refs
        _window = window
        self.row = row
        self.inactive = inactive
        self.undo = undo
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(refs.prefix(expanded ? refs.count : 3)) { ref in
                let page = window.cards.first { $0.id == ref.id }
                Group {
                    if page?.deleted == true { Text("This page was deleted.").foregroundStyle(.secondary) }
                    else if let page, page.slug != nil, page.project != nil {
                        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
                        layout {
                            row(page)
                            if page.undone == true {
                                Text("Undone").fixedSize().foregroundStyle(.secondary).padding(.horizontal, 12)
                            } else if let undo, window.canEdit, page.undoFields != nil {
                                let pair = colors.buttons.pair(.secondary, accent: env.toolrollButtonAccent, cell: colors.surfaceField, in: env)
                                Button {
                                    pending = page.id
                                    Task { @MainActor in
                                        defer { pending = nil; window.revision += 1 }
                                        do {
                                            try await undo(page)
                                            if let i = window.cards.firstIndex(where: { $0.id == page.id && $0.undo == page.undo }) {
                                                window.cards[i].undone = true
                                            }
                                        } catch is CanvasPageConflict {
                                            failure = "This part of the page has changed since the Lead edited it."
                                        } catch { failure = "Couldn’t undo this edit. Try again." }
                                    }
                                } label: {
                                    Label("Undo", systemImage: "arrow.uturn.backward")
                                        .labelStyle(.titleAndIcon)
                                        .font(.footnote.weight(.semibold))
                                        .fixedSize()
                                        .padding(.horizontal, 10).padding(.vertical, 6)
                                        .foregroundStyle(pair.text)
                                        .background(pair.fill, in: colors.buttons.outline)
                                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain).padding(.horizontal, 10)
                                .disabled(inactive || pending != nil)
                                .accessibilityIdentifier("lead.undo.\(page.id)")
                            }
                        }
                        .font(.subheadline).fixedSize(horizontal: false, vertical: true)
                        .background(page.latest == true ? colors.surfaceField : Color.clear, in: RoundedRectangle(cornerRadius: 16))
                    }
                    else if window.failed || page != nil { Button("Retry page") { window.revision += 1 } }
                    else if window.read.contains(ref.id) { Text("Page unavailable").foregroundStyle(.secondary) }
                    else { Color.clear.accessibilityHidden(true) }
                }.frame(maxWidth: .infinity, minHeight: !ref.latest ? 44 : ref.options ? 96 : 72, alignment: .leading)
                .onAppear { window.visible.insert(ref.id) }
                .onDisappear { window.visible.remove(ref.id) }
            }
            if !expanded, refs.count > 3 {
                Button("\(refs.count - 3) more") { expanded = true }.frame(minHeight: 44)
            }
        }
        .alert(Text(verbatim: failure ?? ""), isPresented: Binding(
            get: { failure != nil }, set: { if !$0 { failure = nil } }
        )) { Button("OK", role: .cancel) {} }
    }
}
