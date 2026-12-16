import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct DirectChatView: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let scope: String?
    @Environment(\.scenePhase) private var phase
    @State private var snapshot: DirectSnapshot?
    @State private var readError: String?
    @State private var writeError: String?
    @State private var busy = false
    @State private var revision = 0
    @State private var focusRequest = 0
    @State private var atBottom = true
    @State private var newReply = false
    /// Bumped when your message has gone: the chat scrolls to it, whatever was read meanwhile.
    @State private var sentTick = 0
    @State private var changes = false
    @State private var visible = false

    private var active: Bool { visible && !changes && phase == .active && app.chatScope == scope && (chat.tab == .threads || (!chat.usesTabs && chat.tab == .lead)) }
    private var draft: String { chat.book.drafts["direct:" + id] ?? "" }

    var body: some View {
        Group {
            if app.isOffline && snapshot == nil {
                ContentUnavailableView {
                    Label("Mac unreachable", systemImage: "wifi.slash")
                } actions: {
                    Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }.buttonStyle(PillButtonStyle(filled: true))
                }
            } else if let snapshot {
                conversation(snapshot)
            } else if let readError {
                ContentUnavailableView {
                    Label("Chat unavailable", systemImage: "bubble.left")
                } description: { Text(readError) } actions: {
                    Button("Try again") { revision += 1 }.buttonStyle(PillButtonStyle(filled: true))
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedGroupedSurface()
        .softTopScrollEdge()
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let info = snapshot?.chat {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 0) {
                        Text(info.title).font(.headline)
                        Text("\(info.agent) · \(info.project)").font(.caption).foregroundStyle(ToolrollTheme.muted)
                    }.lineLimit(1)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if let url = DirectChat.url(id, consoleUrl: app.consoleUrl) {
                        Button("Copy Mac link", systemImage: "link") { UIPasteboard.general.url = url }
                    }
                    Button("Copy iPhone link", systemImage: "iphone") { UIPasteboard.general.url = CompanionSystemRoute.direct(id).url }
                } label: {
                    AgentFace(agent: snapshot?.chat.agent ?? "", status: snapshot?.chat.live?.status ?? .unknown, size: 34, badge: false)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Chat options")
            }
        }
        .composerBar {
            if let snapshot {
                VStack(alignment: .leading, spacing: 4) {
                    if app.isOffline {
                        Text("Mac unreachable. Your draft is saved.")
                        Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }.buttonStyle(ThemeButtonStyle(.secondary))
                    } else if let readError {
                        HStack {
                            Text(readError)
                            Button("Retry") { revision += 1 }.buttonStyle(ThemeButtonStyle(.secondary))
                        }
                    }
                    if let writeError { Text(writeError).foregroundStyle(ToolrollTheme.danger) }
                    if !snapshot.chat.readOnly {
                        ChatComposer(text: Binding(get: { draft }, set: { chat.setDirectDraft($0, thread: id) }),
                                     canSend: !busy && app.canRunActions, placeholder: snapshot.running ? "Queue a message" : "Message \(snapshot.chat.agent)",
                                     onStop: snapshot.running ? { write(nil) } : nil, stopping: snapshot.stopping,
                                     canStop: !busy && app.canRunActions, focusRequest: focusRequest,
                                     onSend: { write(draft) })
                    }
                }
                .font(.footnote)
                .composerDock()
            }
        }
        .navigationDestination(isPresented: $changes) { DirectChanges(app: app, id: id, scope: scope) }
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .task(id: active && !app.isOffline ? "\(revision)-\(app.liveThreadsTick)-\(app.refreshTick)-\(app.pushesThreads)" : nil) {
            guard active && !app.isOffline else { return }
            do {
                try await DirectChat.follow(pushed: app.pushesThreads, visible: { active }, read: { version in
                    let tag = version ?? (app.pushesThreads ? snapshot?.version : nil)
                    let read = try await app.chatFetch(scope: scope) { [id] in try await $0.directRead(id, version: tag) }
                    if active && !Task.isCancelled { readError = nil }
                    return read
                }, update: { snapshot = $0; readError = nil })
            } catch {
                guard active, !Task.isCancelled else { return }
                if let rpc = error as? CompanionRPCError, ["not_found", "not_allowed", "not_approver", "standing_revoked"].contains(rpc.code) {
                    snapshot = nil
                }
                readError = loadFailureMessage(error)
            }
        }
    }

    private func conversation(_ value: DirectSnapshot) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if value.earlier { Text("Earlier messages are on your Mac.").font(.footnote) }
                    if value.turns.isEmpty { Text("No messages yet.").foregroundStyle(ToolrollTheme.muted) }
                    ForEach(value.turns) { turn in
                        VStack(alignment: .trailing, spacing: 6) {
                            if let origin = turn.origin {
                                Text(origin).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                            }
                            row(turn.prompt, role: .operatorRole, number: turn.id)
                            if turn.stoppedByUser {
                                Text("Stopped").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                            } else if let problem = turn.problem {
                                Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                                if turn.retryable == true && !value.chat.readOnly && turn.id == value.turns.last?.id && !value.held {
                                    Button("Try again") { write(turn.prompt, retry: true) }
                                        .buttonStyle(ThemeButtonStyle(busy: busy)).disabled(busy || !app.canRunActions || value.running || value.held)
                                }
                            } else {
                                MessageReceipt(state: turn.receipt, agent: turn.agent ?? value.chat.agent)
                            }
                        }.frame(maxWidth: .infinity, alignment: .trailing)
                        if !turn.reply.isEmpty { row(turn.reply, role: .assistant, number: turn.id, agent: turn.agent) }
                        if turn.truncated { Text("Part of this message is too long to show.").font(.footnote) }
                    }
                    if let waiting = value.waiting {
                        VStack(alignment: .trailing, spacing: 6) {
                            if let origin = value.waitingOrigin {
                                Text(origin).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                            }
                            row(waiting, role: .operatorRole, number: -1)
                            if value.held {
                                Text("\(value.holdReason ?? "Message on hold.") It goes out with your next message.")
                                    .font(.footnote).foregroundStyle(ToolrollTheme.muted)
                                Button("Add a message") { focusRequest += 1 }.buttonStyle(ThemeButtonStyle(.secondary))
                            } else {
                                MessageReceipt(state: "sent", agent: value.chat.agent)
                                Text("Waiting for the current reply").font(.footnote).foregroundStyle(.secondary)
                            }
                        }.frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    if value.running && !value.chat.readOnly && !app.isOffline {
                        if value.stopping {
                            Text("Stopping…").font(.footnote)
                        } else if value.chat.live != nil {
                            ThreadSteps(card: ThreadCard(value.chat))
                        } else {
                            Text(value.activity ?? "Working…").font(.footnote)
                        }
                    }
                    if value.chat.changed > 0 {
                        Button { changes = true } label: {
                            HStack(spacing: 6) {
                                Text(value.chat.changed == 1 ? "1 file changed" : "\(value.chat.changed) files changed")
                                Image(systemName: "chevron.right").font(.footnote).opacity(0.7).accessibilityHidden(true)
                            }
                        }
                        .buttonStyle(ThemeButtonStyle(.secondary))
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .containerRelativeFrame(.horizontal)
            }
            .defaultScrollAnchor(.bottom)
            .modifier(BottomTracker(atBottom: $atBottom, newReply: $newReply))
            .modifier(EndOvershootFix { proxy.scrollTo("end", anchor: .bottom) })
            .modifier(KeepsEndInView { proxy.scrollTo("end", anchor: .bottom) })
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
            .onChange(of: value.version) { _, _ in
                if atBottom { proxy.scrollTo("end", anchor: .bottom) } else { newReply = true }
            }
            .onChange(of: sentTick) { _, _ in
                atBottom = true
                newReply = false
                proxy.scrollTo("end", anchor: .bottom)
            }
            .overlay(alignment: .bottom) {
                if !atBottom { JumpToLatestButton(newReply: newReply) { proxy.scrollTo("end", anchor: .bottom) } }
            }
            .refreshable { revision += 1 }
        }
    }

    private func row(_ text: String, role: ChatRole, number: Int, agent: String? = nil) -> some View {
        ChatMessageRow(item: .message(PhoneChatMessage(id: number, role: role, text: text, createdAt: "")),
                       leadName: agent ?? snapshot?.chat.agent ?? "", onOpenTask: { _ in }, onOpenOnMac: { _ in },
                       onRetry: { _ in }, onEdit: { _ in }, onRemove: { _ in }, loader: chat.attachmentLoader)
    }

    private func write(_ message: String?, retry: Bool = false) {
        guard !busy, active, scope == app.chatScope else { return }
        busy = true
        writeError = nil
        Task {
            defer { busy = false }
            do {
                if let message {
                    try await chat.sendDirect(message, thread: id, scope: scope)
                    if !retry, draft == message { chat.setDirectDraft("", thread: id) }
                    sentTick += 1
                } else {
                    try await app.chatFetch(scope: scope) { [id] in try await $0.directStop(id) }
                }
                revision += 1
            } catch is CancellationError {
            } catch {
                writeError = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
            }
        }
    }
}

private struct DirectChanges: View {
    let app: CompanionAppState
    let id: String
    let scope: String?
    @State private var diff: DirectDiff?
    @State private var problem: String?
    @State private var retry = 0

    var body: some View {
        List {
            Group {
                if let diff {
                    Section {
                        ForEach(diff.files, id: \.file) { file in
                            NavigationLink(file.path) { DiffFileView(appState: app, direct: file) }
                        }
                        if diff.files.isEmpty { Text("No preview available.") }
                        if diff.truncated { Text("Only part of the changes could be shown.") }
                    } footer: { Text("Ship or keep the branch on your Mac.") }
                } else if let problem {
                    Text(problem)
                    Button("Try again") { retry += 1 }.buttonStyle(PillButtonStyle(filled: true))
                } else {
                    ProgressView()
                }
            }
            .themedRowSurface()
        }
        .themedGroupedSurface()
        .navigationTitle("Changes")
        .task(id: retry) {
            do { diff = try await app.chatFetch(scope: scope) { [id] in try await $0.directDiff(id) } }
            catch { problem = loadFailureMessage(error) }
        }
    }
}
