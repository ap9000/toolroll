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
    public static let releases = URL(string: "https://github.com/ap9000/toolroll/releases")!
    @Environment(\.toolrollSecondary) private var secondary
    @State private var feed: WhatsNewFeed
    @State private var request = 0
    private let load: @MainActor (String?) async throws -> WhatsNew?

    public init(feed: WhatsNewFeed = .init(), load: @escaping @MainActor (String?) async throws -> WhatsNew?) {
        _feed = State(initialValue: feed)
        self.load = load
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 32) {
                ForEach(feed.days, id: \.date) { day in
                    UpdateSection(day: day, currentYear: feed.currentYear)
                }
                VStack(alignment: .leading, spacing: 8) {
                    switch feed.phase {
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
                        Text("Updates are available on GitHub.").foregroundStyle(secondary)
                    }
                    Link(destination: Self.releases) {
                        Text("All release notes").frame(minHeight: 44)
                    }
                }
                #if os(macOS)
                .buttonStyle(.link)
                #else
                .buttonStyle(.borderless)
                .foregroundStyle(.tint)
                #endif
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
            guard feed.phase == .loading else { return }
            let next = await feed.loaded(using: load)
            guard !Task.isCancelled else { return }
            feed = next
        }
        .onDisappear {
            feed = WhatsNewFeed()
        }
    }

    private func loadPage() {
        feed.beginLoading()
        request += 1
    }
}

private struct UpdateSection: View {
    let day: UpdateDay
    let currentYear: Int?
    @Environment(\.toolrollSecondary) private var secondary
    #if os(macOS)
    @ScaledMetric(relativeTo: .headline) private var gutter: CGFloat = 140
    #endif
    @State private var expanded: Bool

    init(day: UpdateDay, currentYear: Int?) {
        self.day = day
        self.currentYear = currentYear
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
                .accessibilityHeading(.h2)
                .accessibilityIdentifier("whatsNew.date")
            let versions = [day.firstVersion, day.lastVersion].compactMap { $0 }
            if let first = versions.first, let last = versions.last {
                Text(verbatim: first == last ? first : "\(first) to \(last)")
                    .font(.footnote).monospacedDigit().foregroundStyle(secondary)
            }
        }
    }

    var body: some View {
        #if os(macOS)
        HStack(alignment: .firstTextBaseline, spacing: 24) {
            heading.frame(width: gutter, alignment: .leading)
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
                Text("Action needed").font(.headline).accessibilityHeading(.h3)
                items(day.actions, heading: .h4)
            }
            items(day.additions)
            if !day.improvements.isEmpty {
                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 16) { items(day.improvements) }
                        .padding(.top, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Text("Improvements · \(day.improvements.count)")
                        .frame(minHeight: 44)
                        .accessibilityLabel("Improvements, \(day.improvements.count)")
                }
            }
        }
    }

    private func items(_ notes: [NoteItem], heading: AccessibilityHeadingLevel = .h3) -> some View {
        ForEach(notes.indices, id: \.self) { index in
            let title = notes[index].title?.attributed(emphasized: true)
            let sentence = notes[index].sentence.attributed()
            VStack(alignment: .leading, spacing: 4) {
                if let title, !title.characters.isEmpty {
                    Text(title).accessibilityHeading(heading)
                }
                if !sentence.characters.isEmpty {
                    Text(sentence).font(.body).foregroundStyle(secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
