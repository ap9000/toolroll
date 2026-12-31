import SwiftUI
import ToolrollShared

private struct VisibleBlocks: PreferenceKey {
    static var defaultValue: Set<Int> { [] }
    static func reduce(value: inout Set<Int>, nextValue: () -> Set<Int>) { value.formUnion(nextValue()) }
}

/// One reader per saved Page. Mark before filtering so hidden options still count toward ordinals.
public struct PageBlocksView<Markdown: View>: View {
    private enum Part { case text(String), block(Int, String) }
    private let detail: CanvasPageDetail
    private let parsed: [PageBlock]
    private let parts: [Part]
    private let citations: PageCitations
    private let read: @MainActor (String) async throws -> PageBlocksReply
    private let openTask: @MainActor (String) -> Void
    private let markdown: (String, PageCitations) -> Markdown
    private let active: Bool
    @Environment(\.scenePhase) private var phase
    @Environment(\.toolrollThemeColors) private var colors
    @State private var reader = PageBlockReader()
    @State private var visible = Set<Int>()

    public init(detail: CanvasPageDetail, option: String?, active: Bool,
                read: @escaping @MainActor (String) async throws -> PageBlocksReply,
                openTask: @escaping @MainActor (String) -> Void,
                decorate: (String) -> String = { $0 },
                @ViewBuilder markdown: @escaping (String, PageCitations) -> Markdown) {
        self.detail = detail
        self.read = read
        self.active = active
        self.openTask = openTask
        self.markdown = markdown
        let body = detail.page.body.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        let links = PageCitations(body)
        citations = links
        let blocks = PageBlock.parse(body)
        parsed = blocks
        let prefix = UUID().uuidString
        var lines = decorate(links.markdown).components(separatedBy: "\n")
        var source = [String]()
        for (i, block) in blocks.enumerated() {
            source.append(lines[block.line])
            lines[block.line] = prefix + String(i)
        }
        let selected = CanvasPageParts.split(lines.joined(separator: "\n")).body(for: option)
        var result = [Part](), prose = [String]()
        func flush() {
            let text = prose.joined(separator: "\n")
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { result.append(.text(text)) }
            prose.removeAll()
        }
        for line in selected.components(separatedBy: "\n") {
            if line.hasPrefix(prefix), let i = Int(line.dropFirst(prefix.count)), source.indices.contains(i) {
                flush()
                result.append(.block(i, source[i]))
            } else { prose.append(line) }
        }
        flush()
        parts = result.isEmpty ? [.text(selected)] : result
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(parts.indices, id: \.self) { index in
                switch parts[index] {
                case .text(let text): markdown(text, citations)
                case .block(let i, let source):
                    Group {
                        if reader.supported == false { Text(verbatim: source) }
                        else { block(i) }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background {
                        GeometryReader { proxy in
                            let visible = proxy.bounds(of: .scrollView)?.intersects(CGRect(origin: .zero, size: proxy.size)) == true
                            Color.clear.preference(key: VisibleBlocks.self, value: visible ? [i] : [])
                        }
                    }
                }
            }
        }
        .onPreferenceChange(VisibleBlocks.self) { [binding = $visible] values in binding.wrappedValue = values }
        .onChange(of: visible) { _, values in
            reader.visible = values
            load(.first)
        }
        .onChange(of: phase) { _, new in if new == .active { load(.foreground) } }
        .onChange(of: active) { _, shown in if shown { load(.first) } else { reader.stop() } }
        .onAppear { load(.first) }
        .onDisappear { reader.stop() }
    }

    private func load(_ reason: PageBlockReader.Reason) {
        guard active, phase == .active else { return }
        reader.load(reason, detail: detail, parsed: parsed, read: read)
    }

    @ViewBuilder private func block(_ i: Int) -> some View {
        let tasks = parsed[i].source == .tasks
        VStack(alignment: .leading, spacing: 8) {
            if reader.saved[i]?.block.restricted == true {
                Text("Only operators can see spending.").foregroundStyle(.secondary)
            } else if let saved = reader.saved[i] {
                let rows = saved.block.rows
                if rows.isEmpty {
                    Text(verbatim: parsed[i].emptyMessage)
                        .foregroundStyle(.secondary)
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(rows.indices, id: \.self) { n in
                            if n > 0 {
                                Divider()
                                    .padding(.leading, 14)
                            }
                            let item = rows[n]
                            let label = HStack(alignment: .center, spacing: 10) {
                                Text(verbatim: item.title)
                                    .font(DesignTokens.typeBody)
                                    .multilineTextAlignment(.leading)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                PageBlockStatusPill(status: item.status)
                                if tasks {
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.tertiary)
                                        .accessibilityHidden(true)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .contentShape(Rectangle())
                            if tasks {
                                Button { openTask(item.id) } label: { label }.buttonStyle(.plain)
                            } else {
                                label.accessibilityElement(children: .combine)
                            }
                        }
                    }
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
                    )
                }
                if saved.block.truncated {
                    Text("Showing the \(rows.count) most recent").font(.footnote).foregroundStyle(.secondary)
                }
                HStack(spacing: 6) {
                    let time = saved.date.formatted(date: .omitted, time: .shortened)
                    Text(verbatim: reader.failed.contains(i) ? "Couldn't refresh. Showing \(time)." : "Updated \(time)")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button { load(.refresh) } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.footnote.weight(.medium))
                            .frame(width: 36, height: 36)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Refresh").help("Refresh").buttonStyle(.plain).foregroundStyle(.tint)
                    .disabled(reader.busy)
                }
            } else if reader.failed.contains(i) {
                HStack {
                    Text(verbatim: tasks ? "These tasks can't be shown right now." : parsed[i].source == .roadmap ? "The Roadmap can't be shown right now." : "Couldn’t load this list.")
                        .foregroundStyle(.secondary)
                    Button { load(.refresh) } label: {
                        Text("Try again").fixedSize().frame(minHeight: 44).contentShape(Rectangle())
                    }.buttonStyle(.plain).foregroundStyle(.tint).disabled(reader.busy)
                }.font(.callout)
            } else {
                Color.clear.frame(height: tasks ? CGFloat(parsed[i].limit + 1) * 44 : 132).accessibilityElement().accessibilityLabel("Loading")
            }
        }
    }
}

public struct PageBlockStatusPill: View {
    public let status: String

    public init(status: String) {
        self.status = status
    }

    nonisolated public static func tone(for status: String) -> WorkTone {
        let normalized = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalized {
        case "complete", "completed", "done", "merged", "finished", "passed", "shipped", "approved", "accepted":
            return .done
        case "running", "building", "planning", "reviewing", "working", "repairing", "in progress", "active", "checking":
            return .live
        case "needs you", "ready", "waiting", "approval", "plan ready", "review", "open", "needs review", "blocked":
            return .needs
        case "failed", "error", "timed out", "rejected", "conflict":
            return .failed
        default:
            return .neutral
        }
    }

    private var tone: WorkTone { Self.tone(for: status) }

    private var accent: Color {
        switch tone {
        case .done: DesignTokens.statusDone
        case .live: DesignTokens.statusWorking
        case .needs: DesignTokens.statusNeeds
        case .failed: DesignTokens.statusFailed
        case .neutral: Color.secondary
        }
    }

    private var fill: Color {
        switch tone {
        case .done: DesignTokens.statusDone.opacity(0.14)
        case .live: DesignTokens.statusWorking.opacity(0.14)
        case .needs: DesignTokens.statusNeeds.opacity(0.16)
        case .failed: DesignTokens.statusFailed.opacity(0.14)
        case .neutral: Color.primary.opacity(0.07)
        }
    }

    public var body: some View {
        HStack(spacing: 5) {
            if tone != .neutral {
                StatusGlyph(tone, animate: tone == .live, size: 12)
            } else {
                Circle()
                    .fill(Color.secondary.opacity(0.55))
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
            }
            Text(verbatim: status)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tone == .neutral ? Color.secondary : accent)
                .lineLimit(1)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 4)
        .background(fill, in: Capsule())
        .overlay(
            Capsule()
                .strokeBorder(accent.opacity(tone == .neutral ? 0.16 : 0.25), lineWidth: 0.75)
        )
        .fixedSize(horizontal: true, vertical: false)
    }
}
