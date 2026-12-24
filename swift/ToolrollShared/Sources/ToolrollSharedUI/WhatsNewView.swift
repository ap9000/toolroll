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
    private let secondary = Color.primary.opacity(0.74)
    @Environment(\.toolrollThemeColors) private var colors
    #if os(macOS)
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.colorScheme) private var scheme
    #endif
    @State private var feed: WhatsNewFeed
    @State private var request = 0
    private let load: @MainActor (String?) async throws -> WhatsNew?

    public init(feed: WhatsNewFeed = .init(), load: @escaping @MainActor (String?) async throws -> WhatsNew?) {
        _feed = State(initialValue: feed)
        self.load = load
    }

    public var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                ForEach(feed.versions, id: \.version) { entry in
                    UpdateCard(entry: entry, currentYear: feed.currentYear, fill: surfaces.card)
                }
                VStack(alignment: .leading, spacing: 8) {
                    switch feed.phase {
                    case .loading:
                        ProgressView("Loading updates…").foregroundStyle(secondary)
                    case .failed:
                        Text("Couldn’t load updates.").foregroundStyle(secondary)
                        Button { loadPage() } label: { Text("Try again").frame(minHeight: 44) }
                    case .ready:
                        if feed.earlier != nil {
                            Button { loadPage() } label: { Text("Show earlier").frame(minHeight: 44) }
                        } else if feed.versions.isEmpty {
                            Text("No updates to show yet.").foregroundStyle(secondary)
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
            .frame(maxWidth: 680)
            .padding(24)
            .frame(maxWidth: .infinity)
            #else
            .padding(16)
            #endif
        }
        .background(surfaces.page)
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

    private var surfaces: (page: Color, card: Color) {
        #if os(macOS)
        // The Mac's own window and cell colors match, so the gray field color sets page and card apart.
        if !themed {
            return scheme == .light ? (colors.surfaceField, colors.surfaceCell) : (colors.surfaceWindow, colors.surfaceField)
        }
        #endif
        return (colors.surfaceWindow, colors.surfaceCell)
    }

    private func loadPage() {
        feed.beginLoading()
        request += 1
    }
}

private struct UpdateCard: View {
    let entry: UpdateVersion
    let currentYear: Int?
    let fill: Color
    @State private var expanded = false

    private var dateLabel: String {
        guard let date = try? Date.ISO8601FormatStyle().year().month().day().parse(entry.date) else { return entry.date }
        var style = Date.FormatStyle.dateTime.month(.wide).day()
        if Int(entry.date.prefix(4)) != currentYear { style = style.year() }
        style.timeZone = .gmt
        return date.formatted(style)
    }

    private var version: some View {
        Text(verbatim: entry.version)
            .font(DesignTokens.typeTitle2).monospacedDigit()
            .accessibilityAddTraits(.isHeader)
            .accessibilityHeading(.h2)
            .accessibilityIdentifier("whatsNew.version")
    }

    private var date: some View {
        Text(verbatim: dateLabel)
            .font(.footnote).foregroundStyle(Color.primary.opacity(0.74))
            .accessibilityIdentifier("whatsNew.date")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    version.fixedSize()
                    Spacer(minLength: 16)
                    date.fixedSize()
                }
                VStack(alignment: .leading, spacing: 4) {
                    version
                    date
                }
            }
            Divider()
            if !entry.actions.isEmpty {
                group("Action needed", entry.actions)
            }
            items(entry.additions)
            if !entry.improvements.isEmpty {
                if entry.actions.isEmpty && entry.additions.isEmpty {
                    group("Improvements", entry.improvements)
                } else {
                    VStack(spacing: 8) {
                        Divider()
                        DisclosureGroup(isExpanded: $expanded) {
                            VStack(alignment: .leading, spacing: 16) { items(entry.improvements) }
                                .padding(.top, 8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        } label: {
                            Text("Improvements · \(entry.improvements.count)")
                                .frame(minHeight: 44)
                                .accessibilityLabel("Improvements, \(entry.improvements.count)")
                        }
                    }
                }
            }
        }
        #if os(macOS)
        .padding(24)
        #else
        .padding(20)
        #endif
        .background(fill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
    }

    private func group(_ title: LocalizedStringKey, _ notes: [NoteItem]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.headline).accessibilityAddTraits(.isHeader).accessibilityHeading(.h3)
            VStack(alignment: .leading, spacing: 16) { items(notes, heading: .h4) }
        }
    }

    private func items(_ notes: [NoteItem], heading: AccessibilityHeadingLevel = .h3) -> some View {
        ForEach(notes.indices, id: \.self) { index in
            let title = notes[index].title?.attributed(emphasized: true)
            let sentence = notes[index].sentence.attributed()
            VStack(alignment: .leading, spacing: 4) {
                if let title, !title.characters.isEmpty {
                    Text(title).accessibilityAddTraits(.isHeader).accessibilityHeading(heading)
                }
                if !sentence.characters.isEmpty {
                    Text(sentence).font(.body)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
    }
}
