import SwiftUI
import ToolrollCompanionTransport

public struct DomainConversation: View {
    private let leadId, name: String
    private let projects: [String]
    private let draft: (String) -> Binding<String>
    private let load: (String?) async throws -> DomainChat
    private let send: (DomainMessage) async throws -> Void
    private let start: (() async throws -> String)?
    private let authorize: ((String, String) async throws -> Void)?
    private let fallback: (() -> Void)?
    @State private var chat: DomainChat?
    @State private var roomId: String?
    @State private var problem: String?
    @State private var busy = false
    @State private var revision = 0
    @Environment(\.scenePhase) private var phase

    public init(leadId: String, name: String, projects: [String],
                draft: @escaping (String) -> Binding<String>,
                load: @escaping (String?) async throws -> DomainChat,
                send: @escaping (DomainMessage) async throws -> Void,
                start: (() async throws -> String)? = nil,
                authorize: ((String, String) async throws -> Void)? = nil,
                fallback: (() -> Void)? = nil) {
        self.leadId = leadId
        self.name = name
        self.projects = projects
        self.draft = draft
        self.load = load
        self.send = send
        self.start = start
        self.authorize = authorize
        self.fallback = fallback
    }

    public var body: some View {
        VStack(spacing: 12) {
            if let problem {
                Text(verbatim: problem).multilineTextAlignment(.center)
                Button("Reload chat") { Task { await refresh() } }
                    .buttonStyle(.bordered)
                    .controlSize(.large)
            }
            if let chat {
                let rooms = chat.conversations.filter { $0.leadId == leadId }
                if rooms.count > 1 {
                    Menu(chat.selected?.title ?? "Choose a conversation") {
                        ForEach(rooms) { room in
                            Button(room.title + (room.visibility == "team" ? " · Shared" : " · Private")) {
                                self.chat = nil
                                roomId = room.id
                                Task { await refresh() }
                            }
                        }
                    }.disabled(busy)
                }
                if let room = chat.selected {
                    DisclosureGroup(room.visibility == "team" ? "Shared with the team" : "Private conversation") {
                        ScrollView { Text(verbatim: room.projects.joined(separator: "\n")).frame(maxWidth: .infinity, alignment: .leading) }
                            .frame(maxHeight: 110)
                    }
                }
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let room = chat.selected {
                            if chat.truncated { Text("Showing recent messages only.").font(.caption) }
                            ForEach(chat.messages) { message in
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(verbatim: message.author).font(.headline)
                                    Text(verbatim: message.text).textSelection(.enabled)
                                    if message.status != "answered" {
                                        Text(verbatim: message.error ?? message.status.capitalized).font(.callout).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            if !chat.canSend {
                                Text("This conversation is read-only.")
                            } else if let grant = chat.chatAuthorization, grant.enabled {
                                if let reason = grant.waitingReason { Text(verbatim: reason) }
                                if chat.messages.isEmpty { Text("Write the first message.").foregroundStyle(.secondary) }
                            } else {
                                setup(chat.chatAuthorization, room: room)
                            }
                        } else {
                            Text("No conversation yet.").font(.headline)
                            Text(verbatim: projects.joined(separator: "\n")).foregroundStyle(.secondary)
                            if let start, !projects.isEmpty {
                                Button("Start private chat") {
                                    change {
                                        let id = try await start()
                                        let first = draft(leadId)
                                        if draft(id).wrappedValue.isEmpty {
                                            draft(id).wrappedValue = first.wrappedValue
                                            first.wrappedValue = ""
                                        }
                                        roomId = id
                                    }
                                }.disabled(busy)
                            } else { browserSetup }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .defaultScrollAnchor(chat.messages.isEmpty ? .top : .bottom)
                .id(chat.selected?.id)
                if chat.canSend || chat.selected == nil {
                    composer(chat)
                }
            } else if problem == nil { ProgressView("Loading chat") }
        }
        .padding()
        .toolbar {
            if problem == nil {
                Button("Refresh chat", systemImage: "arrow.clockwise") { Task { await refresh() } }
                    .disabled(busy)
            }
        }
        .task(id: phase) {
            guard phase == .active else { return }
            await refresh()
            while !Task.isCancelled {
                let waiting = chat?.messages.contains { $0.status == "queued" || $0.status == "running" } == true
                do { try await Task.sleep(for: .seconds(waiting ? 2 : 15)) } catch { return }
                if !busy && problem == nil && chat?.chatAuthorization?.enabled == true { await refresh() }
            }
        }
    }

    @ViewBuilder private var browserSetup: some View {
        if let fallback { Button("Set up chat in browser", action: fallback) }
        else { Text("Chat setup is unavailable.") }
    }

    @ViewBuilder private func setup(_ grant: DomainChat.Authorization?, room: DomainChat.Room) -> some View {
        if let reason = grant?.waitingReason {
            Text(verbatim: reason)
        } else if let authorize, let grant, let terms = grant.termsDigest, !terms.isEmpty,
                  let provider = grant.provider, !provider.isEmpty, let model = grant.model, !model.isEmpty,
                  let turns = grant.dailyTurns, turns >= 0,
                  (provider.hasSuffix("-subscription") && grant.conversationCeilingUsd == nil && grant.weeklyCeilingUsd == nil) ||
                  (provider.hasSuffix("-api") && turns > 0 && (grant.conversationCeilingUsd ?? 0) > 0 && (grant.weeklyCeilingUsd ?? 0) > 0) {
            Text("Use the configured provider account for this conversation.")
            Text(verbatim: "\(provider) · \(model)")
            Text(verbatim: room.projects.joined(separator: "\n"))
            Text(turns > 0 ? "Up to \(turns) turns daily" : "No daily turn limit")
            if let ceiling = grant.conversationCeilingUsd, let weekly = grant.weeklyCeilingUsd {
                Text(verbatim: "USD \(ceiling) per conversation · USD \(weekly) weekly")
            } else { Text("Provider subscription limits apply.") }
            Text("Starting work still requires approval.")
            Button("Enable chat") { change { try await authorize(room.id, terms) } }.disabled(busy)
        } else { browserSetup }
    }

    private func composer(_ chat: DomainChat) -> some View {
        let box = chat.selected?.id ?? leadId
        let saved = draft(box)
        let retryKey = draft("retry:" + box)
        let input = Binding(get: { saved.wrappedValue }, set: { text in
            if text != saved.wrappedValue { retryKey.wrappedValue = "" }
            saved.wrappedValue = text
        })
        let text = input.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading) {
            if chat.selected != nil && input.wrappedValue.isEmpty && !draft(leadId).wrappedValue.isEmpty {
                Button("Use saved draft") {
                    input.wrappedValue = draft(leadId).wrappedValue
                    draft(leadId).wrappedValue = ""
                }.disabled(busy)
            }
            if text.utf16.count > 2000 { Text("Shorten the message to 2,000 characters.").font(.callout) }
            HStack(alignment: .bottom) {
                TextField("Message \(name)", text: input, axis: .vertical)
                    .lineLimit(1...6).textFieldStyle(.roundedBorder).disabled(busy)
                Button("Send") {
                    guard let room = chat.selected else { return }
                    if retryKey.wrappedValue.isEmpty { retryKey.wrappedValue = UUID().uuidString.lowercased() }
                    let message = DomainMessage(leadId: leadId, conversationId: room.id, text: text, idempotencyKey: retryKey.wrappedValue)
                    change {
                        try await send(message)
                        if retryKey.wrappedValue == message.idempotencyKey { input.wrappedValue = "" }
                    }
                }
                .keyboardShortcut(.return, modifiers: .command)
                .buttonStyle(.borderedProminent)
                .fixedSize()
                #if os(iOS)
                .controlSize(.large)
                #endif
                .disabled(busy || problem != nil || text.isEmpty || text.utf16.count > 2000 ||
                          chat.selected == nil || !chat.canSend || chat.chatAuthorization?.enabled != true)
            }
        }
    }

    private func change(_ act: @escaping @MainActor () async throws -> Void) {
        guard !busy else { return }
        busy = true
        revision += 1
        Task {
            do {
                try await act()
                busy = false
                await refresh()
            } catch {
                problem = (error as? CompanionRPCError)?.message ?? error.localizedDescription
                busy = false
            }
        }
    }

    private func refresh() async {
        guard !busy else { return }
        revision += 1
        let current = revision
        do {
            let next = try await load(roomId).checked(leadId: leadId, conversationId: roomId)
            guard revision == current, !Task.isCancelled else { return }
            chat = next
            roomId = next.selected?.id
            problem = nil
        } catch {
            guard revision == current, !Task.isCancelled else { return }
            chat = nil
            problem = "Couldn’t load this conversation. Check your connection and access."
        }
    }
}
