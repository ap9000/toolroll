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
    @State private var atBottom = true
    @State private var newReply = false
    @State private var changes = false
    @State private var visible = false

    private var active: Bool { visible && !changes && phase == .active && app.chatScope == scope && chat.tab == .lead }
    private var draft: String { chat.book.drafts["direct:" + id] ?? "" }

    var body: some View {
        Group {
            if let snapshot {
                conversation(snapshot)
            } else if let readError {
                ContentUnavailableView {
                    Label("Chat unavailable", systemImage: "bubble.left")
                } description: { Text(readError) } actions: {
                    Button("Try again") { revision += 1 }
                }
            } else {
                ProgressView()
            }
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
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
            if let url = DirectChat.url(id, consoleUrl: app.consoleUrl) {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Copy link", systemImage: "link") { UIPasteboard.general.url = url }
                    } label: { Image(systemName: "ellipsis") }
                    .accessibilityLabel("Chat options")
                }
            }
        }
        .composerBar {
            if let snapshot {
                VStack(alignment: .leading, spacing: 4) {
                    if let readError {
                        HStack {
                            Text(readError)
                            Button("Retry") { revision += 1 }.buttonStyle(CardTextButtonStyle())
                        }
                    }
                    if let writeError { Text(writeError).foregroundStyle(ToolrollTheme.danger) }
                    if !snapshot.chat.readOnly {
                        ChatComposer(text: Binding(get: { draft }, set: { chat.setDirectDraft($0, thread: id) }),
                                     canSend: !busy && app.canRunActions, placeholder: snapshot.running ? "Queue a message" : "Message",
                                     onStop: snapshot.running ? { write(nil) } : nil, stopping: snapshot.stopping,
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
        .task(id: active ? revision : nil) {
            guard active else { return }
            do {
                try await DirectChat.follow(visible: { active }, read: { version in
                    try await app.chatFetch(scope: scope) { [id] in try await $0.directRead(id, version: version) }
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
                        row(turn.prompt, role: .operatorRole, number: turn.id)
                        if !turn.reply.isEmpty { row(turn.reply, role: .assistant, number: turn.id) }
                        if turn.truncated { Text("Part of this message is too long to show.").font(.footnote) }
                        if let problem = turn.problem {
                            Text(problem).foregroundStyle(ToolrollTheme.danger)
                            if turn.retryable == true && !value.chat.readOnly {
                                Button("Try again") { write(turn.prompt, retry: true) }
                                    .buttonStyle(CardTextButtonStyle()).disabled(busy || !app.canRunActions)
                            }
                        } else if turn.status == "stopped" {
                            Text("Stopped").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                    if value.running {
                        Text(value.stopping ? "Stopping…" : value.activity ?? "Working…")
                            .font(.footnote).foregroundStyle(ToolrollTheme.muted).lineLimit(1)
                    }
                    if let waiting = value.waiting {
                        row(waiting, role: .operatorRole, number: -1, waiting: !value.held)
                        if value.held {
                            Text("\(value.holdReason ?? "This message wasn't sent.") It goes out with your next message.")
                                .font(.footnote).foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                    if value.chat.changed > 0 {
                        Button { changes = true } label: {
                            HStack(spacing: 6) {
                                Text(value.chat.changed == 1 ? "1 file changed" : "\(value.chat.changed) files changed")
                                Image(systemName: "chevron.right").font(.footnote).foregroundStyle(ToolrollTheme.muted).accessibilityHidden(true)
                            }
                        }
                        .buttonStyle(CardTextButtonStyle())
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 20).padding(.vertical, 8)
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
            .overlay(alignment: .bottom) {
                if !atBottom { JumpToLatestButton(newReply: newReply) { proxy.scrollTo("end", anchor: .bottom) } }
            }
            .refreshable { revision += 1 }
        }
    }

    private func row(_ text: String, role: ChatRole, number: Int, waiting: Bool = false) -> some View {
        ChatMessageRow(item: .message(PhoneChatMessage(id: number, role: role, text: text, createdAt: "",
                                                      delivery: waiting ? ChatDelivery(state: .waiting) : nil)),
                       leadName: snapshot?.chat.agent ?? "", onOpenTask: { _ in }, onOpenOnMac: { _ in },
                       onRetry: { _ in }, onEdit: { _ in }, onRemove: { _ in }, loader: chat.attachmentLoader)
    }

    private func write(_ message: String?, retry: Bool = false) {
        guard !busy, active else { return }
        busy = true
        writeError = nil
        Task {
            defer { busy = false }
            do {
                if let message {
                    try await chat.sendDirect(message, thread: id, scope: scope)
                    if !retry, draft == message { chat.setDirectDraft("", thread: id) }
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
                Button("Try again") { retry += 1 }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Changes")
        .task(id: retry) {
            do { diff = try await app.chatFetch(scope: scope) { [id] in try await $0.directDiff(id) } }
            catch { problem = loadFailureMessage(error) }
        }
    }
}
