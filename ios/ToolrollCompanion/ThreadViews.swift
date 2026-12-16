import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Identity and expression belong to the face. The small status symbol remains independent.
struct AgentFace: View {
    let agent: String
    let status: ThreadStatus
    var size: CGFloat = 46
    var badge = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tint: Color {
        switch agent.lowercased() {
        case "lead": DesignTokens.faceLead
        case "codex": DesignTokens.faceCodex
        case "claude": DesignTokens.faceClaude
        case "gemini": DesignTokens.faceGemini
        default: .secondary
        }
    }

    var body: some View {
        Canvas { context, bounds in
            context.scaleBy(x: bounds.width / 46, y: bounds.height / 46)
            var shape = Path()
            switch agent.lowercased() {
            case "lead":
                shape.addRoundedRect(in: CGRect(x: 7, y: 4, width: 32, height: 38),
                                     cornerSize: CGSize(width: 16, height: 16))
                shape.addRoundedRect(in: CGRect(x: 7, y: 21, width: 32, height: 21),
                                     cornerSize: CGSize(width: 2, height: 2))
            case "codex", "claude", "gemini":
                let count = agent.lowercased() == "codex" ? 6 : agent.lowercased() == "claude" ? 20 : 8
                for i in 0..<count {
                    let angle = 2 * Double.pi * Double(i) / Double(count) - Double.pi / 2
                    let radius = count == 6 ? 21.0 : i.isMultiple(of: 2) ? 22.0 : count == 8 ? 11.0 : 17.0
                    let point = CGPoint(x: 23 + radius * cos(angle), y: 23 + radius * sin(angle))
                    if i == 0 { shape.move(to: point) } else { shape.addLine(to: point) }
                }
                shape.closeSubpath()
            default:
                shape.addRoundedRect(in: CGRect(x: 4, y: 4, width: 38, height: 38), cornerSize: CGSize(width: 12, height: 12))
            }
            context.fill(shape, with: .color(tint))
            var face = Path()
            for x: CGFloat in [18, 28] {
                if status == .fine || status == .stuck {
                    face.move(to: CGPoint(x: x - 2.5, y: 21))
                    face.addQuadCurve(to: CGPoint(x: x + 2.5, y: 21), control: CGPoint(x: x, y: status == .fine ? 17 : 21))
                } else {
                    face.addEllipse(in: CGRect(x: x - 1.2, y: 19, width: 2.4, height: 2.4))
                }
            }
            if status == .asking {
                // Questioning: one brow up, and a small mouth pulled to that side.
                face.move(to: CGPoint(x: 25, y: 15.5))
                face.addQuadCurve(to: CGPoint(x: 31, y: 14.5), control: CGPoint(x: 28, y: 12))
                face.move(to: CGPoint(x: 15.5, y: 16.5))
                face.addLine(to: CGPoint(x: 20, y: 16.5))
                face.addEllipse(in: CGRect(x: 23, y: 26.5, width: 3.2, height: 3.2))
            } else {
                face.move(to: CGPoint(x: 19, y: 27))
                face.addQuadCurve(to: CGPoint(x: 27, y: 27), control: CGPoint(x: 23, y: status == .fine ? 33 : status == .stuck ? 21 : 27))
            }
            context.stroke(face, with: .color(.white), style: StrokeStyle(lineWidth: 2.3, lineCap: .round))
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if badge && status != .unknown {
                Group {
                    switch status {
                    case .working:
                        if reduceMotion { Image(systemName: "clock.fill").foregroundStyle(Color.accentColor) }
                        else { ProgressView().controlSize(.small).tint(Color.accentColor) }
                    case .fine: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
                    case .asking: StatusGlyph(.needs, animate: false, size: 17)
                    case .stuck: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red)
                    case .waiting: Image(systemName: "clock").foregroundStyle(.secondary)
                    case .unknown: EmptyView()
                    }
                }.font(.system(size: 16, weight: .bold)).frame(width: 21, height: 21)
                    // The badge is drawn on the face, which keeps its size: the symbol in it does too.
                    .dynamicTypeSize(.large)
                    .background(DesignTokens.surfaceCell, in: Circle()).offset(x: 4, y: 4)
            }
        }
        .accessibilityHidden(true)
    }
}

struct LiveThreadCard: View {
    let card: ThreadCard
    var offline = false
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            ThreadCardLabel(card: card, offline: offline).equatable()
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Open thread")
    }
}

private struct ThreadCardLabel: View, Equatable {
    let card: ThreadCard
    let offline: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 13) {
                AgentFace(agent: card.face, status: offline ? .unknown : card.status)
                VStack(alignment: .leading, spacing: 3) {
                    Text(card.title).font(.headline).fixedSize(horizontal: false, vertical: true)
                    Text(offline ? "\(card.agent) · Mac unreachable" : card.summary).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(.tertiary).accessibilityHidden(true)
            }
            if !offline {
                ThreadActivity(card: card)
                if !card.steps.isEmpty {
                    HStack(spacing: 4) {
                        ForEach(card.steps.indices, id: \.self) { index in
                            let state = card.steps[index].state
                            RoundedRectangle(cornerRadius: 2)
                                .fill(state == "blocked" ? Color.red : state == "completed" ? Color.accentColor : state == "in_progress" ? .accentColor.opacity(0.45) : Color.secondary.opacity(0.24))
                        }
                    }.frame(height: 5).accessibilityHidden(true)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Wake at the next displayed second, minute or hour, aligned to this signal.
private struct SignalSchedule: TimelineSchedule {
    let signal: Date

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> some Sequence<Date> {
        sequence(first: startDate) { date in
            let elapsed = date.timeIntervalSince(signal)
            if elapsed < 0 { return signal }
            let unit: TimeInterval = elapsed < 60 ? 1 : elapsed < 3600 ? 60 : 3600
            return signal.addingTimeInterval(((elapsed / unit).rounded(.down) + 1) * unit)
        }
    }
}

struct ThreadActivity: View {
    let card: ThreadCard
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.scenePhase) private var phase

    var body: some View {
        if let retry = card.retryAt, card.status == .waiting {
            Text("Retry scheduled for \(retry.formatted(date: .abbreviated, time: .shortened))").font(.footnote).foregroundStyle(.secondary)
        }
        if card.status == .working, let signal = card.signal, phase == .active {
            TimelineView(SignalSchedule(signal: signal)) { time in
                let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    if let activity = card.activity {
                        Text(card.quiet(at: time.date) ? "Last update · \(activity)" : activity).font(.subheadline.weight(.medium))
                    }
                    if !type.isAccessibilitySize && card.activity != nil { Spacer(minLength: 0) }
                    if let age = card.age(at: time.date) {
                        Text(age).font(.footnote).foregroundStyle(.secondary).monospacedDigit().layoutPriority(1)
                    }
                }
            }
        } else if let activity = card.activity {
            Text(activity).font(.subheadline).foregroundStyle(.secondary)
        }
    }
}

struct MessageReceipt: View {
    let state: String?
    let agent: String
    var answer = false
    var body: some View {
        if let words = ThreadReceipt.words(state, agent: agent, answer: answer) {
            let success = state == "used" || state == "received"
            Label(words, systemImage: success ? "checkmark" : state == "sent" ? "arrow.up" : "exclamationmark.circle")
                .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }
}

struct TaskMessages: View {
    let messages: [TaskMessage]
    var body: some View {
        ForEach(messages, id: \.answer) { message in
            VStack(alignment: .trailing, spacing: 6) {
                OperatorBubble(text: message.text, status: nil)
                MessageReceipt(state: message.receipt, agent: message.agent ?? (message.receipt == "sent" ? "" : "The agent"),
                               answer: message.answer)
            }
        }
    }
}

struct ThreadsView: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    var sidebar = false
    @Environment(\.scenePhase) private var phase
    private var page: Loadable<InboxPage> { app.inbox(.all) }
    private var groupedCards: [ThreadGroup?: [ThreadCard]] {
        var groups: [ThreadGroup?: [ThreadCard]] = [:]
        func add(_ card: ThreadCard) {
            groups[card.status == .unknown ? nil : card.status.group, default: []].append(card)
        }
        for item in chat.directList ?? [] { add(ThreadCard(item)) }
        let legacy = app.macFeatures?.contains(DirectChat.liveFeature) != true
        for row in page.value?.rows ?? [] where legacy || row.threadAgent != nil || row.kind == .running || row.kind == .queued {
            add(ThreadCard(row, tile: app.liveTile(for: row.id)))
        }
        return groups
    }

    var body: some View {
        NavigationStack(path: Binding(get: { chat.threadPath }, set: { chat.setThreadPath($0) })) {
            List {
                Group {
                    if app.isTerminal {
                        ContentUnavailableView {
                            Label(app.pairingFailure.title, systemImage: "exclamationmark.triangle")
                        } description: {
                            Text(app.pairingFailure.body)
                        } actions: {
                            Button("For you") { chat.selectTab(.work) }
                        }
                    } else if app.isOffline {
                        ContentUnavailableView {
                            Label("Mac unreachable", systemImage: "wifi.slash")
                        } actions: {
                            Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }
                        }
                    } else {
                        if let problem = chat.directFailure ?? page.failure ?? page.value?.moreFailure {
                            VStack(alignment: .leading) {
                                Text(problem)
                                Button("Try again") { Task { await reload() } }.frame(minHeight: 44)
                            }
                        }
                        if let project = app.workProject {
                            Button("Show tasks outside \(project.name)") { app.workProject = nil }.frame(minHeight: 44)
                        }
                        let items = groupedCards
                        if items.isEmpty && page.value?.next == nil && page.failure == nil && chat.directFailure == nil {
                            if page.phase == .loaded && chat.directList != nil {
                                ContentUnavailableView("No threads yet", systemImage: "bubble.left.and.bubble.right")
                            } else { ProgressView().frame(maxWidth: .infinity) }
                        }
                        ForEach(items[nil] ?? []) { card in
                            LiveThreadCard(card: card) { open(card) }
                        }
                        ForEach(ThreadGroup.allCases, id: \.self) { group in
                            if let rows = items[group] {
                                Section {
                                    ForEach(rows) { card in
                                        LiveThreadCard(card: card) { open(card) }
                                        .listRowInsets(EdgeInsets(top: 13, leading: 14, bottom: 13, trailing: 14))
                                    }
                                } header: {
                                    Text(group.rawValue).font(.headline).foregroundStyle(.primary).textCase(nil)
                                }
                            }
                        }
                        if page.value?.next != nil {
                            Button("Load more") { Task { await app.loadMore(.all) } }.frame(minHeight: 44)
                        }
                    }
                }
                .themedRowSurface()
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(16)
            .themedGroupedSurface()
            .navigationTitle(chat.threadPath.isEmpty ? "Threads" : chat.returnTab.rawValue)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if !app.isTerminal { Button("Ask Lead", systemImage: "plus") { chat.open(.lead) } }
                }
            }
            .refreshable { await reload() }
            .task(id: "\(app.liveWorkTick)-\(chat.tab.rawValue)-\(app.refreshTick)-\(phase)-\(app.workProject?.id ?? "")") {
                guard phase == .active, chat.tab == .threads, !app.isTerminal, !app.isOffline else { return }
                await app.loadInbox(.all, quiet: page.value != nil)
                if !sidebar && !Task.isCancelled { await app.loadLiveFleet() }
            }
            .navigationDestination(for: ThreadPage.self) { selection in
                switch selection {
                case .direct(let id):
                    DirectChatView(app: app, chat: chat, id: id, scope: app.chatScope).id(id)
                case .route(let route):
                    RouteScreen(appState: app, route: route)
                }
            }
        }
        .environment(\.openRoute, { route in
            if case .route(.diff) = chat.threadPath.last { chat.threadPath.removeLast() }
            chat.threadPath.append(.route(route))
        })
        .environment(\.replaceTaskRoute, { id in chat.openThread(.route(.task(id)), from: chat.returnTab) })
        .discardingLinks()
    }

    private func open(_ card: ThreadCard) {
        switch card.id {
        case .direct(let id): chat.openThread(.direct(id), from: .threads)
        case .task(let id): chat.openThread(.route(.task(id)), from: .threads)
        }
    }

    private func reload() async {
        guard !app.isTerminal else { return }
        chat.reloadThreads += 1
        await app.loadInbox(.all)
        await app.loadLiveFleet()
    }
}

struct RouteScreen: View {
    let appState: CompanionAppState
    let route: Route

    var body: some View {
        switch route {
        case .task(let id):
            TaskDetailView(appState: appState, taskId: id)
                .id(id)
        case .diff(let diff):
            DiffFileView(appState: appState, route: diff)
        case .terminals(let project):
            TerminalsListView(store: appState.phoneTerminals, initialProjectName: project)
        case .taskTerminal(let target):
            TaskTerminalsView(
                store: appState.phoneTerminals,
                taskID: target.taskID,
                taskTitle: target.taskTitle,
                projectName: target.projectName,
                runNumber: target.runNumber,
                commitShort: target.commitShort,
                commitFull: target.commitFull,
                commitIsResult: target.commitIsResult
            )
        case .terminalSession(let id, let direction):
            InteractiveTerminalScreen(
                store: appState.phoneTerminals,
                sessionID: id,
                direction: direction
            )
        }
    }
}

struct ThreadSteps: View {
    let card: ThreadCard

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !card.steps.isEmpty {
                ReportedSteps(steps: card.steps, active: true)
            }
            if card.signal == nil && card.activity == nil && card.steps.isEmpty {
                Text(card.summary).font(.footnote).foregroundStyle(.secondary)
            } else {
                ThreadActivity(card: card)
            }
        }
    }
}

struct ReportedSteps: View {
    let steps: [ThreadStep]
    let active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(steps.indices, id: \.self) { i in
                let step = steps[i]
                let done = step.state == "completed"
                let current = step.state == "in_progress"
                let blocked = step.state == "blocked"
                let state = done ? "Complete" : blocked ? "Blocked" : current ? (active ? "In progress" : "Last in progress") : "Pending"
                Label {
                    Text(step.title ?? "Step \(i + 1)").fontWeight(current ? .semibold : .regular)
                    if blocked { Text("Blocked").foregroundStyle(.secondary) }
                } icon: {
                    Image(systemName: done ? "checkmark.circle.fill" : blocked ? "exclamationmark.circle.fill" : current ? "clock.fill" : "clock")
                        .foregroundStyle(done ? Color.green : blocked ? Color.red : current ? Color.accentColor : Color.secondary)
                }.accessibilityValue(state)
            }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: 22))
    }
}
