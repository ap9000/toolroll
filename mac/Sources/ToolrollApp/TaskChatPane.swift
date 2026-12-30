import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

extension TaskChatSteps {
    func chatDuration(now: Date) -> String? {
        guard let current = steps.last(where: \.working) else { return duration(now: now) }
        guard let start = RelativeTime.date(current.startedAt) else { return nil }
        let seconds = Int(now.timeIntervalSince(start))
        return switch seconds {
        case 1..<60: "\(seconds)s"
        case 60..<3600: "\(seconds / 60)m \(seconds % 60)s"
        case 3600..<86400: "\(seconds / 3600)h \(seconds % 3600 / 60)m"
        default: nil
        }
    }
}

private struct ChatHistory<Content: View>: View, Equatable {
    let timeline: TaskChatTimeline
    let draw: @MainActor (TaskChatRow) -> Content

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool { lhs.timeline === rhs.timeline }

    var body: some View {
        ForEach(timeline.history) { cell in draw(cell.row) }
    }
}

struct TaskChatPane: View, Equatable {
    let store: WorkbenchStore
    let session: TaskChatSession
    let elsewhere: TaskChat.Elsewhere
    let proxy: ScrollViewProxy
    let decision: String?
    @State private var positions = ChatPositions()
    @State private var expanded = Set<String>()

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.session === rhs.session && lhs.store === rhs.store && lhs.elsewhere == rhs.elsewhere && lhs.decision == rhs.decision
    }

    private func earlier() {
        let first = session.timeline(elsewhere).first
        positions.capture()
        Task {
            await store.readOlderChat()
            positions.finish(prepended: first != session.timeline(elsewhere).first)
        }
    }

    var body: some View {
        let timeline = session.timeline(elsewhere)
        LazyVStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
            if session.chat.older != nil {
                Button(session.readingOlder ? "Loading…" : "Show earlier") {
                    earlier()
                }
                .disabled(session.readingOlder)
            }
            if let problem = session.problem {
                HStack {
                    Text(problem)
                    Button("Retry") {
                        if session.olderFailed { earlier() }
                        else { store.refreshTaskChat() }
                    }
                }
            }
            if timeline.first == nil && decision == nil && session.chat.older == nil {
                Text("No messages yet").foregroundStyle(.secondary)
            }
            ChatHistory(timeline: timeline, draw: measured)
            ForEach(timeline.live) { row in
                measured(row)
            }
        }
        .font(DesignTokens.typeBody)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.bounds(of: .scrollView)?.height ?? 0 } action: { positions.height = $0 }
        .onAppear { place() }
        .onChange(of: decision) { _, _ in if session.following { place() } }
        .onChange(of: session.chat.end) { _, _ in
            if session.following { place() }
        }
        .onChange(of: timeline.first) { _, _ in
            defer { positions.anchor = nil }
            guard let old = positions.anchor, let id = TaskChatPlace.id(of: old.id, in: timeline.all) else { return }
            proxy.scrollTo(id, anchor: UnitPoint(x: 0, y: TaskChatPlace.anchor(old, viewport: positions.height)))
        }
        .accessibilityIdentifier("task.chat")
    }

    private func measured(_ row: TaskChatRow) -> some View {
        line(row)
            .fixedSize(horizontal: false, vertical: true)
            .id(row.id)
            .onGeometryChange(for: CGRect?.self) { geometry in
                let frame = geometry.frame(in: .scrollView)
                guard let bounds = geometry.bounds(of: .scrollView), frame.maxY > 0, frame.minY < bounds.height else { return nil }
                return frame
            } action: { frame in
                if let frame { positions.record(row.id, top: frame.minY, height: frame.height) }
                else { positions.rows[row.id] = nil }
            }
            .onDisappear { positions.rows[row.id] = nil }
    }

    private func place() {
        proxy.scrollTo(decision ?? "chat-bottom", anchor: decision == nil ? .bottom : .top)
    }

    @ViewBuilder private func line(_ row: TaskChatRow) -> some View {
        switch row {
        case .said(_, let text): prose(text)
        case .steps(let group): steps(group)
        case .item(_, let item): content(item)
        }
    }

    private func prose(_ text: String, cut: Bool? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: text).textSelection(.enabled)
            if cut == true { quiet("Shortened") }
        }
    }

    private func quiet(_ text: String) -> some View {
        Text(verbatim: text).font(DesignTokens.typeCallout).foregroundStyle(DesignTokens.textSecondaryOpaque)
    }

    private func words(_ text: String, _ cut: Bool?, _ from: String, _ by: String?, _ mine: Bool,
                       context: String? = nil, request: Bool = false, receipt: String? = nil) -> some View {
        let attribution = ChatAttribution(from: from, by: by, mine: mine, request: request, receipt: receipt)
        let right = mine && (from == "person" || from == "sent")
        return VStack(alignment: right ? .trailing : .leading, spacing: 4) {
            if let name = attribution.line { quiet(name).accessibilityHidden(true) }
            if let context { quiet(context).textSelection(.enabled) }
            prose(text, cut: cut)
                .padding(.horizontal, 12).padding(.vertical, 8)
                .background(right ? DesignTokens.messageSent : ToolrollPalette.field,
                            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                .help(attribution.spoken)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(Text(verbatim: attribution.label(text, cut: cut == true)))
            if let delivery = attribution.delivery { quiet(delivery) }
        }
        .padding(right ? .leading : .trailing, 32)
        .frame(maxWidth: .infinity, alignment: right ? .trailing : .leading)
    }

    @ViewBuilder private func content(_ item: ConversationItem) -> some View {
        switch item {
        case .request(_, _, let text, let cut, let by, let mine, let from):
            words(text, cut, from, by, mine, request: true)
        case .message(_, _, let text, let cut, let by, let mine, let from, let context, _, let receipt):
            words(text, cut, from, by, mine, context: context, receipt: receipt)
        case .agent(_, _, _, let text, let cut, _): prose(text, cut: cut)
        case .question(_, _, _, _, _, let text, let cut, let state):
            VStack(alignment: .leading) {
                prose(text, cut: cut).fontWeight(.medium)
                if state == "closed" { quiet("Closed without an answer") }
            }
        case .answer(_, _, _, let choice, let note, let cut, let by, let mine, let from):
            VStack(alignment: .leading) {
                quiet(TaskChatWords.chose(choice, from: from, by: by, mine: mine))
                    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
                if let note { words(note, cut, from, by, mine) }
            }
        case .plan(_, _, _, _, let change, let status, let text, let cut):
            DisclosureGroup(TaskChatWords.plan(change: change, status: status)) { prose(text, cut: cut) }
        case .files(_, _, _, let count, let added, let removed, let files):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                    fileLine(file.path, file.additions, file.deletions)
                }
                if count > files.count { fileLine("\(count) files in total", added, removed) }
            }
            .padding(12).background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field))
        case .revision(_, _, _, let notes, let more):
            VStack(alignment: .leading) {
                quiet("Sent back for changes")
                ForEach(Array(notes.enumerated()), id: \.offset) { _, note in
                    if let path = note.path { quiet(path + (note.line.map { ", line \($0)" } ?? "")) }
                    words(note.text, note.cut, note.from, note.by, note.mine, context: note.context)
                }
                if more > 0 { quiet("\(more) more \(more == 1 ? "note" : "notes")") }
            }
        case .started(_, _, let run, let role, _, let name, let model):
            quiet(run == session.chat.live?.run ? TaskChatWords.started(agent: name, role: role, model: model)
                  : TaskChatWords.ran(agent: name, role: role, model: model))
        case .ended(_, _, _, _, let outcome, let text):
            VStack(alignment: .leading) {
                quiet(TaskChatWords.ended(outcome))
                if let text { prose(text) }
            }
        case .gone(_, _, _, let reason, let computer): quiet(TaskChatWords.gone(reason, computer: computer))
        case .step, .other: EmptyView()
        }
    }

    private func fileLine(_ path: String, _ added: Int?, _ removed: Int?) -> some View {
        HStack {
            Text(verbatim: path).textSelection(.enabled)
            Spacer(minLength: 8)
            if let added, let removed {
                Text("+\(added)").foregroundStyle(ToolrollPalette.success).fixedSize()
                Text("−\(removed)").foregroundStyle(ToolrollPalette.danger).fixedSize()
            }
        }
        .font(DesignTokens.typeCallout).monospacedDigit()
    }

    private func steps(_ group: TaskChatSteps) -> some View {
        let open = expanded.contains(group.id)
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                if open { expanded.remove(group.id) } else { expanded.insert(group.id) }
            } label: {
                HStack {
                    Image(systemName: group.symbol).frame(width: 16).accessibilityHidden(true)
                    Text(verbatim: group.words).lineLimit(1)
                    Spacer(minLength: 0)
                    if group.failed > 0 { Text("\(group.failed) failed").fixedSize() }
                    if let duration = group.chatDuration(now: .now) { Text(duration).monospacedDigit().fixedSize() }
                    Image(systemName: open ? "chevron.down" : "chevron.right").accessibilityHidden(true)
                }
                .frame(minHeight: DesignTokens.targetDesktop).contentShape(Rectangle())
            }.buttonStyle(.plain)
                .accessibilityValue(ChatAttribution.expansion(open))
            if open {
                ForEach(group.steps) { step in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: step.words).textSelection(.enabled)
                        if let why = step.why { quiet(why) }
                        if step.ok == false { Text("Failed").foregroundStyle(ToolrollPalette.danger) }
                        else if step.working { Text("Working") }
                    }.padding(.leading, 24)
                }
            }
        }
        .font(DesignTokens.typeCallout).foregroundStyle(DesignTokens.textSecondaryOpaque)
    }
}
