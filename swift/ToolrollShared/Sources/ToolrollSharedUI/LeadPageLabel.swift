import SwiftUI
import ToolrollShared

public struct LeadPageLabel: View {
    let page: LeadPage
    @Environment(\.toolrollThemeColors) private var colors
    public init(_ page: LeadPage) { self.page = page }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: page.title ?? "Page").font(.body.weight(.semibold)).lineLimit(1)
            if page.latest == true {
                HStack(spacing: 4) {
                    Text(verbatim: page.action ?? "").lineLimit(1)
                    Text(verbatim: "· " + (page.actor ?? "Lead"))
                    if let stamp = page.at, let time = try? Date(stamp, strategy: .iso8601.time(includingFractionalSeconds: true)) {
                        Text(time, style: .time)
                    }
                }.font(.footnote).foregroundStyle(.secondary)
                if let options = page.options, !options.isEmpty {
                    HStack(spacing: 12) {
                        ForEach(options) { option in
                            let picked = option.key == page.chosenOption
                            Text(verbatim: option.key + " " + option.title + (picked ? " ✓" : ""))
                                .fontWeight(picked ? .semibold : .regular)
                                .lineLimit(1)
                        }
                    }.font(.subheadline)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: page.latest == true ? 52 : 44, alignment: .leading)
        .padding(.vertical, page.latest == true ? 10 : 0)
        .padding(.horizontal, page.latest == true ? 14 : 0)
        .background(page.latest == true ? colors.surfaceField : Color.clear, in: RoundedRectangle(cornerRadius: 16))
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
    let refs: [LeadPageRef]
    @Binding var window: LeadPageWindow
    let row: (LeadPage) -> Row
    @State private var expanded = false

    public init(_ refs: [LeadPageRef], window: Binding<LeadPageWindow>, @ViewBuilder row: @escaping (LeadPage) -> Row) {
        self.refs = refs
        _window = window
        self.row = row
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(refs.prefix(expanded ? refs.count : 3)) { ref in
                let page = window.cards.first { $0.id == ref.id }
                Group {
                    if page?.deleted == true { Text("This page was deleted.").foregroundStyle(.secondary) }
                    else if let page, page.slug != nil, page.project != nil { row(page) }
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
    }
}
