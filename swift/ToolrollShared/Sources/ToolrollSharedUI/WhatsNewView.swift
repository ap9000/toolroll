import SwiftUI
import ToolrollShared

extension Array where Element == NotePart {
    func attributed(emphasized: Bool = false) -> AttributedString {
        reduce(into: AttributedString()) { result, part in
            switch part {
            case .plain(let text):
                var span = AttributedString(text)
                if emphasized { span.font = Font.body.weight(.semibold) }
                result += span
            case .code(let code):
                var span = AttributedString(code)
                span.font = Font.system(.body, design: .monospaced).weight(emphasized ? .semibold : .regular)
                result += span
            case .strong(let children):
                result += children.attributed(emphasized: true)
            case .unknown:
                break
            }
        }
    }
}

public struct WhatsNewView: View {
    private enum Phase { case loading, ready, failed, unsupported }
    @State private var phase = Phase.loading
    @State private var feed = WhatsNewFeed()
    @State private var request = 0
    private let secondary: Color
    private let load: @MainActor (String?) async throws -> WhatsNew?

    /// A nil page means this server predates the reader. Keep the releases link available.
    public init(secondary: Color, load: @escaping @MainActor (String?) async throws -> WhatsNew?) {
        self.secondary = secondary
        self.load = load
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 32) {
                ForEach(feed.days, id: \.date) { day in
                    UpdateSection(day: day, currentYear: feed.currentYear, secondary: secondary)
                }
                VStack(alignment: .leading, spacing: 8) {
                    switch phase {
                    case .loading:
                        ProgressView("Loading updates…").foregroundStyle(secondary)
                    case .failed:
                        Text("Couldn’t load updates.").foregroundStyle(secondary)
                        Button { loadPage() } label: { Text("Try again").frame(minHeight: 44) }
                    case .ready:
                        if feed.days.isEmpty {
                            Text("No updates to show yet.").foregroundStyle(secondary)
                        } else if feed.earlier != nil {
                            Button { loadPage() } label: { Text("Show earlier").frame(minHeight: 44) }
                        }
                    case .unsupported:
                        EmptyView()
                    }
                    Link(destination: URL(string: "https://github.com/ap9000/toolroll/releases")!) {
                        Text("All release notes").frame(minHeight: 44)
                    }
                }
                .buttonStyle(.borderless)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            #if os(macOS)
            .frame(maxWidth: 720)
            .padding(24)
            #else
            .padding(16)
            #endif
        }
        .task(id: request) {
            guard phase == .loading else { return }
            do {
                let page = try await load(feed.earlier)
                try Task.checkCancellation()
                guard let page else { phase = .unsupported; return }
                try feed.append(page)
                phase = .ready
            } catch {
                if !Task.isCancelled { phase = .failed }
            }
        }
    }

    private func loadPage() {
        phase = .loading
        request += 1
    }
}

private struct UpdateSection: View {
    let day: UpdateDay
    let currentYear: Int?
    let secondary: Color
    @State private var expanded: Bool

    init(day: UpdateDay, currentYear: Int?, secondary: Color) {
        self.day = day
        self.currentYear = currentYear
        self.secondary = secondary
        _expanded = State(initialValue: day.actions.isEmpty && day.additions.isEmpty)
    }

    private var dateLabel: String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(day.date) else { return day.date }
        var style = Date.FormatStyle.dateTime.month(.wide).day()
        if Int(day.date.prefix(4)) != currentYear { style = style.year() }
        style.timeZone = .gmt
        return date.formatted(style)
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: dateLabel)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("whatsNew.date")
            let versions = [day.firstVersion, day.lastVersion].compactMap { $0 }
            if let first = versions.first, let last = versions.last {
                Text(verbatim: first == last ? first : "\(first) to \(last)")
                    .font(.footnote).foregroundStyle(secondary)
            }
        }
    }

    var body: some View {
        #if os(macOS)
        HStack(alignment: .firstTextBaseline, spacing: 24) {
            heading.frame(width: 140, alignment: .leading)
            content.frame(maxWidth: .infinity, alignment: .leading)
        }
        #else
        VStack(alignment: .leading, spacing: 16) {
            heading
            content
        }
        #endif
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 16) {
            if !day.actions.isEmpty {
                Text("Action needed").font(.headline).accessibilityAddTraits(.isHeader)
                items(day.actions)
            }
            items(day.additions)
            if !day.improvements.isEmpty {
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 16) { items(day.improvements) }
                        .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Text("Improvements · \(day.improvements.count)")
                        .frame(minHeight: 44)
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    private func items(_ notes: [NoteItem]) -> some View {
        ForEach(notes.indices, id: \.self) { index in
            let title = notes[index].title?.attributed(emphasized: true)
            let sentence = notes[index].sentence.attributed()
            VStack(alignment: .leading, spacing: 4) {
                if let title, !title.characters.isEmpty {
                    Text(title).font(.body.weight(.semibold)).accessibilityAddTraits(.isHeader)
                }
                if !sentence.characters.isEmpty {
                    Text(sentence).font(.body).foregroundStyle(secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
